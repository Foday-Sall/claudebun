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
 *    - every Edit/Write/NotebookEdit and GitHub MCP call from a bot session
 *      goes through the same chat confirmation as Bash commands.
 *
 * Flow (identical for Bash commands and protected-file edits):
 *   1. Claude wants a tool → this hook fires with the call on stdin.
 *   2. It POSTs to the bot's internal route (127.0.0.1:$CLAUDEBUN_PORT,
 *      shared secret in env — only bot-spawned processes have it). The bot
 *      messages the chat: "Reply yes to approve · no to deny".
 *   3. Daemon hooks poll for a chat reply; local terminal hooks wait directly
 *      on the localhost broker until the owner answers or the timeout expires.
 *   4. It returns {"permissionDecision":"allow"|"deny"} to Claude Code.
 *
 * Fails CLOSED: bot unreachable, timeout, malformed input → deny.
 *
 * Runs as `bun` with the repo as project dir. It imports ONLY src/enforce.ts
 * (a pure node:builtin module) — no config, no DB, no channel tokens.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { commandViolation } from "../enforce";

const env = process.env;
const PORT = env.CLAUDEBUN_PORT;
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

function hookSecret(): string {
  try {
    const root = env.CLAUDE_PROJECT_DIR ?? process.cwd();
    return readFileSync(join(root, "data", "internal-secret"), "utf8").trim();
  } catch {
    return "";
  }
}

async function readStdin(): Promise<string> {
  return new Response(Bun.stdin.stream()).text();
}

// Standalone Claude runs without a broker defer to Claude Code permissions.
async function main() {
  let input: any;
  try {
    input = JSON.parse(await readStdin());
  } catch {
    out(deny("malformed hook input"));
  }
  const toolName = String(input?.tool_name ?? "");
  const gated = GATED_TOOLS.has(toolName) || toolName.startsWith("mcp__github-pat__") || toolName.startsWith("mcp__whatsapp__");
  if (!gated) process.exit(0);
  const terminalApproval = env.CLAUDEBUN_TERMINAL_APPROVAL === "1";
  if (toolName.startsWith("mcp__whatsapp__") && (!terminalApproval || !env.CLAUDEBUN_PORT || env.BASH_CONFIRM === "0")) {
    out(deny("WhatsApp send/contact tools require local terminal approval. Run the request with --interactive; do not use a chat as the approval channel."));
  }

  if (toolName === "Bash") {
    const violation = commandViolation(String(input?.tool_input?.command ?? ""));
    if (violation) out(deny(violation.reason));
  }

  if (!env.CLAUDEBUN_PORT || env.BASH_CONFIRM === "0") process.exit(0);

  const commandLimit = terminalApproval ? 5000 : 500;
  if (terminalApproval && JSON.stringify(input?.tool_input ?? {}).length > commandLimit) {
    out(deny("tool request is too large to display safely; simplify it and retry"));
  }
  let command: string;
  let description: string | undefined;
  if (toolName === "Bash") {
    command = String(input?.tool_input?.command ?? "").slice(0, commandLimit);
    if (typeof input?.tool_input?.description === "string") {
      description = input.tool_input.description.slice(0, 200);
    }
  } else if (toolName.startsWith("mcp__")) {
    command = `${toolName} ${JSON.stringify(input?.tool_input ?? {})}`.slice(0, commandLimit);
    description = "GitHub MCP tool call";
  } else {
    const filePath = String(input?.tool_input?.file_path ?? "");
    const change = String(input?.tool_input?.content ?? input?.tool_input?.new_string ?? "");
    command = `${toolName} ${filePath}\n${change}`.slice(0, commandLimit);
    description = `file change${change ? `: ${change.slice(0, 120)}` : ""}`;
  }
  // No chat to confirm through (e.g. a spawn without chatKey) → fail closed
  // with a reason the model can act on, instead of a confusing 400.
  if (!terminalApproval && !CHAT_KEY.includes(":")) {
    out(deny("Bash needs a chat to confirm through — this context has none. Finish without shell commands, or tell the owner to run it from a chat."));
  }
  if (!command) out(deny("no command to confirm"));

  let id: string | null = null;
  try {
    const res = await fetch(BASE, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": hookSecret() },
      body: JSON.stringify({ chatKey: CHAT_KEY, toolName, command, description, terminalApproval }),
      signal: AbortSignal.timeout(terminalApproval ? TIMEOUT_MS + 5000 : 10_000),
    });
    if (!res.ok) out(deny(`confirmation service unavailable (${res.status})`));
    const j: any = await res.json();
    if (j?.decision === "allow") out(ALLOW); // "yes all" window
    if (j?.decision === "deny") out(deny("the owner denied this action"));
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
        headers: { "x-internal-secret": hookSecret() },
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
