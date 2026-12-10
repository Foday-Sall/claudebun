/**
 * session.ts — persistent per-chat Claude sessions (the fast path).
 *
 * Each chat gets ONE long-lived `claude -p --input-format stream-json
 * --output-format stream-json` process: no cold start per message, a warm
 * prompt cache, and a single MCP handshake per session instead of one per
 * message. User messages are injected over stdin; the event stream yields
 * tool_use events (live progress notes) and one `result` event per turn.
 *
 * Robustness:
 *  - turns are strictly serial per session (the caller's queue guarantees it)
 *  - a turn that exceeds the timeout gets its whole process tree killed
 *    (setsid + kill(-pid), see proc.ts); the next message respawns
 *  - a dead process respawns with --resume <session-id> — continuity kept
 *  - a stale session id (compacted away upstream) respawns fresh, once
 *  - model upgrades (haiku → sonnet/opus) respawn with --resume so the
 *    conversation continues on the stronger model; downgrades keep the warm
 *    session (a warm better model beats a cold cheap one)
 *  - idle sessions are reaped; above SESSION_MAX the least-recently-used goes
 */
import { cfg } from "./config";
import { buildStaticContext, type Role } from "./memory";
import { pluginSettingsArg } from "./plugin-ban";
import { killTree, spawnGroup, type GroupSpawn } from "./proc";
import {
  DENIED_TOOLS, envFor, toolArgs, type ClaudeResult, type ClaudeTurn,
} from "./claude";

export interface SessionTurn extends ClaudeTurn {
  /** Emitted for every tool the session runs — used for progress notes. */
  onProgress?: (note: string) => void;
  /** Hash of the contact block — lets the pipeline push only what changed. */
  contactHash?: string;
}

export interface LiveInfo {
  model: string;
  role: Role;
  sessionId: string;
  brainHash: string;
  contactHash: string;
}

interface PendingTurn {
  resolve: (r: ClaudeResult | null) => void;
  onProgress?: (note: string) => void;
  onText?: (text: string) => void;
  timer: Timer;
  startedAt: number;
}

interface LiveSession {
  chatKey: string;
  sessionId: string;
  model: string;
  role: Role;
  brainHash: string;
  contactHash: string;
  proc: Bun.Subprocess;
  grouped: boolean;
  alive: boolean;
  lastUsed: number;
  pending: PendingTurn | null;
  stderrTail: string;
  resumeBroken: boolean;
  stdoutDone: Promise<void>;
}

const RESUME_ERRORS = ["No conversation found", "Session not found", "no conversation found"];

/** haiku < sonnet/custom < opus — upgrades break the cache, downgrades keep it warm. */
export function modelRank(model: string): number {
  const m = model.toLowerCase();
  if (m.includes("haiku")) return 1;
  if (m.includes("opus")) return 3;
  return 2;
}

/** One short line describing a tool call, for a progress note. */
export function describeTool(name: string, input: any): string {
  const short = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
  if (name === "Bash" || name === "PowerShell") return `Bash: ${short(input?.command)}`;
  if (name === "Read" || name === "Edit" || name === "Write" || name === "NotebookEdit") {
    return `${name}: ${String(input?.file_path ?? "").split("/").pop() ?? ""}`;
  }
  if (name === "WebFetch") return `fetch: ${short(input?.url)}`;
  if (name === "WebSearch") return `search: ${short(input?.query)}`;
  if (name === "Task" || name === "Agent") return `subagent: ${short(input?.description)}`;
  if (name.startsWith("mcp__")) {
    const [server = "mcp", tool = ""] = name.replace(/^mcp__/, "").split("__");
    return `${server}.${tool}: ${short(input?.query ?? input?.owner ?? input?.path ?? input?.q)}`;
  }
  return `${name}${input?.description ? `: ${short(input.description)}` : ""}`;
}

/** Stream a subprocess pipe line-by-line (Web Streams; works in Bun). */
async function pipeLines(
  stream: ReadableStream<Uint8Array> | null | undefined,
  onLine: (l: string) => void,
): Promise<void> {
  if (!stream?.getReader) return;
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const l = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (l.trim()) onLine(l);
    }
  }
  if (buf.trim()) onLine(buf);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Args for one persistent session spawn (exported for the enforcement tests). */
