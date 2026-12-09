/**
 * db.ts — bun:sqlite storage at data/agent.db.
 *  - messages:      every inbound/outbound message (audit + stats)
 *  - messages_fts:  FTS5 index over (chat_id, ts, channel, sender, text)
 *  - facts:         exact key→value memory (numbers, names, configs, preferences)
 *  - sessions:      per-chat Claude session id + model + turns + auto-summary
 *  - tasks:         scheduled triggers ("remind me in 5m", "daily 09:00")
 *  - uploads:       every file a chat has sent the agent (path, kind, caption)
 *  - meta:          small key/value (telegram update offset, …)
 */
import { mkdirSync } from "node:fs";
import { Database } from "bun:sqlite";
import { cfg } from "./config";

let handle: Database | null = null;

export function db(): Database {
  if (handle) return handle;
  const c = cfg();
  mkdirSync(c.dataDir, { recursive: true });
  handle = new Database(`${c.dataDir}/agent.db`);
  handle.exec("PRAGMA journal_mode = WAL;");
  handle.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL DEFAULT (datetime('now')),
      channel TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      sender TEXT NOT NULL,
      role TEXT NOT NULL,
      direction TEXT NOT NULL,
      text TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      chat_id, ts, channel, sender_id, text, tokenize = 'unicode61'
    );
    CREATE TABLE IF NOT EXISTS facts (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS sessions (
      chat_key TEXT PRIMARY KEY,
      session_id TEXT,
      model TEXT,
      turns INTEGER NOT NULL DEFAULT 0,
      summary TEXT NOT NULL DEFAULT '',
      updated TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_ts TEXT NOT NULL DEFAULT (datetime('now')),
      run_at INTEGER NOT NULL,
      repeat_ms INTEGER,
      channel TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      last_result TEXT
    );
    CREATE TABLE IF NOT EXISTS uploads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL DEFAULT (datetime('now')),
      channel TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      path TEXT NOT NULL,
      name TEXT,
      kind TEXT,
      size INTEGER,
      caption TEXT
    );
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pending_msgs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL DEFAULT (datetime('now')),
      channel TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      tg_update_id INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS pending_msgs_tg
      ON pending_msgs(tg_update_id) WHERE tg_update_id IS NOT NULL;
  `);
  migrate(handle);
  return handle;
}

/** One-time upgrades for databases created by older versions. */
function migrate(d: Database): void {
  // sessions.turns / sessions.summary (v1.1)
  const cols = (d.query("PRAGMA table_info(sessions)").all() as { name: string }[]).map((r) => r.name);
  if (!cols.includes("turns")) d.exec("ALTER TABLE sessions ADD COLUMN turns INTEGER NOT NULL DEFAULT 0");
  if (!cols.includes("summary")) d.exec("ALTER TABLE sessions ADD COLUMN summary TEXT NOT NULL DEFAULT ''");
  // sessions.model_pinned (v1.4): /model pins a chat; unpinned chats let the
  // runtime route chit-chat to the fast model automatically.
  if (!cols.includes("model_pinned")) d.exec("ALTER TABLE sessions ADD COLUMN model_pinned INTEGER NOT NULL DEFAULT 0");
  // messages_fts v1 (channel, sender_id, text) → v2 (chat_id, ts, channel, sender_id, text)
  const ftsCols = d.query("PRAGMA table_info(messages_fts)").all() as { name: string }[];
  if (ftsCols.length && !ftsCols.some((c) => c.name === "chat_id")) {
    d.exec("DROP TABLE messages_fts");
    d.exec("CREATE VIRTUAL TABLE messages_fts USING fts5(chat_id, ts, channel, sender_id, text, tokenize = 'unicode61')");
    d.exec("INSERT INTO messages_fts (chat_id, ts, channel, sender_id, text) SELECT chat_id, ts, channel, sender, text FROM messages");
  }
}

// -------------------------------------------------------------------- facts --

export interface FactRow { key: string; value: string; updated: string }

/** Upsert one fact (key is the identity — O(log n) B-tree lookup on the PK). */
export function setFact(key: string, value: string): void {
  db().query(`
    INSERT INTO facts (key, value, updated) VALUES (?,?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated = datetime('now')
  `).run(key.trim().slice(0, 120), value.trim().slice(0, 2000));
}

export function getFact(key: string): FactRow | null {
  return db().query("SELECT key, value, updated FROM facts WHERE key = ?")
    .get(key.trim()) as FactRow | null;
}

export function delFact(key: string): boolean {
  return db().query("DELETE FROM facts WHERE key = ?").run(key.trim()).changes === 1;
}

export function listFacts(): FactRow[] {
  return db().query("SELECT key, value, updated FROM facts ORDER BY updated DESC, key")
    .all() as FactRow[];
}

/** Case-insensitive substring search over values (facts stay small; exact keys use the PK). */
export function searchFacts(term: string, limit = 10): FactRow[] {
  const t = `%${term.replace(/[\\%_]/g, (m) => "\\" + m).trim()}%`;
  if (t === "%%") return [];
  return db().query(`
    SELECT key, value, updated FROM facts
    WHERE key LIKE ? ESCAPE '\\' OR value LIKE ? ESCAPE '\\'
    ORDER BY updated DESC LIMIT ?
  `).all(t, t, limit) as FactRow[];
}

/**
 * All facts as a prompt block, newest first, hard-capped at `budget` chars so
 * context stays bounded no matter how many facts pile up.
 */
export function factsSnapshot(budget = 1200): string {
  const lines: string[] = [];
  let n = 0;
  for (const f of listFacts()) {
    const line = `- ${f.key}: ${f.value}`;
    if (n + line.length > budget) break;
    lines.push(line);
    n += line.length + 1;
  }
  return lines.join("\n");
}

// ------------------------------------------------------------------ messages --

/** SQLite-style UTC timestamp "YYYY-MM-DD HH:MM:SS" for right now. */
function nowTs(): string {
  return new Date().toISOString().slice(0, 19).replace("T", " ");
}

/** Store one message row + its FTS index entry. */
export function logMessage(
  channel: string, chatId: string, sender: string,
  role: string, direction: "in" | "out", text: string,
): void {
  const d = db();
  const ts = nowTs();
  d.query(
    "INSERT INTO messages (ts, channel, chat_id, sender, role, direction, text) VALUES (?,?,?,?,?,?,?)",
  ).run(ts, channel, chatId, sender, role, direction, text);
  d.query(
    "INSERT INTO messages_fts (chat_id, ts, channel, sender_id, text) VALUES (?,?,?,?,?)",
  ).run(chatId, ts, channel, sender, text);
}

/**
 * Full-text search across everything the agent has ever sent/received.
 * Phrase-quotes the query so colons/hyphens in raw input are never parsed
 * as FTS5 column filters / operators.
 */
export interface SearchOptions {
  chatId?: string;
  limit?: number;
  /** Only rows strictly older than this epoch ms (recall excludes the live conversation). */
  before?: number;
  /** Query is already valid FTS5 syntax (e.g. `"a" OR "b"`) — pass through verbatim. */
  raw?: boolean;
}

export interface SearchHit {
  chat_id: string; ts: string; channel: string; sender_id: string; text: string;
}

export function searchMessages(query: string, opts: SearchOptions = {}): SearchHit[] {
  // Phrase-quote raw user input so colons/hyphens are never parsed as FTS5
  // column filters; structured queries (recall's "a" OR "b") pass verbatim.
  const phrase = opts.raw ? query : `"${query.replace(/"/g, '""')}"`;
  // Chat filter goes into SQL so the LIMIT applies to this chat's rows only.
  const params: string[] = [phrase];
  let chatClause = "";
  if (opts.chatId) { chatClause = " AND chat_id = ?"; params.push(opts.chatId); }
  const rows = db().query(`
    SELECT chat_id, ts, channel, sender_id,
           snippet(messages_fts, 4, '»', '«', '…', 14) AS text
    FROM messages_fts WHERE messages_fts MATCH ?${chatClause}
    ORDER BY rank LIMIT 200
  `).all(...params) as SearchHit[];
  let out = rows;
  if (opts.before) {
    out = out.filter((r) => {
      const t = Date.parse(r.ts.replace(" ", "T") + "Z");
      return Number.isFinite(t) ? t < opts.before! : true;
    });
  }
  return out.slice(0, opts.limit ?? 20);
}

