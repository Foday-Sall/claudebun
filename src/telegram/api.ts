// Telegram Bot API wrapper (raw fetch, error-safe, zero deps)

// Overridable for a self-hosted Bot API server, or a fake one in tests.
const apiRoot = () => (process.env.TELEGRAM_API_URL ?? "https://api.telegram.org").replace(/\/+$/, "");

export async function callTelegramApi<T>(
  token: string,
  method: string,
  body?: Record<string, unknown>
): Promise<T> {
  const telegramTimeout = (body?.timeout as number | undefined) ?? 0;
  const httpTimeout = Math.max(30_000, (telegramTimeout + 15) * 1000);

  const res = await fetch(`${apiRoot()}/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(httpTimeout),
  });

  if (!res.ok) {
    throw new Error(`Telegram ${method}: ${res.status} ${res.statusText}`);
  }

  return (await res.json()) as T;
}

export async function getFile(
  token: string,
  fileId: string
): Promise<{ file_path: string; file_size: number }> {
  const result = await callTelegramApi<{
    ok: boolean;
    result: { file_path: string; file_size: number };
  }>(token, "getFile", { file_id: fileId });

  return result.result;
}

export function getFileUrl(token: string, filePath: string): string {
  return `${apiRoot()}/file/bot${token}/${filePath}`;
}

export async function downloadFile(token: string, fileId: string): Promise<Buffer> {
  const fileInfo = await getFile(token, fileId);
  const url = getFileUrl(token, fileInfo.file_path);
  const res = await fetch(url);

  if (!res.ok) {
    throw new Error(`Download failed: ${res.status}`);
  }

  return Buffer.from(await res.arrayBuffer());
}

export async function setTyping(token: string, chatId: number, threadId?: number): Promise<void> {
  await callTelegramApi(token, "sendChatAction", {
    chat_id: chatId,
    action: "typing",
    ...(threadId && { message_thread_id: threadId }),
  }).catch(() => {});
}

export async function editMessage(
  token: string,
  chatId: number,
  messageId: number,
  text: string,
  threadId?: number
): Promise<void> {
  await callTelegramApi(token, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: "HTML",
    ...(threadId && { message_thread_id: threadId }),
  }).catch(() => {});
}

export async function setReaction(
  token: string,
  chatId: number,
  messageId: number,
  emoji: string
): Promise<void> {
  await callTelegramApi(token, "setMessageReaction", {
    chat_id: chatId,
    message_id: messageId,
    reaction: [{ type: "emoji", emoji }],
  }).catch(() => {});
}

export async function answerCallbackQuery(token: string, callbackQueryId: string, text?: string): Promise<void> {
  await callTelegramApi(token, "answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    ...(text ? { text } : {}),
  }).then(() => undefined).catch(() => {});
}
