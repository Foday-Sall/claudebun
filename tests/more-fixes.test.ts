/**
 * more-fixes.test.ts — guest search stays inside the exact chat, recurring
 * tasks skip missed slots instead of bursting, pending count is uncapped,
 * and default retention never deletes messages.
 */
import "./setup";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireDaemonLock } from "../src/enforce";
import {
  addTask, countPendingTasks, db, dueTasks, finishTask, logMessage, pruneRetention, searchMessages,
} from "../src/db";

describe("search scoping", () => {
  test("chat 11 cannot read chat 111", () => {
    logMessage("telegram", "111", "u", "guest", "in", "walrus secret plans");
    expect(searchMessages("walrus", { chatId: "11" })).toHaveLength(0);
    expect(searchMessages("walrus", { channel: "telegram", chatId: "11" })).toHaveLength(0);
    expect(searchMessages("walrus", { chatId: "111" })).toHaveLength(1);
  });
});

describe("recurring tasks", () => {
  test("after downtime the next run is in the future, not a catch-up burst", () => {
    const now = Date.now();
    const t = addTask({ runAt: now - 10 * 3_600_000, repeatMs: 3_600_000, channel: "mf", chatId: "r1", prompt: "hourly" });
    finishTask(t.id, "done", "fired", 3_600_000, now);
    expect(dueTasks(now, "mf:r1")).toHaveLength(0);
    const runAt = (db().query("SELECT run_at FROM tasks WHERE id = ?").get(t.id) as { run_at: number }).run_at;
    expect(runAt).toBeGreaterThan(now);
    expect(runAt - now).toBeLessThanOrEqual(3_600_000);
  });

  test("pending count is not capped at 50", () => {
    for (let i = 0; i < 60; i++) addTask({ runAt: Date.now() + 1e9, channel: "mf", chatId: "cap", prompt: `p${i}` });
    expect(countPendingTasks("mf:cap")).toBe(60);
  });
});

describe("retention default", () => {
  test("keeps every message when MESSAGE_RETENTION_DAYS is unset", () => {
    db().query("INSERT INTO messages (ts, channel, chat_id, sender, role, direction, text) VALUES (?,?,?,?,?,?,?)")
      .run("2001-01-01 00:00:00", "telegram", "keep1", "u", "admin", "in", "very old but important");
    delete process.env.MESSAGE_RETENTION_DAYS;
    pruneRetention();
    const n = (db().query("SELECT COUNT(*) AS n FROM messages WHERE chat_id = 'keep1'").get() as { n: number }).n;
    expect(n).toBe(1);
  });
});

describe("daemon lock", () => {
  test("first start on a fresh install (no data dir yet) takes the lock", () => {
    const lockPath = join(mkdtempSync(join(tmpdir(), "lock-")), "not-created-yet", "daemon.lock");
    const release = acquireDaemonLock(lockPath);
    expect(release).not.toBeNull();
    release!();
  });
});
