/**
 * pipeline.ts — per-chat serial workers over a durable SQLite queue, and the
 * shared message pipeline: slash commands, watchdog breaker, media download,
 * dynamic + static context, model routing, live progress, SCHEDULE triggers,
 * auto-compaction. Webhooks ack in milliseconds; all work happens here.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { cfg, ROOT } from "./config";
import { pickModel, type ClaudeTurn, type ClaudeResult } from "./claude";
import { sessions } from "./session";
import { handleCommand, modelIntent, sh, type CmdCtx } from "./commands";
import { wrapUntrusted } from "./prompt-safety";
import { isTimeoutError, recordTurn, watchdogBlocked, watchdogReset } from "./watchdog";
import {
  approveAll, expireStale, parseConfirmReply, pendingForChat, resolveConfirm,
} from "./confirm";
import {
  addTask, countPendingTasks, enqueueRow, finishQueueRow, getModel, getSession,
  logMessage, pendingQueueRows, pruneQueue, recordUpload, recentMessages, recentUploads,
  setSession, setSummary,
} from "./db";
import {
  admitSender, buildStaticContext, classifySender, contactProfile, fnv1a, formatRecall,
  rateLimitStranger, recallFor, type Role,
} from "./memory";
import { extractSchedules } from "./scheduler";
import { redactSecrets } from "./guard";
import { telegramTyping } from "./channels/telegram";
import { reactTelegram } from "./channels/telegram";
import { extractReactionDirective } from "./telegram/sender";
import { waTypingLoop } from "./channels/whatsapp";

export interface Deps {
  run: (t: ClaudeTurn & { chatKey: string; onProgress?: (note: string) => void; contactHash?: string }) => Promise<ClaudeResult>;
  runOnce: (t: ClaudeTurn) => Promise<ClaudeResult>;
  sendWA: (phone: string, text: string) => Promise<void>;
  sendTG: (chatId: string, text: string) => Promise<void>;
  downloadWA: (m: WaMedia) => Promise<string | undefined>;
  downloadTG: (m: TgMedia) => Promise<string | undefined>;
  peekSession: (chatKey: string) => { model: string; role: Role; sessionId: string; brainHash: string; contactHash: string } | null;
  noteBrainHash: (chatKey: string, brainHash: string, contactHash: string) => void;
  killSession: (chatKey: string) => void;
  startedAt: number;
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
  media: MediaSpec[];
  quote?: string;
  noReply?: boolean;
  scheduledPrompt?: string;
  messageId?: number;
  threadId?: number;
  callbackQueryId?: string;
}

const NOREPLY = "NOREPLY";

export interface Pipeline {
  enqueue: (chatKey: string, fn: () => Promise<void>) => void;
  enqueueMessage: (chatKey: string, inb: Inbound, dedupe?: string) => void;
  deliver: (inb: Inbound) => Promise<void>;
  compactSession: (chatKey: string, role: Role) => Promise<void>;
  idle: () => Promise<unknown>;
  track: (p: Promise<unknown>) => void;
  sendByKey: (chatKey: string, text: string) => Promise<void>;
  confirmMessage: (p: { command: string; description?: string }) => string;
}

export function createPipeline(d: Deps): Pipeline {
  const tails = new Map<string, Promise<unknown>>();
  const inflight = new Set<Promise<unknown>>();

  function track(p: Promise<unknown>): void {
    const t = p.finally(() => inflight.delete(t));
    t.catch(() => {}); // a floating rejection must never crash the process
    inflight.add(t);
  }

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

  function send(inb: Inbound, text: string): Promise<void> {
    return inb.channel === "whatsapp" ? d.sendWA(inb.chatId, text) : d.sendTG(inb.chatId, text);
  }

  function sendByKey(chatKey: string, text: string): Promise<void> {
    const i = chatKey.indexOf(":");
    if (i < 0) return Promise.resolve();
    const channel = chatKey.slice(0, i);
    const id = chatKey.slice(i + 1);
    if (channel === "whatsapp") return d.sendWA(id, text);
    if (channel === "telegram") return d.sendTG(id, text);
    return Promise.resolve(); // cli: and friends have no channel — the hook times out (deny)
  }

  function confirmMessage(p: { command: string; description?: string }): string {
    const what = p.description ? ` (${p.description})` : "";
    return [
      `🔐 Bash approval needed${what}:`,
      // commands can embed tokens (git push https://x-access-token:…) — redact before the phone
      redactSecrets(p.command).slice(0, 400),
      "",
      "Reply: yes to approve · no to deny · yes all to approve this safe command family for 3 min",
    ].join("\n");
  }

  // Durably enqueue: the SQLite row commits first, the worker deletes it when
  // done, a restart replays the rest. `dedupe` makes redelivery a no-op.
  function enqueueMessage(chatKey: string, inb: Inbound, dedupe?: string): void {
    // A pending-command answer must bypass the serial queue — the queue is
    // exactly what is blocked waiting for this "yes" (the model's turn sits
    // in the hook's poll). The reply resolves the pending id and never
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
            reply = `✅ Approved ${n} safe pending command(s) — the same command family runs without asking for 3 minutes. Sensitive commands still require individual approval.`;
          }
          track((async () => {
            await send(inb, reply);
            logMessage(inb.channel, inb.chatId, "agent", inb.role, "out", reply);
          })());
          return;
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

  const replay = pendingQueueRows();
  if (replay.length) console.log(`[queue] replaying ${replay.length} message(s) that survived the restart`);
  for (const row of replay) {
    let inb: Inbound | null = null;
    try { inb = JSON.parse(row.payload) as Inbound; } catch { finishQueueRow(row.id); continue; }
    runQueued(row.id, row.chat_key, inb);
  }

  // Notify the owner when a confirmation dies of old age.
  setInterval(() => {
    for (const p of expireStale(cfg().confirmTimeoutMs)) {
      void sendByKey(p.chatKey,
        `⏱ No approval in time — command denied: ${redactSecrets(p.command).slice(0, 200)}`).catch(() => {});
    }
  }, 15_000).unref?.();

  const compacting = new Map<string, Promise<void>>();

  async function deliver(inb: Inbound): Promise<void> {
    const chatKey = `${inb.channel}:${inb.chatId}`;
    // A detached compaction may still be running — let it finish so the next
    // session starts from the complete summary.
    const inflightCompaction = compacting.get(chatKey);
    if (inflightCompaction) await inflightCompaction.catch(() => {});

    const ctx: CmdCtx = {
      channel: inb.channel, chatKey, senderName: inb.senderName,
      role: inb.role, startedAt: d.startedAt,
    };

    const isCommand = inb.text.startsWith("/") || (inb.role === "admin" && modelIntent(inb.text) !== null);
    if (!inb.noReply && !inb.scheduledPrompt && isCommand) {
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
          track(runSelfUpdate((m) => send(inb, m).catch(() => {})));
        } else if (cmd.action === "resetSession") {
          d.killSession(chatKey); // next message spawns fresh with the new state
          watchdogReset(chatKey);
        } else if (cmd.action === "cycleSessions") {
          sessions.cycleAll(); // /mode: every chat respawns with the new security flags
        }
        return;
      }
    }

    logMessage(inb.channel, inb.chatId, inb.senderName, inb.role, "in", inb.text);

    // Circuit breaker: a chat whose turns keep timing out would burn the
    // allowance all night — every message kills the session and times out
    // again. Refuse the model call until cooldown / /new / one clean turn.
    const blocked = watchdogBlocked(chatKey);
    if (blocked) {
      await send(inb, blocked);
      logMessage(inb.channel, inb.chatId, "agent", inb.role, "out", blocked);
      return;
    }

    // Fire-and-forget typing indicator — a stalled GOWA must never block a turn.
    const typing = inb.channel === "whatsapp" ? waTypingLoop(inb.chatId) : telegramTyping(inb.chatId);

    try {
      // Media downloads happen here, long after the webhook acked.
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

      const summary = session?.summary
        ? "## Earlier in this conversation (auto-summary — ground truth)\n" + session.summary
        : "";
      const contact = contactProfile(inb.channel, inb.senderId);
      const contactBlock = contact
        ? `## How to treat this sender (owner's playbook, brain/contacts/${contact.file})\n${contact.content}`
        : "";
      const brainBlock = buildStaticContext(inb.role);
      const staticContext = [summary, contactBlock, brainBlock].filter(Boolean).join("\n\n");
      const brainHash = fnv1a(brainBlock);
      const contactHash = fnv1a(contactBlock);

      // Something changed while the session lives → push ONLY the changed
      // parts, not the whole brain again (summary rides along at spawn time;
      // a compaction kills the session, so it never needs a delta push).
      const live = d.peekSession(chatKey);
      if (live && (live.brainHash !== brainHash || live.contactHash !== contactHash)) {
        const fresh: string[] = [];
        if (live.brainHash !== brainHash) fresh.push(brainBlock);
        if (live.contactHash !== contactHash && contactBlock) fresh.push(contactBlock);
        dyn.push(
          "## Fresh brain state (only what changed since your session started — this supersedes the earlier copy)\n" +
          fresh.join("\n\n"));
        d.noteBrainHash(chatKey, brainHash, contactHash);
      }

      const isTask = Boolean(inb.noReply || inb.scheduledPrompt);
      const model = pickModel(inb.text, getModel(chatKey), isTask);
      const effort = model === cfg().chatModel ? ("low" as const) : undefined;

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
        contactHash,
        onProgress: (n) => note(n),
      });
      if (ackTimer) clearTimeout(ackTimer);
      recordTurn(chatKey, isTimeoutError(result.error));
      if (result.error) console.error(`[claude ${chatKey}]`, result.error);

      if (result.sessionId || session?.session_id) {
        // keep the stored model — the /model pin is per-chat, routing is per-message
        setSession(chatKey, result.sessionId ?? session?.session_id ?? null,
          session?.model ?? cfg().claudeModel,
          (session?.turns ?? 0) + 1, session?.summary ?? "");
      }

      const extracted = extractSchedules(result.error && !result.text ? "" : result.text);
      // Only the owner's chat may schedule; a scheduled run may not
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
        if (inb.channel === "telegram" && inb.messageId) {
          const reaction = extractReactionDirective(text).emoji;
          if (reaction) void reactTelegram(inb.chatId, inb.messageId, reaction);
        }
        logMessage(inb.channel, inb.chatId, "agent", inb.role, "out", text);
      } else {
        logMessage(inb.channel, inb.chatId, "agent", inb.role, "out", `(${NOREPLY})`);
      }

      // Auto-compact long sessions — detached, never blocks the next message.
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

  // Roll a long conversation into a compact summary; the fresh session gets
  // it baked in at spawn — continuity without the context bloat.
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

  async function runSelfUpdate(say: (m: string) => Promise<unknown>): Promise<void> {
    const head = async () => (await sh("git", ["rev-parse", "HEAD"], 10000)).out.trim();
    const before = await head();
    const pull = await sh("git", ["pull", "--ff-only"], 120000);
    console.log("[self-update]", pull.out.slice(0, 300));
    if (pull.code !== 0) { await say("⚠️ Update failed: git pull could not fast-forward. Still running the old code."); return; }
    if ((await head()) === before) { await say("Already up to date."); return; }
    if (existsSync(join(ROOT, "tests"))) {
      const t = await sh(process.execPath, ["test"], 240000);
      if (t.code !== 0) {
        await sh("git", ["reset", "--keep", before], 10000);
        console.error("[self-update] tests failed, rolled back:", t.out.slice(-300));
        await say("⚠️ Tests failed on the new code. Rolled back, still running the old code.");
        return;
      }
    }
    process.exit(0); // watchdog respawns with the new code
  }

  function buildPrompt(inb: Inbound, attachments: Attachment[], dyn: string[]): string {
    const lines: string[] = [];
    if (dyn.length) lines.push("<context>", dyn.join("\n\n"), "</context>", "");
    // Sender name: sanitized AND wrapped — a display name can carry injected
    // instructions just like a message body can.
    const who = wrapUntrusted("sender-name", inb.senderName.replace(/[\r\n]/g, " ").slice(0, 64), 64);
    lines.push(
      `[${inb.channel} | from ${who} | ${inb.role}]` +
      `${inb.noReply ? " (event notification)" : ""}${inb.scheduledPrompt ? " (scheduled trigger)" : ""}`);
    // Everything that crossed the trust boundary is wrapped as untrusted
    // data; scheduled triggers are system-authored — trusted.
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

  return {
    enqueue: enqueueFn, enqueueMessage, deliver, compactSession, idle, track,
    sendByKey, confirmMessage,
  };
}

/** Admission gate shared by both intake paths: reply mode + stranger quota. */
export function admit(channel: "whatsapp" | "telegram", senderId: string):
  { ok: boolean; role: Role } {
  const adm = admitSender(channel, senderId);
  if (!adm.allowed) return { ok: false, role: adm.role };
  if (adm.stranger && !rateLimitStranger(`${channel}:${senderId}`)) return { ok: false, role: adm.role };
  return { ok: true, role: adm.role };
}

export function isStranger(channel: "whatsapp" | "telegram", senderId: string): boolean {
  return classifySender(channel, senderId) === null;
}
