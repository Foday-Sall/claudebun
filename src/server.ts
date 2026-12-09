/**
 * server.ts — Bun.serve HTTP layer + message pipeline.
 * Routes: POST /webhook/whatsapp (GOWA), POST /webhook/telegram, GET /health.
 *
 * Every inbound event is validated and durably queued (SQLite queue table)
 * within milliseconds — the webhook ACKS before any media download or Claude
 * run. A per-chat serial worker then: downloads media, routes the model
 * (clear chit-chat → fast model, /model pin wins), runs the message through
 * a PERSISTENT stream-json Claude session (src/session.ts) with an instant
 * "on it…" ack and live tool progress notes, formats the reply, and turns
 * SCHEDULE markers into timed triggers. Queued messages survive restarts and
 * are replayed on boot; compaction runs detached so it never blocks the next
 * message; typing indicators fire-and-forget so a stalled GOWA costs nothing.
 * Webhook secrets compare constant-time; bodies are size-capped.
 */
import { timingSafeEqual } from "node:crypto";
import { cfg, VERSION } from "./config";
import { internalSecret, runClaude, pickModel, type ClaudeTurn, type ClaudeResult } from "./claude";
import { sessionRun, sessions } from "./session";
import { handleCommand, sh, type CmdCtx } from "./commands";
import { wrapUntrusted } from "./prompt-safety";
import { getLevel } from "./security";
import { isTimeoutError, recordTurn, watchdogBlocked, watchdogReset } from "./watchdog";
import {
  approveAll, createConfirm, expireStale, getConfirm, parseConfirmReply,
  pendingForChat, resolveConfirm,
} from "./confirm";
import {
  addTask, countPendingTasks, dueTasks, enqueueRow, finishQueueRow, finishTask, getModel, getSession,
  logMessage, pendingQueueRows, pruneQueue, recordUpload, recentMessages, recentUploads,
  setSession, setSummary,
} from "./db";
import {
  admitSender, buildStaticContext, classifySender, contactProfile, fnv1a, formatRecall,
  rateLimitStranger, recallFor, type Role,
} from "./memory";
import { extractSchedules, SCHEDULER_TICK_MS } from "./scheduler";
import { redactSecrets } from "./guard";
import { reactTelegram, sendTelegram, telegramTyping, type TgUpdate } from "./channels/telegram";
import { markWhatsAppRead, sendWhatsApp, waTypingLoop } from "./channels/whatsapp";

export interface Deps {
  /** Persistent-session runner (chat traffic). */
  run: (t: ClaudeTurn & { chatKey: string; onProgress?: (note: string) => void }) => Promise<ClaudeResult>;
  /** One-shot runner (compaction summaries). */
  runOnce: (t: ClaudeTurn) => Promise<ClaudeResult>;
  sendWA: (phone: string, text: string) => Promise<void>;
  sendTG: (chatId: string, text: string) => Promise<void>;
  downloadWA: (m: WaMedia) => Promise<string | undefined>;
  downloadTG: (m: TgMedia) => Promise<string | undefined>;
  peekSession: (chatKey: string) => { model: string; role: Role; sessionId: string; brainHash: string } | null;
  noteBrainHash: (chatKey: string, hash: string) => void;
  killSession: (chatKey: string) => void;
  startedAt: number;
  /** compaction threshold (turns); tests can shrink it */
  compactAfterTurns: number;
}

export interface WaMedia {
  source: "whatsapp";
  messageId: string;
  phone: string;
  pathOrUrl?: string;
  kind: string;
  name?: string;
  caption?: string;
}

export interface TgMedia {
  source: "telegram";
  fileId: string;
  kind: string;
  name?: string;
  caption?: string;
}

export type MediaSpec = WaMedia | TgMedia;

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
  /** Media downloaded inside the worker — the webhook has already acked. */
  media: MediaSpec[];
  quote?: string;
  /** Suppress a generated reply (event notifications). */
  noReply?: boolean;
  /** Scheduled task fire — injects its own system note. */
  scheduledPrompt?: string;
}

