/**
 * memory-features.test.ts — months-old context survives pruning as digests,
 * recall surfaces it, and plain-language model switching stays anchored.
 */
import "./setup";
import { describe, expect, test } from "bun:test";
import { db, pruneRetention, searchDigests } from "../src/db";
import { formatRecall, recallFor } from "../src/memory";
import { modelIntent } from "../src/commands";

function logAt(chatId: string, ts: string, text: string): void {
  const r = db().query(
    "INSERT INTO messages (ts, channel, chat_id, sender, role, direction, text) VALUES (?,?,?,?,?,?,?)",
  ).run(ts, "telegram", chatId, "u", "admin", "in", text);
  db().query(
    "INSERT INTO messages_fts (rowid, chat_key, ts, channel, sender_id, text) VALUES (?,?,?,?,?,?)",
  ).run(r.lastInsertRowid, `telegram:${chatId}`, ts, "telegram", "u", text);
}

describe("monthly digests", () => {
  test("old months are rolled up before pruning and stay searchable", () => {
    process.env.MESSAGE_RETENTION_DAYS = "30";
    logAt("mf1", "2020-03-05 10:00:00", "We decided the invoice portal will use Postgres for storage");
    logAt("mf1", "2020-03-06 10:00:00", "Remember the supplier Okonkwo wants net-45 payment terms");
    logAt("mf1", new Date().toISOString().slice(0, 19).replace("T", " "), "fresh message about something else entirely today");
    pruneRetention();
    delete process.env.MESSAGE_RETENTION_DAYS;
    const left = db().query("SELECT COUNT(*) AS n FROM messages WHERE chat_id = 'mf1'").get() as { n: number };
    expect(left.n).toBe(1);
    const hits = searchDigests("telegram:mf1", '"postgres"');
    expect(hits).toHaveLength(1);
    expect(hits[0]!.period).toBe("2020-03");
  });

  test("recall brings back the digest for an old topic", () => {
    const lines = recallFor("telegram", "mf1", "what storage did we pick for the invoice portal?");
    expect(lines.some((l) => l.kind === "digest")).toBe(true);
    expect(formatRecall(lines)).toContain("2020-03 summary");
  });

  test("another chat never sees it", () => {
    expect(searchDigests("telegram:someone-else", '"postgres"')).toHaveLength(0);
  });
});

describe("modelIntent", () => {
  test("understands plain-language switches", () => {
    expect(modelIntent("change model to opus")).toBe("opus");
    expect(modelIntent("Please switch to haiku")).toBe("haiku");
    expect(modelIntent("use sonnet")).toBe("sonnet");
    expect(modelIntent("change model")).toBe("");
  });
  test("ignores normal sentences", () => {
    expect(modelIntent("use the stairs please")).toBeNull();
    expect(modelIntent("can you change the model of the invoice table to add a column")).toBeNull();
    expect(modelIntent("/model opus")).toBeNull();
  });
});
