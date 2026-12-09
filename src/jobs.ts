/**
 * jobs.ts — background jobs. Long tasks run detached from the chat queue
 * (their own session chain, `chatKey#bg`), so the owner can keep talking
 * while the agent grinds. Started three ways:
 *   - the admin sends `/bg <task>`
 *   - Claude appends `BACKGROUND: <task>` to any reply (self-serve)
 *   - a pending row is replayed after a restart (durable: the job row is
 *     written on start, marked done on finish)
 * The chat gets an ack and a result message; progress lines are NOT spammed
 * here — that's what the live progress in the main chat is for.
 */
import { cfg } from "./config";
import { addTask, addPending, getSession, markPendingDone, setSession } from "./db";
import { extractSchedules } from "./scheduler";
import { redactSecrets } from "./guard";
import type { Role } from "./memory";
import type { ClaudeResult, ClaudeTurn } from "./claude";

export interface BgJob {
  channel: "whatsapp" | "telegram";
  chatId: string;
  role: Role;
  prompt: string;
}

interface Running {
  prompt: string;
  startedAt: number;
}

/** Max concurrent background jobs per chat (each holds a claude process). */
export const BG_MAX_PER_CHAT = 2;

const active = new Map<string, Running[]>();

export function listBgJobs(chatKey: string): Running[] {
  return active.get(chatKey) ?? [];
}

/** Wire-up the job runner needs from the server (injectable for tests). */
export interface BgDeps {
  run: (t: ClaudeTurn) => Promise<ClaudeResult>;
  send: (channel: "whatsapp" | "telegram", chatId: string, text: string) => Promise<void>;
}

export function startBgJob(
  d: BgDeps,
  chatKey: string,
  job: BgJob,
  pendingId?: number,
): boolean {
  const running = active.get(chatKey) ?? [];
  if (running.length >= BG_MAX_PER_CHAT) return false;
  const entry: Running = { prompt: job.prompt, startedAt: Date.now() };
  running.push(entry);
  active.set(chatKey, running);
  const finish = () => {
    const list = active.get(chatKey) ?? [];
    const i = list.indexOf(entry);
    if (i >= 0) list.splice(i, 1);
    if (!list.length) active.delete(chatKey);
    if (pendingId != null) markPendingDone(pendingId);
  };
  void (async () => {
    // Own session chain so the chat's conversation is never interleaved.
    const bgKey = `${chatKey}#bg`;
    try {
      const prev = getSession(bgKey);
      const res = await d.run({
        prompt: job.prompt,
        role: job.role,
        sessionId: prev?.session_id ?? null,
      });
      if (res.sessionId) {
        setSession(bgKey, res.sessionId, prev?.model ?? cfg().claudeModel,
          (prev?.turns ?? 0) + 1, prev?.summary ?? "");
      }
      if (res.error && !res.text) {
        await d.send(job.channel, job.chatId, "⚠️ Background task failed — try again.").catch(() => {});
        return;
      }
      // Follow-up jobs/schedules the agent created from the background run.
      const ex = extractSchedules(res.text || "");
      const notes: string[] = [];
      if (job.role === "admin") {
        for (const s of ex.schedules.slice(0, 5)) {
          const [channel, ...rest] = chatKey.split(":");
          addTask({ runAt: s.when.at, repeatMs: s.when.repeatMs, channel, chatId: rest.join(":"), prompt: s.prompt });
        }
        for (const bg of ex.background.slice(0, 1)) {
          if (startBgJob(d, chatKey, { ...job, prompt: bg })) {
            notes.push(`🛠 follow-up background: ${bg.slice(0, 60)}`);
          }
        }
        for (const b of ex.bad) notes.push(`⚠️ couldn't parse "${b}"`);
      }
      const text = redactSecrets(
        `✅ Background task done:\n\n${ex.text || "(no output)"}` +
        (notes.length ? "\n\n" + notes.join("\n") : ""),
      );
      await d.send(job.channel, job.chatId, text);
    } catch (err) {
      console.error(`[bg ${chatKey}]`, err);
      await d.send(job.channel, job.chatId, "⚠️ Background task crashed.").catch(() => {});
    } finally {
      finish();
    }
  })();
  return true;
}

/** Durable-start helper used by /bg and the BACKGROUND marker. */
export function startBgJobDurable(
  d: BgDeps,
  chatKey: string,
  job: BgJob,
): { started: boolean; pendingId?: number } {
  const pendingId = addPending(job.channel, job.chatId, JSON.stringify({ bgJob: job }));
  const started = startBgJob(d, chatKey, job, pendingId ?? undefined);
  if (!started && pendingId != null) markPendingDone(pendingId);
  return { started, pendingId: pendingId ?? undefined };
}
