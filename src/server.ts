/**
 * server.ts — composition root: default deps, pipeline, both intakes, the
 * scheduler loop and the HTTP server. All behavior lives in the parts.
 */
import { runClaude } from "./claude";
import { createPipeline, type Deps, type Inbound } from "./pipeline";
import { startSchedulerLoop } from "./scheduler-loop";
import { handleWhatsAppEvent } from "./whatsapp-intake";
import { handleTelegramUpdate } from "./telegram-intake";
import { startHttp } from "./http";
import { sessions, sessionRun } from "./session";
import { sendTelegram } from "./channels/telegram";
import { sendWhatsApp } from "./channels/whatsapp";
import { gowaConnected } from "./channels/whatsapp";
import { telegramMe } from "./channels/telegram";
import { cfg } from "./config";

export type { Deps, Inbound } from "./pipeline";

async function healthCheck() {
  const c = cfg();
  const checks = [];

  if (c.telegramToken) {
    try {
      const name = await telegramMe();
      checks.push(`✓ Telegram: ${name}`);
    } catch (e) {
      checks.push(`✗ Telegram: ${String(e).slice(0, 60)}`);
    }
  }

  if (c.gowaUser && c.gowaPass) {
    try {
      const ok = await gowaConnected();
      if (ok) checks.push("✓ WhatsApp: GOWA connected");
      else checks.push("⚠ WhatsApp: GOWA unreachable (check docker, credentials)");
    } catch (e) {
      checks.push(`✗ WhatsApp: ${String(e).slice(0, 60)}`);
    }
  }

  if (checks.length) console.log("[startup]", checks.join(" | "));
}

export function startServer(deps: Partial<Deps> = {}) {
  const d: Deps = {
    run: deps.run ?? sessionRun,
    runOnce: deps.runOnce ?? runClaude,
    sendWA: deps.sendWA ?? sendWhatsApp,
    sendTG: deps.sendTG ?? sendTelegram,
    downloadWA: deps.downloadWA ??
      (async (m) => (await import("./channels/whatsapp")).saveWhatsAppMedia(m.messageId, m.phone, m.pathOrUrl, m.kind)),
    downloadTG: deps.downloadTG ??
      (async (m) => (await import("./channels/telegram")).downloadTelegramFile(m.fileId, m.name)),
    peekSession: deps.peekSession ?? ((k) => sessions.peek(k)),
    noteBrainHash: deps.noteBrainHash ?? ((k, b, c) => sessions.noteBrainHash(k, b, c)),
    killSession: deps.killSession ?? ((k) => sessions.killChat(k)),
    startedAt: deps.startedAt ?? Date.now(),
    compactAfterTurns: deps.compactAfterTurns ??
      (parseInt(process.env.COMPACT_AFTER_TURNS ?? "30", 10) || 30),
  };

  const pipeline = createPipeline(d);
  const onWhatsAppEvent = (data: any) => handleWhatsAppEvent(data, { enqueueMessage: pipeline.enqueueMessage });
  const onTelegramUpdate = (u: Parameters<typeof handleTelegramUpdate>[0]) =>
    handleTelegramUpdate(u, { enqueueMessage: pipeline.enqueueMessage });

  startSchedulerLoop(pipeline.enqueue, pipeline.deliver);
  const server = startHttp({ pipeline, onWhatsAppEvent, onTelegramUpdate });

  healthCheck().catch(() => {});

  process.on("unhandledRejection", (err) => console.error("[unhandledRejection]", err));

  return {
    port: server.port,
    stop: () => server.stop(true),
    handleWhatsAppEvent: onWhatsAppEvent,
    handleTelegramUpdate: onTelegramUpdate,
    enqueue: pipeline.enqueue,
    enqueueMessage: pipeline.enqueueMessage,
    deliver: pipeline.deliver,
    compactSession: pipeline.compactSession,
    idle: pipeline.idle,
    deps: d,
  };
}

export type ServerHandle = ReturnType<typeof startServer>;
