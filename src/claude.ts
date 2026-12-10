/**
 * claude.ts — one-shot `claude -p` wrapper for background work (heartbeat
 * ticks, CLI mode, compaction summaries). Live chat traffic goes through
 * src/session.ts (persistent stream-json sessions) — this is the cold-path
 * utility. Admins run with file/shell tools (self-management) + the
 * github-pat MCP server; guests get NO tools and a secret-scrubbed env.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { cfg } from "./config";
import { buildStaticContext, type Role } from "./memory";
import { securityArgs } from "./security";
import { pluginSettingsArg } from "./plugin-ban";
import { killTree, spawnGroup } from "./proc";

export interface ClaudeTurn {
  prompt: string;
  role: Role;
  sessionId?: string | null;
  model?: string;
  /** Effort/thinking level — "low" keeps chit-chat turns snappy. */
  effort?: "low" | "medium" | "high";
  /** Static brain context baked into --append-system-prompt (memory.ts). */
  staticContext?: string;
  /** Hash of staticContext — persistent sessions use it for change detection. */
  brainHash?: string;
  /** Chat this turn belongs to — routes Bash confirmations to that chat. */
  chatKey?: string;
  /** Optional streamed assistant text, used by channels that support live edits. */
  onText?: (text: string) => void;
}

export interface ClaudeResult {
  text: string;
  sessionId: string | null;
  error?: string;
}

/**
 * Admins get write access (self-management) + the github-pat MCP server.
 * Guests get NO tools at all — not even read-only ones: the data dir (SQLite,
 * facts, uploads) and the filesystem must stay unreachable to them. The MCP
 * allow rules must be pre-approved here, or headless calls like get_me get
 * blocked by the permission system. CLAUDE_ADMIN_TOOLS overrides the default.
 */
export const TOOLS_ADMIN =
  process.env.CLAUDE_ADMIN_TOOLS ??
  "Read,Edit,Write,Bash,mcp__github-pat__*,mcp__whatsapp__*";
export const TOOLS_GUEST = "";
export const GUEST_DENY =
  "Bash,Edit,Write,NotebookEdit,Read,Glob,Grep,WebFetch,WebSearch,Task,mcp__*";

/** Tool flags for a role under the current security level (see security.ts). */
export function toolArgs(role: Role): string[] {
  return securityArgs(role, TOOLS_ADMIN, GUEST_DENY);
}

/** Files the model may never read, whatever any allowlist says (defense in depth). */
export const DENIED_TOOLS =
  "Read(.env),Read(**/.env),Read(**/.env.*),Edit(.env),Edit(**/.env),Write(.env),Write(**/.env),Read(~/.claude.json),Read(~/.ssh/**),Read(**/.git-credentials*)";

export function buildClaudeArgs(t: ClaudeTurn): string[] {
  const c = cfg();
  return [
    "-p",
    "--output-format", "json",
    "--verbose",
    "--model", t.model ?? c.claudeModel,
    "--max-turns", String(c.claudeMaxTurns),
    ...toolArgs(t.role),
    "--disallowedTools", DENIED_TOOLS,
    ...pluginSettingsArg(), // channel plugins can never load, whatever the settings files say
    ...(t.effort ? ["--effort", t.effort] : []),
    ...(t.role === "guest" ? ["--strict-mcp-config"] : []),
    "--append-system-prompt", t.staticContext ?? buildStaticContext(t.role),
    ...(t.sessionId ? ["--resume", t.sessionId] : []),
    t.prompt,
  ];
}

const RESUME_ERRORS = [
  "No conversation found",
  "Session not found",
  "no conversation found",
];

export async function runClaude(t: ClaudeTurn): Promise<ClaudeResult> {
  const c = cfg();
  const first = await spawn(c.claudeBin, buildClaudeArgs(t), t.role, t.chatKey);
  // Timeouts are labeled so the watchdog circuit breaker can count them.
  if (first.timedOut) {
    return { text: "", sessionId: null, error: `claude timed out after ${Math.round(c.claudeTimeoutMs / 1000)}s — killed the whole process tree; try again if this repeats` };
  }
  // A stale/resumed-away session id: retry once with a fresh session.
  if (first.code !== 0 && RESUME_ERRORS.some((e) => first.stderr.includes(e) || first.stdout.includes(e))) {
    const retry = await spawn(c.claudeBin, buildClaudeArgs({ ...t, sessionId: null }), t.role, t.chatKey);
    if (retry.timedOut) {
      return { text: "", sessionId: null, error: `claude timed out after ${Math.round(c.claudeTimeoutMs / 1000)}s — killed the whole process tree; try again if this repeats` };
    }
    return parseClaudeOutput(retry.stdout, retry.code, retry.stderr);
  }
  return parseClaudeOutput(first.stdout, first.code, first.stderr);
}

/**
 * Parse claude -p --output-format json --verbose output. The CLI prints a
 * JSON ARRAY of events (system, assistant, rate_limit_event, …) whose LAST
 * element is {type:"result", result, session_id}. Older builds print a
 * single object — both shapes are handled.
 */
export function parseClaudeOutput(stdout: string, code: number, stderr: string): ClaudeResult {
  if (code !== 0 && !stdout.trim()) {
    return { text: "", sessionId: null, error: `claude exited ${code}: ${stderr.slice(0, 400)}` };
  }
  try {
    let j: any = JSON.parse(stdout);
    if (Array.isArray(j)) {
      j = j.find((e: any) => e?.type === "result") ?? null;
    }
    return {
      text: String(j?.result ?? "").trim(),
      sessionId: typeof j?.session_id === "string" ? j.session_id : null,
    };
  } catch {
    // Some CLI versions print the result before failing to serialize JSON.
    return { text: stdout.trim(), sessionId: null, error: "unparseable output" };
  }
}

