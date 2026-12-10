/**
 * telegram-intake.ts — polling or webhook updates. Resolves once the update
 * is durably queued (or ignored); the polling loop commits the offset only
 * after this resolves.
 */
import { cfg } from "./config";
import { logMessage } from "./db";
import { admit, isStranger } from "./pipeline";
import type { Inbound, MediaSpec } from "./pipeline";
import { reactTelegram, type TgUpdate } from "./channels/telegram";

export interface TgIntakeCtx {
  enqueueMessage: (chatKey: string, inb: Inbound, dedupe?: string) => void;
}

export async function handleTelegramUpdate(u: TgUpdate, ctx: TgIntakeCtx): Promise<void> {
  try {
    await handleTelegramUpdateInner(u, ctx);
  } catch (err) {
    console.error("[telegram update]", err);
    throw err; // let the poller retry instead of silently skipping
  }
}

async function handleTelegramUpdateInner(u: TgUpdate, ctx: TgIntakeCtx): Promise<void> {
  const msg = u.message ?? u.edited_message;
  if (!msg) return;
  const chat = msg.chat ?? {};
  if (chat.type && chat.type !== "private") return;

  const chatId = String(chat.id ?? "");
  const gate = admit("telegram", chatId);
  if (!gate.ok) return;
  const role = gate.role;
  if (isStranger("telegram", chatId)) {
    logMessage("system", "stranger", chatId, "guest", "in", "admitted in all-mode");
  }

  const senderName = String(msg.from?.first_name ?? msg.from?.username ?? chatId);
  const isEdit = Boolean(u.edited_message);

  // Ack receipt with a reaction (admins+guests, configurable).
  if (!isEdit && cfg().telegramAck && msg.message_id) {
    void reactTelegram(chatId, msg.message_id, cfg().telegramAck);
  }

  // Media: keep the download spec; the worker downloads it.
  const media: MediaSpec[] = [];
  let fileId: string | undefined;
  let kind = "document";
  let name: string | undefined;
  if (msg.photo?.length) {
    fileId = msg.photo[msg.photo.length - 1].file_id;
    kind = "image";
  } else if (msg.document) {
    fileId = msg.document.file_id;
    name = msg.document.file_name;
    kind = "document";
  } else if (msg.video) { fileId = msg.video.file_id; kind = "video"; }
  else if (msg.voice) { fileId = msg.voice.file_id; kind = "voice"; }
  else if (msg.audio) { fileId = msg.audio.file_id; kind = "audio"; }

  let text = String(msg.text ?? msg.caption ?? "").trim();
  if (fileId) {
    media.push({ source: "telegram", fileId, kind, name, caption: text.slice(0, 200) || undefined });
    if (!text) {
      text = kind === "image" ? "sent a photo" : kind === "voice" ? "sent a voice message" : `sent a ${kind}`;
    }
  }
  if (!text) return;

  const editedPrefix = isEdit
    ? `[event: edit] ${senderName} edited their earlier message to:\n"${text}"\n` +
      "Treat this as the corrected request and answer it now.\n\n"
    : "";

  const replyTo = msg.reply_to_message?.text
    ? String(msg.reply_to_message.text).trim().slice(0, 200)
    : undefined;

  ctx.enqueueMessage(`telegram:${chatId}`, {
    channel: "telegram", chatId, senderId: String(msg.from?.id ?? chatId),
    senderName, role, text: editedPrefix + text, media, quote: replyTo,
  }, `telegram:${u.update_id}`);
}