export function buildSessionArgs(
  t: SessionTurn, model: string, sessionId: string, resumeId: string | null,
): string[] {
  const c = cfg();
  return [
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    "--model", model,
    "--max-turns", String(c.claudeMaxTurns),
    ...toolArgs(t.role),
    "--disallowedTools", DENIED_TOOLS,
    ...pluginSettingsArg(), // channel plugins can never load, whatever the settings files say
    ...(t.effort ? ["--effort", t.effort] : []),
    ...(t.role === "guest" ? ["--strict-mcp-config"] : []),
    ...(resumeId ? ["--resume", resumeId] : ["--session-id", sessionId]),
    "--append-system-prompt", t.staticContext ?? buildStaticContext(t.role),
  ];
}

export class ClaudeSessionManager {
  private live = new Map<string, LiveSession>();
  private brokenSessions = new Set<string>();
  private reaper: Timer | null = null;

  /** Start the idle reaper (idempotent). */
  start(): void {
    if (this.reaper) return;
    this.reaper = setInterval(() => this.reapIdle(), 60_000);
    this.reaper.unref?.();
  }

  stop(): void {
    if (this.reaper) clearInterval(this.reaper);
    this.reaper = null;
  }

  peek(chatKey: string): LiveInfo | null {
    const s = this.live.get(chatKey);
    return s && s.alive
      ? { model: s.model, role: s.role, sessionId: s.sessionId, brainHash: s.brainHash, contactHash: s.contactHash }
      : null;
  }

  killChat(chatKey: string): void {
    const s = this.live.get(chatKey);
    if (s) this.kill(s, "killed by command");
  }

  /**
   * Gracefully stop every live session but keep the manager running — used by
   * /mode: the next message respawns each chat with the new security flags
   * (--resume keeps conversation continuity).
   */
  cycleAll(): number {
    let n = 0;
    for (const s of [...this.live.values()]) {
      this.kill(s, "security level change");
      n++;
    }
    return n;
  }

  killAll(): void {
    for (const s of [...this.live.values()]) this.kill(s, "shutdown");
    this.stop();
  }

  stats(): { sessions: number; models: string[] } {
    const alive = [...this.live.values()].filter((s) => s.alive);
    return { sessions: alive.length, models: [...new Set(alive.map((s) => s.model))] };
  }

  /** Record the brain/contact hashes a live session was last synced to. */
  noteBrainHash(chatKey: string, brainHash: string, contactHash: string): void {
    const s = this.live.get(chatKey);
    if (s) { s.brainHash = brainHash; s.contactHash = contactHash; }
  }

