/**
 * pipeline.test.ts — end-to-end routing tests through the real HTTP layer and
 * message pipeline, with every slow thing faked (claude, sends, downloads).
 * Covers: admission gate, deferred media, durable queue + replay, offset
 * commit ordering, model routing, progress notes, compaction, session resets.
 */
import "./setup";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { startServer, type Inbound, type ServerHandle } from "../src/server";
import {
  finishQueueRow, getModel, pendingQueueRows, pendingTasks, recentMessages,
  recentUploads, setModel, getSession,
} from "../src/db";
import { buildStaticContext, contactProfile, fnv1a, saveAccess } from "../src/memory";

const WA_ADMIN = "1000000001@s.whatsapp.net";
const TG_ADMIN = "7000000001";

interface Ctx {
  server: ServerHandle;
  calls: any[];
  sentWA: [string, string][];
  sentTG: [string, string][];
  dlWA: any[];
  dlTG: any[];
  killed: string[];
}

const servers: ServerHandle[] = [];

function makeServer(opts: {
  runImpl?: (t: any) => Promise<any>;
  runOnceImpl?: (t: any) => Promise<any>;
  compactAfterTurns?: number;
  dlWADelayMs?: number;
} = {}): Ctx {
  const calls: any[] = [];
  const sentWA: [string, string][] = [];
  const sentTG: [string, string][] = [];
  const dlWA: any[] = [];
  const dlTG: any[] = [];
  const killed: string[] = [];
  const server = startServer({
    run: async (t: any) => {
      calls.push(t);
      return opts.runImpl ? opts.runImpl(t) : { text: "test reply", sessionId: "sess-1" };
    },
    runOnce: async (t: any) => {
      calls.push(t);
      return opts.runOnceImpl ? opts.runOnceImpl(t) : { text: "summary of the chat", sessionId: null };
    },
    sendWA: async (phone: string, text: string) => { sentWA.push([phone, text]); },
    sendTG: async (id: string, text: string) => { sentTG.push([id, text]); },
    downloadWA: async (m: any) => {
      if (opts.dlWADelayMs) await new Promise((r) => setTimeout(r, opts.dlWADelayMs));
      dlWA.push(m); // push only after the (simulated) slow download
      return "/uploads/fake.jpg";
    },
    downloadTG: async (m: any) => { dlTG.push(m); return "/uploads/fake.pdf"; },
    peekSession: () => null,
    noteBrainHash: () => {},
    killSession: (k: string) => { killed.push(k); },
    compactAfterTurns: opts.compactAfterTurns ?? 999,
  });
  servers.push(server);
  return { server, calls, sentWA, sentTG, dlWA, dlTG, killed };
}

async function postWa(server: ServerHandle, payload: unknown, token = "test-hook-token") {
  return fetch(`http://localhost:${server.port}/webhook/whatsapp`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-webhook-token": token },
    body: JSON.stringify(payload),
  });
}

function waMessage(over: Record<string, unknown> = {}) {
  return { event: "message", payload: { id: "wamid." + Math.random().toString(36).slice(2), from: WA_ADMIN, from_name: "Alex", body: "hello agent", ...over } };
}

function tgUpdate(updateId: number, over: Record<string, unknown> = {}) {
  return {
    update_id: updateId,
    message: { message_id: updateId, chat: { id: Number(TG_ADMIN), type: "private" }, from: { id: Number(TG_ADMIN), first_name: "Alex" }, text: "hello agent", ...over },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error("waitFor timeout");
    await sleep(25);
  }
}

beforeEach(() => {
  saveAccess({
    admins: { whatsapp: ["1000000001"], telegram: [TG_ADMIN] },
    guests: { whatsapp: [], telegram: [] },
    settings: { replyMode: "whitelist" },
  });
  for (const r of pendingQueueRows()) finishQueueRow(r.id);
});

afterEach(() => {
  while (servers.length) servers.pop()?.stop();
});

