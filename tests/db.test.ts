/**
 * db.test.ts — storage units: facts upsert/search, sessions, tasks, and the
 * durable queue round-trip (enqueue → pending → finish, plus dedupe).
 */
import "./setup";
import { describe, expect, test } from "bun:test";
import {
  addTask, cancelTask, dueTasks, enqueueRow, finishQueueRow, finishTask, getFact,
  pendingQueueRows, pendingTasks, searchFacts, setFact, getSession, setSession,
  setSummary, bumpTurns, logMessage, searchMessages,
} from "../src/db";

describe("facts", () => {
  test("add is an upsert; search finds by key and value", () => {
    setFact("db-test-key", "first value");
    setFact("db-test-key", "second value");
    expect(getFact("db-test-key")!.value).toBe("second value");
    setFact("db-other", "the lighthouse coordinates");
    expect(searchFacts("lighthouse").length).toBe(1);
    expect(searchFacts("db-test-key")[0]!.value).toBe("second value");
  });
});

describe("sessions", () => {
  test("setSession/bumpTurns/setSummary round-trip", () => {
    const key = "db-test:sess";
    setSession(key, "sid-a", "sonnet", 1, "");
    expect(getSession(key)!.session_id).toBe("sid-a");
    expect(bumpTurns(key)).toBe(2);
    setSummary(key, "the summary");
    const s = getSession(key)!;
    expect(s.session_id).toBeNull();
    expect(s.turns).toBe(0);
    expect(s.summary).toBe("the summary");
  });
});

describe("tasks", () => {
  test("add → due → finish (one-shot) and recurring roll-forward", () => {
    const now = Date.now();
    addTask({ runAt: now - 1000, channel: "db-test", chatId: "c1", prompt: "run me" });
    addTask({ runAt: now - 1000, repeatMs: 60000, channel: "db-test", chatId: "c1", prompt: "repeat me" });
    const due = dueTasks(now, "db-test:c1");
    expect(due.length).toBe(2);
    const oneShot = due.find((t) => t.prompt === "run me")!;
    const recurring = due.find((t) => t.prompt === "repeat me")!;
    finishTask(oneShot.id, "done", "fired", null);
    finishTask(recurring.id, "done", "fired", 60000);
    expect(dueTasks(now, "db-test:c1").length).toBe(0); // recurring rolled into the future
    expect(pendingTasks("db-test:c1").length).toBe(1); // but still pending
    expect(pendingTasks("db-test:c1")[0]!.prompt).toBe("repeat me");
    expect(cancelTask(recurring.id, "db-test:c1")).toBe(true);
    expect(pendingTasks("db-test:c1").length).toBe(0);
  });
});

describe("durable queue", () => {
  test("enqueue → pending → done keeps the dedupe ledger", () => {
    const id = enqueueRow("db-test:q", { hello: "world" }, "db-test:q:1")!;
    expect(id).toBeGreaterThan(0);
    expect(pendingQueueRows().some((r) => r.id === id)).toBe(true);
    finishQueueRow(id);
    expect(pendingQueueRows().some((r) => r.id === id)).toBe(false);
    // the done row still guards the dedupe key — redelivery stays a no-op
    expect(enqueueRow("db-test:q", { hello: "again" }, "db-test:q:1")).toBeNull();
  });

  test("duplicate dedupe key is rejected (idempotent redelivery)", () => {
    const first = enqueueRow("db-test:q", { n: 1 }, "db-test:q:dup");
    const second = enqueueRow("db-test:q", { n: 2 }, "db-test:q:dup");
    expect(first).not.toBeNull();
    expect(second).toBeNull(); // the redelivery is a no-op
    finishQueueRow(first!);
  });
  test("payload survives JSON serialization exactly", () => {
    const payload = {
      channel: "whatsapp", chatId: "123@s.whatsapp.net", senderId: "123@s.whatsapp.net",
      senderName: "Test", role: "admin", text: "hello\nmultiline", media: [],
      quote: "earlier", noReply: false, scheduledPrompt: undefined,
    };
    const id = enqueueRow("db-test:q2", payload)!;
    const row = pendingQueueRows().find((r) => r.id === id)!;
    expect(JSON.parse(row.payload)).toEqual(payload);
    finishQueueRow(id);
  });
});

describe("chat-scoped message search (FTS v3: filter inside MATCH)", () => {
  test("channel+chatId search returns ONLY that chat's rows", () => {
    logMessage("telegram", "111", "alice", "admin", "in", "deploy the kubernetes cluster");
    logMessage("telegram", "222", "bob", "admin", "in", "deploy the flaky database");
    const mine = searchMessages("deploy", { channel: "telegram", chatId: "111" });
    expect(mine).toHaveLength(1);
    expect(mine[0]!.chat_key).toBe("telegram:111");
    expect(mine[0]!.text).toContain("kubernetes");
    expect(searchMessages("flaky", { channel: "telegram", chatId: "111" })).toHaveLength(0);
  });

  test("all-chats search (no channel) still sees everything", () => {
    expect(searchMessages("deploy").length).toBeGreaterThanOrEqual(2);
  });

  test("chatId without channel still filters (LIKE fallback)", () => {
    const mine = searchMessages("deploy", { chatId: "222" });
    expect(mine).toHaveLength(1);
    expect(mine[0]!.chat_key).toBe("telegram:222");
  });
});
