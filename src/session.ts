/**
 * session.ts — one long-lived claude process per chat (the Hermes model).
 *
 * `claude -p --input-format stream-json --output-format stream-json --verbose
 *  --include-partial-messages` stays alive reading JSONL user messages from
 * stdin and emitting events on stdout:
 *   {"type":"system","subtype":"init","session_id"}       — once at startup
 *   {"type":"assistant","message":{"content":[blocks]}}    — per model turn
 *   {"type":"stream_event","event":{"delta":{…}}}         — text as it forms
 *   {"type":"result","result","session_id","subtype"}     — per user message
 *
 * What that buys us:
 *   - no cold start per message (the old #1 latency cost)
 *   - warm prompt cache across messages
 *   - a follow-up written while a turn is running is QUEUED BY THE CLI
 *     itself and processed right after — mid-task injection
 *   - tool activity + partial text stream out live (progress updates)
 *
 * Safety valves: per-message timeout kills the whole process tree; a dead or
 * misbehaving session falls back to the classic one-shot `claude -p`; if the
 * installed CLI rejects the stream-json flags entirely, persistent mode is
 * disabled globally and everything transparently uses one-shot again. Idle
 * sessions are reaped after CLAUDE_SESSION_IDLE_MS.
 */
import { ROOT, cfg } from "./config";
import { buildContext, type Role } from "./memory";
import {
  envFor, GUEST_DENY, runClaude, TOOLS_ADMIN, TOOLS_GUEST,
  type ClaudeResult, type ClaudeTurn,
} from "./claude";
import { killTree, killTreeNow, spawnTree } from "./procs";

export interface TurnEvents {
  /** Short human line per tool call, e.g. "run: bun test". */
  onProgress?: (line: string) => void;
  /** The answer text as it forms so far (streaming preview). */
  onPartial?: (text: string) => void;
}

interface PendingTurn {
  resolve: (r: ClaudeResult) => void;
  timer: Timer | null;
  startedAt: number;
  onProgress?: (line: string) => void;
  onPartial?: (text: string) => void;
}

interface LiveSession {
  key: string;
  role: Role;
  model: string;
  thinking: number;
  proc: import("bun").Subprocess<"pipe", "pipe", "pipe">;
  stdin: import("bun").FileSink;
  sessionId: string | null;
  pending: PendingTurn[];
  partialBuf: string;
  lastPartialAt: number;
  lastActivity: number;
  startedAt: number;
  exitCode: number | null;
  stderrTail: string;
  dead: boolean;
}

const live = new Map<string, LiveSession>();

/** Set when the installed CLI rejects the stream-json flags → one-shot forever. */
let cliBroken = false;

/** Stderr shapes that mean "this CLI doesn't know those flags". */
const FLAG_REJECT_RE = /unknown option|unrecognized|unexpected argument|invalid value|usage:|does not support|deprecated/i;

export function persistentOk(): boolean {
  return cfg().claudePersistent && !cliBroken;
}

/** Warm-session count (for /status). */
export function sessionCount(): number {
  let n = 0;
  for (const s of live.values()) if (!s.dead && s.pending.length === 0) n++;
  return n;
}

/** ms the OLDEST running turn of this chat has been going, or null when idle. */
export function busyMs(chatKey: string): number | null {
  const s = live.get(chatKey);
  if (!s || s.dead || !s.pending.length) return null;
  return Date.now() - s.pending[0].startedAt;
}

function sessionArgs(role: Role, model: string, thinking: number, resumeId: string | null): string[] {
  return [
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--model", model,
    "--max-turns", String(cfg().claudeMaxTurns), // per turn: queued messages start their own turn
    ...(thinking > 0 ? ["--max-thinking-tokens", String(thinking)] : []),
    ...(role === "admin"
      ? ["--allowedTools", TOOLS_ADMIN]
      : [`--tools=${TOOLS_GUEST}`, `--disallowedTools=${GUEST_DENY}`]),
    ...(resumeId ? ["--resume", resumeId] : []),
    "--append-system-prompt", buildContext(role),
  ];
}

