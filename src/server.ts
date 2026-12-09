/**
 * server.ts — Bun.serve HTTP layer + message pipeline.
 * Routes: POST /webhook/whatsapp (GOWA), POST /webhook/telegram, GET /health.
 * Inbound events are validated, acknowledged instantly, DURABLY queued
 * (pending_msgs — restarts no longer drop messages), then processed through
 * a per-chat pipeline: slash command OR the chat's warm claude session →
 * formatted reply with live progress. SCHEDULE markers become timed
 * triggers; BACKGROUND markers and /bg start detached jobs; long sessions
 * compact themselves into summaries (off the queue's critical path).
 */
import { timingSafeEqual } from "node:crypto";
import { cfg, VERSION } from "./config";
import { handleCommand, sh, type CmdCtx } from "./commands";
import { isChitChat, runClaude, type ClaudeTurn } from "./claude";
import { busyMs, runTurn, stop as stopSession, type TurnEvents } from "./session";
import { listBgJobs, startBgJob, startBgJobDurable, type BgDeps } from "./jobs";
import {
  addPending, addTask, countPendingTasks, dueTasks, finishTask, getModel, getSession,
  loadPending, logMessage, markPendingDone, purgePending, recordUpload, recentMessages,
  recentUploads, setSession, setSummary,
} from "./db";
import {
  admitSender, classifySender, contactProfile, formatRecall, rateLimitStranger,
  recallFor, type Role,
} from "./memory";
import { extractSchedules, SCHEDULER_TICK_MS } from "./scheduler";
import { redactSecrets } from "./guard";
import {
  deleteTelegramMessage, editTelegramMessage, reactTelegram, sendTelegram,
  sendTelegramMessage, telegramTyping, downloadTelegramFile, type TgUpdate,
} from "./channels/telegram";
import { markWhatsAppRead, saveWhatsAppMedia, sendWhatsApp, waTyping } from "./channels/whatsapp";

const MAX_BODY = 1_000_000;
/** A follow-up written to a chat whose turn has run this long skips the queue
 *  and goes straight into the busy session (the CLI queues it mid-task) —
 *  a correction reaches the running turn instead of waiting behind it. */
const INJECT_AFTER_MS = 15_000;

/** Constant-time string compare so webhook secrets can't be guessed by timing. */
function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

async function readJsonCapped(req: Request): Promise<any> {
  if (Number(req.headers.get("content-length") ?? "0") > MAX_BODY) return null;
  const text = await req.text();
  if (text.length > MAX_BODY) return null;
  try { return JSON.parse(text); } catch { return null; }
}

export interface Deps {
  run: (t: ClaudeTurn) => Promise<{ text: string; sessionId: string | null; error?: string }>;
  /** Persistent-session turn (progress + busy-injection). Falls back to run. */
  turn: (chatKey: string, t: ClaudeTurn, ev: TurnEvents) => Promise<{ text: string; sessionId: string | null; error?: string }>;
  sendWA: (phone: string, text: string) => Promise<void>;
  sendTG: (chatId: string, text: string) => Promise<void>;
  startedAt: number;
  /** compaction threshold (turns); tests can shrink it */
  compactAfterTurns: number;
}

export interface Attachment {
  path?: string;
  kind: string;
  name?: string;
  failed?: boolean;
}

export interface Inbound {
  channel: "whatsapp" | "telegram";
  chatId: string;
  senderId: string;
  senderName: string;
  role: Role;
  text: string;
  attachments: Attachment[];
  quote?: string;
  /** Suppress a generated reply (event notifications). */
  noReply?: boolean;
  /** Scheduled task fire — injects its own system note. */
  scheduledPrompt?: string;
}

const NOREPLY = "NOREPLY";

