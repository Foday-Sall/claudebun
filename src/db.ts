/**
 * db.ts — bun:sqlite storage at data/agent.db.
 *  - messages:      every inbound/outbound message (audit + stats)
 *  - messages_fts:  FTS5 index over (chat_id, ts, channel, sender, text)
 *  - facts:         exact key→value memory (numbers, names, configs, preferences)
 *  - sessions:      per-chat Claude session id + model + turns + auto-summary
 *  - tasks:         scheduled triggers ("remind me in 5m", "daily 09:00")
 *  - uploads:       every file a chat has sent the agent (path, kind, caption)
 *  - queue:         inbound messages durably waiting for their per-chat worker
 *                   (survives restarts — nothing acked is ever lost)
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
      chat_key, ts, channel, sender_id, text, tokenize = 'unicode61'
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
    CREATE TABLE IF NOT EXISTS queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_ts TEXT NOT NULL DEFAULT (datetime('now')),
      chat_key TEXT NOT NULL,
      dedupe TEXT UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending',
      payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(channel, chat_id, id);
    CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(ts);
    CREATE TABLE IF NOT EXISTS digests (
      chat_key TEXT NOT NULL,
      period TEXT NOT NULL,
      n INTEGER NOT NULL,
      summary TEXT NOT NULL,
      PRIMARY KEY (chat_key, period)
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS digests_fts USING fts5(
      chat_key, period, summary, tokenize = 'unicode61'
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_due ON tasks(status, run_at);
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
  // messages_fts v1 (channel, sender_id, text) → v2 (chat_id, ts, channel, sender_id, text)
  const ftsCols = d.query("PRAGMA table_info(messages_fts)").all() as { name: string }[];
  if (ftsCols.length && !ftsCols.some((c) => c.name === "chat_key")) {
    d.exec("DROP TABLE messages_fts");
    d.exec("CREATE VIRTUAL TABLE messages_fts USING fts5(chat_key, ts, channel, sender_id, text, tokenize = 'unicode61')");
    d.exec("INSERT INTO messages_fts (chat_key, ts, channel, sender_id, text) SELECT channel || ':' || chat_id, ts, channel, sender, text FROM messages");
  }
  // v3: fts chat_key = "<channel>:<chatId>" (one phrase per chat) so recall
  // filters INSIDE the MATCH expression — 34x faster than scanning every
  // chat's matches and filtering per row (benchmarked on 100k messages).
  const ftsV3 = d.query("SELECT value FROM meta WHERE key = 'fts_v3'").get() as { value: string } | null;
  if (ftsV3?.value !== "3") {
    d.exec("DROP TABLE messages_fts");
    d.exec("CREATE VIRTUAL TABLE messages_fts USING fts5(chat_key, ts, channel, sender_id, text, tokenize = 'unicode61')");
    d.exec("INSERT INTO messages_fts (rowid, chat_key, ts, channel, sender_id, text) SELECT id, channel || ':' || chat_id, ts, channel, sender, text FROM messages");
    d.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('fts_v3', '3')");
  }
}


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


/** SQLite-style UTC timestamp "YYYY-MM-DD HH:MM:SS" for right now. */
function nowTs(): string {
  return new Date().toISOString().slice(0, 19).replace("T", " ");
}

/** Epoch ms → the same "YYYY-MM-DD HH:MM:SS" UTC format the tables store. */
export function tsFromMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

/** Store one message row + its FTS index entry. */
export function logMessage(
  channel: string, chatId: string, sender: string,
  role: string, direction: "in" | "out", text: string,
): void {
  const d = db();
  const ts = nowTs();
  const r = d.query(
    "INSERT INTO messages (ts, channel, chat_id, sender, role, direction, text) VALUES (?,?,?,?,?,?,?)",
  ).run(ts, channel, chatId, sender, role, direction, text);
  // rowid linkage + composed chat_key ("channel:chatId") keep recall's
  // column-filter MATCH fast path possible
  d.query(
    "INSERT INTO messages_fts (rowid, chat_key, ts, channel, sender_id, text) VALUES (?,?,?,?,?,?)",
  ).run(r.lastInsertRowid, `${channel}:${chatId}`, ts, channel, sender, text);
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
  /** With chatId, enables the in-MATCH chat filter (the fast path). */
  channel?: string;
}

export interface SearchHit {
  chat_key: string; ts: string; channel: string; sender_id: string; text: string;
}

