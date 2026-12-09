/**
 * claude.ts — one-shot `claude -p` wrapper for background work (heartbeat
 * ticks, CLI mode, compaction summaries). Live chat traffic goes through
 * src/session.ts (persistent stream-json sessions) — this is the cold-path
 * utility. Admins run with file/shell tools (self-management) + the
 * github-pat MCP server; guests are read-only and get no MCP servers at all.
 */
import { cfg } from "./config";
import { buildStaticContext, type Role } from "./memory";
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
}

export interface ClaudeResult {
  text: string;
  sessionId: string | null;
  error?: string;
}

/**
 * Admins get write access (self-management) + the github-pat MCP server;
 * guests get read-only chat and never see MCP tools. The MCP allow rules must
 * also be pre-approved here, or headless calls like get_me get blocked by the
 * permission system. CLAUDE_ADMIN_TOOLS overrides the default list.
 */
export const TOOLS_ADMIN =
  process.env.CLAUDE_ADMIN_TOOLS ?? "Read,Edit,Write,Bash,mcp__github-pat,mcp__github-pat__*";
export const TOOLS_GUEST = "Read,Glob,Grep";

/** Files the model may never read, whatever any allowlist says (defense in depth). */
export const DENIED_TOOLS =
  "Read(.env),Read(**/.env),Read(**/.env.*),Read(~/.claude.json),Read(~/.ssh/**),Read(**/.git-credentials*)";

export function buildClaudeArgs(t: ClaudeTurn): string[] {
  const c = cfg();
  return [
    "-p",
    "--output-format", "json",
    "--verbose",
    "--model", t.model ?? c.claudeModel,
    "--max-turns", String(c.claudeMaxTurns),
    "--allowedTools", t.role === "admin" ? TOOLS_ADMIN : TOOLS_GUEST,
    "--disallowedTools", DENIED_TOOLS,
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
  const first = await spawn(c.claudeBin, buildClaudeArgs(t));
  // A stale/resumed-away session id: retry once with a fresh session.
  if (first.code !== 0 && RESUME_ERRORS.some((e) => first.stderr.includes(e) || first.stdout.includes(e))) {
    const retry = await spawn(c.claudeBin, buildClaudeArgs({ ...t, sessionId: null }));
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

/** One-shot spawn with a tree-wide timeout kill. */
function spawn(bin: string, args: string[]) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const c = cfg();
    const g = spawnGroup([bin, ...args], { env: { ...process.env, NO_COLOR: "1", TERM: "dumb" } });
    // Drain both pipes concurrently so big outputs never deadlock the pipe.
    const stdout = new Response(g.proc.stdout).text();
    const stderr = new Response(g.proc.stderr).text();
    const timer = setTimeout(() => killTree(g), c.claudeTimeoutMs);
    g.proc.exited.then(async (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: await stdout, stderr: await stderr });
    }).catch(async () => {
      clearTimeout(timer);
      resolve({ code: 1, stdout: await stdout, stderr: await stderr });
    });
  });
}

// ------------------------------------------------------------- model routing --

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
