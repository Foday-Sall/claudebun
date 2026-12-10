/**
 * scheduler-loop.ts — fires due SCHEDULE tasks into their chat's serial
 * queue. A task whose sender is no longer admitted fails immediately.
 */
import { claimTask, dueTasks, finishTask, recoverRunningTasks } from "./db";
import { admitSender } from "./memory";
import { SCHEDULER_TICK_MS } from "./scheduler";
import type { Inbound } from "./pipeline";

export function startSchedulerLoop(
  enqueue: (chatKey: string, fn: () => Promise<void>) => void,
  deliver: (inb: Inbound) => Promise<void>,
): Timer {
  recoverRunningTasks();
  return setInterval(() => {
    for (const t of dueTasks(Date.now())) {
      const chatKey = `${t.channel}:${t.chat_id}`;
      const adm = admitSender(t.channel as "whatsapp" | "telegram", t.chat_id);
      const role = adm.role; // revoked users keep guest at most
      if (!adm.allowed) { finishTask(t.id, "failed", "sender not admitted", t.repeat_ms); continue; }
      if (!claimTask(t.id)) continue; // already running — never fire twice
      enqueue(chatKey, async () => {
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
  }, SCHEDULER_TICK_MS).unref?.() as Timer;
}