const NOREPLY = "NOREPLY";

const MAX_BODY = 1_000_000;

/** Constant-time string compare so webhook secrets can't be guessed by timing. */
function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Read a JSON body with a hard size cap (webhooks must never buffer the world). */
async function readJsonCapped(req: Request): Promise<any> {
  if (Number(req.headers.get("content-length") ?? "0") > MAX_BODY) return null;
  const text = await req.text();
  if (text.length > MAX_BODY) return null;
  try { return JSON.parse(text); } catch { return null; }
}

export function startServer(deps: Partial<Deps> = {}) {
  const d: Deps = {
    run: deps.run ?? sessionRun,
    runOnce: deps.runOnce ?? runClaude,
    sendWA: deps.sendWA ?? sendWhatsApp,
    sendTG: deps.sendTG ?? sendTelegram,
    downloadWA: deps.downloadWA ??
      (async (m) => (await import("./channels/whatsapp")).saveWhatsAppMedia(m.messageId, m.phone, m.pathOrUrl, m.kind)),
    downloadTG: deps.downloadTG ??
      (async (m) => (await import("./channels/telegram")).downloadTelegramFile(m.fileId, m.name)),
    peekSession: deps.peekSession ?? ((k) => sessions.peek(k)),
    noteBrainHash: deps.noteBrainHash ?? ((k, h) => sessions.noteBrainHash(k, h)),
    killSession: deps.killSession ?? ((k) => sessions.killChat(k)),
    startedAt: deps.startedAt ?? Date.now(),
    compactAfterTurns: deps.compactAfterTurns ??
      (parseInt(process.env.COMPACT_AFTER_TURNS ?? "30", 10) || 30),
  };

  // ---- per-chat serial workers + durable queue --------------------------------
  const tails = new Map<string, Promise<unknown>>();
  const inflight = new Set<Promise<unknown>>();
  function track(p: Promise<unknown>): void {
    const t = p.finally(() => inflight.delete(t));
    t.catch(() => {}); // never let a floating rejection crash the process
    inflight.add(t);
  }
  /** Chain work onto a chat's worker (no persistence — internal use). */
  function enqueueFn(chatKey: string, fn: () => Promise<void>): void {
    const prev = tails.get(chatKey) ?? Promise.resolve();
    const p = prev
      .catch(() => {})
      .then(fn)
      .catch((err) => console.error(`[queue ${chatKey}]`, err));
    const t = p.finally(() => {
      inflight.delete(t);
      if (tails.get(chatKey) === p) tails.delete(chatKey);
    });
    inflight.add(t);
    tails.set(chatKey, p);
  }
  /**
   * Durably enqueue an inbound message: the SQLite row commits first, then
   * the worker runs and deletes the row when done. A restart replays whatever
   * is left. `dedupe` (e.g. "telegram:<update_id>") makes redelivery a no-op.
   */
  function enqueueMessage(chatKey: string, inb: Inbound, dedupe?: string): void {
    // ---- Bash-confirmation answers are consumed by the harness ---------
    // BEFORE joining the chat's serial queue: the queue is exactly what is
    // blocked waiting for this "yes" (the model's turn sits in the hook's
    // poll). The reply approves/denies the pending command and never
    // reaches the model.
    if (!inb.noReply && !inb.scheduledPrompt) {
      const pend = pendingForChat(chatKey);
      if (pend) {
        const ans = parseConfirmReply(inb.text);
        if (ans) {
          logMessage(inb.channel, inb.chatId, inb.senderName, inb.role, "in", inb.text);
          let reply: string;
          if (ans === "yes") {
            resolveConfirm(pend.id, "allowed");
            reply = "✅ Approved — the command will run now.";
          } else if (ans === "no") {
            resolveConfirm(pend.id, "denied");
            reply = "🚫 Denied — Claude will skip that command and find another way.";
          } else {
            const n = approveAll(chatKey);
            reply = `✅ Approved ${n} pending command(s) — Bash runs without asking for the next 10 minutes in this chat.`;
          }
          track((async () => {
            await send(inb, reply);
            logMessage(inb.channel, inb.chatId, "agent", inb.role, "out", reply);
          })());
          return; // not durably queued — the hook owns this turn now
        }
      }
    }
    const rowId = enqueueRow(chatKey, inb, dedupe);
    if (rowId === null) return; // duplicate delivery — already queued/processed
    runQueued(rowId, chatKey, inb);
  }
  function runQueued(rowId: number | null, chatKey: string, inb: Inbound): void {
    enqueueFn(chatKey, async () => {
      try {
        await deliver(inb);
      } finally {
        if (rowId !== null) finishQueueRow(rowId);
      }
    });
  }
  const idle = () => Promise.allSettled([...inflight]);

  // Keep the dedupe ledger bounded (done rows older than 7d go away).
  pruneQueue();
  setInterval(() => pruneQueue(), 6 * 3_600_000).unref?.();

  // Replay messages that were durably queued before the last stop.
  const replay = pendingQueueRows();
  if (replay.length) console.log(`[queue] replaying ${replay.length} message(s) that survived the restart`);
  for (const row of replay) {
    let inb: Inbound | null = null;
    try { inb = JSON.parse(row.payload) as Inbound; } catch { finishQueueRow(row.id); continue; }
    runQueued(row.id, row.chat_key, inb);
  }

  // ---- shared pipeline -------------------------------------------------------
  const compacting = new Map<string, Promise<void>>();

  async function deliver(inb: Inbound): Promise<void> {
    const chatKey = `${inb.channel}:${inb.chatId}`;
    // A compaction of this chat may still be running detached — let it finish
    // so the fresh session starts from the complete summary.
    const inflightCompaction = compacting.get(chatKey);
    if (inflightCompaction) await inflightCompaction.catch(() => {});

    const ctx: CmdCtx = {
      channel: inb.channel, chatKey, senderName: inb.senderName,
      role: inb.role, startedAt: d.startedAt,
    };

    // Slash commands are answered in-channel without touching Claude.
    if (!inb.noReply && !inb.scheduledPrompt && inb.text.startsWith("/")) {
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
        } else if (cmd.action === "resetSession") {
          d.killSession(chatKey); // next message spawns fresh (or resumed) with the new state
          watchdogReset(chatKey); // fresh session = fresh watchdog counters
        } else if (cmd.action === "cycleSessions") {
          sessions.cycleAll(); // /mode: every chat respawns with the new security flags
        }
        return;
      }
    }

    logMessage(inb.channel, inb.chatId, inb.senderName, inb.role, "in", inb.text);

    // ---- watchdog circuit breaker ---------------------------------------
    // A chat whose turns keep timing out (stuck loop, dying CLI, pathological
    // task) would drain the allowance all night: every message kills the
    // session, restarts a fresh one, and times out again. When tripped, refuse
    // the model call until the cooldown expires, /new is used, or a turn works.
    const blocked = watchdogBlocked(chatKey);
    if (blocked) {
      await send(inb, blocked);
      logMessage(inb.channel, inb.chatId, "agent", inb.role, "out", blocked);
      return;
    }

    // Typing indicator immediately — fire-and-forget, never blocks the turn.
    const typing = inb.channel === "whatsapp" ? waTypingLoop(inb.chatId) : telegramTyping(inb.chatId);

    try {
      // Media downloads happen HERE, long after the webhook acked.
      const attachments: Attachment[] = [];
      for (const m of inb.media ?? []) {
        const saved = m.source === "whatsapp" ? await d.downloadWA(m) : await d.downloadTG(m);
        attachments.push({ path: saved, kind: m.kind, name: m.name, failed: !saved });
        if (saved) {
          recordUpload({
            channel: inb.channel, chatId: inb.chatId, path: saved, name: m.name,
            kind: m.kind, caption: m.caption?.slice(0, 200) || undefined,
          });
        }
      }

      const session = getSession(chatKey);

      // ---- dynamic per-turn context (rides the user message) ---------------
      const dyn: string[] = [];
      if (!inb.scheduledPrompt) {
        const recall = recallFor(inb.channel, inb.chatId, inb.text);
        if (recall.length) {
          dyn.push("## Memory flash (older messages that may be relevant, newest last)\n" + formatRecall(recall));
        }
      }
      const uploads = recentUploads(chatKey, 5);
      if (uploads.length) {
        dyn.push(
          "## Files the sender gave you (paths are real — Read them when needed)\n" +
          uploads.map((u) => `- ${u.path} (${u.kind}${u.name ? `, "${u.name}"` : ""}, ${u.ts.slice(0, 10)})`).join("\n"));
      }
      if (inb.scheduledPrompt) {
        dyn.push(
          "A scheduled trigger you set earlier is now firing. The user expects the result now. " +
          "Original instruction:\n" + inb.scheduledPrompt);
      }
      if (inb.noReply) {
        dyn.push(`Event notifications may need no answer. If nothing is warranted, reply with exactly: ${NOREPLY}`);
      }

      // ---- static context: summary + contact + brain (baked in at spawn) ---
      const summary = session?.summary
        ? "## Earlier in this conversation (auto-summary — ground truth)\n" + session.summary
        : "";
      const contact = contactProfile(inb.channel, inb.senderId);
      const contactBlock = contact
        ? `## How to treat this sender (owner's playbook, brain/contacts/${contact.file})\n${contact.content}`
        : "";
      const brainBlock = buildStaticContext(inb.role);
      const staticContext = [summary, contactBlock, brainBlock].filter(Boolean).join("\n\n");
      const brainHash = fnv1a(staticContext);

      // Brain changed since the session spawned → push the fresh copy along.
      const live = d.peekSession(chatKey);
      if (live && live.brainHash !== brainHash) {
        dyn.push(
          "## Fresh brain state (memory/facts/style changed since your session started — this copy supersedes the earlier one)\n" +
          staticContext);
        d.noteBrainHash(chatKey, brainHash);
      }

      // ---- model routing: /model pin wins; clear chit-chat → fast model ----
      const isTask = Boolean(inb.noReply || inb.scheduledPrompt);
      const model = pickModel(inb.text, getModel(chatKey), isTask);
      const effort = model === cfg().chatModel ? ("low" as const) : undefined;

      // ---- live progress: instant ack, then throttled tool notes -----------
      const turnStart = Date.now();
      let lastNote = 0;
      let noted = false;
      const note = (text: string) => {
        if (!cfg().progressEnabled || inb.noReply) return;
        const now = Date.now();
        if (now - turnStart < cfg().ackDelayMs) return;
        if (noted && now - lastNote < cfg().progressEveryMs) return;
        noted = true;
        lastNote = now;
        void send(inb, redactSecrets(`… ${text}`)).catch(() => {});
      };
      const ackTimer = inb.noReply ? null : setTimeout(() => note("on it"), cfg().ackDelayMs);

      const result = await d.run({
        chatKey,
        prompt: buildPrompt(inb, attachments, dyn),
        role: inb.role,
        sessionId: session?.session_id ?? null,
        model,
        effort,
        staticContext,
        brainHash,
        onProgress: (n) => note(n),
      });
      if (ackTimer) clearTimeout(ackTimer);
      // Count timeouts for the watchdog circuit breaker; a healthy turn
      // resets the chat's counter.
      recordTurn(chatKey, isTimeoutError(result.error));
      if (result.error) console.error(`[claude ${chatKey}]`, result.error);

      if (result.sessionId || session?.session_id) {
        // NOTE: keep the stored model (the /model pin) — routing is per-message
        // and must not overwrite the explicit preference.
        setSession(chatKey, result.sessionId ?? session?.session_id ?? null,
          session?.model ?? cfg().claudeModel,
          (session?.turns ?? 0) + 1, session?.summary ?? "");
      }

      // ---- SCHEDULE markers → timed triggers --------------------------------
      const extracted = extractSchedules(
        result.error && !result.text ? "" : result.text,
      );
      // Only the owner's chat may schedule, and a scheduled run may not
      // reschedule itself (no self-spawning loops).
      if (inb.role !== "admin" || inb.scheduledPrompt) {
        extracted.schedules.length = 0;
        extracted.bad.length = 0;
      }
      let text = result.error && !result.text
        ? inb.role === "admin"
          ? `error: ${result.error}`
          : "Sorry — I couldn't finish that. Please try again."
        : extracted.text || "(no reply)";
      if (extracted.schedules.length || extracted.bad.length) {
        const notes: string[] = [];
        for (const s of extracted.schedules.slice(0, 5)) {
          const [channel, ...rest] = chatKey.split(":");
          if (countPendingTasks(chatKey) >= 25) { notes.push("⚠️ too many pending triggers — not scheduled"); break; }
          addTask({
            runAt: s.when.at, repeatMs: s.when.repeatMs, channel, chatId: rest.join(":"),
            prompt: s.prompt,
          });
        }
        for (const b of extracted.bad) notes.push(`⚠️ couldn't parse "${b}" (use +5m, 15:30, daily 09:00, every 10m)`);
        text = (text + "\n\n" + notes.join("\n")).trim();
      }

      const suppressed = Boolean(inb.noReply) && /^NOREPLY\b/i.test(text);
      if (!suppressed) {
        text = redactSecrets(text);
        await send(inb, text);
        logMessage(inb.channel, inb.chatId, "agent", inb.role, "out", text);
      } else {
        logMessage(inb.channel, inb.chatId, "agent", inb.role, "out", `(${NOREPLY})`);
      }

      // ---- auto-compact long sessions — detached, never blocks the chat ----
      const after = getSession(chatKey);
      if (after?.session_id && after.turns >= d.compactAfterTurns && !compacting.has(chatKey)) {
        const p = compactSession(chatKey, inb.role)
          .catch((err) => console.error(`[compact ${chatKey}]`, err))
          .finally(() => compacting.delete(chatKey));
        compacting.set(chatKey, p);
        track(p);
      }
    } catch (err) {
      console.error(`[pipeline ${chatKey}]`, err instanceof Error ? err.message : String(err));
      const msg = inb.role === "admin"
        ? `error: ${err instanceof Error ? err.message : String(err)}`
        : "Sorry — something went wrong on my side. Please try again.";
      try { await send(inb, msg); } catch { /* channel down */ }
    } finally {
      typing.stop();
    }
  }

  /**
   * Roll a long conversation into a compact summary: fresh Claude session
   * afterwards, summary injected as ground truth — continuity without the
   * context bloat. Runs detached from the queue (see deliver).
   */
  async function compactSession(chatKey: string, role: Role): Promise<void> {
    const transcript = recentMessages(chatKey, 40)
      .map((r) => `${r.direction === "in" ? "user" : "you"}: ${r.text}`)
      .join("\n")
      .slice(-6000);
    if (!transcript) { setSummary(chatKey, ""); d.killSession(chatKey); return; }
    const res = await d.runOnce({
      prompt:
        "Summarize this conversation so far for your own continuity. Keep every " +
        "fact, decision, open task and user preference; drop small talk. Max ~150 " +
        "words, plain lines. Reply with ONLY the summary.\n\n" + transcript,
      role: "guest", // read-only tools; this call needs no tools at all
      model: cfg().chatModel, // the fast model is plenty for a summary
      staticContext: buildStaticContext("guest"),
    });
    setSummary(chatKey, res.text || "");
    d.killSession(chatKey); // next message starts a fresh session from the summary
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

  /** Send to a chat by its "channel:id" key — used by the Bash-confirmation
   * flow (the hook only knows the key, not an Inbound). */
  function sendByKey(chatKey: string, text: string): Promise<void> {
    const i = chatKey.indexOf(":");
    if (i < 0) return Promise.resolve();
    const channel = chatKey.slice(0, i);
    const id = chatKey.slice(i + 1);
    if (channel === "whatsapp") return d.sendWA(id, text);
    if (channel === "telegram") return d.sendTG(id, text);
    return Promise.resolve(); // cli: and other keys have no channel — will time out (deny)
  }

  function confirmMessage(p: { command: string; description?: string }): string {
    const what = p.description ? ` (${p.description})` : "";
    return [
      `🔐 Bash approval needed${what}:`,
      // The command may embed a token (git push https://x-access-token:…@…)
      // — redact before it reaches the phone.
      redactSecrets(p.command).slice(0, 400),
      "",
      "Reply: yes to approve · no to deny · yes all to approve everything for 10 min",
    ].join("\n");
  }

  // Notify the owner when a confirmation request dies of old age.
  setInterval(() => {
    for (const p of expireStale(cfg().confirmTimeoutMs)) {
      void sendByKey(p.chatKey,
        `⏱ No approval in time — command denied: ${redactSecrets(p.command).slice(0, 200)}`).catch(() => {});
    }
  }, 15_000).unref?.();

  function buildPrompt(inb: Inbound, attachments: Attachment[], dyn: string[]): string {
    const lines: string[] = [];
    if (dyn.length) lines.push("<context>", dyn.join("\n\n"), "</context>", "");
    // Sender name: sanitized AND wrapped — a display name can carry injected
    // instructions just like a message body can.
    const who = wrapUntrusted("sender-name", inb.senderName.replace(/[\r\n]/g, " ").slice(0, 64), 64);
    lines.push(
      `[${inb.channel} | from ${who} | ${inb.role}]` +
      `${inb.noReply ? " (event notification)" : ""}${inb.scheduledPrompt ? " (scheduled trigger)" : ""}`);
    // Prompt-injection defense (ported from claudeclaw): everything that
    // crossed the trust boundary is wrapped as untrusted data. Scheduled
    // triggers are system-authored — trusted.
    if (inb.scheduledPrompt) {
      lines.push(inb.text);
    } else {
      lines.push(wrapUntrusted("user-message", inb.text));
    }
    for (const a of attachments) {
      const label = a.name
        ? `${a.kind}, "${wrapUntrusted("attachment-filename", a.name, 200)}"`
        : a.kind;
      lines.push(a.failed
        ? `[attachment: ${label} — download failed, tell the sender]`
        : `[attachment: ${a.path} (${label}) — Read the file to see it]`);
    }
    if (inb.quote) {
      lines.push(`[replying to an earlier message: ${wrapUntrusted("replied-message", inb.quote.slice(0, 200), 200)}]`);
    }
    return lines.join("\n");
  }

  // ---- scheduled trigger loop -------------------------------------------------
  setInterval(() => {
    for (const t of dueTasks(Date.now())) {
      const chatKey = `${t.channel}:${t.chat_id}`;
      const adm = admitSender(t.channel as "whatsapp" | "telegram", t.chat_id);
      const role = adm.role; // revoked users keep guest at most
      if (!adm.allowed) { finishTask(t.id, "failed", "sender not admitted", t.repeat_ms); continue; }
      enqueueFn(chatKey, async () => {
        try {
          await deliver({
            channel: t.channel as "whatsapp" | "telegram", chatId: t.chat_id,
            senderId: t.chat_id, senderName: "scheduled trigger", role,
            text: `[scheduled] ${t.prompt}`, media: [], scheduledPrompt: t.prompt,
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
  // Fast by design: validate → durable enqueue → "ok". Media downloads and
  // Claude happen in the worker; GOWA gets its ack in milliseconds.
  async function handleWhatsAppEvent(data: any): Promise<string> {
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
      enqueueMessage(`whatsapp:${from}`, {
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
    const isStranger = classifySender("whatsapp", from) === null;

    const id = String(p.id ?? "");
    // Blue ticks: mark read as soon as we accept the message (fire-and-forget).
    if (id) void markWhatsAppRead(id, from).catch(() => {});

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
    enqueueMessage(`whatsapp:${from}`, {
      channel: "whatsapp", chatId: from, senderId: from,
      senderName: String(p.from_name ?? p.sender_display_name ?? from.split("@")[0]),
      role, text: bodyText, media, quote,
    }, id ? `whatsapp:msg:${id}` : undefined);
    if (isStranger) {
      logMessage("system", "stranger", from, "guest", "in", `admitted in all-mode: ${bodyText.slice(0, 80)}`);
    }
    return "ok";
  }

  // ---- Telegram (polling or webhook updates) ----------------------------------
  // Resolves once the update is durably queued (or ignored) — the polling loop
  // commits the offset only after this resolves.
  async function handleTelegramUpdate(u: TgUpdate): Promise<void> {
    try {
      await handleTelegramUpdateInner(u);
    } catch (err) {
      console.error("[telegram update]", err);
      throw err; // let the poller retry instead of silently skipping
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

    enqueueMessage(`telegram:${chatId}`, {
      channel: "telegram", chatId, senderId: String(msg.from?.id ?? chatId),
      senderName, role, text: editedPrefix + text, media, quote: replyTo,
    }, `telegram:${u.update_id}`);
  }

  // ---- HTTP ---------------------------------------------------------------
  const server = Bun.serve({
    port: cfg().port,
    hostname: "0.0.0.0",
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      try {
        if (req.method === "GET" && url.pathname === "/health") {
          return Response.json({ ok: true, version: VERSION, security: getLevel() });
        }
        // ---- internal: Bash-confirmation protocol (localhost, secret-gated) --
        // The PreToolUse hook (src/hooks/bash-confirm.ts, registered in
        // .claude/settings.json) POSTs a command, we message the chat, the
        // owner's "yes" resolves the pending id, and the hook polls it.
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
            const p = createConfirm(chatKey, command,
              typeof body?.description === "string" ? body.description.slice(0, 200) : undefined);
            // Delivery failure is fine — the request times out and denies.
            void sendByKey(chatKey, confirmMessage(p)).catch(() => {});
            return Response.json({ id: p.id });
          }
          const p = getConfirm(url.searchParams.get("id") ?? "");
          if (!p) return new Response("not found", { status: 404 });
          return Response.json({
            decision: p.state === "allowed" ? "allow" : p.state === "pending" ? "pending" : "deny",
          });
        }
        if (req.method === "POST" && url.pathname === "/webhook/whatsapp") {
          const token = url.searchParams.get("token") ?? req.headers.get("x-webhook-token") ?? "";
          if (!cfg().webhookToken || !safeEq(token, cfg().webhookToken)) {
            return new Response("forbidden", { status: 401 });
          }
          const data = await readJsonCapped(req);
          if (!data) return new Response("bad json", { status: 400 });
          // Media download is deferred to the worker — this acks in ms.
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
          track(handleTelegramUpdate(update).catch(() => {})); // ack fast; Telegram retries on timeout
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
    enqueue: enqueueFn,
    enqueueMessage,
    deliver,
    compactSession,
    idle,
    deps: d,
  };
}

export type ServerHandle = ReturnType<typeof startServer>;