  /** Run one turn through the chat's persistent session, spawning it if needed. */
  async run(chatKey: string, t: SessionTurn): Promise<ClaudeResult> {
    this.start();
    let resumeId = t.sessionId ?? null;
    if (resumeId && this.brokenSessions.has(resumeId)) resumeId = null;
    let s = this.ensure(chatKey, t, resumeId);
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await this.sendOnce(s, t);
      if (r) {
        if (r.sessionId) this.brokenSessions.delete(r.sessionId);
        return r;
      }
      // The process died before completing the turn — respawn and retry once.
      const broken = s.resumeBroken;
      if (broken && s.sessionId) this.brokenSessions.add(s.sessionId);
      s = this.ensure(chatKey, t, broken ? null : s.sessionId);
    }
    return { text: "", sessionId: null, error: "claude session failed twice — try again" };
  }


  private ensure(chatKey: string, t: SessionTurn, resumeId: string | null): LiveSession {
    const c = cfg();
    const wantModel = t.model ?? c.claudeModel;
    const existing = this.live.get(chatKey);
    if (existing && existing.alive) {
      const needsRespawn =
        existing.role !== t.role ||
        modelRank(wantModel) > modelRank(existing.model);
      if (!needsRespawn) {
        existing.lastUsed = Date.now();
        return existing;
      }
      this.kill(existing, existing.role !== t.role ? "role change" : "model upgrade");
    } else if (existing) {
      this.live.delete(chatKey);
    }
    return this.spawnSession(chatKey, t, wantModel, resumeId);
  }

  private spawnSession(
    chatKey: string, t: SessionTurn, model: string, resumeId: string | null,
  ): LiveSession {
    const c = cfg();
    const sessionId = resumeId ?? crypto.randomUUID();
    const g: GroupSpawn = spawnGroup([c.claudeBin, ...buildSessionArgs(t, model, sessionId, resumeId)], {
      env: { ...envFor(t.role, chatKey), NO_COLOR: "1", TERM: "dumb" },
    });
    const s: LiveSession = {
      chatKey, sessionId, model, role: t.role,
      brainHash: t.brainHash ?? "",
      contactHash: t.contactHash ?? "",
      proc: g.proc, grouped: g.grouped, alive: true,
      lastUsed: Date.now(), pending: null, stderrTail: "", resumeBroken: false,
      stdoutDone: Promise.resolve(),
    };
    this.live.set(chatKey, s);
    this.evictIfNeeded();
    this.drain(s);
    return s;
  }

  private drain(s: LiveSession): void {
    s.stdoutDone = pipeLines(s.proc.stdout, (l) => this.onEvent(s, l)).catch(() => {});
    void pipeLines(s.proc.stderr, (l) => {
      s.stderrTail = (s.stderrTail + "\n" + l).slice(-2000);
    }).catch(() => {});
    s.proc.exited.then(async (code) => {
      // Let buffered events flush before deciding the turn failed.
      await Promise.race([s.stdoutDone, sleep(400)]);
      if (!s.alive) return;
      s.alive = false;
      this.live.delete(s.chatKey);
      const err = `claude session exited (code ${code})${s.stderrTail ? `: ${s.stderrTail.slice(-300)}` : ""}`;
      if (RESUME_ERRORS.some((e) => s.stderrTail.includes(e))) {
        s.resumeBroken = true;
        s.pending?.resolve(null); // signal the caller to retry fresh
      } else {
        s.pending?.resolve({ text: "", sessionId: s.sessionId, error: err });
      }
    }).catch(() => {});
  }

  private onEvent(s: LiveSession, line: string): void {
    let j: any;
    try { j = JSON.parse(line); } catch { return; } // banner noise on stdout
    if (j?.type === "assistant") {
      const blocks = j?.message?.content;
      if (Array.isArray(blocks)) {
        for (const b of blocks) {
          if (b?.type === "text" && typeof b.text === "string" && s.pending?.onText) {
            try { s.pending.onText(b.text); }
            catch { /* listener error must not kill the stream */ }
          }
          if (b?.type === "tool_use" && s.pending?.onProgress) {
            try { s.pending.onProgress(describeTool(b.name ?? "tool", b.input)); }
            catch { /* listener error must not kill the stream */ }
          }
        }
      }
    } else if (j?.type === "result") {
      if (typeof j.session_id === "string" && j.session_id) s.sessionId = j.session_id;
      s.pending?.resolve({
        text: String(j.result ?? "").trim(),
        sessionId: s.sessionId,
        error: j.is_error ? `claude turn failed (${j.subtype ?? "error"})` : undefined,
      });
    }
  }

  private async sendOnce(s: LiveSession, t: SessionTurn): Promise<ClaudeResult | null> {
    if (!s.alive) return null;
    const timeoutMs = cfg().claudeTimeoutMs;
    return new Promise<ClaudeResult | null>((resolve) => {
      let settled = false;
      const pending = {} as PendingTurn;
      const finish = (r: ClaudeResult | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(pending.timer);
        if (s.pending === pending) s.pending = null;
        resolve(r);
      };
      pending.resolve = finish;
      pending.onProgress = t.onProgress;
      pending.onText = t.onText;
      pending.startedAt = Date.now();
      pending.timer = setTimeout(() => {
        finish({
          text: "", sessionId: s.sessionId,
          error: `claude timed out after ${Math.round(timeoutMs / 1000)}s — killed the whole process tree; try again if this repeats`,
        });
        this.kill(s, "turn timeout"); // resolve happened first, so kill() is just cleanup
      }, timeoutMs);
      s.pending = pending;
      const line = JSON.stringify({ type: "user", message: { role: "user", content: t.prompt } }) + "\n";
      try {
        s.proc.stdin!.write(line);
        s.proc.stdin!.flush();
      } catch {
        // stdin died — the exit watcher settles the turn or run() retries
      }
    });
  }

  private kill(s: LiveSession, reason: string): void {
    s.alive = false;
    this.live.delete(s.chatKey);
    killTree({ proc: s.proc, grouped: s.grouped });
    s.pending?.resolve({ text: "", sessionId: s.sessionId, error: `session killed (${reason})` });
  }

  private reapIdle(): void {
    const now = Date.now();
    for (const s of [...this.live.values()]) {
      if (now - s.lastUsed > cfg().sessionIdleMs) this.kill(s, "idle");
    }
  }

  private evictIfNeeded(): void {
    const alive = [...this.live.values()].filter((s) => s.alive);
    if (alive.length <= cfg().sessionMax) return;
    const oldest = alive.sort((a, b) => a.lastUsed - b.lastUsed)[0]!;
    this.kill(oldest, "session cap (LRU)");
  }
}

/** Shared manager for the server process. */
export const sessions = new ClaudeSessionManager();

/** Deps.run adapter: route a turn to its chat's persistent session. */
export function sessionRun(t: SessionTurn & { chatKey: string }): Promise<ClaudeResult> {
  return sessions.run(t.chatKey, t);
}