function start(
  chatKey: string, role: Role, model: string, thinking: number, resumeId: string | null,
): LiveSession {
  const c = cfg();
  const proc = spawnTree([c.claudeBin, ...sessionArgs(role, model, thinking, resumeId)], {
    cwd: ROOT,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: envFor(role),
  }) as import("bun").Subprocess<"pipe", "pipe", "pipe">;
  const s: LiveSession = {
    key: chatKey, role, model, thinking, proc,
    stdin: proc.stdin as unknown as import("bun").FileSink,
    sessionId: resumeId, pending: [], partialBuf: "",
    lastPartialAt: 0, lastActivity: Date.now(), startedAt: Date.now(),
    exitCode: null, stderrTail: "", dead: false,
  };
  live.set(chatKey, s);
  void new Response(proc.stderr).text().then((t) => { s.stderrTail = t.slice(-2000); }).catch(() => {});
  proc.exited.then((code) => {
    s.exitCode = code;
    onExit(s);
  }).catch(() => { s.exitCode = 1; onExit(s); });
  void drain(s);
  return s;
}

/** Read stdout line by line and dispatch events. */
async function drain(s: LiveSession): Promise<void> {
  const reader = s.proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) handleEvent(s, line);
      }
    }
  } catch { /* stream closed — onExit handles the rest */ }
}

function handleEvent(s: LiveSession, line: string): void {
  let e: any;
  try { e = JSON.parse(line); } catch { return; }
  const cur = s.pending[0];
  switch (e?.type) {
    case "system":
      if (e.subtype === "init" && typeof e.session_id === "string") s.sessionId = e.session_id;
      return;
    case "assistant": {
      for (const b of e?.message?.content ?? []) {
        if (b?.type === "tool_use" && cur?.onProgress) {
          try { cur.onProgress(summarizeTool(b.name, b.input)); } catch { /* listener */ }
        } else if (b?.type === "text" && typeof b.text === "string") {
          s.partialBuf = b.text; // a new assistant message resets the preview
          emitPartial(s, cur);
        }
      }
      return;
    }
    case "stream_event": {
      const d = e?.event?.delta;
      if (d?.type === "text_delta" && typeof d.text === "string") {
        s.partialBuf += d.text;
        emitPartial(s, cur);
      }
      return;
    }
    case "result": {
      const p = s.pending.shift();
      if (!p) return;
      if (p.timer) clearTimeout(p.timer);
      s.lastActivity = Date.now();
      const text = typeof e.result === "string" ? e.result.trim() : "";
      const sid = typeof e.session_id === "string" ? e.session_id : s.sessionId;
      if (sid) s.sessionId = sid;
      const failed = !text && typeof e.subtype === "string" && e.subtype.startsWith("error");
      p.resolve(failed
        ? { text: "", sessionId: sid, error: `claude: ${e.subtype}` }
        : { text, sessionId: sid });
      return;
    }
    default:
      return; // control_response, user (tool results), …
  }
}

/** Throttled streaming preview to the oldest pending turn. */
function emitPartial(s: LiveSession, cur?: PendingTurn): void {
  if (!cur?.onPartial) return;
  const now = Date.now();
  if (now - s.lastPartialAt < 800) return;
  s.lastPartialAt = now;
  try { cur.onPartial(s.partialBuf); } catch { /* listener */ }
}

/** One short human line per tool call. */
function summarizeTool(name: string, input: any): string {
  try {
    if (name === "Bash" && typeof input?.command === "string") {
      return "run: " + input.command.replace(/\s+/g, " ").trim().slice(0, 70);
    }
    if (typeof input?.file_path === "string") {
      const v = name.toLowerCase();
      return v + " " + input.file_path.split("/").pop();
    }
    if (name === "Task" && typeof input?.prompt === "string") return "task: " + input.prompt.slice(0, 50);
    if (name === "WebSearch" && typeof input?.query === "string") return "search: " + input.query.slice(0, 50);
    if (name.startsWith("mcp__")) {
      const parts = name.split("__");
      return `${parts[1] ?? "mcp"}: ${parts[2] ?? ""}`.trim();
    }
    return name;
  } catch {
    return name;
  }
}

function writeUser(s: LiveSession, prompt: string): boolean {
  try {
    const msg = { type: "user", message: { role: "user", content: [{ type: "text", text: prompt }] } };
    s.stdin.write(JSON.stringify(msg) + "\n");
    s.stdin.flush();
    return true;
  } catch {
    return false; // process gone
  }
}

