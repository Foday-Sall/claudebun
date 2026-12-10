// Telegram message & file sending (chunking, error recovery)

import { callTelegramApi } from "./api";
import { markdownToTelegramHtml, normalizeTelegramText } from "./converter";

const MAX_MESSAGE_LEN = 4096;

export async function sendMessage(
  token: string,
  chatId: number,
  text: string,
  threadId?: number
): Promise<void> {
  const normalized = normalizeTelegramText(text).replace(/\[react:[^\]\r\n]+\]/gi, "");
  const html = markdownToTelegramHtml(normalized);

  for (let i = 0; i < html.length; i += MAX_MESSAGE_LEN) {
    const chunk = html.slice(i, i + MAX_MESSAGE_LEN);

    try {
      await callTelegramApi(token, "sendMessage", {
        chat_id: chatId,
        text: chunk,
        parse_mode: "HTML",
        ...(threadId && { message_thread_id: threadId }),
      });
    } catch {
      await callTelegramApi(token, "sendMessage", {
        chat_id: chatId,
        text: normalized.slice(i, i + MAX_MESSAGE_LEN),
        ...(threadId && { message_thread_id: threadId }),
      });
    }
  }
}

export async function sendFile(
  token: string,
  chatId: number,
  filePath: string,
  threadId?: number
): Promise<void> {
  const file = Bun.file(filePath);

  if (!(await file.exists())) {
    throw new Error(`File not found: ${filePath}`);
  }

  const fileName = filePath.split("/").pop() ?? "file";
  const formData = new FormData();

  formData.append("chat_id", String(chatId));
  formData.append("document", file, fileName);
  if (threadId) formData.append("message_thread_id", String(threadId));

  const res = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, {
    method: "POST",
    body: formData,
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`sendDocument failed: ${res.status} ${body}`);
  }
}

export async function sendVoice(
  token: string,
  chatId: number,
  filePath: string,
  threadId?: number
): Promise<void> {
  const file = Bun.file(filePath);

  if (!(await file.exists())) {
    throw new Error(`File not found: ${filePath}`);
  }

  const formData = new FormData();
  formData.append("chat_id", String(chatId));
  formData.append("voice", file, "voice.ogg");
  if (threadId) formData.append("message_thread_id", String(threadId));

  const res = await fetch(`https://api.telegram.org/bot${token}/sendVoice`, {
    method: "POST",
    body: formData,
  });

  if (!res.ok) {
    throw new Error(`sendVoice failed: ${res.status}`);
  }
}

export async function sendPhoto(
  token: string,
  chatId: number,
  filePath: string,
  caption?: string,
  threadId?: number
): Promise<void> {
  const file = Bun.file(filePath);

  if (!(await file.exists())) {
    throw new Error(`File not found: ${filePath}`);
  }

  const formData = new FormData();
  formData.append("chat_id", String(chatId));
  formData.append("photo", file, "photo.jpg");
  if (caption) formData.append("caption", caption);
  if (threadId) formData.append("message_thread_id", String(threadId));

  const res = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
    method: "POST",
    body: formData,
  });

  if (!res.ok) {
    throw new Error(`sendPhoto failed: ${res.status}`);
  }
}