describe("webhook routing (injected pipeline)", () => {
  test("admin whatsapp message reaches claude and the reply is sent", async () => {
    const c = makeServer();
    const r = await postWa(c.server, waMessage());
    expect(r.status).toBe(200);
    await c.server.idle();
    expect(c.calls.length).toBe(1);
    expect(c.calls[0].role).toBe("admin");
    // Sender names are wrapped as untrusted data (prompt-injection defense)
    expect(c.calls[0].prompt).toContain("from <untrusted-sender-name-");
    expect(c.calls[0].prompt).toContain("Alex");
    expect(c.calls[0].prompt).toContain("| admin]");
    // …and so is the message body
    expect(c.calls[0].prompt).toContain("hello agent");
    expect(c.calls[0].prompt).toContain("<untrusted-user-message-");
    expect(c.sentWA.length).toBe(1);
    expect(c.sentWA[0]![1]).toBe("test reply");
  });

  test("stranger whatsapp message is dropped silently (whitelist mode)", async () => {
    const c = makeServer();
    const r = await postWa(c.server, waMessage({ from: "999111222@s.whatsapp.net" }));
    expect(r.status).toBe(200);
    await c.server.idle();
    expect(c.calls.length).toBe(0);
    expect(c.sentWA.length).toBe(0);
  });

  test("group jids never reach claude", async () => {
    const c = makeServer();
    await postWa(c.server, waMessage({ chat_id: "12345-67890@g.us" }));
    await c.server.idle();
    expect(c.calls.length).toBe(0);
  });

  test("webhook rejects a bad token", async () => {
    const c = makeServer();
    const r = await postWa(c.server, waMessage(), "wrong");
    expect(r.status).toBe(401);
  });

  test("whatsapp edit event reaches claude as corrected request", async () => {
    const c = makeServer();
    await postWa(c.server, {
      event: "message.edited",
      payload: { id: "wamid.edit1", from: WA_ADMIN, from_name: "Alex", body: "actually do it this way" },
    });
    await c.server.idle();
    expect(c.calls.length).toBe(1);
    expect(c.calls[0].prompt).toContain("corrected request");
    expect(c.calls[0].prompt).toContain("actually do it this way");
  });

  test("reaction event is logged only — no model call, no reply (token saver)", async () => {
    const c = makeServer();
    await postWa(c.server, {
      event: "message.reaction",
      payload: { id: "wamid.r1", from: WA_ADMIN, from_name: "Alex", reaction: "👍" },
    });
    await c.server.idle();
    expect(c.calls.length).toBe(0); // never reaches claude
    expect(c.sentWA.length).toBe(0);
    const log = recentMessages(`whatsapp:${WA_ADMIN}`);
    expect(log.at(-1)!.text).toBe("[reaction] 👍");
  });

  test("whatsapp media: download is deferred to the worker and ack is instant", async () => {
    const c = makeServer({ dlWADelayMs: 300 });
    const t0 = Date.now();
    const r = await postWa(c.server, waMessage({ body: "", image: { url: "http://gowa/f.jpg" }, media_info: { file_name: "f.jpg" } }));
    const ackMs = Date.now() - t0;
    expect(r.status).toBe(200);
    // The webhook must ack long before the 300ms download completes.
    expect(ackMs).toBeLessThan(250);
    expect(c.dlWA.length).toBe(0); // nothing downloaded at ack time
    await c.server.idle();
    expect(c.dlWA.length).toBe(1);
    expect(c.dlWA[0].phone).toBe(WA_ADMIN);
    expect(c.calls[0].prompt).toContain("/uploads/fake.jpg");
    expect(c.calls[0].prompt).toContain("sent a photo");
    expect(recentUploads(`whatsapp:${WA_ADMIN}`).length).toBe(1);
  });

  test("whatsapp media download failure is tolerated and reported", async () => {
    const c = makeServer();
    // override download to fail
    (c.server.deps as any).downloadWA = async () => undefined;
    await postWa(c.server, waMessage({ body: "", image: { url: "http://gowa/f.jpg" } }));
    await c.server.idle();
    expect(c.calls[0].prompt).toContain("download failed");
  });

  test("SCHEDULE marker becomes a timed trigger and is stripped from the reply", async () => {
    const c = makeServer({
      runImpl: async () => ({ text: "Will do.\nSCHEDULE: +5m :: check the deploy", sessionId: "s" }),
    });
    await postWa(c.server, waMessage({ body: "in 5 minutes check the deploy" }));
    await c.server.idle();
    const tasks = pendingTasks(`whatsapp:${WA_ADMIN}`);
    expect(tasks.length).toBe(1);
    expect(tasks[0]!.prompt).toBe("check the deploy");
    expect(c.sentWA[0]![1]).toContain("Will do.");
    expect(c.sentWA[0]![1]).not.toContain("SCHEDULE:");
  });

  test("unparseable SCHEDULE time produces a warning note", async () => {
    const c = makeServer({
      runImpl: async () => ({ text: "ok\nSCHEDULE: whenever :: do x", sessionId: "s" }),
    });
    await postWa(c.server, waMessage());
    await c.server.idle();
    expect(c.sentWA[0]![1]).toContain("couldn't parse");
  });

  test("messages were logged to sqlite along the way", async () => {
    const c = makeServer();
    await postWa(c.server, waMessage());
    await c.server.idle();
    const log = recentMessages(`whatsapp:${WA_ADMIN}`);
    expect(log.length).toBeGreaterThanOrEqual(2);
    expect(log[0]!.direction).toBe("in");
    expect(log.at(-1)!.direction).toBe("out");
  });
});

