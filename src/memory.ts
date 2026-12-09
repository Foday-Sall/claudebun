/**
 * memory.ts — live brain state, hot-reloaded from disk on every turn.
 * brain/ACCESS.json gates who may talk to the agent and in which reply mode
 * (whitelist | all | mute — enforced in code, not by prompt); brain/*.md feed
 * the Claude system prompt; brain/contacts/<id>.md is a per-sender playbook;
 * skills/*.md are discovered by filename so a new playbook is picked up
 * without restarting Bun.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cfg } from "./config";
import { factsSnapshot, searchMessages } from "./db";
import { UNTRUSTED_NOTE } from "./prompt-safety";
import { dirScopePrompt, dirScoped } from "./security";

export const BRAIN_BUDGET = 2000;
export const STYLE_BUDGET = 1000;

export type Role = "admin" | "guest";

export type ReplyMode = "whitelist" | "all" | "mute";

export interface Access {
  admins: { whatsapp: string[]; telegram: string[] };
  guests: { whatsapp: string[]; telegram: string[] };
  settings: { replyMode: ReplyMode };
}

const DEFAULT_ACCESS: Access = {
  admins: { whatsapp: [], telegram: [] },
  guests: { whatsapp: [], telegram: [] },
  settings: { replyMode: "whitelist" },
};

/** Read brain/ACCESS.json fresh — edits apply instantly, no restart. */
export function loadAccess(): Access {
  try {
    const raw = JSON.parse(readFileSync(join(cfg().brainDir, "ACCESS.json"), "utf8"));
    const mode = raw?.settings?.replyMode;
    return {
      admins: {
        whatsapp: raw?.admins?.whatsapp ?? [],
        telegram: raw?.admins?.telegram ?? [],
      },
      guests: {
        whatsapp: raw?.guests?.whatsapp ?? [],
        telegram: raw?.guests?.telegram ?? [],
      },
      settings: {
        replyMode: mode === "all" || mode === "mute" ? mode : "whitelist",
      },
    };
  } catch {
    return DEFAULT_ACCESS;
  }
}

/** Persist ACCESS.json (used by /access and /replymode — programmatic, always works). */
export function saveAccess(a: Access): void {
  writeFileSync(join(cfg().brainDir, "ACCESS.json"), JSON.stringify(a, null, 2) + "\n");
}

/**
 * WhatsApp sender IDs arrive as full JIDs (2201234567@s.whatsapp.net), so
 * entries are full numbers: exact match, or the same number with a short
 * country-code prefix (≤3 digits). Telegram chat IDs match exactly.
 */
export function classifySender(channel: "whatsapp" | "telegram", senderId: string): Role | null {
  if (!senderId) return null;
  const access = loadAccess();
  if (channel === "whatsapp") {
    const local = senderId.split("@")[0];
    // Exact number, or the same number with a short country-code prefix. A bare
    // suffix match would let a short entry admit any number that ends with it
    // (e.g. entry "552116" matching 9552116 or 1552116). Entries must be the
    // full number (≥8 digits) — see brain/ACCESS.example.json.
    const tailMatch = (list: string[]) =>
      list.some((raw) => {
        const e = raw.replace(/@\S+$/, "");
        return e.length >= 8 && (local === e || (local.endsWith(e) && local.length - e.length <= 3));
      });
    if (tailMatch(access.admins.whatsapp)) return "admin";
    if (tailMatch(access.guests.whatsapp)) return "guest";
    return null;
  }
  const id = String(senderId);
  if (access.admins.telegram.map(String).includes(id)) return "admin";
  if (access.guests.telegram.map(String).includes(id)) return "guest";
  return null;
}

export interface Admission {
  role: Role;
  allowed: boolean;
  /** true when the sender is not in ACCESS.json at all (rate-limited in "all" mode). */
  stranger: boolean;
}

/**
 * The reply-mode gate — code, not prompt (a prompt can be ignored; this cannot).
 *  - whitelist: only admins + listed guests get replies (default).
 *  - all:       anyone gets a reply as a read-only guest (strangers rate-limited).
 *  - mute:      guests are silenced; admins always get through (never lock
 *               the owner out of their own agent).
 */
export function admitSender(channel: "whatsapp" | "telegram", senderId: string): Admission {
  const access = loadAccess();
  // FAIL-CLOSED: an access file with NO admins at all blocks everyone — a
  // missing/corrupted/emptied ACCESS.json must never silently open the bot
  // to strangers in "all" mode. (The daemon also refuses to start like this.)
  if (!access.admins.whatsapp.length && !access.admins.telegram.length) {
    return { role: "guest", allowed: false, stranger: true };
  }
  const role = classifySender(channel, senderId);
  const stranger = role === null;
  if (role === "admin") return { role, allowed: true, stranger: false };
  const mode = access.settings.replyMode;
  if (mode === "all") return { role: role ?? "guest", allowed: true, stranger };
  if (mode === "mute" && role === null) return { role: "guest", allowed: false, stranger };
  return { role: role ?? "guest", allowed: role === "guest" && mode !== "mute", stranger };
}