export function startServer(deps: Partial<Deps> = {}) {
  const d: Deps = {
    run: deps.run ?? runClaude,
    turn: deps.turn ?? ((chatKey, t, ev) => runTurn(chatKey, t, ev, d.run ?? runClaude)),
    sendWA: deps.sendWA ?? sendWhatsApp,
    sendTG: deps.sendTG ?? sendTelegram,
    startedAt: deps.startedAt ?? Date.now(),
    compactAfterTurns: deps.compactAfterTurns ??
      (parseInt(process.env.COMPACT_AFTER_TURNS ?? "30", 10) || 30),
  };
  const bgDeps: BgDeps = {
    run: d.run,
    send: (channel, chatId, text) =>
      channel === "whatsapp" ? d.sendWA(chatId, text) : d.sendTG(chatId, text),
  };

  // ---- per-chat serial queue ------------------------------------------------
  // Durable: the pending row is marked done when the work settles, so a
  // restart replays exactly what was still queued (see boot replay below).
  const tails = new Map<string, Promise<unknown>>();
  const inflight = new Set<Promise<unknown>>();
  function track(p: Promise<unknown>): void {
    const t = p.finally(() => inflight.delete(t));
    t.catch(() => {}); // never let a floating rejection crash the process
    inflight.add(t);
  }
  function enqueue(chatKey: string, fn: () => Promise<void>, pendingId?: number): void {
    const prev = tails.get(chatKey) ?? Promise.resolve();
    const p = prev
      .catch(() => {})
      .then(fn)
      .catch((err) => console.error(`[queue ${chatKey}]`, err))
      .finally(() => { if (pendingId != null) markPendingDone(pendingId); });
    const t = p.finally(() => {
      inflight.delete(t);
      if (tails.get(chatKey) === p) tails.delete(chatKey);
    });
    inflight.add(t);
    tails.set(chatKey, p);
  }
  const idle = () => Promise.allSettled([...inflight]);

  /** Queue for serial handling — or, when the chat's session is mid-turn on
   *  something long, write the message straight into that session (the CLI
   *  queues it itself): a "wait, do X instead" reaches the running turn. */
  function admitToPipeline(chatKey: string, inb: Inbound, pendingId: number, isEdit: boolean): void {
    const busy = busyMs(chatKey);
    const inject = !isEdit && busy != null && busy > INJECT_AFTER_MS
      && !inb.scheduledPrompt && !inb.noReply && !inb.text.startsWith("/")
      && inb.text.length <= 500;
    if (inject) {
      track(deliver(inb).finally(() => markPendingDone(pendingId)));
    } else {
      enqueue(chatKey, () => deliver(inb), pendingId);
    }
  }

  // ---- shared pipeline -------------------------------------------------------
  const compacting = new Set<string>();

  /** Live progress for one turn: Telegram gets a status message that shows
   *  tool activity, streams the forming answer, and becomes the final reply;
   *  WhatsApp gets occasional one-line pings (it can't edit messages). */
  function makeProgress(inb: Inbound) {
    const c = cfg();
    const finishPlain = async (finalText: string, send: (t: string) => Promise<void>) => {
      await send(finalText);
    };
    if (!c.progressUpdates || inb.noReply) {
      return { step: () => {}, partial: () => {}, finish: finishPlain, close: () => {} };
    }
    const isTg = inb.channel === "telegram" && c.telegramStream;
    let lastLine = "";
    let statusId: number | null = null;
    let lastEdit = 0;
    let edits = 0;
    let waSent = 0;
    let waLastAt = 0;
    let done = false;
    const statusTimer: Timer | null = isTg
      ? setTimeout(async () => {
        try { statusId = await sendTelegramMessage(inb.chatId, "…"); } catch { statusId = null; }
      }, c.progressDelayMs)
      : null;
    async function editStatus(text: string): Promise<boolean> {
      if (!isTg || statusId == null || done) return false;
      const now = Date.now();
      if (now - lastEdit < 2500 || edits >= 40) return false;
      lastEdit = now; edits++;
      return editTelegramMessage(inb.chatId, statusId, text);
    }
    return {
      step(line: string) {
        if (done || !line) return;
        lastLine = line;
        if (isTg) void editStatus("… " + line);
        else {
          const now = Date.now();
          if (waSent < 2 && (now - waLastAt > c.progressEveryMs || !waLastAt)) {
            waLastAt = now; waSent++;
            void d.sendWA(inb.chatId, "…" + line).catch(() => {});
          }
        }
      },
      partial(text: string) {
        if (done || !isTg) return;
        const tail = text.length > 320 ? "…" + text.slice(-320) : text;
        void editStatus((lastLine ? lastLine + "\n" : "") + tail);
      },
      async finish(finalText: string, send: (t: string) => Promise<void>) {
        done = true;
        if (statusTimer) clearTimeout(statusTimer);
        if (!isTg || statusId == null) { await send(finalText); return; }
        // Short answers stream into the status message itself — it IS the reply.
        if (finalText.length <= 3500 && await editTelegramMessage(inb.chatId, statusId, finalText)) return;
        await send(finalText);
        void deleteTelegramMessage(inb.chatId, statusId);
      },
      close() {
        done = true;
        if (statusTimer) clearTimeout(statusTimer);
      },
    };
  }

  async function deliver(inb: Inbound): Promise<void> {
    const chatKey = `${inb.channel}:${inb.chatId}`;
    const ctx: CmdCtx = {
      channel: inb.channel, chatKey, senderName: inb.senderName,
      role: inb.role, startedAt: d.startedAt,
    };

    // Slash commands are answered in-channel without touching Claude.
    if (!inb.noReply && !inb.scheduledPrompt && inb.text.startsWith("/")) {
      // /bg and /jobs need server scope (background jobs) — intercept here.
      if (inb.role === "admin" && /^\/bg(\s|$)/.test(inb.text)) {
        const task = inb.text.slice(3).trim();
        logMessage(inb.channel, inb.chatId, inb.senderName, inb.role, "in", inb.text);
        if (!task) {
          await send(inb, "Usage: /bg <task> — run it in the background; our chat stays free.");
          return;
        }
        const { started } = startBgJobDurable(bgDeps, chatKey, {
          channel: inb.channel, chatId: inb.chatId, role: inb.role, prompt: task,
        });
        const reply = started
          ? `🛠 Running in the background: ${task.slice(0, 80)}${task.length > 80 ? "…" : ""}\nI'll message you when it's done — keep chatting in the meantime.`
          : "Two background jobs are already running here — wait for one to finish.";
        await send(inb, reply);
        logMessage(inb.channel, inb.chatId, "agent", inb.role, "out", reply);
        return;
      }
      if (inb.role === "admin" && inb.text.trim() === "/jobs") {
        logMessage(inb.channel, inb.chatId, inb.senderName, inb.role, "in", inb.text);
        const jobs = listBgJobs(chatKey);
        const reply = jobs.length
          ? ["Running in the background:", ...jobs.map((j, i) =>
            `${i + 1}. ${j.prompt.slice(0, 70)} — ${Math.round((Date.now() - j.startedAt) / 1000)}s`)].join("\n")
          : "Nothing running in the background. Start one: /bg <task>";
        await send(inb, reply);
        logMessage(inb.channel, inb.chatId, "agent", inb.role, "out", reply);
        return;
      }
      const cmd = await handleCommand(inb.text, ctx);
      if (cmd.handled) {
        logMessage(inb.channel, inb.chatId, inb.senderName, inb.role, "in", inb.text);
        if (cmd.reply === "__COMPACT__") {
          await send(inb, "Compacting this conversation…");
          await compactSession(chatKey, inb.role);
          await send(inb, "Done — history summarized, next reply will be fast and fresh.");
          return;
        }
        await send(inb, redactSecrets(cmd.reply ?? ""));
        logMessage(inb.channel, inb.chatId, "agent", inb.role, "out", cmd.reply ?? "");
        if (cmd.action === "restart") {
          setTimeout(() => process.exit(0), 1200); // watchdog respawns us
        } else if (cmd.action === "update") {
          track(runSelfUpdate());
        } else if (cmd.action === "fresh") {
          stopSession(chatKey); // kill the warm process so /new really starts fresh
        }
        return;
      }
    }

    logMessage(inb.channel, inb.chatId, inb.senderName, inb.role, "in", inb.text);

    // Typing indicator while Claude works — never awaited (a stalled GOWA
    // must not delay the actual reply).
    let typing: { stop: () => void } | null = null;
    if (inb.channel === "whatsapp") void waTyping(inb.chatId, true);
    else typing = telegramTyping(inb.chatId);

    const prog = makeProgress(inb);
    try {
      const session = getSession(chatKey);

      // ---- context assembly: summary + recall + uploads + event rules -------
      const systemParts: string[] = [];
      if (session?.summary) {
        systemParts.push("## Earlier in this conversation (auto-summary of older messages; may be stale)\n" + session.summary);
      }
      if (!inb.scheduledPrompt) {
        const recall = recallFor(inb.channel, inb.chatId, inb.text);
        if (recall.length) {
          systemParts.push("## Memory flash (older messages that may be relevant, newest last)\n" + formatRecall(recall));
        }
      }
      const contact = contactProfile(inb.channel, inb.senderId);
      if (contact) {
        systemParts.push(
          `## How to treat this sender (owner's playbook, brain/contacts/${contact.file})\n` +
          contact.content);
      }
      const uploads = recentUploads(chatKey, 5);
      if (uploads.length) {
        systemParts.push(
          "## Files the sender gave you (paths are real — Read them when needed)\n" +
          uploads.map((u) => `- ${u.path} (${u.kind}${u.name ? `, "${u.name}"` : ""}, ${u.ts.slice(0, 10)})`).join("\n"));
      }
      if (inb.scheduledPrompt) {
        systemParts.push(
          "A scheduled trigger you set earlier is now firing. The user expects the result now. " +
          "Original instruction:\n" + inb.scheduledPrompt);
      }
      if (inb.noReply) {
        systemParts.push(`Event notifications may need no answer. If nothing is warranted, reply with exactly: ${NOREPLY}`);
      }

      // ---- model routing: cheap + fast for short chit-chat ------------------
      // Only when the model wasn't pinned with /model and no session is warm
      // (swapping models cycles the process — keep warm sessions warm).
      let model = getModel(chatKey);
      let thinkingTokens: number | undefined;
      const c = cfg();
      if (c.autoModel && !inb.scheduledPrompt
        && !session?.model_pinned && busyMs(chatKey) == null
        && isChitChat(inb.text, inb.attachments.length > 0)) {
        model = c.chatModel;
        thinkingTokens = c.chatThinkingTokens;
      }

      const result = await d.turn(chatKey, {
        prompt: buildPrompt(inb, systemParts.join("\n\n") || undefined),
        role: inb.role,
        model,
        thinkingTokens,
        sessionId: session?.session_id ?? null,
      }, { onProgress: prog.step, onPartial: prog.partial });
      if (result.sessionId || session?.session_id) {
        setSession(chatKey, result.sessionId ?? session?.session_id ?? null,
          session?.model ?? cfg().claudeModel,
          (session?.turns ?? 0) + 1, session?.summary ?? "");
      }

      // ---- SCHEDULE/BACKGROUND markers → timed triggers / detached jobs -----
      const extracted = extractSchedules(
        result.error && !result.text ? "" : result.text,
      );
      // Only the owner's chat may schedule, and a scheduled run may not reschedule itself.
      if (inb.role !== "admin" || inb.scheduledPrompt) {
        extracted.schedules.length = 0;
        extracted.bad.length = 0;
        extracted.background.length = 0;
      }
      if (result.error && !result.text) console.error(`[claude ${chatKey}]`, result.error);
      let text = result.error && !result.text
        ? "Sorry — I couldn't finish that. Please try again."
        : extracted.text || "(no reply)";
      const notes: string[] = [];
      if (extracted.schedules.length || extracted.bad.length || extracted.background.length) {
        for (const s of extracted.schedules.slice(0, 5)) {
          const [channel, ...rest] = chatKey.split(":");
          if (countPendingTasks(chatKey) >= 25) { notes.push("⚠️ too many pending triggers — not scheduled"); break; }
          addTask({
            runAt: s.when.at, repeatMs: s.when.repeatMs, channel, chatId: rest.join(":"),
            prompt: s.prompt,
          });
        }
        for (const bg of extracted.background.slice(0, 2)) {
          const { started } = startBgJobDurable(bgDeps, chatKey, {
            channel: inb.channel, chatId: inb.chatId, role: inb.role, prompt: bg,
          });
          notes.push(started
            ? `🛠 background: ${bg.slice(0, 60)}`
            : "⚠️ background queue full — run it later");
        }
        for (const b of extracted.bad) notes.push(`⚠️ couldn't parse "${b}" (use +5m, 15:30, daily 09:00, every 10m)`);
      }
      if (notes.length) text = (text + "\n\n" + notes.join("\n")).trim();

      const suppressed = Boolean(inb.noReply) && /^NOREPLY\b/i.test(text);
      if (!suppressed) {
        text = redactSecrets(text);
        await prog.finish(text, (t) => send(inb, t));
        logMessage(inb.channel, inb.chatId, "agent", inb.role, "out", text);
      } else {
        prog.close();
        logMessage(inb.channel, inb.chatId, "agent", inb.role, "out", `(${NOREPLY})`);
      }

      // ---- auto-compact long sessions (detached — never blocks the queue) ---
      const after = getSession(chatKey);
      if (after?.session_id && after.turns >= d.compactAfterTurns && !compacting.has(chatKey)) {
        compacting.add(chatKey);
        track(compactSession(chatKey, inb.role).finally(() => compacting.delete(chatKey)));
      }
    } catch (err) {
      console.error(`[pipeline ${chatKey}]`, err instanceof Error ? err.message : String(err));
      prog.close();
      try { await send(inb, "Sorry — something went wrong on my side. Please try again."); } catch { /* channel down */ }
    } finally {
      typing?.stop();
      if (inb.channel === "whatsapp") void waTyping(inb.chatId, false);
    }
  }

  /**
   * Roll a long conversation into a compact summary: fresh Claude session
   * afterwards, summary injected as ground truth — continuity without the
   * context bloat.
   */
  async function compactSession(chatKey: string, role: Role): Promise<void> {
    const transcript = recentMessages(chatKey, 40)
      .map((r) => `${r.direction === "in" ? "user" : "you"}: ${r.text}`)
      .join("\n")
      .slice(-6000);
    if (!transcript) { setSummary(chatKey, ""); return; }
    const res = await d.run({
      prompt:
        "Summarize this conversation so far for your own continuity. Keep every " +
        "fact, decision, open task and user preference; drop small talk. Max ~150 " +
        "words, plain lines. Reply with ONLY the summary.\n\n" + transcript,
      role: "guest", // read-only tools; this call needs no tools at all
      systemExtra: "You are summarizing a chat for memory handoff. Output only the summary.",
    });
    setSummary(chatKey, res.text || "");
    stopSession(chatKey); // the warm process still holds the old transcript
  }

  async function runSelfUpdate(): Promise<void> {
    const r = await sh("git", ["pull", "--ff-only"], 120000);
    console.log("[self-update]", r.out.slice(0, 300));
    process.exit(r.code === 0 ? 0 : 1); // watchdog respawns either way
  }

  function send(inb: Inbound, text: string): Promise<void> {
    return inb.channel === "whatsapp"
      ? d.sendWA(inb.chatId, text)
      : d.sendTG(inb.chatId, text);
  }

  function buildPrompt(inb: Inbound, context?: string): string {
    const who = inb.senderName.replace(/[\r\n\[\]|]/g, " ").slice(0, 64);
    const lines = [`[${inb.channel} | from ${who} | ${inb.role}]`];
    if (inb.noReply) lines[0] += " (event notification)";
    if (inb.scheduledPrompt) lines[0] += " (scheduled trigger)";
    // Volatile context (summary, recall, contact playbook, event rules) rides
    // in the message envelope — the cached system prompt stays byte-stable.
    if (context) lines.push("", context, "", "---");
    lines.push(inb.text);
    for (const a of inb.attachments) {
      lines.push(a.failed
        ? `[attachment: ${a.name ?? a.kind} — download failed, tell the sender]`
        : `[attachment: ${a.path} (${a.kind}${a.name ? `, "${a.name}"` : ""}) — Read the file to see it]`);
    }
    if (inb.quote) lines.push(`[replying to an earlier message: "${inb.quote.slice(0, 200)}"]`);
    return lines.join("\n");
  }

  // ---- boot replay: nothing accepted is ever lost ------------------------------
  // Rows still pending after a restart (crash, /update, watchdog) run again,
  // in order. Admission is re-checked (roles may have changed while down);
  // a re-run may duplicate a reply — at-least-once beats losing the message.
  purgePending();
  for (const row of loadPending()) {
    let payload: any;
    try { payload = JSON.parse(row.payload); } catch { markPendingDone(row.id); continue; }
    const chatKey = `${row.channel}:${row.chat_id}`;
    if (payload?.bgJob) {
      const job = payload.bgJob;
      const gate = admit(row.channel as "whatsapp" | "telegram", row.chat_id);
      if (!gate.ok) { markPendingDone(row.id); continue; }
      if (!startBgJob(bgDeps, chatKey, { ...job, role: gate.role }, row.id)) markPendingDone(row.id);
      continue;
    }
    const inb = payload as Inbound;
    const gate = admit(row.channel as "whatsapp" | "telegram", row.chat_id);
    if (!gate.ok) { markPendingDone(row.id); continue; }
    inb.role = gate.role; // re-check roles on replay
    enqueue(chatKey, () => deliver(inb), row.id);
  }

  // ---- scheduled trigger loop -------------------------------------------------
  setInterval(() => {
    for (const t of dueTasks(Date.now())) {
      const chatKey = `${t.channel}:${t.chat_id}`;
      const adm = admitSender(t.channel as "whatsapp" | "telegram", t.chat_id);
      const role = adm.role; // revoked users keep guest at most
      if (!adm.allowed) { finishTask(t.id, "failed", "sender not admitted", t.repeat_ms); continue; }
      enqueue(chatKey, async () => {
        try {
          await deliver({
            channel: t.channel as "whatsapp" | "telegram", chatId: t.chat_id,
            senderId: t.chat_id, senderName: "scheduled trigger", role,
            text: `[scheduled] ${t.prompt}`, attachments: [], scheduledPrompt: t.prompt,
          });
          finishTask(t.id, "done", "fired", t.repeat_ms);
        } catch (err) {
          finishTask(t.id, "failed", String(err), t.repeat_ms);
        }
      });
    }
  }, SCHEDULER_TICK_MS).unref?.();

  /** Admission gate shared by both intake paths: reply mode + stranger quota. */
  function admit(channel: "whatsapp" | "telegram", senderId: string):
    { ok: boolean; role: Role } {
    const adm = admitSender(channel, senderId);
    if (!adm.allowed) return { ok: false, role: adm.role };
    if (adm.stranger && !rateLimitStranger(`${channel}:${senderId}`)) return { ok: false, role: adm.role };
    return { ok: true, role: adm.role };
  }

  // ---- WhatsApp (GOWA webhook events) ----------------------------------------
  async function handleWhatsAppEvent(data: any): Promise<string> {
    const event = data?.event;
    const p = data?.payload ?? {};

    if (event === "message.reaction") {
      if (p.is_from_me) return "ok";
      const from = p.from ?? p.chat_id;
      const gate = admit("whatsapp", String(from ?? ""));
      if (!gate.ok || String(p.chat_id ?? "").endsWith("@g.us")) return "ok";
      const role = gate.role;
      // Reactions are logged only: no model call, so a reaction costs nothing.
      const emoji = String(p.reaction ?? "");
      logMessage("whatsapp", String(from), String(p.from_name ?? from), role, "in",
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
      const inb: Inbound = {
        channel: "whatsapp", chatId: String(from), senderId: String(from),
        senderName: String(name), role,
        text: `[event: edit] ${name} edited their earlier message to:\n"${String(p.body ?? "").trim()}"\n` +
          "Treat this as the corrected request and answer it now.",
        attachments: [],
      };
      const pid = addPending("whatsapp", inb.chatId, JSON.stringify(inb));
      if (pid != null) enqueue(`whatsapp:${from}`, () => deliver(inb), pid);
      return "ok";
    }

    if (event !== "message") return "ok";
    if (p.is_from_me) return "ok";
    if (String(p.chat_id ?? "").endsWith("@g.us")) return "ok"; // DMs only

    const from = String(p.from ?? p.chat_id ?? "");
    const gate = admit("whatsapp", from);
    if (!gate.ok) return "ok"; // muted, not whitelisted, or over stranger quota
    const role = gate.role;
    const isStranger = classifySender("whatsapp", from) === null;

    const id = String(p.id ?? "");
    // Blue ticks: mark read as soon as we accept the message.
    if (id) void markWhatsAppRead(id, from).catch(() => {});

    // Media handling (image/document/video/audio/sticker).
    const attachments: Attachment[] = [];
    let bodyText = String(p.body ?? "").trim();
    const mediaInfo = p.media_info ?? {};
    for (const kind of ["image", "document", "video", "audio", "sticker", "video_note"]) {
      const m = p[kind];
      if (m === undefined || m === null) continue;
      const pathOrUrl = typeof m === "string" ? m : (m.path ?? m.url);
      const name = typeof m === "object" && typeof m.filename === "string"
        ? m.filename : mediaInfo.file_name;
      const saved = await saveWhatsAppMedia(id, from, pathOrUrl, kind);
      attachments.push({ path: saved, kind, name: name ? String(name) : undefined, failed: !saved });
      if (saved) {
        const caption = typeof m === "object" ? m?.caption : undefined;
        recordUpload({
          channel: "whatsapp", chatId: from, path: saved,
          name: name ? String(name) : undefined, kind,
          caption: String(caption ?? bodyText).slice(0, 200) || undefined,
        });
      }
      if (!bodyText) {
        const caption = typeof m === "object" ? m?.caption : undefined;
        bodyText = String(caption ?? "").trim() ||
          (kind === "image" || kind === "sticker" ? "sent a photo" : `sent a ${kind}`);
      }
      break;
    }
    if (!bodyText && !attachments.length) return "ok";

    const quote = String(p.quoted_body ?? "").trim() || undefined;
    const inb: Inbound = {
      channel: "whatsapp", chatId: from, senderId: from,
      senderName: String(p.from_name ?? p.sender_display_name ?? from.split("@")[0]),
      role, text: bodyText, attachments, quote,
    };
    // Durable intake: ack only once the message is safely on disk.
    const pid = addPending("whatsapp", from, JSON.stringify(inb));
    if (pid != null) admitToPipeline(`whatsapp:${from}`, inb, pid, false);
    if (isStranger) {
      logMessage("system", "stranger", from, "guest", "in", `admitted in all-mode: ${bodyText.slice(0, 80)}`);
    }
    return "ok";
  }

  // ---- Telegram (polling or webhook updates) ----------------------------------
  async function handleTelegramUpdate(u: TgUpdate): Promise<void> {
    try {
      await handleTelegramUpdateInner(u);
    } catch (err) {
      console.error("[telegram update]", err);
    }
  }

  async function handleTelegramUpdateInner(u: TgUpdate): Promise<void> {
    const msg = u.message ?? u.edited_message;
    if (!msg) return;
    const chat = msg.chat ?? {};
    if (chat.type && chat.type !== "private") return;

    const chatId = String(chat.id ?? "");
    const gate = admit("telegram", chatId);
    if (!gate.ok) return;
    const role = gate.role;
    const isStranger = classifySender("telegram", chatId) === null;
    if (isStranger) {
      logMessage("system", "stranger", chatId, "guest", "in", "admitted in all-mode");
    }

    const senderName = String(msg.from?.first_name ?? msg.from?.username ?? chatId);
    const isEdit = Boolean(u.edited_message);

    // Ack receipt with a reaction (admins+guests, configurable).
    if (!isEdit && cfg().telegramAck && msg.message_id) {
      void reactTelegram(chatId, msg.message_id, cfg().telegramAck);
    }

    // Media: photo (largest size), document, video, voice, audio.
    const attachments: Attachment[] = [];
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
      const saved = await downloadTelegramFile(fileId, name);
      attachments.push({ path: saved, kind, name, failed: !saved });
      if (saved) {
        recordUpload({
          channel: "telegram", chatId, path: saved, name, kind,
          caption: text.slice(0, 200) || undefined,
        });
      }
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

    const inb: Inbound = {
      channel: "telegram", chatId, senderId: String(msg.from?.id ?? chatId),
      senderName, role, text: editedPrefix + text, attachments, quote: replyTo,
    };
    // Durable intake BEFORE the offset advances (the polling loop advances
    // only after this returns; a crash re-fetches and the unique tg_update_id
    // dedupes). Returning here means the update is durably accepted.
    const pid = addPending("telegram", chatId, JSON.stringify(inb), u.update_id);
    if (pid == null) return; // duplicate update — processed in a previous life
    admitToPipeline(`telegram:${chatId}`, inb, pid, isEdit);
  }

  // ---- HTTP ---------------------------------------------------------------
  const server = Bun.serve({
    port: cfg().port,
    hostname: "0.0.0.0",
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      try {
        if (req.method === "GET" && url.pathname === "/health") {
          return Response.json({ ok: true });
        }
        if (req.method === "POST" && url.pathname === "/webhook/whatsapp") {
          const token = url.searchParams.get("token") ?? req.headers.get("x-webhook-token") ?? "";
          if (!cfg().webhookToken || !safeEq(token, cfg().webhookToken)) {
            return new Response("forbidden", { status: 401 });
          }
          const data = await readJsonCapped(req);
          if (!data) return new Response("bad json", { status: 400 });
          // Media download happens before acking (GOWA does not retry).
          const status = await handleWhatsAppEvent(data);
          return new Response(status, { status: 200 });
        }
        if (req.method === "POST" && url.pathname === "/webhook/telegram") {
          const secret = req.headers.get("x-telegram-bot-api-secret-token") ?? "";
          if (cfg().telegramMode !== "webhook" || !cfg().telegramSecret || !safeEq(secret, cfg().telegramSecret)) {
            return new Response("forbidden", { status: 401 });
          }
          const update = await readJsonCapped(req);
          if (!update) return new Response("bad json", { status: 400 });
          track(handleTelegramUpdate(update)); // ack fast; Telegram retries on timeout
          return new Response("ok", { status: 200 });
        }
        return new Response("not found", { status: 404 });
      } catch (err) {
        console.error("[http]", err);
        return new Response("error", { status: 500 });
      }
    },
  });

  process.on("unhandledRejection", (err) => console.error("[unhandledRejection]", err));

  return {
    port: server.port,
    stop: () => server.stop(true),
    handleWhatsAppEvent,
    handleTelegramUpdate,
    enqueue,
    deliver,
    compactSession,
    idle,
    deps: d,
  };
}

export type ServerHandle = ReturnType<typeof startServer>;