/** Guest turns run without secrets in the environment (defence in depth on top of no tools). */
const SECRET_ENV_RE = /(token|key|pass|secret|auth|cred|_pat$)/i;
export function scrubbedEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v !== "string") continue;
    if (/^(ANTHROPIC_|CLAUDE_CODE_)/.test(k) || !SECRET_ENV_RE.test(k)) out[k] = v;
  }
  return out;
}

/** Env for a role's spawn: full for admins, secret-scrubbed for guests.
 * Approval routing is added only for the active terminal or daemon mode. */
export function envFor(role: Role, chatKey?: string): Record<string, string> {
  const env: Record<string, string> = role === "admin"
    ? Object.fromEntries(["PATH", "HOME", "TZ", "LANG", "GITHUB_PAT", "GH_TOKEN", "GITHUB_TOKEN"]
      .flatMap((key) => typeof process.env[key] === "string" ? [[key, process.env[key] as string]] : []))
    : scrubbedEnv();
  if (role === "admin" && process.env.GITHUB_PAT) {
    env.GH_TOKEN ??= process.env.GITHUB_PAT;
    env.GITHUB_TOKEN ??= process.env.GITHUB_PAT;
  }
  // Test-only fake Claude CLI switch; never broadens the production allowlist.
  if (process.env.FAKE_MODE !== undefined) env.FAKE_MODE = process.env.FAKE_MODE;
  const terminalApproval = process.env.CLAUDEBUN_TERMINAL_APPROVAL === "1" && chatKey?.startsWith("cli:");
  if (terminalApproval || cfg().bashConfirm) {
    env.CLAUDEBUN_PORT = String(terminalApproval ? process.env.CLAUDEBUN_PORT : process.env.CLAUDEBUN_PORT ?? cfg().port);
    env.CLAUDEBUN_CHAT_KEY = chatKey ?? "";
    env.BASH_CONFIRM = terminalApproval ? "1" : process.env.BASH_CONFIRM ?? "1";
    if (terminalApproval) env.CLAUDEBUN_TERMINAL_APPROVAL = "1";
  }
  return env;
}

/**
 * Shared secret between the server and its hook subprocesses. Generated once,
 * persisted in data/internal-secret so it survives restarts (a fresh secret
 * would deny in-flight confirmations after every restart). Mode 0600, never
 * sent anywhere except localhost.
 */
export function internalSecret(): string {
  if (internalSecretCache) return internalSecretCache;
  try {
    internalSecretCache = readFileSync(join(cfg().dataDir, "internal-secret"), "utf8").trim();
    if (internalSecretCache) return internalSecretCache;
  } catch { /* not created yet */ }
  internalSecretCache = randomUUID().replace(/-/g, "");
  mkdirSync(cfg().dataDir, { recursive: true });
  writeFileSync(join(cfg().dataDir, "internal-secret"), internalSecretCache + "\n", { mode: 0o600 });
  return internalSecretCache;
}
let internalSecretCache = "";

/** One-shot spawn with a tree-wide timeout kill (stdin closed: no 3s wait). */
function spawn(bin: string, args: string[], role: Role, chatKey?: string) {
  return new Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
    const c = cfg();
    let timedOut = false;
    const g = spawnGroup([bin, ...args], { stdin: "ignore", env: { ...envFor(role, chatKey), NO_COLOR: "1", TERM: "dumb" } });
    // Drain both pipes concurrently so big outputs never deadlock the pipe.
    const stdout = new Response(g.proc.stdout).text();
    const stderr = new Response(g.proc.stderr).text();
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(g);
    }, c.claudeTimeoutMs);
    g.proc.exited.then(async (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: await stdout, stderr: await stderr, timedOut });
    }).catch(async () => {
      clearTimeout(timer);
      resolve({ code: 1, stdout: await stdout, stderr: await stderr, timedOut });
    });
  });
}


const CHIT_CHAT = new RegExp(
  "^(?:" +
    "[\\p{Extended_Pictographic}\\p{Emoji_Component}\\s.,!?…]+" + "|" +
    "(?:hi+|hey+|hello|yo|sup|ok|okay|k|cool|nice|nice one|lol|lmao|haha+|hehe+" +
    "|thanks|thank you|thx|ty|yes|yeah|yep|no|nope|nah|bye|gtg|brb" +
    "|good ?night|good ?morning|good ?evening|good ?afternoon|sweet|great|perfect|wow|alright)" +
    "[!,.? \\t]*" + "|" +
    "(?:are |r )?(?:you |u )?(?:there|alive|awake|up)\\??" +
    ")$",
  "iu",
);

/**
 * Route a message to a model. An explicit /model pin always wins; clear
 * chit-chat (greetings, thanks, acks, emoji-only) goes to the cheap fast
 * model with low effort; everything else — and all scheduled/event turns —
 * uses the chat's model. Deliberately conservative: a real task that looks
 * short ("restart the server") still gets the default model.
 */
export function pickModel(text: string, override: string, isTask = false): string {
  const c = cfg();
  if (isTask) return override;
  if (override !== c.claudeModel) return override; // explicit /model pin
  const t = text.trim();
  if (t.length <= 80 && CHIT_CHAT.test(t)) return c.chatModel;
  return override;
}