describe("telegram routing", () => {
  test("admin /help is answered in-channel without claude", async () => {
    const c = makeServer();
    await c.server.handleTelegramUpdate(tgUpdate(1001, { text: "/help" }));
    await c.server.idle();
    expect(c.calls.length).toBe(0);
    expect(c.sentTG.length).toBe(1);
    expect(c.sentTG[0]![1]).toContain("claude-chat");
  });

  test("telegram stranger is ignored in whitelist mode", async () => {
    const c = makeServer();
    await c.server.handleTelegramUpdate({
      update_id: 1002,
      message: { chat: { id: 700001, type: "private" }, from: { id: 700001 }, text: "hi" },
    });
    await c.server.idle();
    expect(c.calls.length).toBe(0);
  });

  test("telegram guest message → claude with guest role (all mode), no private context, no scheduling", async () => {
    saveAccess({
      admins: { whatsapp: ["1000000001"], telegram: [TG_ADMIN] },
      guests: { whatsapp: [], telegram: [] },
      settings: { replyMode: "all" },
    });
    const c = makeServer({
      runImpl: async () => ({ text: "sure\nSCHEDULE: +5m :: call mom", sessionId: "s" }),
    });
    await c.server.handleTelegramUpdate({
      update_id: 1003,
      message: { chat: { id: 700002, type: "private" }, from: { id: 700002, first_name: "Stranger" }, text: "who are you?" },
    });
    await c.server.idle();
    expect(c.calls.length).toBe(1);
    expect(c.calls[0].role).toBe("guest");
    expect(c.calls[0].prompt).toContain("guest");
    // guests never see the owner's private context
    expect(c.calls[0].staticContext).not.toContain("Test memory line");
    expect(c.calls[0].staticContext).not.toContain("Test owner");
    // and guests may not schedule triggers
    expect(pendingTasks("telegram:700002").length).toBe(0);
    expect(c.sentTG[0]![1]).not.toContain("SCHEDULE:");
  });

  test("strangers in all-mode are rate-limited to 8 per hour", async () => {
    saveAccess({
      admins: { whatsapp: ["1000000001"], telegram: [TG_ADMIN] },
      guests: { whatsapp: [], telegram: [] },
      settings: { replyMode: "all" },
    });
    const c = makeServer();
    for (let i = 0; i < 10; i++) {
      await c.server.handleTelegramUpdate({
        update_id: 1010 + i,
        message: { chat: { id: 700003, type: "private" }, from: { id: 700003 }, text: `msg ${i}` },
      });
    }
    await c.server.idle();
    expect(c.calls.length).toBe(8);
  });

  test("telegram edited_message is treated as a corrected request", async () => {
    const c = makeServer();
    await c.server.handleTelegramUpdate({
      update_id: 1030,
      edited_message: { chat: { id: Number(TG_ADMIN), type: "private" }, from: { id: Number(TG_ADMIN) }, text: "fixed version" },
    });
    await c.server.idle();
    expect(c.calls[0].prompt).toContain("corrected request");
  });

  test("telegram document is downloaded in the worker and passed to claude", async () => {
    const c = makeServer();
    await c.server.handleTelegramUpdate(tgUpdate(1031, {
      document: { file_id: "file-123", file_name: "report.pdf" }, text: "",
    }));
    await c.server.idle();
    expect(c.dlTG.length).toBe(1);
    expect(c.dlTG[0].fileId).toBe("file-123");
    expect(c.calls[0].prompt).toContain("/uploads/fake.pdf");
    expect(c.calls[0].prompt).toContain("report.pdf");
  });
});

