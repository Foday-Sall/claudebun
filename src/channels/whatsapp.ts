/**
 * channels/whatsapp.ts — GOWA (go-whatsapp-web-multidevice) integration.
 * Outbound via REST /send/message; media downloaded to uploads/; read
 * receipts (blue ticks) via /message/:id/read; typing via /send/chat-presence.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { cfg } from "../config";
import { chunkText, mdToWhatsApp } from "../format";

function authHeader(): string {
  const c = cfg();
  return "Basic " + Buffer.from(`${c.gowaUser}:${c.gowaPass}`).toString("base64");
}

export async function gowa(path: string, body?: unknown, timeoutMs = 15000): Promise<Response> {
  const c = cfg();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(c.gowaUrl + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: authHeader(),
        "X-Device-Id": c.gowaDevice,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(t);
  }
}

/** Send markdown text to a WhatsApp chat (JID), chunked to phone limits. */
export async function sendWhatsApp(phone: string, text: string, replyTo?: string): Promise<void> {
  for (const chunk of chunkText(mdToWhatsApp(text))) {
    const r = await gowa("/send/message", {
      phone,
      message: chunk,
      ...(replyTo ? { reply_message_id: replyTo } : {}),
    });
    if (!r.ok) throw new Error(`gowa /send/message ${r.status}: ${(await r.text()).slice(0, 200)}`);
  }
}

/** Blue ticks: mark an inbound message as read. */
export async function markWhatsAppRead(messageId: string, phone: string): Promise<void> {
  const r = await gowa(`/message/${encodeURIComponent(messageId)}/read`, { phone });
  if (!r.ok) throw new Error(`gowa read ${r.status}`);
}

/** Show/hide the "typing…" presence once (fire-and-forget, short timeout). */
export async function waTyping(phone: string, on: boolean): Promise<void> {
  await gowa("/send/chat-presence", { phone, action: on ? "start" : "stop" }, 4000).catch(() => {});
}

/**
 * Typing presence loop, mirroring telegramTyping: WhatsApp's indicator fades
 * after ~10s, so keep re-arming it while Claude works. Never awaited by the
 * pipeline and every call swallows its own errors — a stalled GOWA must not
 * delay a single message.
 */
export function waTypingLoop(phone: string): { stop: () => void } {
  let stopped = false;
  const ping = () => gowa("/send/chat-presence", { phone, action: "start" }, 4000).catch(() => {});
  void ping();
  const iv = setInterval(ping, 8000);
  const kill = setTimeout(() => stop(), 25 * 60000);
  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(iv);
    clearTimeout(kill);
    void gowa("/send/chat-presence", { phone, action: "stop" }, 3000).catch(() => {});
  }
  return { stop };
}

export async function gowaConnected(): Promise<boolean> {
  try {
    const c = cfg();
    const r = await gowa(`/devices/${c.gowaDevice}/status`, undefined, 4000);
    if (!r.ok) return false;
    const j: any = await r.json();
    return Boolean(j?.results?.is_connected && j?.results?.is_logged_in);
  } catch {
    return false;
  }
}

function safeName(s: string | undefined): string {
  return (s ?? "file").replace(/[^a-zA-Z0-9._-]/g, "_").slice(-100) || "file";
}

/**
 * Download inbound media into uploads/YYYY-MM-DD/. GOWA cleans files after
 * serving, so always trigger a fresh download via /message/:id/download
 * rather than trusting the payload's stale path.
 */
export async function saveWhatsAppMedia(
  messageId: string,
  phone: string,
  pathOrUrl: string | undefined,
  kind: string,
): Promise<string | undefined> {
  try {
    let url: string | undefined;
    if (messageId) {
      const r = await gowa(
        `/message/${encodeURIComponent(messageId)}/download?phone=${encodeURIComponent(phone)}`,
      );
      if (r.ok) {
        const j: any = await r.json().catch(() => null);
        url = j?.results?.file_url
          ?? (typeof j?.results?.file_path === "string"
            ? cfg().gowaUrl + "/" + j.results.file_path.replace(/^\/+/, "")
            : undefined);
      }
    }
    if (!url && pathOrUrl && /^https?:\/\//.test(pathOrUrl)) url = pathOrUrl;
    if (!url && pathOrUrl) url = cfg().gowaUrl + "/" + pathOrUrl.replace(/^\/+/, "");
    if (!url) return undefined;
    const res = await fetch(url, { headers: { Authorization: authHeader() } });
    if (!res.ok) return undefined;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length) return undefined;
    const base = safeName(decodeURIComponent(url.split("?")[0]!.split("/").pop()));
    const ext = kind === "document" || base.includes(".") ? "" : `.${kind === "image" ? "jpg" : kind}`;
    const day = new Date().toISOString().slice(0, 10);
    const dir = `${cfg().uploadsDir}/${day}`;
    mkdirSync(dir, { recursive: true });
    const local = `${dir}/${Date.now()}-${base}${ext}`;
    writeFileSync(local, buf);
    return local;
  } catch {
    return undefined;
  }
}
