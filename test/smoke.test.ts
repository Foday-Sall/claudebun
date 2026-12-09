import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Point config at a throwaway brain/ and data/ before any module reads it.
const dir = mkdtempSync(join(tmpdir(), "claudebun-test-"));
mkdirSync(join(dir, "brain"), { recursive: true });
process.env.BRAIN_DIR = join(dir, "brain");
process.env.DATA_DIR = join(dir, "data");
process.env.TEST_API_TOKEN = "abcdefgh12345678";
writeFileSync(join(dir, "brain", "ACCESS.json"), JSON.stringify({
  admins: { whatsapp: ["221771234567"], telegram: ["111"] },
  guests: { whatsapp: [], telegram: [] },
  settings: { replyMode: "whitelist" },
}));

const { redactSecrets } = await import("../src/guard");
const { buildClaudeArgs } = await import("../src/claude");
const { parseWhen } = await import("../src/scheduler");
const { classifySender } = await import("../src/memory");
const { logMessage, searchMessages, closeDb } = await import("../src/db");

test("env secrets are redacted in plain and base64 form", () => {
  expect(redactSecrets("token abcdefgh12345678 ok")).not.toContain("abcdefgh12345678");
  const b64 = Buffer.from("abcdefgh12345678").toString("base64");
  expect(redactSecrets(`x ${b64} y`)).not.toContain(b64);
});

test("guest turns get no tools", () => {
  const args = buildClaudeArgs({ prompt: "hi", role: "guest" });
  expect(args.some((a) => a.startsWith("--disallowedTools="))).toBe(true);
  expect(args).not.toContain("--allowedTools");
});

test("admin turns keep the admin allow-list", () => {
  const args = buildClaudeArgs({ prompt: "hi", role: "admin" });
  const i = args.indexOf("--allowedTools");
  expect(i).toBeGreaterThan(-1);
  expect(args[i + 1]).toContain("Bash");
});

test("schedules under 5 minutes are refused", () => {
  expect(parseWhen("every 30s")).toBeNull();
  expect(parseWhen("every 10m")).not.toBeNull();
});

test("WhatsApp admin needs the full number", () => {
  expect(classifySender("whatsapp", "221771234567@s.whatsapp.net")).toBe("admin");
  expect(classifySender("whatsapp", "1234567@s.whatsapp.net")).toBeNull();
});

test("recall search is scoped to one chat", () => {
  logMessage("telegram", "1", "a", "admin", "in", "zebra crossing one");
  logMessage("telegram", "2", "b", "guest", "in", "zebra crossing two");
  const hits = searchMessages("zebra", { chatId: "1" });
  expect(hits.length).toBe(1);
  expect(hits[0].chat_id).toBe("1");
});

afterAll(() => closeDb());