// ------------------------------------------------------ stranger rate limiter --

const STRANGER_WINDOW_MS = 3600_000;
const STRANGER_MAX = 8;
const rateBuckets = new Map<string, number[]>();

/**
 * Sliding-window limiter for senders not in ACCESS.json while replyMode=all.
 * Admins and listed guests are never limited. O(window) per check, bounded memory.
 */
export function rateLimitStranger(senderId: string, now = Date.now()): boolean {
  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets) if (!v.some((t) => now - t < STRANGER_WINDOW_MS)) rateBuckets.delete(k);
  }
  const bucket = rateBuckets.get(senderId)?.filter((t) => now - t < STRANGER_WINDOW_MS) ?? [];
  if (bucket.length >= STRANGER_MAX) {
    rateBuckets.set(senderId, bucket);
    return false;
  }
  bucket.push(now);
  rateBuckets.set(senderId, bucket);
  return true;
}

// ------------------------------------------------------------------- brain md --

export interface Brain {
  user: string;
  memory: string;
  heartbeat: string;
  style: string;
  warnings: string[];
}

/**
 * Read brain/*.md. Files over their budget are HARD-TRUNCATED at a line
 * boundary — context stays bounded even if the model ever writes past the
 * limit (guardrail, not a suggestion). A warning tells admins to trim.
 */
export function loadBrain(): Brain {
  const dir = cfg().brainDir;
  const warnings: string[] = [];
  const read = (name: string, budget: number): string => {
    let content: string;
    try {
      content = readFileSync(join(dir, name), "utf8");
    } catch {
      return "";
    }
    if (content.length > budget) {
      const cut = content.slice(0, budget).lastIndexOf("\n");
      warnings.push(
        `brain/${name} is ${content.length} chars (budget ${budget}) — trimmed for this prompt, trim the file`,
      );
      return (cut > 0 ? content.slice(0, cut) : content.slice(0, budget)).trim();
    }
    return content.trim();
  };
  const brain: Brain = {
    user: read("USER.md", BRAIN_BUDGET),
    memory: read("MEMORY.md", BRAIN_BUDGET),
    heartbeat: read("HEARTBEAT.md", BRAIN_BUDGET),
    style: read("STYLE.md", STYLE_BUDGET),
    warnings,
  };
  for (const [name, content] of [
    ["USER.md", brain.user], ["MEMORY.md", brain.memory], ["HEARTBEAT.md", brain.heartbeat],
  ] as const) {
    if (!content && name !== "HEARTBEAT.md") warnings.push(`brain/${name} missing`);
  }
  return brain;
}

// ---------------------------------------------------------- contact profiles --

/**
 * Per-sender playbook: brain/contacts/<tail>.md. WhatsApp matches on the tail
 * of the local part (longest entry wins, ≥5 digits); Telegram matches the
 * exact chat id. Hot-reloaded, one file per person — "how to reply to each".
 */
export function contactProfile(channel: "whatsapp" | "telegram", senderId: string): { file: string; content: string } | null {
  if (!senderId) return null;
  const dir = join(cfg().brainDir, "contacts");
  let names: string[];
  try {
    names = readdirSync(dir).filter((f) => f.endsWith(".md"));
  } catch {
    return null;
  }
  const local = String(senderId).split("@")[0].replace(/[^a-zA-Z0-9._-]/g, "");
  let best: string | null = null;
  for (const f of names) {
    const id = f.replace(/\.md$/, "");
    const ok = channel === "whatsapp"
      ? id.length >= 5 && local.endsWith(id)
      : id === local;
    if (ok && (!best || id.length > best.replace(/\.md$/, "").length)) best = f;
  }
  if (!best) return null;
  try {
    const content = readFileSync(join(dir, best), "utf8").trim();
    return content ? { file: best, content: content.slice(0, BRAIN_BUDGET) } : null;
  } catch {
    return null;
  }
}

export function listContacts(): string[] {
  try {
    return readdirSync(join(cfg().brainDir, "contacts"))
      .filter((f) => f.endsWith(".md"))
      .map((f) => f.replace(/\.md$/, ""))
      .sort();
  } catch {
    return [];
  }
}

// ------------------------------------------------------------------ recall --

const STOPWORDS = new Set([
  "the", "and", "for", "you", "your", "youre", "what", "when", "where", "who",
  "why", "how", "this", "that", "with", "have", "has", "had", "just", "was",
  "were", "are", "can", "could", "would", "should", "will", "dont", "did",
  "does", "about", "into", "from", "they", "them", "then", "than", "there",
  "here", "want", "need", "like", "make", "made", "please", "give", "tell",
  "send", "back", "yeah", "okay", "bro", "man", "hey", "hi", "hello", "thanks",
]);

