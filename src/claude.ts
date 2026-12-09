/**
 * claude.ts — Bun.spawn wrapper around the local `claude` CLI in print mode.
 * One invocation per message; conversation continuity via --resume <session>.
 * Admins run with file/shell tools (self-management); guests are read-only.
 */
import { ROOT, cfg } from "./config";
import { buildContext, type Role } from "./memory";

export interface ClaudeTurn {
  prompt: string;
  role: Role;
  sessionId?: string | null;
  model?: string;
  /** Extra system-prompt lines (e.g. event-notification rules). */
  systemExtra?: string;
}

export interface ClaudeResult {
  text: string;
  sessionId: string | null;
  error?: string;
}

/**
 * Admins get write access (self-management) + the github-pat MCP server;
 * guests get read-only chat and never see MCP tools. The MCP allow rules must
 * also be pre-approved here and in .claude/settings.json, or headless calls
 * like get_me get blocked by the permission system. CLAUDE_ADMIN_TOOLS
 * overrides the default list (e.g. to allow more MCP servers).
 */
export const TOOLS_ADMIN =
  process.env.CLAUDE_ADMIN_TOOLS ?? "Read,Edit,Write,Bash,mcp__github-pat,mcp__github-pat__*";
/** Guests get no tools at all: the data dir (SQLite, facts) and .env must stay unreadable to them. */
export const TOOLS_GUEST = "";
const GUEST_DENY = "Bash,Edit,Write,NotebookEdit,Read,Glob,Grep,WebFetch,WebSearch,Task,mcp__*";

export function buildClaudeArgs(t: ClaudeTurn): string[] {
  const c = cfg();
  return [
    "-p",
    "--output-format", "json",
    "--verbose",
    "--model", t.model ?? c.claudeModel,
    "--max-turns", String(c.claudeMaxTurns),
    ...(t.role === "admin"
      ? ["--allowedTools", TOOLS_ADMIN]
      : [`--tools=${TOOLS_GUEST}`, `--disallowedTools=${GUEST_DENY}`]),
    "--append-system-prompt", buildContext(t.role) + (t.systemExtra ? `\n\n${t.systemExtra}` : ""),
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
  const args = buildClaudeArgs(t);
  const first = await spawn(c.claudeBin, args, t.role);
  // A stale/resumed-away session id: retry once with a fresh session.
  if (first.code !== 0 && RESUME_ERRORS.some((e) => first.stderr.includes(e) || first.stdout.includes(e))) {
    const retry = await spawn(c.claudeBin, buildClaudeArgs({ ...t, sessionId: null }), t.role);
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
function scrubbedEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v !== "string") continue;
    if (/^(ANTHROPIC_|CLAUDE_CODE_)/.test(k) || !SECRET_ENV_RE.test(k)) out[k] = v;
  }
  return out;
}

function spawn(bin: string, args: string[], role: Role) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const c = cfg();
    const proc = Bun.spawn([bin, ...args], {
      cwd: ROOT,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...(role === "admin" ? process.env : scrubbedEnv()), NO_COLOR: "1", TERM: "dumb" },
    });
    // Drain both pipes concurrently so big outputs never deadlock the pipe.
    const stdout = new Response(proc.stdout).text();
    const stderr = new Response(proc.stderr).text();
    const timer = setTimeout(() => proc.kill(), c.claudeTimeoutMs);
    proc.exited.then(async (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: await stdout, stderr: await stderr });
    }).catch(async () => {
      clearTimeout(timer);
      resolve({ code: 1, stdout: await stdout, stderr: await stderr });
    });
  });
}
