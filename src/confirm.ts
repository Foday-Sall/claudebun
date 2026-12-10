/**
 * confirm.ts — chat-side Bash confirmation state (harness-level enforcement).
 *
 * When the agent (admin session) wants to run a Bash command, the
 * PreToolUse hook (src/hooks/bash-confirm.ts) asks THIS server, which sends
 * the owner a chat message; the command only runs after an explicit reply
 * ("yes" / "y" / "approve"). No reply within CONFIRM_TIMEOUT_MS → denied.
 * "yes all" additionally auto-approves Bash in that chat for 10 minutes.
 *
 * This store is in-memory on purpose: if the server restarts mid-request the
 * hook's poll fails → deny (fail closed), never an unconfirmed execution.
 */

export type ConfirmDecision = "allow" | "deny";

export interface PendingConfirm {
  id: string;
  chatKey: string;
  command: string;
  description?: string;
  createdAt: number;
  state: "pending" | "allowed" | "denied" | "timeout";
}

const pendings = new Map<string, PendingConfirm>();
/** chatKey → epoch ms until which Bash calls are auto-approved ("yes all"). */
const autoUntil = new Map<string, number>();

export const AUTO_APPROVE_WINDOW_MS = 10 * 60_000;

let seq = 0;
export function createConfirm(chatKey: string, command: string, description?: string): PendingConfirm {
  const id = `c${Date.now().toString(36)}-${(seq++).toString(36)}`;
  const p: PendingConfirm = { id, chatKey, command, description, createdAt: Date.now(), state: "pending" };
  pendings.set(id, p);
  reapStale();
  return p;
}

export function getConfirm(id: string): PendingConfirm | undefined {
  return pendings.get(id);
}

export function resolveConfirm(
  id: string,
  decision: "allowed" | "denied" | "timeout",
): PendingConfirm | undefined {
  const p = pendings.get(id);
  if (!p || p.state !== "pending") return p;
  p.state = decision;
  return p;
}

/** Oldest still-pending confirmation for a chat (or null). */
export function pendingForChat(chatKey: string): PendingConfirm | null {
  let oldest: PendingConfirm | null = null;
  for (const p of pendings.values()) {
    if (p.chatKey === chatKey && p.state === "pending" && (!oldest || p.createdAt < oldest.createdAt)) {
      oldest = p;
    }
  }
  return oldest;
}

export function pendingCount(chatKey: string): number {
  let n = 0;
  for (const p of pendings.values()) {
    if (p.chatKey === chatKey && p.state === "pending") n++;
  }
  return n;
}

/** "yes all": approve every pending request and open the auto-approve window. */
export function approveAll(chatKey: string, now = Date.now()): number {
  let n = 0;
  for (const p of pendings.values()) {
    if (p.chatKey === chatKey && p.state === "pending") { p.state = "allowed"; n++; }
  }
  autoUntil.set(chatKey, now + AUTO_APPROVE_WINDOW_MS);
  return n;
}

/** True when a prior "yes all" is still in effect for this chat. */
export function autoApproved(chatKey: string, now = Date.now()): boolean {
  const until = autoUntil.get(chatKey) ?? 0;
  if (until > now) return true;
  if (until) autoUntil.delete(chatKey);
  return false;
}

export function autoApproveRemainingMs(chatKey: string, now = Date.now()): number {
  return Math.max(0, (autoUntil.get(chatKey) ?? 0) - now);
}

/** Mark pendings as timed out; returns them (the caller notifies the user). */
export function expireStale(timeoutMs: number, now = Date.now()): PendingConfirm[] {
  const out: PendingConfirm[] = [];
  for (const p of pendings.values()) {
    if (p.state === "pending" && now - p.createdAt > timeoutMs) {
      p.state = "timeout";
      out.push(p);
    }
  }
  return out;
}

function reapStale(now = Date.now()): void {
  // keep resolved entries around briefly for polling, then drop
  if (pendings.size < 256) return;
  for (const [id, p] of pendings) {
    if (p.state !== "pending" && now - p.createdAt > 120_000) pendings.delete(id);
  }
}

/**
 * Classify a chat reply as a confirmation answer. Only short, unambiguous
 * lead words count — ordinary conversation is never swallowed. Returns null
 * when the text is not a confirmation (message flows to the model normally).
 */
export function parseConfirmReply(text: string): "yes" | "no" | "all" | null {
  const t = text.trim().toLowerCase();
  if (!t || t.length > 40 || t.startsWith("/")) return null;
  if (/^(yes all|all|approve all|confirm all)\b/.test(t)) return "all";
  if (/^(no|deny|stop|reject|abort|cancel|don'?t|do not)\b/.test(t)) return "no";
  if (/^(yes|y|approve|approved|confirm|go|go ahead|run it|do it)\b/.test(t)) return "yes";
  return null;
}

/** Test-only: wipe the module-global state so tests start clean. */
export function __resetForTests(): void {
  pendings.clear();
  autoUntil.clear();
}
