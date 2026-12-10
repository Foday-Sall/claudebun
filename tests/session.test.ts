/**
 * session.test.ts — the persistent session manager against a FAKE claude CLI
 * (a bash script speaking stream-json). Verifies: warm reuse across turns,
 * progress events, tree-kill on timeout, respawn-with-resume on upgrade, and
 * the broken-resume retry. No real claude, no network.
 */
import "./setup";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeSessionManager } from "../src/session";

const dir = mkdtempSync(join(tmpdir(), "fake-claude-"));
const bin = join(dir, "claude");
const logFile = join(dir, "log");

function writeFake(mode: string) {
  // FAKE_MODE drives behavior: "" (default) reply per message, "tools" emit a
  // tool_use first, "hang" never answer, "badresume" fail on --resume.
  writeFileSync(bin, [
    "#!/usr/bin/env bash",
    `LOG="${logFile}"`,
    `echo "start $*" >> "$LOG"`,
    `if [ "$FAKE_MODE" = "badresume" ] && [[ "$*" == *"--resume"* ]]; then`,
    `  echo "Error: No conversation found for session dead-sid" >&2`,
    `  exit 1`,
    `fi`,
    `if [ "$FAKE_MODE" = "hang" ]; then`,
    `  read -r _line; sleep 300; exit 0`,
    `fi`,
    `n=0`,
    `while IFS= read -r line; do`,
    `  n=$((n+1))`,
    `  printf '%s\\n' '{"type":"system","subtype":"init","session_id":"fake-sid"}'`,
    `  if [ "$FAKE_MODE" = "tools" ]; then`,
    `    printf '%s\\n' '{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"npm test"}}]}}'`,
    `  fi`,
    `  printf '{"type":"result","subtype":"success","result":"pong-%s","session_id":"fake-sid","is_error":false}\\n' "$n"`,
    `done`,
    `echo "clean-exit" >> "$LOG"`,
  ].join("\n"));
  chmodSync(bin, 0o755);
}

const managers: ClaudeSessionManager[] = [];
function newManager(): ClaudeSessionManager {
  const m = new ClaudeSessionManager();
  managers.push(m);
  return m;
}

const logLines = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").filter(Boolean) : []);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(() => {
  process.env.CLAUDE_BIN = bin;
  process.env.CLAUDE_TIMEOUT_MS = "1200";
  writeFake("");
});

afterEach(() => {
  for (const m of managers.splice(0)) m.killAll();
  process.env.FAKE_MODE = "";
  writeFake("");
  writeFileSync(logFile, ""); // fresh spawn log per test
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  process.env.CLAUDE_BIN = "/nonexistent-claude";
});

describe("ClaudeSessionManager", () => {
  test("two turns run through ONE warm process (no cold start)", async () => {
    const m = newManager();
    const r1 = await m.run("wa:1", { prompt: "msg one", role: "admin", staticContext: "CTX" });
    const r2 = await m.run("wa:1", { prompt: "msg two", role: "admin", staticContext: "CTX" });
    expect(r1.text).toBe("pong-1");
    expect(r2.text).toBe("pong-2");
    expect(logLines().filter((l) => l.startsWith("start")).length).toBe(1); // one spawn only
    expect(m.peek("wa:1")?.sessionId).toBe("fake-sid");
  });

  test("tool_use events stream back as progress notes", async () => {
    process.env.FAKE_MODE = "tools";
    const notes: string[] = [];
    const m = newManager();
    const r = await m.run("wa:2", {
      prompt: "do work", role: "admin", staticContext: "CTX",
      onProgress: (n) => notes.push(n),
    });
    expect(r.text).toBe("pong-1");
    expect(notes).toContain("Bash: npm test");
  });

  test("a hung turn times out, kills the process tree, and reports it", async () => {
    process.env.FAKE_MODE = "hang";
    process.env.CLAUDE_TIMEOUT_MS = "500";
    const m = newManager();
    const r = await m.run("wa:3", { prompt: "hang please", role: "admin", staticContext: "CTX" });
    expect(r.error ?? "").toContain("timed out");
    expect(m.peek("wa:3")).toBeNull(); // session gone
    process.env.CLAUDE_TIMEOUT_MS = "1200";
  });

  test("model upgrade respawns with --resume (continuity kept)", async () => {
    const m = newManager();
    await m.run("wa:4", { prompt: "hi", role: "admin", model: "haiku", staticContext: "CTX" });
    const r = await m.run("wa:4", {
      prompt: "now do the hard thing", role: "admin", model: "opus",
      sessionId: "fake-sid", staticContext: "CTX",
    });
    expect(r.text).toBe("pong-1");
    const starts = logLines().filter((l) => l.startsWith("start"));
    expect(starts.length).toBe(2);
    expect(starts[1]).toContain("--resume");
    expect(starts[1]).toContain("--model");
    expect(starts[1]).toContain("opus");
  });

  test("a broken resume id retries once with a fresh session", async () => {
    process.env.FAKE_MODE = "badresume";
    const m = newManager();
    const r = await m.run("wa:5", {
      prompt: "hello", role: "admin", sessionId: "dead-sid", staticContext: "CTX",
    });
    expect(r.text).toBe("pong-1");
    const starts = logLines().filter((l) => l.startsWith("start"));
    expect(starts.length).toBe(2);
    expect(starts[0]).toContain("--resume");
    expect(starts[1]).not.toContain("--resume");
  });

  test("killChat drops the session; next message respawns", async () => {
    const m = newManager();
    await m.run("wa:6", { prompt: "one", role: "admin", staticContext: "CTX" });
    expect(m.peek("wa:6")).not.toBeNull();
    m.killChat("wa:6");
    expect(m.peek("wa:6")).toBeNull();
    const r = await m.run("wa:6", { prompt: "two", role: "admin", staticContext: "CTX" });
    expect(r.text).toBe("pong-1");
    expect(logLines().filter((l) => l.startsWith("start")).length).toBe(2);
  });
});
