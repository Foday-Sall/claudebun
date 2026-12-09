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
  /** One long-lived claude process per chat (stream-json) instead of a cold
   *  start per message. Auto-falls back to one-shot if the CLI can't do it. */
  claudePersistent: boolean;
  /** Kill warm idle sessions after this much inactivity (ms). */
  sessionIdleMs: number;
  /** Auto-route short chit-chat to chatModel with a low thinking budget. */
  autoModel: boolean;
  chatModel: string;
  chatThinkingTokens: number;
  /** Live progress updates while the agent works. */
  progressUpdates: boolean;
  progressDelayMs: number;
  progressEveryMs: number;
  /** Telegram: stream the answer into one message via edits. */
  telegramStream: boolean;
  dataDir: string;
  uploadsDir: string;
  brainDir: string;
  skillsDir: string;
  tz: string;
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
    webhookToken: env.WEBHOOK_TOKEN ?? "",
    telegramToken: env.TELEGRAM_BOT_TOKEN ?? "",
    telegramMode: env.TELEGRAM_MODE === "webhook" ? "webhook" : "poll",
    telegramPublicUrl: (env.TELEGRAM_PUBLIC_URL ?? "").replace(/\/+$/, ""),
    telegramSecret: env.TELEGRAM_WEBHOOK_SECRET ?? "",
    telegramAck: env.TELEGRAM_ACK_REACTION ?? "",
    telegramApi: "https://api.telegram.org",
    gowaUrl: env.GOWA_URL ?? "http://127.0.0.1:3011",
    gowaUser: env.GOWA_BASIC_AUTH_USER ?? "",
    gowaPass: env.GOWA_BASIC_AUTH_PASSWORD ?? "",
    gowaDevice: env.GOWA_DEVICE_ID ?? "claude",
    claudeBin: env.CLAUDE_BIN ?? "claude",
    claudeModel: env.CLAUDE_MODEL ?? "sonnet",
    claudeTimeoutMs: parseInt(env.CLAUDE_TIMEOUT_MS ?? "600000", 10) || 600000,
    claudeMaxTurns: parseInt(env.CLAUDE_MAX_TURNS ?? "40", 10) || 40,
    claudePersistent: env.CLAUDE_PERSISTENT !== "0",
    sessionIdleMs: parseInt(env.CLAUDE_SESSION_IDLE_MS ?? "600000", 10) || 600000,
    autoModel: env.AUTO_MODEL !== "0",
    chatModel: env.CHAT_MODEL ?? "haiku",
    chatThinkingTokens: parseInt(env.CHAT_THINKING_TOKENS ?? "4000", 10) || 0,
    progressUpdates: env.PROGRESS_UPDATES !== "0",
    progressDelayMs: parseInt(env.PROGRESS_DELAY_MS ?? "6000", 10) || 6000,
    progressEveryMs: parseInt(env.PROGRESS_EVERY_MS ?? "60000", 10) || 60000,
    telegramStream: env.TELEGRAM_STREAM !== "0",
    dataDir: p(ROOT, env.DATA_DIR, "data"),
    uploadsDir: p(ROOT, env.UPLOADS_DIR, "uploads"),
    brainDir: p(ROOT, env.BRAIN_DIR, "brain"),
    skillsDir: p(ROOT, env.SKILLS_DIR, "skills"),
    tz: env.TZ ?? "UTC",
  };
}

export const VERSION = "1.4.0";
