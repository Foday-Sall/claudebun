/**
 * http.ts — Bun.serve layer: /health, the localhost Bash-confirmation
 * protocol (/internal/confirm), and both channel webhooks. Constant-time
 * secret compares; bodies are size-capped.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { cfg, VERSION } from "./config";
import { internalSecret } from "./claude";
import { getLevel } from "./security";
import { autoApproved, createConfirm, getConfirm } from "./confirm";
import type { Pipeline } from "./pipeline";
import type { TgUpdate } from "./channels/telegram";

const MAX_BODY = 1_000_000;

// Constant-time compare so webhook secrets can't be guessed by timing.
function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// Webhooks must never buffer the world.
async function readJsonCapped(req: Request): Promise<any> {
  if (Number(req.headers.get("content-length") ?? "0") > MAX_BODY) return null;
  const text = await req.text();
  if (text.length > MAX_BODY) return null;
  try { return JSON.parse(text); } catch { return null; }
}

async function readTextCapped(req: Request): Promise<string | null> {
  if (Number(req.headers.get("content-length") ?? "0") > MAX_BODY) return null;
  const text = await req.text();
  return text.length <= MAX_BODY ? text : null;
}

export interface HttpDeps {
  pipeline: Pipeline;
  onWhatsAppEvent: (data: any) => string;
  onTelegramUpdate: (u: TgUpdate) => Promise<void>;
}

export function startHttp(h: HttpDeps): Bun.Server {
  const { pipeline } = h;
  return Bun.serve({
    port: cfg().port,
    hostname: cfg().host,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      try {
        if (req.method === "GET" && url.pathname === "/health") {
          const internal = safeEq(req.headers.get("x-internal-secret") ?? "", internalSecret());
          return internal
            ? Response.json({ ok: true, version: VERSION, security: getLevel() })
            : Response.json({ ok: true });
        }
        // PreToolUse hook protocol: POST a command → we message the chat →
        // the owner's "yes" resolves the pending id → the hook polls it.
        if (url.pathname === "/internal/confirm" && (req.method === "POST" || req.method === "GET")) {
          const secret = req.headers.get("x-internal-secret") ?? "";
          if (!safeEq(secret, internalSecret())) return new Response("forbidden", { status: 401 });
          if (req.method === "POST") {
            const body = await readJsonCapped(req);
            const chatKey = String(body?.chatKey ?? "");
            const command = String(body?.command ?? "").slice(0, 500);
            if (!chatKey.includes(":") || !command) return new Response("bad request", { status: 400 });
            // Gate disabled → hook defers to Claude Code's normal permission rules
            if (!cfg().bashConfirm) return Response.json({ decision: "allow" });
            // "yes all" only covers the same safe Bash command family. File
            // edits and MCP calls always require an individual confirmation.
            const description = String(body?.description ?? "");
            if (!description.startsWith("file change") && !description.startsWith("GitHub MCP") && autoApproved(chatKey, command)) {
              return Response.json({ decision: "allow" });
            }
            const p = createConfirm(chatKey, command,
              typeof body?.description === "string" ? body.description.slice(0, 200) : undefined);
            // Delivery failure is fine — the request times out and denies.
            void pipeline.sendByKey(chatKey, pipeline.confirmMessage(p)).catch(() => {});
            return Response.json({ id: p.id });
          }
          const p = getConfirm(url.searchParams.get("id") ?? "");
          if (!p) return new Response("not found", { status: 404 });
          return Response.json({
            decision: p.state === "allowed" ? "allow" : p.state === "pending" ? "pending" : "deny",
          });
        }
        if (req.method === "POST" && url.pathname === "/webhook/whatsapp") {
          const body = await readTextCapped(req);
          if (body === null) return new Response("bad json", { status: 400 });
          const token = req.headers.get("x-webhook-token") ?? "";
          const signature = req.headers.get("x-hub-signature-256") ?? "";
          const expected = `sha256=${createHmac("sha256", cfg().webhookToken).update(body).digest("hex")}`;
          if (!cfg().webhookToken || (!safeEq(token, cfg().webhookToken) && !safeEq(signature, expected))) {
            return new Response("forbidden", { status: 401 });
          }
          let data: any;
          try { data = JSON.parse(body); } catch { data = null; }
          if (!data) return new Response("bad json", { status: 400 });
          const status = h.onWhatsAppEvent(data);
          return new Response(status, { status: 200 });
        }
        if (req.method === "POST" && url.pathname === "/webhook/telegram") {
          const secret = req.headers.get("x-telegram-bot-api-secret-token") ?? "";
          if (cfg().telegramMode !== "webhook" || !cfg().telegramSecret || !safeEq(secret, cfg().telegramSecret)) {
            return new Response("forbidden", { status: 401 });
          }
          const update = await readJsonCapped(req);
          if (!update) return new Response("bad json", { status: 400 });
          pipeline.track(h.onTelegramUpdate(update).catch(() => {})); // ack fast; Telegram retries on timeout
          return new Response("ok", { status: 200 });
        }
        return new Response("not found", { status: 404 });
      } catch (err) {
        console.error("[http]", err);
        return new Response("error", { status: 500 });
      }
    },
  });
}