function onExit(s: LiveSession): void {
  if (s.dead) return;
  s.dead = true;
  if (live.get(s.key) === s) live.delete(s.key);
  for (const p of s.pending.splice(0)) {
    if (p.timer) clearTimeout(p.timer);
    p.resolve({ text: "", sessionId: s.sessionId, error: "session ended unexpectedly" });
  }
  // A CLI that rejects our flags dies instantly with usage text → stop trying.
  const quickExit = Date.now() - s.startedAt < 10_000;
  if (quickExit && (s.exitCode !== 0) && FLAG_REJECT_RE.test(s.stderrTail) && !s.pending.length) {
    cliBroken = true;
    console.error("[session] claude CLI rejected stream-json flags — persistent mode off, using one-shot");
  }
}

/** Kill a chat's live session (timeouts, model changes, idle, /new, compaction). */
export function stop(chatKey: string): void {
  const s = live.get(chatKey);
  if (!s) return;
  live.delete(chatKey);
  if (!s.dead) {
    s.dead = true; // onExit will see dead=true; resolve pending here
    for (const p of s.pending.splice(0)) {
      if (p.timer) clearTimeout(p.timer);
      p.resolve({ text: "", sessionId: s.sessionId, error: "session stopped" });
    }
  }
  void killTree(s.proc.pid, 2000);
}

/** Kill every live session NOW (process shutdown). */
export function killAllSessions(): void {
  for (const [k, s] of [...live]) {
    live.delete(k);
    if (!s.dead) {
      s.dead = true;
      for (const p of s.pending.splice(0)) {
        if (p.timer) clearTimeout(p.timer);
        p.resolve({ text: "", sessionId: s.sessionId, error: "shutting down" });
      }
    }
    killTreeNow(s.proc.pid);
  }
}

/**
 * Run one user turn on the chat's persistent process. While a turn is being
 * processed the CLI itself queues further user messages — so calls made while
 * busy are injected, not rejected. `oneShot` (defaults to runClaude) is used
 * when persistent mode is off, the session died, or the write failed.
 */
export async function runTurn(
  chatKey: string,
  t: ClaudeTurn,
  ev: TurnEvents = {},
  oneShot: (t: ClaudeTurn) => Promise<ClaudeResult> = runClaude,
): Promise<ClaudeResult> {
  const c = cfg();
  if (!persistentOk()) return oneShot(t);
  const model = t.model ?? c.claudeModel;
  const thinking = t.thinkingTokens ?? 0;
  let s = live.get(chatKey);
  // Model/role/thinking changes can't happen mid-process: cycle the session.
  // --resume keeps the conversation continuous across the swap.
  if (s && !s.dead && (s.model !== model || s.role !== t.role || s.thinking !== thinking)) {
    stop(chatKey);
    s = undefined;
  }
  if (!s || s.dead) {
    try {
      s = start(chatKey, t.role, model, thinking, t.sessionId ?? null);
    } catch {
      return oneShot(t);
    }
  }
  const sess = s;
  return await new Promise<ClaudeResult>((resolve) => {
    const p: PendingTurn = {
      resolve,
      startedAt: Date.now(),
      onProgress: ev.onProgress,
      onPartial: ev.onPartial,
      timer: setTimeout(() => {
        const idx = sess.pending.indexOf(p);
        if (idx >= 0) sess.pending.splice(idx, 1);
        stop(chatKey); // kill the tree; other pending turns resolve via stop()
        resolve({
          text: "", sessionId: sess.sessionId,
          error: `timeout after ${Math.round(c.claudeTimeoutMs / 1000)}s`,
        });
      }, c.claudeTimeoutMs),
    };
    sess.pending.push(p);
    if (!writeUser(sess, t.prompt)) {
      const idx = sess.pending.indexOf(p);
      if (idx >= 0) sess.pending.splice(idx, 1);
      if (p.timer) clearTimeout(p.timer);
      stop(chatKey);
      resolve(oneShot(t));
    }
  });
}

// Reap idle sessions so their prompts/env stay fresh and memory stays bounded.
const reaper = setInterval(() => {
  const idleMs = cfg().sessionIdleMs;
  for (const [k, s] of live) {
    if (s.pending.length === 0 && Date.now() - s.lastActivity > idleMs) stop(k);
  }
}, 30_000);
reaper.unref?.();

// Never orphan claude processes if the server exits (restart, /update, crash).
process.on("exit", () => killAllSessions());
