/**
 * index.ts — entry point.
 *   bun run src/index.ts                → server (default)
 *   bun run src/index.ts --cli "msg"    → one-shot admin chat in the terminal
 *   bun run src/index.ts --heartbeat    → run the heartbeat checklist once
 */
import { cfg } from "./config";
import { runClaude } from "./claude";
import { killAllSessions } from "./session";
import { closeDb, getSession, setSession } from "./db";
import { startServer } from "./server";
import { runHeartbeat } from "./heartbeat";
import {
  deleteTelegramWebhook, setTelegramWebhook, startTelegramPolling,
} from "./channels/telegram";

const [, , mode, ...rest] = process.argv;

async function main(): Promise<void> {
  // ---- one-shot CLI chat (admin role) --------------------------------------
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

  // ---- heartbeat tick --------------------------------------------------------
  if (mode === "--heartbeat") {
    await runHeartbeat();
    closeDb();
    return;
  }

  // ---- default: server --------------------------------------------------------
  const server = startServer();
  console.log(`claude-chat server listening on :${server.port}`);

  const c = cfg();
  if (!c.webhookToken) console.warn("WEBHOOK_TOKEN is not set: WhatsApp webhooks are refused until you set it.");
  if (c.telegramMode === "webhook" && !c.telegramSecret) console.warn("TELEGRAM_WEBHOOK_SECRET is not set: Telegram webhooks are refused.");
  if (c.telegramToken && c.telegramMode === "poll") {
    await deleteTelegramWebhook();
    const { getMeta, setMeta } = await import("./db");
    const readOffset = () => parseInt(getMeta("tg_offset") ?? "0", 10) || 0;
    const writeOffset = (n: number) => setMeta("tg_offset", String(n));
    startTelegramPolling((u) => server.handleTelegramUpdate(u), readOffset, writeOffset)
      .then(() => process.exit(0))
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

  process.on("SIGINT", () => { server.stop(); killAllSessions(); closeDb(); process.exit(0); });
  process.on("SIGTERM", () => { server.stop(); killAllSessions(); closeDb(); process.exit(0); });
}

main().catch((err) => {
  console.error("fatal:", err);
  process.exit(1);
});