describe("model routing and session resets", () => {
  test("/model pin reaches the runner (no longer a no-op)", async () => {
    setModel(`telegram:${TG_ADMIN}`, "opus");
    const c = makeServer();
    await c.server.handleTelegramUpdate(tgUpdate(1040, { text: "build me a small tool" }));
    await c.server.idle();
    expect(c.calls[0].model).toBe("opus");
  });

  test("clear chit-chat routes to the fast model, real work to the default", async () => {
    setModel(`telegram:${TG_ADMIN}`, "sonnet"); // reset any pin left by earlier tests
    const c = makeServer();
    await c.server.handleTelegramUpdate(tgUpdate(1041, { text: "thanks!" }));
    await c.server.handleTelegramUpdate(tgUpdate(1042, { text: "draft a migration plan for the api" }));
    await c.server.idle();
    expect(c.calls[0].model).toBe("haiku");
    expect(c.calls[0].effort).toBe("low");
    expect(c.calls[1].model).toBe("sonnet");
    expect(c.calls[1].effort).toBeUndefined();
  });

  test("/model and /new kill the warm session (action resetSession)", async () => {
    const c = makeServer();
    await c.server.handleTelegramUpdate(tgUpdate(1043, { text: "/model haiku" }));
    await c.server.handleTelegramUpdate(tgUpdate(1044, { text: "/new" }));
    await c.server.idle();
    expect(getModel(`telegram:${TG_ADMIN}`)).toBe("haiku");
    expect(c.killed).toContain(`telegram:${TG_ADMIN}`);
    expect(c.killed.length).toBe(2);
  });

  test("admin static context carries memory + facts; guest context does not", async () => {
    const c = makeServer();
    await c.server.handleTelegramUpdate(tgUpdate(1045, { text: "what do you remember" }));
    await c.server.idle();
    expect(c.calls[0].staticContext).toContain("Test memory line");
    expect(typeof c.calls[0].brainHash).toBe("string");
  });
});

describe("live progress", () => {
  test("slow turn sends an ack note then throttled tool notes, final reply last", async () => {
    const c = makeServer({
      runImpl: async (t: any) => {
        await sleep(80);
        t.onProgress?.("Bash: npm test");
        await sleep(80);
        return { text: "all green", sessionId: "s" };
      },
    });
    await c.server.handleTelegramUpdate(tgUpdate(1050, { text: "run the tests" }));
    await c.server.idle();
    const texts = c.sentTG.map(([, t]) => t);
    expect(texts.some((t) => t.includes("on it"))).toBe(true);
    expect(texts.some((t) => t.includes("Bash: npm test"))).toBe(true);
    expect(texts.at(-1)).toBe("all green");
  });

  test("fast turns send no notes at all", async () => {
    const c = makeServer({
      runImpl: async () => ({ text: "quick", sessionId: "s" }),
    });
    await c.server.handleTelegramUpdate(tgUpdate(1051, { text: "quick question" }));
    await c.server.idle();
    expect(c.sentTG.length).toBe(1);
    expect(c.sentTG[0]![1]).toBe("quick");
  });
});

