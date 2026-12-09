/**
 * watchdog.ts — runaway-session circuit breaker (ported from claudeclaw).
 *
 * Tracks consecutive TIMEOUTS per chat and trips a breaker when a
 * configurable threshold is exceeded. A chat whose turns keep timing out
 * (stuck loop, dying CLI, pathological task) would otherwise drain the
 * allowance all night: every message kills the session, restarts a fresh
 * one, and times out again. When tripped, model calls for that chat are
 * refused until the cooldown expires, /new is used, or a turn succeeds.
 *
 * All limits are env-configurable; tracking is in-memory (a restart clears
 * the counters — deliberate: the breaker protects against loops, not users).
 */
import { cfg } from "./config";

export interface WatchdogState {
  consecutiveTimeouts: number;
  /** epoch ms until which model calls for this chat are refused (0 = open). */
  trippedUntil: number;
}

const chats = new Map<string, WatchdogState>();

function state(chatKey: string): WatchdogState {
  let s = chats.get(chatKey);
  if (!s) {
    s = { consecutiveTimeouts: 0, trippedUntil: 0 };
    chats.set(chatKey, s);
  }
  return s;
}

/** True when the result of a turn was a harness-labeled timeout
 * (both the live-session and one-shot messages say "timed out after"). */
export function isTimeoutError(error: string | undefined): boolean {
  return Boolean(error?.match(/timed out after|timeout after/));
}

/** Record the outcome of one model turn for this chat. */
export function recordTurn(chatKey: string, timedOut: boolean, now = Date.now()): void {
  const s = state(chatKey);
  s.consecutiveTimeouts = timedOut ? s.consecutiveTimeouts + 1 : 0;
  if (!timedOut) s.trippedUntil = 0; // a healthy turn resets everything
  const max = cfg().watchdogMaxTimeouts;
  if (max > 0 && s.consecutiveTimeouts >= max) {
    s.trippedUntil = now + cfg().watchdogCooldownMs;
    s.consecutiveTimeouts = 0; // single-cycle breaker: count restarts after a trip
  }
}

/**
 * Returns the refusal message when the breaker is tripped for this chat,
 * or null when the chat is healthy. Call BEFORE invoking the model.
 */
export function watchdogBlocked(chatKey: string, now = Date.now()): string | null {
  const s = chats.get(chatKey);
  if (!s || !s.trippedUntil || s.trippedUntil <= now) return null;
  const wait = Math.max(1, Math.round((s.trippedUntil - now) / 60000));
  return [
    `⚠️ Circuit breaker: the last ${cfg().watchdogMaxTimeouts} turns here timed out, so I paused this chat for ${wait} more minute(s) instead of burning more quota.`,
    "Try /new for a fresh session, or just wait — normal service resumes automatically.",
  ].join("\n");
}

/** Manual reset (used by /new and /compact — a fresh session means a fresh start). */
export function watchdogReset(chatKey: string): void {
  chats.delete(chatKey);
}

/** Consecutive timeouts so far (for /status). */
export function watchdogCount(chatKey: string): number {
  return chats.get(chatKey)?.consecutiveTimeouts ?? 0;
}