export function messageStats(): { total: number; today: number } {
  const d = db();
  const total = (d.query("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n;
  const today = (d.query(
    "SELECT COUNT(*) AS n FROM messages WHERE ts >= date('now')",
  ).get() as { n: number }).n;
  return { total, today };
}

/** Recent raw messages for one chat (transcript for compaction). */
export function recentMessages(chatKey: string, limit = 40): { ts: string; sender: string; direction: string; text: string }[] {
  const [channel, ...rest] = chatKey.split(":");
  const chatId = rest.join(":");
  return db().query(`
    SELECT ts, sender, direction, text FROM messages
    WHERE channel = ? AND chat_id = ? ORDER BY id DESC LIMIT ?
  `).all(channel, chatId, limit).reverse() as any[];
}

// ------------------------------------------------------------------ sessions --

export interface SessionRow {
  session_id: string | null; model: string | null; updated: string;
  turns: number; summary: string; model_pinned: number;
}

export function getSession(chatKey: string): SessionRow | null {
  return db().query(
    "SELECT session_id, model, updated, turns, summary, model_pinned FROM sessions WHERE chat_key = ?",
  ).get(chatKey) as SessionRow | null;
}

export function setSession(
  chatKey: string, sessionId: string | null, model: string,
  turns?: number, summary?: string, pinned?: boolean,
): void {
  const prev = getSession(chatKey);
  db().query(`
    INSERT INTO sessions (chat_key, session_id, model, turns, summary, model_pinned, updated)
    VALUES (?,?,?,?,?,?, datetime('now'))
    ON CONFLICT(chat_key) DO UPDATE SET
      session_id = excluded.session_id, model = excluded.model,
      turns = excluded.turns, summary = excluded.summary,
      model_pinned = excluded.model_pinned, updated = datetime('now')
  `).run(
    chatKey, sessionId, model,
    turns ?? prev?.turns ?? 0,
    summary !== undefined ? summary : (prev?.summary ?? ""),
    pinned === undefined ? (prev?.model_pinned ?? 0) : (pinned ? 1 : 0),
  );
}

/** Count one completed Claude turn; returns the new count. */
export function bumpTurns(chatKey: string): number {
  const prev = getSession(chatKey);
  const turns = (prev?.turns ?? 0) + 1;
  setSession(chatKey, prev?.session_id ?? null, prev?.model ?? cfg().claudeModel, turns, prev?.summary);
  return turns;
}

/** Persist a compaction summary and reset the session. */
export function setSummary(chatKey: string, summary: string): void {
  const prev = getSession(chatKey);
  setSession(chatKey, null, prev?.model ?? cfg().claudeModel, 0, summary.trim().slice(0, 4000));
}

export function clearSession(chatKey: string): void {
  const prev = getSession(chatKey);
  setSession(chatKey, null, prev?.model ?? cfg().claudeModel, 0, "");
}

/** Per-chat model, falling back to the configured default. */
export function getModel(chatKey: string): string {
  const row = getSession(chatKey);
  return row?.model ?? cfg().claudeModel;
}

/** Explicit /model — a pinned chat never auto-routes. */
export function setModel(chatKey: string, model: string): void {
  const prev = getSession(chatKey);
  setSession(chatKey, prev?.session_id ?? null, model, prev?.turns ?? 0, prev?.summary, true);
}

/** /model auto — unpin so short chit-chat routes to the fast model again. */
export function setModelAuto(chatKey: string): void {
  const prev = getSession(chatKey);
  setSession(chatKey, prev?.session_id ?? null, cfg().claudeModel, prev?.turns ?? 0, prev?.summary, false);
}

// --------------------------------------------------------------------- tasks --

export interface TaskRow {
  id: number; created_ts: string; run_at: number; repeat_ms: number | null;
  channel: string; chat_id: string; prompt: string; status: string; last_result: string | null;
}

export function addTask(t: {
  runAt: number; repeatMs?: number | null; channel: string; chatId: string; prompt: string;
}): TaskRow {
  const d = db();
  const r = d.query(`
    INSERT INTO tasks (run_at, repeat_ms, channel, chat_id, prompt)
    VALUES (?,?,?,?,?)
  `).run(t.runAt, t.repeatMs ?? null, t.channel, t.chatId, t.prompt);
  return getTask(Number(r.lastInsertRowid))!;
}

export function getTask(id: number): TaskRow | null {
  return db().query("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | null;
}

/** Pending tasks whose run_at has passed (optionally only for one chat). */
export function dueTasks(now: number, chatKey?: string): TaskRow[] {
  let sql = "SELECT * FROM tasks WHERE status = 'pending' AND run_at <= ?";
  const args: any[] = [now];
  if (chatKey) {
    const [channel, ...rest] = chatKey.split(":");
    sql += " AND channel = ? AND chat_id = ?";
    args.push(channel, rest.join(":"));
  }
  return db().query(sql + " ORDER BY run_at LIMIT 50").all(...args) as TaskRow[];
}

export function pendingTasks(chatKey?: string): TaskRow[] {
  let sql = "SELECT * FROM tasks WHERE status = 'pending'";
  const args: any[] = [];
  if (chatKey) {
    const [channel, ...rest] = chatKey.split(":");
    sql += " AND channel = ? AND chat_id = ?";
    args.push(channel, rest.join(":"));
  }
  return db().query(sql + " ORDER BY run_at LIMIT 50").all(...args) as TaskRow[];
}

export function countPendingTasks(chatKey: string): number {
  return pendingTasks(chatKey).length;
}

export function finishTask(id: number, status: "done" | "failed", result: string, repeatMs: number | null): void {
  if (repeatMs) {
    // recurring: roll forward instead of closing
    db().query("UPDATE tasks SET run_at = run_at + ?, last_result = ? WHERE id = ?")
      .run(repeatMs, result.slice(0, 500), id);
  } else {
    db().query("UPDATE tasks SET status = ?, last_result = ? WHERE id = ?")
      .run(status, result.slice(0, 500), id);
  }
}

export function cancelTask(id: number, chatKey: string): boolean {
  const t = getTask(id);
  if (!t) return false;
  const [channel, ...rest] = chatKey.split(":");
  if (t.channel !== channel || t.chat_id !== rest.join(":")) return false;
  const r = db().query("UPDATE tasks SET status = 'cancelled' WHERE id = ? AND status = 'pending'").run(id);
  return r.changes === 1;
}

// ------------------------------------------------------------------- uploads --

export function recordUpload(u: {
  channel: string; chatId: string; path: string; name?: string;
  kind: string; size?: number; caption?: string,
}): void {
  db().query(`
    INSERT INTO uploads (channel, chat_id, path, name, kind, size, caption)
    VALUES (?,?,?,?,?,?,?)
  `).run(u.channel, u.chatId, u.path, u.name ?? null, u.kind, u.size ?? null, u.caption ?? null);
}

export interface UploadRow {
  id: number; ts: string; channel: string; chat_id: string;
  path: string; name: string | null; kind: string | null; size: number | null; caption: string | null;
}

export function recentUploads(chatKey: string, limit = 8): UploadRow[] {
  const [channel, ...rest] = chatKey.split(":");
  return db().query(`
    SELECT * FROM uploads WHERE channel = ? AND chat_id = ?
    ORDER BY id DESC LIMIT ?
  `).all(channel, rest.join(":"), limit).reverse() as UploadRow[];
}

// ------------------------------------------------------- pending intake (v1.4) --

/**
 * Durable intake: a row is written the moment a message is ACCEPTED (with
 * its Telegram update_id for dedupe) and marked done after the pipeline
 * finishes. On boot, loadPending() replays anything left — a restart
 * (/update, watchdog, crash) no longer drops queued messages, and the
 * Telegram offset can safely advance only AFTER the row exists.
 */
export function addPending(channel: string, chatId: string, payload: string, tgUpdateId?: number): number | null {
  try {
    const r = db().query(
      "INSERT INTO pending_msgs (channel, chat_id, payload, tg_update_id) VALUES (?,?,?,?)",
    ).run(channel, chatId, payload, tgUpdateId ?? null);
    return Number(r.lastInsertRowid);
  } catch {
    return null; // duplicate Telegram update — already processed before
  }
}

export function markPendingDone(id: number): void {
  db().query("UPDATE pending_msgs SET status = 'done' WHERE id = ?").run(id);
}

export interface PendingRow {
  id: number; channel: string; chat_id: string; payload: string;
}

export function loadPending(): PendingRow[] {
  return db().query(
    "SELECT id, channel, chat_id, payload FROM pending_msgs WHERE status = 'pending' ORDER BY id",
  ).all() as PendingRow[];
}

/** Boot-time cleanup: done rows older than a day. */
export function purgePending(): void {
  db().query("DELETE FROM pending_msgs WHERE status = 'done' AND ts < datetime('now', '-1 day')").run();
}

// ---------------------------------------------------------------------- meta --

export function getMeta(key: string): string | null {
  const row = db().query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null;
  return row?.value ?? null;
}

export function setMeta(key: string, value: string): void {
  db().query(`
    INSERT INTO meta (key, value) VALUES (?,?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, value);
}

export function closeDb(): void {
  handle?.close();
  handle = null;
}
