/**
 * whatsapp-intake.ts — GOWA webhook events. Fast by design: validate →
 * durable enqueue → "ok"; media downloads and Claude happen in the worker
 * (pipeline), so GOWA gets its ack in milliseconds.
 */
import { logMessage } from "./db";
import { admit, isStranger } from "./pipeline";
import type { Inbound, MediaSpec } from "./pipeline";
import { markWhatsAppRead } from "./channels/whatsapp";

export interface IntakeCtx {
  enqueueMessage: (chatKey: string, inb: Inbound, dedupe?: string) => void;
}

export function handleWhatsAppEvent(data: any, ctx: IntakeCtx): string {
  const event = data?.event;
  const p = data?.payload ?? {};

  if (event === "message.reaction") {
    if (p.is_from_me) return "ok";
    const from = p.from ?? p.chat_id;
    const gate = admit("whatsapp", String(from ?? ""));
    if (!gate.ok || String(p.chat_id ?? "").endsWith("@g.us")) return "ok";
    // Reactions are logged only — no model call, so a reaction costs nothing.
    const emoji = String(p.reaction ?? "");
    logMessage("whatsapp", String(from), String(p.from_name ?? from), gate.role, "in",
      emoji ? `[reaction] ${emoji}` : "[reaction removed]");
    return "ok";
  }

  if (event === "message.edited") {
    if (p.is_from_me) return "ok";
    const from = p.from ?? p.chat_id;
    const gate = admit("whatsapp", String(from ?? ""));
    if (!gate.ok || String(p.chat_id ?? "").endsWith("@g.us")) return "ok";
    const role = gate.role;
    const name = p.from_name ?? "The sender";
    ctx.enqueueMessage(`whatsapp:${from}`, {
      channel: "whatsapp", chatId: String(from), senderId: String(from),
      senderName: String(name), role,
      text: `[event: edit] ${name} edited their earlier message to:\n"${String(p.body ?? "").trim()}"\n` +
        "Treat this as the corrected request and answer it now.",
      media: [],
    }, `whatsapp:edit:${p.id ?? Date.now()}`);
    return "ok";
  }

  if (event !== "message") return "ok";
  if (p.is_from_me) return "ok";
  if (String(p.chat_id ?? "").endsWith("@g.us")) return "ok"; // DMs only

  const from = String(p.from ?? p.chat_id ?? "");
  const gate = admit("whatsapp", from);
  if (!gate.ok) return "ok"; // muted, not whitelisted, or over stranger quota
  const role = gate.role;
  const stranger = isStranger("whatsapp", from);

  const id = String(p.id ?? "");
  // Blue ticks: mark read as soon as we accept the message (fire-and-forget).
  if (id) void markWhatsAppRead(id, from).catch((err) => console.error("[whatsapp] blue-tick failed:", String(err).slice(0, 250)));

  // Media: only REMEMBER the download spec here — the worker downloads it.
  const media: MediaSpec[] = [];
  let bodyText = String(p.body ?? "").trim();
  const mediaInfo = p.media_info ?? {};
  for (const kind of ["image", "document", "video", "audio", "sticker", "video_note"]) {
    const m = p[kind];
    if (m === undefined || m === null) continue;
    const pathOrUrl = typeof m === "string" ? m : (m.path ?? m.url);
    const name = typeof m === "object" && typeof m.filename === "string"
      ? m.filename : mediaInfo.file_name;
    media.push({
      source: "whatsapp", messageId: id, phone: from,
      pathOrUrl: typeof pathOrUrl === "string" ? pathOrUrl : undefined,
      kind, name: name ? String(name) : undefined,
      caption: String((typeof m === "object" ? m?.caption : undefined) ?? bodyText).slice(0, 200) || undefined,
    });
    if (!bodyText) {
      const caption = typeof m === "object" ? m?.caption : undefined;
      bodyText = String(caption ?? "").trim() ||
        (kind === "image" || kind === "sticker" ? "sent a photo" : `sent a ${kind}`);
    }
    break;
  }
  if (!bodyText && !media.length) return "ok";

  const quote = String(p.quoted_body ?? "").trim() || undefined;
  ctx.enqueueMessage(`whatsapp:${from}`, {
    channel: "whatsapp", chatId: from, senderId: from,
    senderName: String(p.from_name ?? p.sender_display_name ?? from.split("@")[0]),
    role, text: bodyText, media, quote,
  }, id ? `whatsapp:msg:${id}` : undefined);
  if (stranger) {
    logMessage("system", "stranger", from, "guest", "in", `admitted in all-mode: ${bodyText.slice(0, 80)}`);
  }
  return "ok";
}
