/**
 * channels/telegram.ts — Telegram Bot API via native fetch.
 * Default mode is long-polling (no public HTTPS needed); the webhook route in
 * server.ts shares the same update handler when TELEGRAM_MODE=webhook.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { cfg } from "../config";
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
    await sendTelegramChunk(chatId, chunk);
  }
}

/** Send one chunk; returns its message id (null on failure). Shared by
 *  sendTelegram and the live status-message progress path. */
async function sendTelegramChunk(chatId: string | number, chunk: string): Promise<number | null> {
  const html = mdToTelegramHtml(chunk);
  try {
    const m = await tg("sendMessage", {
      chat_id: chatId,
      text: html.length <= 4096 ? html : html.slice(0, 4090) + "\n…",
      parse_mode: "HTML",
      disable_web_page_preview: true,
    }, 20000);
    return typeof m?.message_id === "number" ? m.message_id : null;
  } catch (err) {
    // Broken entities (rare markdown edge) — resend the raw markdown as text.
    if (String(err).includes("can't parse entities")) {
      const m = await tg("sendMessage", { chat_id: chatId, text: chunk.slice(0, 4090), disable_web_page_preview: true }, 20000);
      return typeof m?.message_id === "number" ? m.message_id : null;
    }
    throw err;
  }
}

/** Send a single short status message and return its id (for later edits). */
export async function sendTelegramMessage(chatId: string | number, text: string): Promise<number | null> {
  return sendTelegramChunk(chatId, chunkText(text)[0] ?? "");
}

/** Edit a message in place (used to stream the answer into the status msg). */
export async function editTelegramMessage(chatId: string | number, messageId: number, text: string): Promise<boolean> {
  const html = mdToTelegramHtml(text.length > 3800 ? text.slice(0, 3790) + "…" : text);
  try {
    await tg("editMessageText", {
      chat_id: chatId, message_id: messageId,
      text: html.length <= 4096 ? html : html.slice(0, 4090) + "\n…",
      parse_mode: "HTML", disable_web_page_preview: true,
    }, 12000);
    return true;
  } catch (err) {
    if (String(err).includes("can't parse entities")) {
      try {
        await tg("editMessageText", { chat_id: chatId, message_id: messageId, text: text.slice(0, 3900) }, 12000);
        return true;
      } catch { return false; }
    }
    return false;
  }
}

/** Remove a message (a status line the final answer replaced with a real send). */
export async function deleteTelegramMessage(chatId: string | number, messageId: number): Promise<void> {
  await tg("deleteMessage", { chat_id: chatId, message_id: messageId }, 8000).catch(() => {});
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

/**
 * Long-poll getUpdates. The offset advances ONLY after onUpdate resolves —
 * the handler durably persists the message (pending_msgs, deduped by
 * update_id) before returning, so a crash mid-processing re-fetches the
 * update instead of losing it. Other chats are never blocked: work happens
 * in the per-chat queue, not here.
 */
export async function startTelegramPolling(
  onUpdate: (u: TgUpdate) => Promise<void>,
  getOffset: () => number,
  setOffset: (n: number) => void,
): Promise<never> {
  for (;;) {
    try {
      const updates: TgUpdate[] = await tg("getUpdates", {
        offset: getOffset(),
        timeout: 25,
        allowed_updates: ["message", "edited_message"],
      }, 35000) ?? [];
      for (const u of updates) {
        try {
          await onUpdate(u);
        } catch (err) {
          console.error("[telegram update]", err); // never block the stream
        }
        setOffset(u.update_id + 1);
      }
    } catch (err) {
      if (String(err).includes("409")) {
        // A leftover webhook from an earlier setup is stealing updates.
        await deleteTelegramWebhook();
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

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
    const dir = `${c.uploadsDir}/${day}`;
    mkdirSync(dir, { recursive: true });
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