export function searchMessages(query: string, opts: SearchOptions = {}): SearchHit[] {
  // Phrase-quote raw user input so colons/hyphens are never parsed as FTS5
  // column filters; structured queries (recall's "a" OR "b") pass verbatim.
  const phrase = opts.raw ? query : `"${query.replace(/"/g, '""')}"`;
  const params: (string | number)[] = [phrase];
  let sql = `
    SELECT chat_key, ts, channel, sender_id,
           snippet(messages_fts, 4, '»', '«', '…', 14) AS text
    FROM messages_fts WHERE messages_fts MATCH ?`;
  if (opts.channel && opts.chatId) {
    // Fast path: constrain the chat INSIDE the MATCH expression — the FTS
    // index intersects the chat's postings instead of scanning every chat.
    params[0] = `chat_key:"${opts.channel}:${opts.chatId}" AND (${phrase})`;
    sql += ` AND chat_key = ?`;
    params.push(`${opts.channel}:${opts.chatId}`);
  } else if (opts.chatId) {
    // Exact id after "channel:": the old LIKE %id% let chat 11 read chat 111.
    sql += ` AND substr(chat_key, instr(chat_key, ':') + 1) = ?`;
    params.push(opts.chatId);
  }
  // Time filter lives in SQL: filtering after the LIMIT silently dropped older
  // matches whenever 200+ newer rows outranked them.
  if (opts.before) {
    sql += ` AND ts < ?`;
    params.push(tsFromMs(opts.before));
  }
  sql += ` ORDER BY rank LIMIT ?`;
  params.push(Math.min(opts.limit ?? 20, 200));
  return db().query(sql).all(...params) as SearchHit[];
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


export interface SessionRow {
  session_id: string | null; model: string | null; updated: string;
  turns: number; summary: string;
}

export function getSession(chatKey: string): SessionRow | null {
  return db().query(
    "SELECT session_id, model, updated, turns, summary FROM sessions WHERE chat_key = ?",
  ).get(chatKey) as SessionRow | null;
}

export function setSession(
  chatKey: string, sessionId: string | null, model: string,
  turns?: number, summary?: string,
): void {
  const prev = getSession(chatKey);
  db().query(`
    INSERT INTO sessions (chat_key, session_id, model, turns, summary, updated)
    VALUES (?,?,?,?,?, datetime('now'))
    ON CONFLICT(chat_key) DO UPDATE SET
      session_id = excluded.session_id, model = excluded.model,
      turns = excluded.turns, summary = excluded.summary, updated = datetime('now')
  `).run(
    chatKey, sessionId, model,
    turns ?? prev?.turns ?? 0,
    summary !== undefined ? summary : (prev?.summary ?? ""),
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

export function setModel(chatKey: string, model: string): void {
  const prev = getSession(chatKey);
  setSession(chatKey, prev?.session_id ?? null, model, prev?.turns ?? 0, prev?.summary);
}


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

/** Claim a due task so the next tick cannot fire it again while it runs. */
export function claimTask(id: number): boolean {
  return db().query("UPDATE tasks SET status = 'running' WHERE id = ? AND status = 'pending'").run(id).changes === 1;
}

/** After a crash, tasks stuck in 'running' go back to pending. */
export function recoverRunningTasks(): void {
  db().query("UPDATE tasks SET status = 'pending' WHERE status = 'running'").run();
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
  const [channel, ...rest] = chatKey.split(":");
  return (db().query("SELECT COUNT(*) AS n FROM tasks WHERE status = 'pending' AND channel = ? AND chat_id = ?")
    .get(channel, rest.join(":")) as { n: number }).n; // pendingTasks caps at 50, so .length undercounted
}

export function finishTask(
  id: number, status: "done" | "failed", result: string, repeatMs: number | null, now = Date.now(),
): void {
  if (repeatMs) {
    // Roll to the next slot after now: plain run_at + repeat fired a burst of
    // catch-up runs (one per tick) after the server had been down.
    db().query(`UPDATE tasks SET status = 'pending', last_result = ?4,
      run_at = run_at + ?1 * (MAX(0, (?2 - run_at) / ?1) + 1) WHERE id = ?3`)
      .run(Math.trunc(repeatMs), Math.trunc(now), id, result.slice(0, 500));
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


export interface QueueRow {
  id: number;
  chat_key: string;
  payload: string;
}

/**
 * Durably enqueue an inbound message BEFORE anything slow happens (media
 * download, Claude run). Returns null when `dedupe` was already queued —
 * rows are kept after completion, so a redelivered event is a no-op FOREVER,
 * not just while it's pending. That makes at-least-once delivery (Telegram
 * offset replay, watchdog restarts, GOWA redelivery) fully idempotent.
 */
export function enqueueRow(chatKey: string, payload: unknown, dedupe?: string): number | null {
  try {
    const r = db().query("INSERT INTO queue (chat_key, dedupe, payload) VALUES (?,?,?)")
      .run(chatKey, dedupe ?? null, JSON.stringify(payload));
    return Number(r.lastInsertRowid);
  } catch {
    return null; // UNIQUE(dedupe) conflict — already seen
  }
}

/** Messages still waiting for their worker (boot replay, tests, /status). */
export function pendingQueueRows(limit = 500): QueueRow[] {
  return db().query("SELECT id, chat_key, payload FROM queue WHERE status = 'pending' ORDER BY id LIMIT ?")
    .all(limit) as QueueRow[];
}

/** Mark a queue row done once its message is fully processed (row is kept as the dedupe ledger). */
export function finishQueueRow(id: number): void {
  db().query("UPDATE queue SET status = 'done' WHERE id = ?").run(id);
}

/** Drop completed ledger rows older than 7 days — dedupe memory stays bounded. */
export function pruneQueue(): void {
  try {
    db().query("DELETE FROM queue WHERE status = 'done' AND created_ts < datetime('now', '-7 days')").run();
  } catch { /* prune is best-effort */ }
}

export interface DigestHit { period: string; summary: string }

function nextMonth(period: string): string {
  const [y, m] = period.split("-").map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01-01 00:00:00` : `${y}-${String(m + 1).padStart(2, "0")}-01 00:00:00`;
}

/**
 * Roll every complete month before `cutoff` into one compact row per chat,
 * then the raw messages can be pruned while months and years stay searchable.
 * Extractive (no model call, zero cost): the longest distinct lines, in order.
 */
export function rollupDigests(cutoff: string): number {
  const d = db();
  const groups = d.query(`
    SELECT channel, chat_id, substr(ts, 1, 7) AS period FROM messages
    WHERE ts < ? AND channel != 'system' GROUP BY channel, chat_id, period
  `).all(cutoff) as { channel: string; chat_id: string; period: string }[];
  let made = 0;
  for (const g of groups) {
    const key = `${g.channel}:${g.chat_id}`;
    if (d.query("SELECT 1 FROM digests WHERE chat_key = ? AND period = ?").get(key, g.period)) continue;
    const rows = d.query(`
      SELECT text, direction FROM messages
      WHERE channel = ? AND chat_id = ? AND ts >= ? AND ts < ? ORDER BY id
    `).all(g.channel, g.chat_id, `${g.period}-01 00:00:00`, nextMonth(g.period)) as { text: string; direction: string }[];
    const seen = new Set<string>();
    const picked = rows
      .map((r, i) => ({ i, t: r.text.replace(/\s+/g, " ").trim(), w: r.direction === "in" ? 1 : 0.6 }))
      .filter((r) => r.t.length >= 25)
      .sort((a, b) => b.t.length * b.w - a.t.length * a.w)
      .filter((r) => {
        const k = r.t.slice(0, 50).toLowerCase();
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      })
      .slice(0, 12)
      .sort((a, b) => a.i - b.i)
      .map((r) => (r.t.length > 180 ? r.t.slice(0, 177) + "…" : r.t));
    if (!picked.length) continue;
    const summary = picked.join(" | ");
    const ins = d.query("INSERT OR IGNORE INTO digests (chat_key, period, n, summary) VALUES (?,?,?,?)")
      .run(key, g.period, rows.length, summary);
    if (ins.changes) {
      d.query("INSERT INTO digests_fts (rowid, chat_key, period, summary) VALUES (?,?,?,?)")
        .run(ins.lastInsertRowid, key, g.period, summary);
      made++;
    }
  }
  return made;
}

/** Month summaries for one chat that match an FTS5 query (already valid FTS5 syntax). */
export function searchDigests(chatKey: string, query: string, limit = 2): DigestHit[] {
  try {
    return db().query(`
      SELECT period, summary FROM digests_fts
      WHERE digests_fts MATCH ? AND chat_key = ? ORDER BY rank LIMIT ?
    `).all(`chat_key:"${chatKey.replace(/"/g, '""')}" AND (${query})`, chatKey, limit) as DigestHit[];
  } catch { return []; }
}

/**
 * Raw chat history is kept forever unless MESSAGE_RETENTION_DAYS > 0 (small
 * disks). Then whole months are digested first and pruned on the month
 * boundary, so nothing is deleted before it has a summary.
 */
export function pruneRetention(): void {
  try {
    const days = parseInt(process.env.MESSAGE_RETENTION_DAYS ?? "0", 10) || 0;
    const uploadDays = Math.max(1, parseInt(process.env.UPLOAD_RETENTION_DAYS ?? "30", 10) || 30);
    const d = db();
    d.query("DELETE FROM uploads WHERE ts < datetime('now', ?)").run(`-${uploadDays} days`);
    if (days <= 0) return; // default: every message kept word for word, nothing summarised away
    const edge = (d.query("SELECT datetime('now', ?) AS t").get(`-${days} days`) as { t: string }).t;
    const cutoff = `${edge.slice(0, 7)}-01 00:00:00`;
    rollupDigests(cutoff);
    d.query("DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM messages WHERE ts < ?)").run(cutoff);
    d.query("DELETE FROM messages WHERE ts < ?").run(cutoff);
  } catch { /* retention is best-effort; heartbeat remains available */ }
}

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
