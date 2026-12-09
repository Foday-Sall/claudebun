/**
 * hooks/bash-confirm.ts — Claude Code PreToolUse hook: every Bash tool call
 * from a bot-spawned session requires an explicit "yes" from the owner in
 * chat before it runs. Enforced at HARNESS level (Claude Code's own hook
 * system calls this script; the model cannot skip it).
 *
 * Flow:
 *   1. Claude wants Bash → this hook fires with the command on stdin.
 *   2. It POSTs to the bot's internal route (127.0.0.1:$CLAUDEBUN_PORT,
 *      shared secret in env — only bot-spawned processes have it). The bot
 *      messages the chat: "Reply yes to approve · no to deny".
 *   3. The hook polls until the owner answers (or CONFIRM_TIMEOUT_MS).
 *   4. It returns {"permissionDecision":"allow"|"deny"} to Claude Code.
 *
 * Fails CLOSED: bot unreachable, timeout, malformed input → deny.
 *
 * Runs as `bun` with the repo as project dir, so it uses NO imports — env in,
 * JSON out — and never touches the DB or channel tokens.
 */
const ALLOW = {
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "allow",
  },
};

function deny(reason: string) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

function out(decision: unknown): never {
  process.stdout.write(JSON.stringify(decision));
  process.exit(0);
}

const env = process.env;

// Not spawned by the bot (no port) or confirmation disabled → no opinion;
// Claude Code's normal permission rules decide. Covers interactive `claude`
// runs in the repo dir by the owner, and --cli usage.
if (!env.CLAUDEBUN_PORT || env.BASH_CONFIRM === "0") {
  process.exit(0);
}

const PORT = env.CLAUDEBUN_PORT;
const SECRET = env.CLAUDEBUN_INTERNAL_SECRET ?? "";
const CHAT_KEY = env.CLAUDEBUN_CHAT_KEY ?? "";
const BASE = `http://127.0.0.1:${PORT}/internal/confirm`;
const TIMEOUT_MS = Math.min(300_000, parseInt(env.CONFIRM_TIMEOUT_MS ?? "240000", 10) || 240_000);
const POLL_MS = 2000;

async function readStdin(): Promise<string> {
  return new Response(Bun.stdin.stream()).text();
}

async function main() {
  let input: any;
  try {
    input = JSON.parse(await readStdin());
  } catch {
    out(deny("malformed hook input"));
  }
  if (input?.tool_name !== "Bash") process.exit(0); // only Bash is confirmed
  // No chat to confirm through (e.g. a spawn without chatKey) → fail closed
  // with a reason the model can act on, instead of a confusing 400.
  if (!CHAT_KEY.includes(":")) {
    out(deny("Bash needs a chat to confirm through — this context has none. Finish without shell commands, or tell the owner to run it from a chat."));
  }
  const command = String(input?.tool_input?.command ?? "").slice(0, 500);
  const description = typeof input?.tool_input?.description === "string"
    ? input.tool_input.description.slice(0, 200) : undefined;
  if (!command) out(deny("no command to confirm"));

  let id: string | null = null;
  try {
    const res = await fetch(BASE, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": SECRET },
      body: JSON.stringify({ chatKey: CHAT_KEY, command, description }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) out(deny(`confirmation service unavailable (${res.status})`));
    const j: any = await res.json();
    if (j?.decision === "allow") out(ALLOW); // "yes all" window
    id = typeof j?.id === "string" ? j.id : null;
  } catch {
    out(deny("confirmation service unreachable — denied (fail closed)"));
  }
  if (!id) out(deny("no confirmation id returned"));

  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    await Bun.sleep(POLL_MS);
    try {
      const res = await fetch(`${BASE}?id=${encodeURIComponent(id!)}`, {
        headers: { "x-internal-secret": SECRET },
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        const j: any = await res.json();
        if (j?.decision === "allow") out(ALLOW);
        if (j?.decision === "deny") out(deny("the owner denied this command in chat"));
        // still pending → keep waiting
      }
    } catch { /* transient — keep polling until deadline */ }
  }
  out(deny(`no approval within ${Math.round(TIMEOUT_MS / 1000)}s — denied`));
}

void main();