/** Query keywords from a message for FTS recall (lowercase, no stopwords). */
export function recallKeywords(text: string, max = 8): string[] {
  const words = text.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  return [...new Set(words)].slice(0, max);
}

export interface RecallLine { ts: string; sender: string; text: string }

/**
 * Flashback: FTS5 search of the chat's own older history for messages related
 * to the incoming text. Skips the last 30 minutes (that's in the session
 * already) and the query itself. Only ever searches the same chat — a guest
 * can never recall an admin's conversations. Automated rows (channel
 * "system": heartbeat lines) are excluded — repetitive machine vocabulary
 * crowds out the human conversation in bare BM25 ranking.
 */
export function recallFor(
  channel: string, chatId: string, incoming: string, limit = 6,
): RecallLine[] {
  const kws = recallKeywords(incoming);
  if (!kws.length) return [];
  const query = kws.map((k) => `"${k}"`).join(" OR ");
  const cutoff = Date.now() - 30 * 60_000;
  const hits = searchMessages(query, { chatId, limit: 60, raw: true })
    .filter((h) => h.channel !== "system")
    .filter((h) => {
      const t = Date.parse(h.ts.replace(" ", "T") + "Z");
      return Number.isFinite(t) ? t < cutoff : true;
    });
  // Drop the just-logged copy of the incoming message itself.
  const incomingTail = incoming.trim().slice(-40);
  const seen = new Set<string>();
  const out: RecallLine[] = [];
  for (const h of hits) {
    const key = h.text.slice(0, 60);
    if (seen.has(key) || h.text.includes(incomingTail)) continue;
    seen.add(key);
    out.push({ ts: h.ts, sender: h.sender_id, text: h.text });
    if (out.length >= limit) break;
  }
  return out;
}

export function formatRecall(lines: RecallLine[]): string {
  return lines.map((l) => {
    const day = l.ts.slice(5, 16);
    const who = l.sender === "agent" ? "you" : l.sender;
    return `- [${day}] ${who}: ${l.text}`;
  }).join("\n");
}

// ------------------------------------------------------------------ skills --

/** Skill playbooks are scanned by filename on every call. */
export function listSkills(): string[] {
  try {
    return readdirSync(cfg().skillsDir)
      .filter((f) => f.endsWith(".md"))
      .map((f) => f.replace(/\.md$/, ""))
      .sort();
  } catch {
    return [];
  }
}

export function readSkill(name: string): string | null {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9 _.-]*$/.test(name)) return null; // no traversal
  try { return readFileSync(join(cfg().skillsDir, `${name}.md`), "utf8"); }
  catch { return null; }
}

/** Tiny FNV-1a for change detection (not crypto — just cache busting). */
export function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

/**
 * The static brain context for a turn — ONLY the live data (preferences,
 * style, memory, facts, skills). Rules of behavior (channel etiquette,
 * scheduling protocol, recall commands, memory policy) live in CLAUDE.md,
 * which the CLI auto-loads from the working directory — repeating them here
 * used to double-pay a few thousand tokens on every single message.
 *
 * Guests receive user preferences + style + skills but NOT the private
 * MEMORY.md or the facts table (they may hold system state and credentials).
 *
 * Persistent sessions bake this in at spawn (src/session.ts); when it changes
 * (hash mismatch) the pipeline injects a fresh copy with the next message.
 */
export function buildStaticContext(role: Role): string {
  const brain = loadBrain();
  const skills = listSkills();
  const parts: string[] = [UNTRUSTED_NOTE];
  // Security level `moderate` pins the agent to the project directory.
  if (role === "admin" && dirScoped()) parts.push(dirScopePrompt());
  // Owner's personal preferences and skills are for admins only; guests get
  // no personal context and no playbook list.
  if (role === "admin" && brain.user) parts.push("## User preferences", brain.user);
  if (brain.style) parts.push("## Owner's style rules (set by the owner — follow exactly)", brain.style);
  if (role === "admin") {
    if (brain.memory) parts.push("## Memory (project & system state)", brain.memory);
    const facts = factsSnapshot();
    if (facts) parts.push("## Facts (exact durable details, newest first — ground truth)", facts);
  }
  if (skills.length && role === "admin") {
    parts.push(
      "## Skills",
      "If a task matches a playbook, Read skills/<name>.md and follow it:",
      skills.map((s) => `- ${s}`).join("\n"),
    );
  }
  if (brain.warnings.length) {
    parts.push("## Brain warnings (mention to admins when relevant)",
      brain.warnings.map((w) => `- ${w}`).join("\n"));
  }
  return parts.join("\n\n");
}
