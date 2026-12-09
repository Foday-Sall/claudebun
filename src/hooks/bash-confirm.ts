/**
 * hooks/bash-confirm.ts — Claude Code PreToolUse hook (harness-enforced).
 *
 * Two gates, both enforced HERE so no prompt can talk its way past them:
 *
 * 1. Bash confirmation: every Bash tool call from a bot-spawned session
 *    needs an explicit "yes" from the owner in chat (see the flow below).
 *
 * 2. Hard enforcement of the repo's safety rules:
 *    - commands that enable/install a banned channel plugin, kill the
 *      watchdog, or bypass this gate are denied OUTRIGHT — the owner's
 *      "yes" cannot override them;
 *    - Edit/Write/NotebookEdit on protected files (.claude/settings.json,
 *      src/hooks/, data/internal-secret, CLAUDE.md, brain/ACCESS.json,
 *      scripts/watchdog.sh, scripts/update.sh) go through the same chat
 *      confirmation as Bash commands.
 *
 * Flow (identical for Bash commands and protected-file edits):
 *   1. Claude wants a tool → this hook fires with the call on stdin.
 *   2. It POSTs to the bot's internal route (127.0.0.1:$CLAUDEBUN_PORT,
 *      shared secret in env — only bot-spawned processes have it). The bot
 *      messages the chat: "Reply yes to approve · no to deny".
 *   3. The hook polls until the owner answers (or CONFIRM_TIMEOUT_MS).
 *   4. It returns {"permissionDecision":"allow"|"deny"} to Claude Code.
 *
 * Fails CLOSED: bot unreachable, timeout, malformed input → deny.
 *
 * Runs as `bun` with the repo as project dir. It imports ONLY src/enforce.ts
 * (a pure node:builtin module) — no config, no DB, no channel tokens.
 */

import { commandViolation, isProtectedFile } from "../enforce";

const env = process.env;
const PORT = env.CLAUDEBUN_PORT;
const SECRET = env.CLAUDEBUN_INTERNAL_SECRET ?? "";
const CHAT_KEY = env.CLAUDEBUN_CHAT_KEY ?? "";
const BASE = `http://127.0.0.1:${PORT}/internal/confirm`;
const TIMEOUT_MS = Math.min(300_000, parseInt(env.CONFIRM_TIMEOUT_MS ?? "240000", 10) || 240_000);
const POLL_MS = 2000;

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

const GATED_TOOLS = new Set(["Bash", "Edit", "Write", "NotebookEdit"]);

async function readStdin(): Promise<string> {
  return new Response(Bun.stdin.stream()).text();
}

// Not spawned by the bot (no port) or confirmation disabled → no opinion;
// Claude Code's normal permission rules decide. Covers interactive `claude`
// runs in the repo dir by the owner, and --cli usage. (Checked AFTER the
// stdin parse + hard-deny list below, so banned commands are denied in every
// context the hook runs in.)
async function main() {
  let input: any;
  try {
    input = JSON.parse(await readStdin());
  } catch {
    out(deny("malformed hook input"));
  }
  if (!GATED_TOOLS.has(input?.tool_name)) process.exit(0); // only gated tools

  // ---- hard-deny list: safety rules no "yes" can override --------------------
  if (input?.tool_name === "Bash") {
    const violation = commandViolation(String(input?.tool_input?.command ?? ""));
    if (violation) out(deny(violation.reason));
  }

  if (!env.CLAUDEBUN_PORT || env.BASH_CONFIRM === "0") process.exit(0);

  // ---- what needs confirming: a Bash command, or a protected-file edit ------
  let command: string;
  let description: string | undefined;
  if (input?.tool_name === "Bash") {
    command = String(input?.tool_input?.command ?? "").slice(0, 500);
    if (typeof input?.tool_input?.description === "string") {
      description = input.tool_input.description.slice(0, 200);
    }
  } else {
    const filePath = String(input?.tool_input?.file_path ?? "");
    if (!isProtectedFile(filePath)) process.exit(0); // normal edit — no opinion
    command = `${input.tool_name} ${filePath}`.slice(0, 500);
    const change = String(input?.tool_input?.content ?? input?.tool_input?.new_string ?? "");
    description = `protected file${change ? `: ${change.slice(0, 120)}` : ""}`;
  }
  // No chat to confirm through (e.g. a spawn without chatKey) → fail closed
  // with a reason the model can act on, instead of a confusing 400.
  if (!CHAT_KEY.includes(":")) {
    out(deny("Bash needs a chat to confirm through — this context has none. Finish without shell commands, or tell the owner to run it from a chat."));
  }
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
