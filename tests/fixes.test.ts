/**
 * fixes.test.ts — regressions: recall's time filter must run inside SQL, and a
 * mistyped /model must never be stored as a model id.
 */
import "./setup";
import { describe, expect, test } from "bun:test";
import { db, searchMessages } from "../src/db";
import { normalizeModel } from "../src/commands";

function logAt(chatId: string, ts: string, text: string, direction = "in"): void {
  const r = db().query(
    "INSERT INTO messages (ts, channel, chat_id, sender, role, direction, text) VALUES (?,?,?,?,?,?,?)",
  ).run(ts, "telegram", chatId, "u", "admin", direction, text);
  db().query(
    "INSERT INTO messages_fts (rowid, chat_key, ts, channel, sender_id, text) VALUES (?,?,?,?,?,?)",
  ).run(r.lastInsertRowid, `telegram:${chatId}`, ts, "telegram", "u", text);
}

describe("searchMessages time filter", () => {
  test("an old match is not crowded out by 200+ newer ones", () => {
    logAt("fx1", "2020-01-01 00:00:00", "zebra crossing notes");
    for (let i = 0; i < 230; i++) logAt("fx1", "2026-12-01 00:00:00", `zebra zebra zebra ${i}`);
    const hits = searchMessages('"zebra"', {
      channel: "telegram", chatId: "fx1", raw: true, before: Date.parse("2025-01-01T00:00:00Z"), limit: 5,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.ts).toBe("2020-01-01 00:00:00");
  });
});

describe("normalizeModel", () => {
  test("keeps aliases and real claude ids", () => {
    expect(normalizeModel("opus")).toBe("opus");
    expect(normalizeModel("best")).toBe("opus");
    expect(normalizeModel("claude-sonnet-4-5")).toBe("claude-sonnet-4-5");
  });
  test("rejects random words instead of storing them", () => {
    expect(normalizeModel("please")).toBeNull();
    expect(normalizeModel("")).toBeNull();
  });
});