describe("durable queue", () => {
  test("in-flight messages survive a restart and are replayed", async () => {
    // Server A: claude never finishes → its queue row stays committed.
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const a = makeServer({
      runImpl: async () => { await gate; return { text: "late", sessionId: "s" }; },
    });
    await postWa(a.server, waMessage({ body: "hello queue" }));
    await waitFor(() => pendingQueueRows().length === 1);
    a.server.stop(); // "crash" — http down, worker stuck
    expect(pendingQueueRows().length).toBe(1);

    // Server B (same db): boot replay processes the orphaned message.
    const b = makeServer();
    await b.server.idle();
    expect(b.calls.length).toBe(1);
    expect(b.calls[0].prompt).toContain("hello queue");
    expect(pendingQueueRows().length).toBe(0);
    expect(b.sentWA.length).toBe(1);

    release(); // let server A's dangling worker finish so nothing leaks
    await a.server.idle();
  });

  test("duplicate delivery of the same whatsapp message id is a no-op", async () => {
    const c = makeServer();
    const payload = waMessage({ body: "dupes" });
    await postWa(c.server, payload);
    await postWa(c.server, payload); // GOWA redelivery
    await c.server.idle();
    expect(c.calls.length).toBe(1);
    expect(c.sentWA.length).toBe(1);
  });

  test("telegram offset commits only AFTER the update is durably queued", async () => {
    const update = {
      update_id: 2001,
      message: { chat: { id: Number(TG_ADMIN), type: "private" }, from: { id: Number(TG_ADMIN) }, text: "offset check" },
    };
    const offsets: number[] = [];
    let queued = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });

    const realFetch = global.fetch;
    const realToken = process.env.TELEGRAM_BOT_TOKEN;
    process.env.TELEGRAM_BOT_TOKEN = "123:TEST";
    let phase = 0;
    global.fetch = (async () => {
      await sleep(10); // don't busy-spin between polls
      if (phase === 0) { phase = 1; return new Response(JSON.stringify({ ok: true, result: [update] })); }
      return new Response(JSON.stringify({ ok: true, result: [] }));
    }) as any;

    const { startTelegramPolling } = await import("../src/channels/telegram");
    const ctrl = new AbortController();
    const polling = startTelegramPolling(
      async () => { await gate; queued = true; }, // durable enqueue is "slow"
      () => 2000,
      (n) => offsets.push(n),
      ctrl.signal,
    );

    await waitFor(() => phase === 1);
    await sleep(150);
    expect(offsets).toEqual([]); // NOT committed while the enqueue is pending
    expect(queued).toBe(false);

    release();
    await waitFor(() => offsets.length === 1);
    expect(offsets[0]).toBe(2002); // committed right after the enqueue resolved

    ctrl.abort();
    await polling;
    global.fetch = realFetch;
    process.env.TELEGRAM_BOT_TOKEN = realToken;
  });

  test("telegram 409 conflict: backs off without deleteWebhook spam, then recovers", async () => {
    const realFetch = global.fetch;
    const realToken = process.env.TELEGRAM_BOT_TOKEN;
    process.env.TELEGRAM_BOT_TOKEN = "123:TEST";
    let polls = 0;
    let deleteWebhookCalls = 0;
    global.fetch = (async (url: string | URL) => {
      await sleep(10); // yield between polls — an immediate-resolve mock starves timers
      const u = String(url);
      if (u.includes("/deleteWebhook")) { deleteWebhookCalls++; return new Response(JSON.stringify({ ok: true, result: true })); }
      if (u.includes("/getUpdates")) {
        polls++;
        if (polls <= 2) {
          return new Response(JSON.stringify({
            ok: false,
            error_code: 409,
            description: "Conflict: terminated by other getUpdates request; make sure that only one bot instance is running",
          }), { status: 409 });
        }
        return new Response(JSON.stringify({ ok: true, result: [] }));
      }
      return new Response(JSON.stringify({ ok: true, result: {} }));
    }) as any;

    const { startTelegramPolling } = await import("../src/channels/telegram");
    const ctrl = new AbortController();
    const polling = startTelegramPolling(async () => {}, () => 0, () => {}, ctrl.signal, { conflictBackoffMs: 20 });

    await waitFor(() => polls >= 3); // two conflicts, then a clean long-poll again
    const deletesDuringConflict = deleteWebhookCalls;
    ctrl.abort();
    await polling;
    global.fetch = realFetch;
    process.env.TELEGRAM_BOT_TOKEN = realToken;

    expect(polls).toBeGreaterThanOrEqual(3);
    expect(deletesDuringConflict).toBe(0); // a getUpdates conflict is NOT a webhook problem
  });
});

