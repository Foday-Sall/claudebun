/**
 * End-to-end: the real daemon, a fake `claude` CLI, a fake Telegram Bot API
 * and a fake GOWA. Proves a Telegram and a WhatsApp message each get a reply,
 * and that "use opus" switches the model. No accounts, tokens or OAuth.
 *   bun tests/e2e/run.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const TG_ADMIN = 7000000001, WA_ADMIN = "1000000001", HOOK = "e2e-hook-token", PORT = 4877;
const tgSent: string[] = [], waSent: string[] = [];
const updates: any[] = [];
let nextUpdate = 1;
const tgSay = (text: string) => updates.push({
  update_id: nextUpdate++,
  message: { message_id: nextUpdate, date: Math.floor(Date.now() / 1000), text,
    chat: { id: TG_ADMIN, type: "private" }, from: { id: TG_ADMIN, is_bot: false, first_name: "Owner" } },
});

const telegram = Bun.serve({ port: 0, async fetch(req) {
  const method = new URL(req.url).pathname.split("/").pop()!;
  const body: any = await req.json().catch(() => ({}));
  if (method === "getUpdates") {
    const ready = updates.filter((u) => u.update_id >= (body.offset ?? 0));
    if (!ready.length) await Bun.sleep(300);
    return Response.json({ ok: true, result: ready });
  }
  if (method === "sendMessage") tgSent.push(String(body.text));
  if (method === "getMe") return Response.json({ ok: true, result: { id: 1, is_bot: true, username: "e2e_bot" } });
  return Response.json({ ok: true, result: { message_id: 99, chat: { id: TG_ADMIN }, date: 0 } });
} });

const gowa = Bun.serve({ port: 0, async fetch(req) {
  const body: any = await req.json().catch(() => ({}));
  if (new URL(req.url).pathname === "/send/message") waSent.push(String(body.message));
  return Response.json({ code: "SUCCESS", results: { message_id: "e2e" } });
} });

const root = mkdtempSync(join(tmpdir(), "claudebun-e2e-"));
const brain = join(root, "brain");
mkdirSync(join(brain, "contacts"), { recursive: true });
mkdirSync(join(root, "home"), { recursive: true });
writeFileSync(join(brain, "ACCESS.json"), JSON.stringify({
  admins: { whatsapp: [WA_ADMIN], telegram: [String(TG_ADMIN)] },
  guests: { whatsapp: [], telegram: [] }, settings: { replyMode: "whitelist" },
}));
for (const f of ["USER.md", "MEMORY.md", "STYLE.md", "HEARTBEAT.md"]) writeFileSync(join(brain, f), "");

const logFile = join(root, "daemon.log");
const daemon = Bun.spawn(["bun", "run", "src/index.ts"], {
  cwd: resolve(import.meta.dir, "../.."),
  env: {
    PATH: process.env.PATH!, HOME: join(root, "home"), TZ: "UTC",
    DATA_DIR: join(root, "data"), BRAIN_DIR: brain, UPLOADS_DIR: join(root, "uploads"), SKILLS_DIR: join(root, "skills"),
    CLAUDE_BIN: resolve(import.meta.dir, "fake-claude.ts"), CLAUDE_TIMEOUT_MS: "15000",
    TELEGRAM_BOT_TOKEN: "123456:e2e", TELEGRAM_MODE: "poll", TELEGRAM_API_URL: telegram.url.origin,
    GOWA_URL: gowa.url.origin, GOWA_BASIC_AUTH_PASSWORD: "e2e", WEBHOOK_TOKEN: HOOK, PORT: String(PORT),
  },
  stdout: Bun.file(logFile), stderr: Bun.file(logFile),
});

async function waitFor(what: string, ok: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (ok()) return; await Bun.sleep(200); }
  throw new Error(`timed out waiting for ${what}`);
}

let failed = false;
const step = async (name: string, run: () => Promise<void>) => {
  try { await run(); console.log(`PASS ${name}`); } catch (e) { failed = true; console.log(`FAIL ${name}: ${(e as Error).message}`); }
};

let healthy = false;
(async () => { while (!healthy) { healthy = await fetch(`http://127.0.0.1:${PORT}/health`).then((r) => r.ok).catch(() => false); await Bun.sleep(200); } })();
await step("daemon starts", () => waitFor("/health", () => healthy, 20_000));

await step("telegram message gets a reply", async () => {
  tgSay("hi e2e-tg-1 are you there");
  await waitFor("telegram reply", () => tgSent.some((t) => t.includes("pong e2e-tg-1")));
});

await step("whatsapp message gets a reply", async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/webhook/whatsapp`, {
    method: "POST", headers: { "content-type": "application/json", "x-webhook-token": HOOK },
    body: JSON.stringify({ event: "message", payload: {
      id: "wa-1", from: `${WA_ADMIN}@s.whatsapp.net`, chat_id: `${WA_ADMIN}@s.whatsapp.net`,
      from_name: "Owner", body: "hello e2e-wa-1",
    } }),
  });
  if (!r.ok) throw new Error(`webhook ${r.status}`);
  await waitFor("whatsapp reply", () => waSent.some((t) => t.includes("pong e2e-wa-1")));
});

await step('"use opus" switches the model', async () => {
  tgSay("use opus");
  await waitFor("switch confirmation", () => tgSent.some((t) => /model set to opus/i.test(t)));
  tgSay("next e2e-tg-2 please");
  await waitFor("reply on opus", () => tgSent.some((t) => t.includes("pong e2e-tg-2 model=opus")));
});

daemon.kill();
telegram.stop(true);
gowa.stop(true);
if (failed) {
  console.log("--- daemon log (tail) ---\n" + readFileSync(logFile, "utf8").split("\n").slice(-40).join("\n"));
  console.log(`telegram sent: ${JSON.stringify(tgSent.slice(-5))}\nwhatsapp sent: ${JSON.stringify(waSent.slice(-5))}`);
  process.exit(1);
}
process.exit(0);
