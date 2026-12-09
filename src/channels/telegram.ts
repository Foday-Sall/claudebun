/**
 * channels/telegram.ts — Telegram Bot API via native fetch.
 * Default mode is long-polling (no public HTTPS needed); the webhook route in
 * server.ts shares the same update handler when TELEGRAM_MODE=webhook.
 */
import { writeFileSync } from "node:fs";
import { cfg } from "../config";
import { containedDir } from "../paths";
import { chunkText, mdToTelegramHtml } from "../format";

export interface TgUpdate {
  update_id: number;
  message?: any;
  edited_message?: any;
}

async function tg(method: string, body?: unknown, timeoutMs = 35000): Promise<any> {
  const c = cfg();
  if (!c.telegramToken) throw new Error("TELEGRAM_BOT_TOKEN not set");
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(`${c.telegramApi}/bot${c.telegramToken}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
      signal: ctrl.signal,
    });
    const j: any = await r.json().catch(() => null);
    if (!r.ok || j?.ok === false) {
      throw new Error(`telegram ${method} ${r.status}: ${JSON.stringify(j?.parameters ?? j?.description ?? j).slice(0, 200)}`);
    }
    return j?.result;
  } finally {
    clearTimeout(t);
  }
}

/** Send markdown text as Telegram HTML, chunked under the 4096 cap. */
export async function sendTelegram(chatId: string | number, text: string): Promise<void> {
  for (const chunk of chunkText(text)) {
    const html = mdToTelegramHtml(chunk);
    try {
      await tg("sendMessage", {
        chat_id: chatId,
        text: html.length <= 4096 ? html : html.slice(0, 4090) + "\n…",
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }, 20000);
    } catch (err) {
      // Broken entities (rare markdown edge) — resend the raw markdown as text.
      if (String(err).includes("can't parse entities")) {
        await tg("sendMessage", { chat_id: chatId, text: chunk, disable_web_page_preview: true }, 20000);
      } else {
        throw err;
      }
    }
  }
}

/** React to an inbound message (receipt ack, e.g. eyes). */
export async function reactTelegram(chatId: string | number, messageId: number, emoji: string): Promise<void> {
  await tg("setMessageReaction", { chat_id: chatId, message_id: messageId, reaction: [{ type: "emoji", emoji }] }, 8000)
    .catch(() => {});
}

/** sendChatAction "typing" is only visible for ~5s — loop while Claude works. */
export function telegramTyping(chatId: string | number): { stop: () => void } {
  let stopped = false;
  const ping = () => tg("sendChatAction", { chat_id: chatId, action: "typing" }, 8000).catch(() => {});
  void ping();
  const iv = setInterval(ping, 5000);
  const kill = setTimeout(() => stop(), 25 * 60000);
  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(iv);
    clearTimeout(kill);
  }
  return { stop };
}

export async function telegramMe(): Promise<string> {
  const me = await tg("getMe", {}, 8000);
  return me?.username ? `@${me.username}` : "bot";
}

export async function setTelegramWebhook(url: string, secret: string): Promise<void> {
  await tg("setWebhook", { url, secret_token: secret, allowed_updates: ["message", "edited_message"] }, 15000);
}

export async function deleteTelegramWebhook(): Promise<void> {
  await tg("deleteWebhook", {}, 10000).catch(() => {});
}

/** Options for startTelegramPolling (the conflict backoff is injectable for tests). */
export interface PollingOpts {
  /** Wait after a "terminated by other getUpdates request" 409 before retrying (default 30s). */
  conflictBackoffMs?: number;
}

/**
 * Long-poll getUpdates. Each update is dispatched via onUpdate and the offset
 * commits only AFTER onUpdate resolves — with the durable queue that happens
 * within milliseconds of the message hitting SQLite, so a crash mid-processing
 * replays the update (dedupe makes the replay idempotent) instead of losing
 * it. A poison update intentionally blocks the poll (visible in logs) rather
 * than being silently skipped.
 */
export async function startTelegramPolling(
  onUpdate: (u: TgUpdate) => Promise<void> | void,
  getOffset: () => number,
  setOffset: (n: number) => void,
  signal?: AbortSignal,
  opts?: PollingOpts,
): Promise<void> {
  const conflictBackoffMs = opts?.conflictBackoffMs ?? 30_000;
  let conflictLogged = false; // log the conflict once per streak, not every retry
  while (!signal?.aborted) {
    try {
      const updates: TgUpdate[] = await tg("getUpdates", {
        offset: getOffset(),
        timeout: 25,
        allowed_updates: ["message", "edited_message"],
      }, 35000) ?? [];
      conflictLogged = false;
      for (const u of updates) {
        try {
          await onUpdate(u);
        } catch (err) {
          console.error(`[telegram polling] update ${u.update_id} failed, skipping:`, String(err).slice(0, 200));
        }
        setOffset(u.update_id + 1);
      }
    } catch (err) {
      const msg = String(err);
      if (msg.includes("webhook is active")) {
        // 409 "can't use getUpdates while webhook is active": a stale webhook
        // from an earlier setup is stealing updates — clear it and resume.
        await deleteTelegramWebhook();
        console.error("[telegram polling] stale webhook detected — deleted it, resuming polling");
      } else if (msg.includes("409")) {
        // "terminated by other getUpdates request": a second getUpdates
        // consumer is long-polling the same token (an orphan on this box or a
        // second host). deleteWebhook cannot fix that — back off past the
        // other poller's 25s hold instead of hammering the API every 3s.
        if (!conflictLogged) {
          console.error(`[telegram polling] 409: another getUpdates consumer holds this token — backing off ${Math.round(conflictBackoffMs / 1000)}s until it releases it`);
          conflictLogged = true;
        }
        await new Promise((r) => setTimeout(r, conflictBackoffMs));
        continue;
      } else {
        console.error("[telegram polling]", msg.slice(0, 200));
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

/** Never download more than this from Telegram (file_id sizes are trusted-ish, buffer sizes are not). */
const MAX_FILE_BYTES = 20 * 1024 * 1024;

/** Download a Telegram file into uploads/ (getFile + file download). */
export async function downloadTelegramFile(fileId: string, fileName?: string): Promise<string | undefined> {
  const c = cfg();
  try {
    const file = await tg("getFile", { file_id: fileId }, 15000);
    const path: string | undefined = file?.file_path;
    if (!path || (file?.file_size ?? 0) > MAX_FILE_BYTES) return undefined;
    const res = await fetch(`${c.telegramApi}/file/bot${c.telegramToken}/${path}`);
    if (!res.ok) throw new Error(`file download ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > MAX_FILE_BYTES) return undefined;
    const base = safeName(fileName ?? path.split("/").pop() ?? "file");
    const day = new Date().toISOString().slice(0, 10);
    // Symlink-safe: resolve the real path and verify it stays inside the
    // uploads dir BEFORE writing through it (containedDir throws otherwise).
    const dir = containedDir(c.uploadsDir, `${c.uploadsDir}/${day}`);
    const local = `${dir}/${Date.now()}-${base}`;
    writeFileSync(local, buf);
    return local;
  } catch {
    return undefined;
  }
}

function safeName(s: string): string {
  return (s || "file").replace(/[^a-zA-Z0-9._-]/g, "_").slice(-100) || "file";
}
