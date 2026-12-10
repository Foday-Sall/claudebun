// Telegram message rendering and outbound media helpers.
import { existsSync } from "node:fs";
import { callTelegramApi } from "./api";
import { markdownToTelegramHtml, normalizeTelegramText } from "./converter";

const API_BASE = "https://api.telegram.org/bot";
const MAX_MESSAGE_LEN = 4096;
const BUTTON_TTL_MS = 24 * 60 * 60 * 1000;
const BUTTON_MAX_ENTRIES = 5000;

type ButtonEntry = { label: string; createdAt: number };
const buttonLabels = new Map<string, ButtonEntry>();
let buttonCounter = 0;

export interface TelegramSendOptions {
  threadId?: number;
  replyMarkup?: Record<string, unknown>;
}

export interface TelegramRenderedOptions extends TelegramSendOptions {
  onReaction?: (emoji: string) => Promise<void>;
}

function pruneButtons(now = Date.now()): void {
  for (const [id, entry] of buttonLabels) {
    if (now - entry.createdAt > BUTTON_TTL_MS) buttonLabels.delete(id);
  }
  while (buttonLabels.size > BUTTON_MAX_ENTRIES) {
    const first = buttonLabels.keys().next().value;
    if (!first) break;
    buttonLabels.delete(first);
  }
}

function makeButtonId(label: string): string {
  const id = `btn:${buttonCounter++}`;
  buttonLabels.set(id, { label, createdAt: Date.now() });
  if (buttonCounter % 100 === 0) pruneButtons();
  return id;
}

export function resolveButtonId(id: string): string | undefined {
  const entry = buttonLabels.get(id);
  if (!entry) return undefined;
  if (Date.now() - entry.createdAt > BUTTON_TTL_MS) {
    buttonLabels.delete(id);
    return undefined;
  }
  return entry.label;
}

export function extractReactionDirective(text: string): { cleanedText: string; emoji?: string } {
  let emoji: string | undefined;
  const cleanedText = text
    .replace(/\[react:([^\]\r\n]+)\]/gi, (_match, raw) => {
      const value = String(raw).trim();
      if (!emoji && value) emoji = value;
      return "";
    })
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { cleanedText, emoji };
}

export function extractFileDirectives(text: string): { cleanedText: string; paths: string[] } {
  const paths: string[] = [];
  const cleanedText = text
    .replace(/\[send-file:([^\]\r\n]+)\]/gi, (_match, raw) => {
      const path = String(raw).trim();
      if (path) paths.push(path);
      return "";
    })
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { cleanedText, paths };
}

export function extractVoiceDirectives(text: string): { cleanedText: string; paths: string[] } {
  const paths: string[] = [];
  const cleanedText = text
    .replace(/\[voice:(\/[^\]\r\n]+)\]/gi, (_match, raw) => {
      const path = String(raw).trim();
      if (path && existsSync(path)) paths.push(path);
      return "";
    })
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { cleanedText, paths };
}

export function extractButtonsDirective(text: string): { cleanedText: string; rows: string[][] | null } {
  let rows: string[][] | null = null;
  const cleanedText = text
    .replace(/\[buttons:([^\]]+)\]/gi, (_match, raw) => {
      const parsed = String(raw).trim().split(/\r?\n/)
        .map((row) => row.split("|").map((label) => label.trim()).filter(Boolean))
        .filter((row) => row.length > 0);
      if (parsed.length) rows = parsed;
      return "";
    })
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { cleanedText, rows };
}

function baseBody(chatId: string | number, options: TelegramSendOptions): Record<string, unknown> {
  return {
    chat_id: chatId,
    ...(options.threadId ? { message_thread_id: options.threadId } : {}),
    ...(options.replyMarkup ? { reply_markup: options.replyMarkup } : {}),
  };
}

async function sendTextChunk(
  token: string,
  chatId: string | number,
  html: string,
  plain: string,
  options: TelegramSendOptions,
): Promise<number | undefined> {
  try {
    const result = await callTelegramApi<{ ok: boolean; result?: { message_id?: number } }>(token, "sendMessage", {
      ...baseBody(chatId, options), text: html, parse_mode: "HTML",
    });
    return result.result?.message_id;
  } catch {
    const result = await callTelegramApi<{ ok: boolean; result?: { message_id?: number } }>(token, "sendMessage", {
      ...baseBody(chatId, options), text: plain,
    });
    return result.result?.message_id;
  }
}

