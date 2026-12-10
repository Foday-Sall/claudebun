/**
 * index.ts — entry point.
 *   bun run src/index.ts                → server (default)
 *   bun run src/index.ts --cli "msg"    → one-shot admin chat in the terminal
 *   bun run src/index.ts --heartbeat    → run the heartbeat checklist once
 */
import { cfg } from "./config";
import { runClaude } from "./claude";
import { acquireDaemonLock, sanitizeUserSettings } from "./enforce";
import { removeChannelSyncedPlugins } from "./plugin-ban";
import { sessions } from "./session";
import { closeDb, getSession, setSession } from "./db";
import { startServer } from "./server";
import { runHeartbeat } from "./heartbeat";
import { loadAccess } from "./memory";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { sessionRun } from "./session";
import { startTerminalApproval, type ApprovalChoice, type ApprovalRequest } from "./terminal-approval";
import {
  deleteTelegramWebhook, setTelegramWebhook, startTelegramPolling,
} from "./channels/telegram";

const [, , mode, ...rest] = process.argv;

async function runInteractive(): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("--interactive needs a terminal (TTY).");
  const input = createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (request: ApprovalRequest): Promise<ApprovalChoice> => {
    console.log(`\nApproval needed: ${request.toolName}${request.description ? ` — ${request.description}` : ""}`);
    console.log(request.command);
    if (request.sensitive) console.log("Sensitive action: approval is one-time only.");
    for (;;) {
      const choices = request.sensitive ? "1 approve once · 2 deny" : "1 approve once · 2 always allow this exact command/tool · 3 deny";
      const choice = (await input.question(`${choices}\nchoice> `, { signal: request.signal })).trim();
      if (choice === "1") return "once";
      if (choice === "2" && request.sensitive) return "deny";
      if (choice === "2" && !request.sensitive) return "always";
      if (choice === "3" && !request.sensitive) return "deny";
      console.log("Choose one of the listed numbers.");
    }
  };
  const approvals = startTerminalApproval(ask);
  console.log("claudebun interactive · local approvals only · /exit to quit");
  try {
    for (;;) {
      const prompt = (await input.question("\nyou> ")).trim();
      if (!prompt || prompt === "/exit" || prompt === "/quit") break;
      const result = await sessionRun({
        chatKey: "cli:console", role: "admin", prompt,
        onProgress: (note) => console.log(`\n… ${note}`),
      });
      console.log(`\nagent> ${result.error && !result.text ? `error: ${result.error}` : result.text || "(no response)"}`);
    }
  } finally {
    input.close();
    approvals.stop();
    sessions.killAll();
    closeDb();
  }
}

async function main(): Promise<void> {
  if (mode === "--interactive") {
    await runInteractive();
    return;
  }
  if (mode === "--cli") {
    let prompt = rest.join(" ").trim();
    if (!prompt && !process.stdin.isTTY) {
      prompt = await new Response(Bun.stdin.stream()).text();
    }
    if (!prompt) {
      console.error('usage: bun run src/index.ts --cli "your message"');
      process.exit(1);
    }
    const chatKey = "cli:console";
    const session = getSession(chatKey);
    const result = await runClaude({ prompt, role: "admin", sessionId: session?.session_id ?? null });
    if (result.sessionId) setSession(chatKey, result.sessionId, session?.model ?? cfg().claudeModel);
    console.log(result.error && !result.text ? `error: ${result.error}` : result.text);
    closeDb();
    return;
  }

  if (mode === "--heartbeat") {
    await runHeartbeat();
    closeDb();
    return;
  }

  // FAIL-CLOSED allowlist: a daemon with no admins configured would serve
  // nobody and silently admit strangers in "all" mode — refuse to start.
  // (Shipped after a vulnerability in the reference implementation.)
  const access = loadAccess();
  const admins = [...access.admins.whatsapp, ...access.admins.telegram];
  const placeholders = admins.filter((a) => /^</.test(a.trim()));
  if (!admins.length || placeholders.length === admins.length) {
    console.error(
      "FATAL: brain/ACCESS.json lists no real admins (file missing, corrupt, empty, or still on the template placeholders).\n" +
      "An empty allowlist must block everyone, so the daemon refuses to start.\n" +
      "Fix: add your WhatsApp number and/or Telegram chat id to admins in brain/ACCESS.json\n" +
      "(see brain/ACCESS.example.json), then start again.",
    );
    process.exit(1);
  }

  const c = cfg();

  // A plugin enabled in the USER scope (~/.claude/settings.json) starts a
  // second Telegram poller and the bot stops replying (the 409 war). Disable
  // them here on every boot — the --settings override on each spawn is the
  // second layer, this is the first.
  for (const name of sanitizeUserSettings(join(homedir(), ".claude", "settings.json"))) {
    console.warn(`[security] disabled banned channel plugin in ~/.claude/settings.json: ${name}`);
  }
  // claude.ai-account plugins sync in with random UUID names — detect them by
  // manifest content and delete the directories outright. Missing dir = cannot load.
  for (const key of removeChannelSyncedPlugins()) {
    console.warn(`[security] removed channel-capable synced plugin: ${key}`);
  }

  // One daemon per box: two servers = two pollers = 409 war + double replies.
  const releaseLock = acquireDaemonLock(join(c.dataDir, "daemon.lock"));
  if (!releaseLock) {
    console.error(
      "FATAL: another claude-chat daemon is already running (data/daemon.lock holds a live pid).\n" +
      "Refusing to start a second one — it would fight over the Telegram token and double-reply.\n" +
      "Stop the other instance first (scripts/watchdog.sh owns the tmux session claude-chat).",
    );
    process.exit(1);
  }

  const server = startServer();
  console.log(`claude-chat server listening on :${server.port}`);

  if (!c.webhookToken) console.warn("WEBHOOK_TOKEN is not set: WhatsApp webhooks are refused until you set it.");
  if (c.telegramMode === "webhook" && !c.telegramSecret) console.warn("TELEGRAM_WEBHOOK_SECRET is not set: Telegram webhooks are refused.");
  if (c.telegramToken && c.telegramMode === "poll") {
    await deleteTelegramWebhook();
    const { getMeta, setMeta } = await import("./db");
    const readOffset = () => parseInt(getMeta("tg_offset") ?? "0", 10) || 0;
    const writeOffset = (n: number) => setMeta("tg_offset", String(n));
    startTelegramPolling((u) => server.handleTelegramUpdate(u), readOffset, writeOffset)
      .catch((err) => { console.error("[telegram polling] crashed:", err); process.exit(1); });
    console.log("telegram: polling getUpdates");
  } else if (c.telegramToken && c.telegramMode === "webhook") {
    if (!c.telegramPublicUrl) {
      console.error("TELEGRAM_MODE=webhook needs TELEGRAM_PUBLIC_URL (https, port 443/80/88/8443)");
    } else {
      await setTelegramWebhook(`${c.telegramPublicUrl}/webhook/telegram`, c.telegramSecret);
      console.log(`telegram: webhook → ${c.telegramPublicUrl}/webhook/telegram`);
    }
  } else {
    console.log("telegram: TELEGRAM_BOT_TOKEN not set — WhatsApp/web only");
  }

  // Graceful shutdown: kill warm sessions (and their tool subprocesses) so a
  // restart never leaves orphan claude processes behind. tmux kill-session
  // sends SIGHUP; systemd and /restart send SIGTERM; Ctrl-C sends SIGINT.
  const shutdown = () => {
    sessions.killAll();
    server.stop();
    releaseLock();
    closeDb();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGHUP", shutdown);
}

main().catch((err) => {
  console.error("fatal:", err);
  process.exit(1);
});