describe("compaction", () => {
  test("sessions compact after the turn threshold, detached, with a fresh session", async () => {
    const c = makeServer({ compactAfterTurns: 1 });
    await c.server.handleTelegramUpdate(tgUpdate(1060, { text: "first message" }));
    await c.server.idle(); // idle tracks the detached compaction too
    // 1st call = the chat turn, 2nd = the compaction summary (fast model, read-only)
    expect(c.calls.length).toBe(2);
    expect(c.calls[1].prompt).toContain("Summarize this conversation");
    expect(c.calls[1].model).toBe("haiku");
    expect(c.calls[1].role).toBe("guest");
    const s = getSession(`telegram:${TG_ADMIN}`);
    expect(s?.summary).toContain("summary of the chat");
    expect(s?.session_id).toBeNull(); // fresh session next turn
    expect(c.killed).toContain(`telegram:${TG_ADMIN}`); // warm process dropped
  });
});

describe("brain delta push — only what changed reaches the warm session", () => {
  const contactFile = join(process.env.BRAIN_DIR!, "contacts", `${TG_ADMIN}.md`);
  beforeEach(() => writeFileSync(contactFile, "Be extra terse with this sender."));
  afterEach(() => { try { rmSync(contactFile, { force: true }); } catch { /* gone */ } });

  function currentBlocks() {
    const contact = contactProfile("telegram", String(TG_ADMIN));
    const contactBlock = contact
      ? `## How to treat this sender (owner's playbook, brain/contacts/${contact.file})\n${contact.content}`
      : "";
    return { contactBlock, brainBlock: buildStaticContext("admin") };
  }

  function deltaServer(live: () => any): { server: ServerHandle; prompts: string[] } {
    const prompts: string[] = [];
    const server = startServer({
      run: async (t: any) => { prompts.push(t.prompt); return { text: "ok", sessionId: "warm" }; },
      runOnce: async () => ({ text: "s", sessionId: null }),
      sendWA: async () => {}, sendTG: async () => {},
      downloadWA: async () => undefined, downloadTG: async () => undefined,
      peekSession: live, noteBrainHash: () => {}, killSession: () => {},
      compactAfterTurns: 999,
    });
    servers.push(server);
    return { server, prompts };
  }

  test("nothing changed → NO fresh-brain block (the old whole-context resend is gone)", async () => {
    const { contactBlock, brainBlock } = currentBlocks();
    const { server, prompts } = deltaServer(() => ({
      model: "sonnet", role: "admin", sessionId: "warm",
      brainHash: fnv1a(brainBlock), contactHash: fnv1a(contactBlock),
    }));
    await server.handleTelegramUpdate(tgUpdate(1080, { text: "regular message" }));
    await server.idle();
    expect(prompts[0]).not.toContain("Fresh brain state");
  });

  test("brain changed → push brain ONLY: no summary, no contact playbook resend", async () => {
    const { contactBlock, brainBlock } = currentBlocks();
    const { server, prompts } = deltaServer(() => ({
      model: "sonnet", role: "admin", sessionId: "warm",
      brainHash: "STALE", contactHash: fnv1a(contactBlock),
    }));
    await server.handleTelegramUpdate(tgUpdate(1081, { text: "another message" }));
    await server.idle();
    expect(prompts[0]).toContain("Fresh brain state (only what changed");
    expect(prompts[0]).toContain("## User preferences"); // the brain block rode along
    expect(prompts[0]).not.toContain("How to treat this sender"); // contact unchanged → not resent
    expect(prompts[0]).not.toContain("## Earlier in this conversation"); // summary never rides the delta
  });

  test("contact changed → push contact ONLY: brain not re-sent", async () => {
    const { contactBlock, brainBlock } = currentBlocks();
    const { server, prompts } = deltaServer(() => ({
      model: "sonnet", role: "admin", sessionId: "warm",
      brainHash: fnv1a(brainBlock), contactHash: "STALE",
    }));
    await server.handleTelegramUpdate(tgUpdate(1082, { text: "third message" }));
    await server.idle();
    expect(prompts[0]).toContain("Fresh brain state (only what changed");
    expect(prompts[0]).toContain("How to treat this sender"); // the playbook rode along
    expect(prompts[0]).not.toContain("## User preferences"); // brain unchanged → not resent
  });
});
