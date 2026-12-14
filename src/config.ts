/**
 * config.ts — lazy configuration. Reads ROOT/.env into process.env once at
 * import (real environment always wins), then serves values via cfg().
 * Tests override paths by setting env vars before the first call.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

export const ROOT = resolve(dirname(dirname(import.meta.path)));

// Load ROOT/.env once; never override variables that are already set.
try {
  if (existsSync(join(ROOT, ".env"))) {
    for (const line of readFileSync(join(ROOT, ".env"), "utf8").split("\n")) {
      const m = line.replace(/\r$/, "").match(/^([A-Z0-9_]+)=(.*)$/);
      if (m && process.env[m[1]] === undefined) {
        process.env[m[1]] = m[2].replace(/^"(.*)"$/, "$1");
      }
    }
  }
} catch { /* unreadable .env — fall through to defaults */ }

export interface Config {
  port: number;
  host: string;
  webhookToken: string;
  telegramToken: string;
  telegramMode: "poll" | "webhook";
  telegramPublicUrl: string;
  telegramSecret: string;
  telegramAck: string;
  telegramApi: string;
  gowaUrl: string;
  gowaUser: string;
  gowaPass: string;
  gowaDevice: string;
  claudeBin: string;
  claudeModel: string;
  claudeTimeoutMs: number;
  claudeMaxTurns: number;
  /** fast model for clear chit-chat (routing) */
  chatModel: string;
  /** concurrent persistent sessions (LRU-evicted above this) */
  sessionMax: number;
  /** reap a session after this much idle */
  sessionIdleMs: number;
  /** send an "on it…" ack when a turn takes longer than this */
  ackDelayMs: number;
  /** min gap between progress notes */
  progressEveryMs: number;
  progressEnabled: boolean;
  dataDir: string;
  uploadsDir: string;
  brainDir: string;
  skillsDir: string;
  tz: string;
  /** Bash confirmation gate: every Bash tool call needs a chat "yes". */
  bashConfirm: boolean;
  /** How long to wait for the approval reply before denying (ms). */
  confirmTimeoutMs: number;
  /** Watchdog: trip the circuit breaker after N consecutive timeouts (0 = off). */
  watchdogMaxTimeouts: number;
  /** Watchdog: how long a tripped chat stays paused (ms). */
  watchdogCooldownMs: number;
}

/** Resolve a user-provided path against the repo root when relative. */
function p(root: string, v: string | undefined, fallback: string): string {
  const val = v && v.length ? v : fallback;
  return isAbsolute(val) ? val : join(root, val);
}

export function cfg(): Config {
  const env = process.env;
  const portNum = parseInt(env.PORT ?? "4000", 10);
  return {
    // 0 = ephemeral port (used by the test suite); NaN falls back to 4000
    port: Number.isFinite(portNum) && portNum >= 0 ? portNum : 4000,
    host: env.BIND_HOST ?? "0.0.0.0",
    webhookToken: env.WEBHOOK_TOKEN ?? "",
    telegramToken: env.TELEGRAM_BOT_TOKEN ?? "",
    telegramMode: env.TELEGRAM_MODE === "webhook" ? "webhook" : "poll",
    telegramPublicUrl: (env.TELEGRAM_PUBLIC_URL ?? "").replace(/\/+$/, ""),
    telegramSecret: env.TELEGRAM_WEBHOOK_SECRET ?? "",
    telegramAck: env.TELEGRAM_ACK_REACTION ?? "",
    telegramApi: (env.TELEGRAM_API_URL ?? "https://api.telegram.org").replace(/\/+$/, ""),
    gowaUrl: env.GOWA_URL ?? "http://127.0.0.1:3011",
    gowaUser: env.GOWA_BASIC_AUTH_USER ?? "",
    gowaPass: env.GOWA_BASIC_AUTH_PASSWORD ?? "",
    gowaDevice: env.GOWA_DEVICE_ID ?? "claude",
    claudeBin: env.CLAUDE_BIN ?? "claude",
    claudeModel: env.CLAUDE_MODEL ?? "sonnet",
    claudeTimeoutMs: parseInt(env.CLAUDE_TIMEOUT_MS ?? "600000", 10) || 600000,
    claudeMaxTurns: parseInt(env.CLAUDE_MAX_TURNS ?? "40", 10) || 40,
    chatModel: env.CHAT_MODEL ?? "haiku",
    sessionMax: Math.max(1, parseInt(env.SESSION_MAX ?? "6", 10) || 6),
    sessionIdleMs: Math.max(60_000, parseInt(env.SESSION_IDLE_MS ?? "1800000", 10) || 1_800_000),
    ackDelayMs: Math.max(0, parseInt(env.ACK_DELAY_MS ?? "15000", 10) || 15_000),
    progressEveryMs: parseInt(env.PROGRESS_EVERY_MS ?? "60000", 10) || 60_000,
    progressEnabled: env.PROGRESS !== "off",
    dataDir: p(ROOT, env.DATA_DIR, "data"),
    uploadsDir: p(ROOT, env.UPLOADS_DIR, "uploads"),
    brainDir: p(ROOT, env.BRAIN_DIR, "brain"),
    skillsDir: p(ROOT, env.SKILLS_DIR, "skills"),
    tz: env.TZ ?? "UTC",
    bashConfirm: env.BASH_CONFIRM !== "0",
    confirmTimeoutMs: parseInt(env.CONFIRM_TIMEOUT_MS ?? "240000", 10) || 240000,
    watchdogMaxTimeouts: Math.max(0, parseInt(env.WATCHDOG_MAX_TIMEOUTS ?? "3", 10) || 0),
    watchdogCooldownMs: parseInt(env.WATCHDOG_COOLDOWN_MS ?? "900000", 10) || 900000,
  };
}

export const VERSION = "1.6.0";
