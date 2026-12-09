/**
 * tests/setup.ts — shared bootstrap. IMPORT IT FIRST in every test file: it
 * pins env to fresh temp dirs BEFORE any src module loads, so the suite never
 * touches real data/, brain/, uploads/, tokens, or the network.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "claudebun-test-"));
process.env.DATA_DIR = root;
process.env.UPLOADS_DIR = join(root, "uploads");

const brain = join(root, "brain");
mkdirSync(join(brain, "contacts"), { recursive: true });
process.env.BRAIN_DIR = brain;

/** Shared test identities (kept in sync with the ACCESS.json below). */
export const TG_ADMIN_ID = "7000000001";

const skills = join(root, "skills");
mkdirSync(skills, { recursive: true });
process.env.SKILLS_DIR = skills;

process.env.PORT = "0"; // ephemeral — never fight the live server for :4000
process.env.WEBHOOK_TOKEN = "test-hook-token";
process.env.TELEGRAM_BOT_TOKEN = "";
process.env.TELEGRAM_WEBHOOK_SECRET = "";
process.env.TELEGRAM_ACK_REACTION = "";
process.env.TELEGRAM_MODE = "poll";
process.env.CLAUDE_MODEL = "sonnet";
process.env.CHAT_MODEL = "haiku";
process.env.CLAUDE_BIN = "/nonexistent-claude"; // any accidental real run fails fast
process.env.CLAUDE_TIMEOUT_MS = "2000";
process.env.ACK_DELAY_MS = "30";
process.env.PROGRESS_EVERY_MS = "15";
process.env.SESSION_IDLE_MS = "600000";
process.env.SESSION_MAX = "4";
process.env.PROGRESS = "on";
process.env.TZ = "UTC";
process.env.GOWA_URL = "http://127.0.0.1:1"; // closed port: fire-and-forget calls fail instantly

writeFileSync(join(brain, "ACCESS.json"), JSON.stringify({
  admins: { whatsapp: ["1000000001"], telegram: [TG_ADMIN_ID] },
  guests: { whatsapp: [], telegram: [] },
  settings: { replyMode: "whitelist" },
}, null, 2));
writeFileSync(join(brain, "USER.md"), "- Test owner. Likes short replies.");
writeFileSync(join(brain, "MEMORY.md"), "- Test memory line.");
writeFileSync(join(brain, "STYLE.md"), "- test style rule");
writeFileSync(join(brain, "HEARTBEAT.md"), "1. nothing");

console.log(`[test setup] temp env: ${root}`);