export async function sendMessage(
  token: string,
  chatId: string | number,
  text: string,
  options: TelegramSendOptions = {},
): Promise<void> {
  const normalized = normalizeTelegramText(text).replace(/\[react:[^\]\r\n]+\]/gi, "");
  const html = markdownToTelegramHtml(normalized);
  for (let i = 0; i < html.length; i += MAX_MESSAGE_LEN) {
    await sendTextChunk(token, chatId, html.slice(i, i + MAX_MESSAGE_LEN), normalized.slice(i, i + MAX_MESSAGE_LEN), options);
  }
}

export async function sendRenderedMessage(
  token: string,
  chatId: string | number,
  text: string,
  options: TelegramRenderedOptions = {},
): Promise<void> {
  const reaction = extractReactionDirective(text);
  if (reaction.emoji) await options.onReaction?.(reaction.emoji);
  const voice = extractVoiceDirectives(reaction.cleanedText);
  const files = extractFileDirectives(voice.cleanedText);
  const buttons = extractButtonsDirective(files.cleanedText);
  const body = buttons.rows ? buttons.cleanedText || "\u200B" : buttons.cleanedText;
  const isAttachmentOnly = !body && (voice.paths.length > 0 || files.paths.length > 0 || buttons.rows);

  if (buttons.rows) {
    const inline_keyboard = buttons.rows.map((row) => row.map((label) => ({
      text: label,
      callback_data: makeButtonId(label),
    })));
    const html = markdownToTelegramHtml(normalizeTelegramText(body));
    for (let i = 0; i < html.length; i += MAX_MESSAGE_LEN) {
      const last = i + MAX_MESSAGE_LEN >= html.length;
      await sendTextChunk(token, chatId, html.slice(i, i + MAX_MESSAGE_LEN), body.slice(i, i + MAX_MESSAGE_LEN), {
        ...options,
        replyMarkup: last ? { inline_keyboard } : undefined,
      });
    }
  } else if (body) {
    await sendMessage(token, chatId, body, options);
  } else if (!isAttachmentOnly) {
    await sendMessage(token, chatId, "(empty response)", options);
  }

  for (const path of voice.paths) await sendVoice(token, chatId, path, options.threadId);
  for (const path of files.paths) await sendFile(token, chatId, path, options.threadId);
}

export async function sendFile(token: string, chatId: string | number, filePath: string, threadId?: number): Promise<void> {
  const file = Bun.file(filePath);
  if (!(await file.exists())) throw new Error(`File not found: ${filePath}`);
  const formData = new FormData();
  formData.append("chat_id", String(chatId));
  formData.append("document", file, filePath.split("/").pop() ?? "file");
  if (threadId) formData.append("message_thread_id", String(threadId));
  const res = await fetch(`${API_BASE}${token}/sendDocument`, { method: "POST", body: formData });
  if (!res.ok) throw new Error(`sendDocument failed: ${res.status} ${await res.text()}`);
}

export async function sendVoice(token: string, chatId: string | number, filePath: string, threadId?: number): Promise<void> {
  const file = Bun.file(filePath);
  if (!(await file.exists())) throw new Error(`File not found: ${filePath}`);
  const formData = new FormData();
  formData.append("chat_id", String(chatId));
  formData.append("voice", file, filePath.split("/").pop() ?? "voice.ogg");
  if (threadId) formData.append("message_thread_id", String(threadId));
  const res = await fetch(`${API_BASE}${token}/sendVoice`, { method: "POST", body: formData });
  if (!res.ok) throw new Error(`sendVoice failed: ${res.status} ${await res.text()}`);
}

export async function sendPhoto(token: string, chatId: string | number, filePath: string, caption?: string, threadId?: number): Promise<void> {
  const file = Bun.file(filePath);
  if (!(await file.exists())) throw new Error(`File not found: ${filePath}`);
  const formData = new FormData();
  formData.append("chat_id", String(chatId));
  formData.append("photo", file, filePath.split("/").pop() ?? "photo.jpg");
  if (caption) formData.append("caption", caption);
  if (threadId) formData.append("message_thread_id", String(threadId));
  const res = await fetch(`${API_BASE}${token}/sendPhoto`, { method: "POST", body: formData });
  if (!res.ok) throw new Error(`sendPhoto failed: ${res.status} ${await res.text()}`);
}

export async function editMessageText(token: string, chatId: string | number, messageId: number, text: string): Promise<void> {
  await callTelegramApi(token, "editMessageText", { chat_id: chatId, message_id: messageId, text, parse_mode: "HTML" });
}

export async function deleteMessage(token: string, chatId: string | number, messageId: number): Promise<void> {
  await callTelegramApi(token, "deleteMessage", { chat_id: chatId, message_id: messageId });
}
