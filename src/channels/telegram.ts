/**
 * channels/telegram.ts — Telegram Bot API via native fetch.
 * Default mode is long-polling (no public HTTPS needed); the webhook route in
 * server.ts shares the same update handler when TELEGRAM_MODE=webhook.
 */
import { writeFileSync } from "node:fs";
import { cfg } from "../config";
import { containedDir } from "../paths";
import { chunkText } from "../format";
import {
  callTelegramApi,
  answerCallbackQuery,
  sendRenderedMessage,
  resolveButtonId,
  sendFile as sendTelegramFileApi,
  sendVoice as sendTelegramVoiceApi,
  sendPhoto as sendTelegramPhotoApi,
} from "../telegram";

export interface TgUpdate {
  update_id: number;
  message?: any;
  edited_message?: any;
  callback_query?: any;
}

async function tg(method: string, body?: unknown, timeoutMs = 35000): Promise<any> {
  const c = cfg();
  if (!c.telegramToken) throw new Error("TELEGRAM_BOT_TOKEN not set");
  const response = await callTelegramApi<{ ok: boolean; result?: unknown }>(
    c.telegramToken,
    method,
    body as Record<string, unknown>,
  );
  return response.result;
}

export async function sendTelegram(chatId: string | number, text: string): Promise<void> {
  await sendRenderedMessage(cfg().telegramToken, chatId, text);
}

export async function sendTelegramFile(
  chatId: string | number,
  filePath: string,
  type: "document" | "voice" | "photo" = "document"
): Promise<void> {
  const token = cfg().telegramToken;
  switch (type) {
    case "voice":
      return sendTelegramVoiceApi(token, Number(chatId), filePath);
    case "photo":
      return sendTelegramPhotoApi(token, Number(chatId), filePath);
    default:
      return sendTelegramFileApi(token, Number(chatId), filePath);
  }
}

export async function reactTelegram(chatId: string | number, messageId: number, emoji: string): Promise<void> {
  await tg("setMessageReaction", { chat_id: chatId, message_id: messageId, reaction: [{ type: "emoji", emoji }] }).catch(() => {});
}

export { answerCallbackQuery, resolveButtonId };

export function telegramTyping(chatId: string | number): { stop: () => void } {
  let stopped = false;
  const ping = () => tg("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
  void ping();
  const iv = setInterval(ping, 3500);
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
  await tg("setWebhook", { url, secret_token: secret, allowed_updates: ["message", "edited_message", "callback_query"] });
}

export async function deleteTelegramWebhook(): Promise<void> {
  await tg("deleteWebhook", {}).catch(() => {});
}

export interface PollingOpts {
  conflictBackoffMs?: number;
}

export async function startTelegramPolling(
  onUpdate: (u: TgUpdate) => Promise<void> | void,
  getOffset: () => number,
  setOffset: (n: number) => void,
  signal?: AbortSignal,
  opts?: PollingOpts,
): Promise<void> {
  const conflictBackoffMs = opts?.conflictBackoffMs ?? 30_000;
  let conflictLogged = false;
  while (!signal?.aborted) {
    try {
      const updates: TgUpdate[] = await tg("getUpdates", {
        offset: getOffset(),
        timeout: 25,
        allowed_updates: ["message", "edited_message", "callback_query"],
      }) ?? [];
      conflictLogged = false;
      for (const u of updates) {
        for (let attempt = 1; ; attempt++) {
          try {
            await onUpdate(u);
            break;
          } catch (err) {
            console.error(`[telegram polling] update ${u.update_id} failed (try ${attempt}/3):`, String(err).slice(0, 200));
            if (attempt >= 3) break;
            await new Promise((r) => setTimeout(r, 1000 * attempt));
          }
        }
        setOffset(u.update_id + 1);
      }
    } catch (err) {
      const msg = String(err);
      if (msg.includes("webhook is active")) {
        await deleteTelegramWebhook();
        console.error("[telegram polling] stale webhook detected — deleted it, resuming polling");
      } else if (msg.includes("409")) {
        if (!conflictLogged) {
          console.error(`[telegram polling] 409: another consumer holds this token — backing off ${Math.round(conflictBackoffMs / 1000)}s`);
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

const MAX_FILE_BYTES = 20 * 1024 * 1024;

export async function downloadTelegramFile(fileId: string, fileName?: string): Promise<string | undefined> {
  const c = cfg();
  try {
    const file = await tg("getFile", { file_id: fileId });
    const path: string | undefined = file?.file_path;
    if (!path || (file?.file_size ?? 0) > MAX_FILE_BYTES) return undefined;
    const res = await fetch(`${c.telegramApi}/file/bot${c.telegramToken}/${path}`);
    if (!res.ok) throw new Error(`file download ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > MAX_FILE_BYTES) return undefined;
    const base = safeName(fileName ?? path.split("/").pop() ?? "file");
    const day = new Date().toISOString().slice(0, 10);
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
