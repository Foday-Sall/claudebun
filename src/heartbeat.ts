/**
 * heartbeat.ts — scheduled self-check. Runs the brain/HEARTBEAT.md checklist
 * through Claude (admin tools), then reports one line to every admin on both
 * channels: "OK: …" or "ALERT: …".
 */
import { runClaude } from "./claude";
import { logMessage, pruneQueue, pruneRetention } from "./db";
import { loadAccess, loadBrain } from "./memory";
import { redactSecrets } from "./guard";
import { sendTelegram } from "./channels/telegram";
import { sendWhatsApp } from "./channels/whatsapp";

/**
 * The chat where heartbeat Bash-confirmation requests land: the first admin
 * (WhatsApp preferred, else Telegram). Every Bash tool call — including
 * these scheduled ones — needs the owner's "yes" in a chat (harness gate).
 */
function heartbeatChatKey(): string | undefined {
  const a = loadAccess();
  if (a.admins.whatsapp.length) return `whatsapp:${a.admins.whatsapp[0]}`;
  if (a.admins.telegram.length) return `telegram:${a.admins.telegram[0]}`;
  return undefined;
}

export async function runHeartbeat(): Promise<string> {
  pruneQueue();
  pruneRetention();
  const brain = loadBrain();
  if (!brain.heartbeat.trim()) return ""; // nothing to check: no model call
  const prompt = [
    "This is a scheduled heartbeat tick. Run the checks in brain/HEARTBEAT.md now,",
    "using your tools (Bash curl etc.). Then reply with EXACTLY one line, either:",
    '  OK: <short summary of what you checked>',
    '  ALERT: <what is wrong and what you did about it>',
    "",
    "Checklist:",
    brain.heartbeat || "(brain/HEARTBEAT.md is empty — nothing to check)",
  ].join("\n");

  const result = await runClaude({ prompt, role: "admin", model: process.env.HEARTBEAT_MODEL ?? "haiku", chatKey: heartbeatChatKey() });
  const line = redactSecrets(
    result.text.split("\n").find((l) => /^(OK|ALERT)\b/i.test(l.trim())) ?? result.text.trim(),
  );

  logMessage("system", "heartbeat", "agent", "admin", "out", line || "(no output)");

  if (line) {
    const access = loadAccess();
    await Promise.allSettled([
      ...access.admins.whatsapp.map((phone) => sendWhatsApp(phone, line)),
      ...access.admins.telegram.map((id) => sendTelegram(id, line)),
    ]);
  }
  console.log(`[heartbeat] ${line || "(no output)"}`);
  return line;
}

export function heartbeatCronExpression(): string {
  const mins = Math.max(5, parseInt(process.env.HEARTBEAT_INTERVAL_MIN ?? "60", 10) || 60);
  if (60 % mins === 0) return `*/${Math.min(60, mins)} * * * *`;
  return "0 * * * *"; // hourly fallback for odd intervals
}
