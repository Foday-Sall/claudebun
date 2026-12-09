/**
 * scheduler.ts — time triggers for the agent.
 *
 * Two ways in:
 *  1. `/trigger +10m do X` slash command (commands.ts → addTask)
 *  2. Claude appends marker lines to any reply (see CLAUDE.md / buildContext):
 *       SCHEDULE: +5m :: deploy the api
 *       SCHEDULE: 15:30 :: check disk
 *       SCHEDULE: daily 09:00 :: send me a summary
 *
 * The runtime strips the markers from the visible reply, stores the task in
 * SQLite, and a 5s loop fires due tasks back through the chat pipeline —
 * so the user just gets a message when it's done, like a Hermes agent.
 */
import { cfg } from "./config";

export interface When {
  /** epoch ms of the first run */
  at: number;
  /** recurring interval, or null for one-shot */
  repeatMs: number | null;
  /** human-readable form for confirmations */
  label: string;
}

// ------------------------------------------------------------------ time math --

/** Wall-clock parts of an instant inside a named timezone. */
function partsIn(ms: number, tz: string) {
  const p = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(ms)).reduce<Record<string, number>>((acc, part) => {
    if (part.type !== "literal") {
      // "24:xx" can appear for midnight in h24 locales — wrap the hour only.
      acc[part.type] = part.type === "hour" ? Number(part.value) % 24 : Number(part.value);
    }
    return acc;
  }, {});
  return p;
}

/** UTC ms for a wall-clock time in a named timezone (DST-safe via two passes). */
function zonedToUtc(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  let guess = Date.UTC(y, mo - 1, d, h, mi);
  for (let i = 0; i < 2; i++) {
    const p = partsIn(guess, tz);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second ?? 0);
    const offset = asUtc - (guess - (p.millisecond ?? 0));
    guess = guess - offset;
  }
  return guess;
}

const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/**
 * Parse a "when" expression. Supported:
 *   +30s +5m +2h +1d +1w          (relative)
 *   15:30   09:05                 (today, or tomorrow if already past)
 *   tomorrow 09:00
 *   2026-12-10T09:00  /  2026-12-10 09:00   (ISO-ish, treated as tz-local)
 *   every 10m | every 2h | daily 09:00 | hourly
 * Returns null when unparseable.
 */
export function parseWhen(expr: string, now = Date.now()): When | null {
  const tz = cfg().tz || "UTC";
  const s = expr.trim().toLowerCase();

  // recurring: every 10m / every 2h / every 90s / daily 09:00 / hourly
  const every = s.match(/^every\s+(\d+)\s*(s|m|h|d|w)$/);
  if (every) {
    const ms = Number(every[1]) * UNITS[every[2]]!;
    if (ms < 300_000) return null; // under 5 min burns tokens fast: refuse
    return { at: now + ms, repeatMs: ms, label: `every ${every[1]}${every[2]}` };
  }
  const daily = s.match(/^daily\s+(\d{1,2}):(\d{2})$/);
  if (daily) {
    const h = Number(daily[1]), mi = Number(daily[2]);
    if (h > 23 || mi > 59) return null;
    let at = zonedToUtc(partsIn(now, tz).year!, partsIn(now, tz).month!, partsIn(now, tz).day!, h, mi, tz);
    if (at <= now) at += 86_400_000;
    return { at, repeatMs: 86_400_000, label: `daily ${daily[1]}:${daily[2]}` };
  }
  if (s === "hourly") return { at: now + 3_600_000, repeatMs: 3_600_000, label: "hourly" };

  // relative: +5m / 5m / in 5 minutes
  const rel = s.match(/^(?:in\s+)?\+?\s*(\d+)\s*(s|m|h|d|w)\b/);
  if (rel) {
    const ms = Number(rel[1]) * UNITS[rel[2]]!;
    return { at: now + ms, repeatMs: null, label: `+${rel[1]}${rel[2]}` };
  }
  const relWords = s.match(/^(?:in\s+)?(\d+)\s*(seconds?|minutes?|mins?|hours?|hrs?|days?|weeks?)$/);
  if (relWords) {
    const unit = relWords[2]!.startsWith("s") ? "s" : relWords[2]!.startsWith("m") ? "m"
      : relWords[2]!.startsWith("h") ? "h" : relWords[2]!.startsWith("w") ? "w" : "d";
    const ms = Number(relWords[1]) * UNITS[unit]!;
    return { at: now + ms, repeatMs: null, label: `+${relWords[1]}${unit}` };
  }

  // tomorrow 09:00
  const tomorrow = s.match(/^tomorrow\s+(\d{1,2}):(\d{2})$/);
  if (tomorrow) {
    const h = Number(tomorrow[1]), mi = Number(tomorrow[2]);
    if (h > 23 || mi > 59) return null;
    const p = partsIn(now, tz);
    const at = zonedToUtc(p.year!, p.month!, p.day! + 1, h, mi, tz);
    return { at, repeatMs: null, label: `tomorrow ${tomorrow[1]}:${tomorrow[2]}` };
  }

  // time of day: 15:30
  const tod = s.match(/^(\d{1,2}):(\d{2})$/);
  if (tod) {
    const h = Number(tod[1]), mi = Number(tod[2]);
    if (h > 23 || mi > 59) return null;
    const p = partsIn(now, tz);
    let at = zonedToUtc(p.year!, p.month!, p.day!, h, mi, tz);
    if (at <= now) at += 86_400_000;
    return { at, repeatMs: null, label: `${tod[1]}:${tod[2]}` };
  }

  // ISO-ish datetime (tz-local): 2026-12-10T09:00 or 2026-12-10 09:00
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})[t ](\d{1,2}):(\d{2})$/);
  if (iso) {
    const at = zonedToUtc(Number(iso[1]), Number(iso[2]), Number(iso[3]), Number(iso[4]), Number(iso[5]), tz);
    if (!Number.isFinite(at)) return null;
    return { at, repeatMs: null, label: s };
  }

  return null;
}

/** "in 10m" / "at 15:30" style countdown for confirmations. */
export function humanDelay(at: number, now = Date.now()): string {
  const ms = at - now;
  if (ms <= 0) return "now";
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `in ${secs}s`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `in ${mins}m`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `in ${hours}h`;
  return `in ${Math.round(hours / 24)}d`;
}

// ------------------------------------------------------------ marker protocol --

export interface Extracted {
  /** reply text with all SCHEDULE/BACKGROUND lines removed */
  text: string;
  schedules: { when: When; prompt: string }[];
  /** unparseable "when" strings (report back to the user) */
  bad: string[];
  /** `BACKGROUND: <task>` lines — long work the runtime detaches for the agent */
  background: string[];
}

const MARKER = /^[ \t]*SCHEDULE:?[ \t]+(.+?)[ \t]*::[ \t]*(.+)$/gim;
const BG_MARKER = /^[ \t]*BACKGROUND:?[ \t]+(.+)$/gim;

/** Pull `SCHEDULE: <when> :: <prompt>` and `BACKGROUND: <task>` lines out of a Claude reply. */
export function extractSchedules(reply: string, now = Date.now()): Extracted {
  const schedules: Extracted["schedules"] = [];
  const bad: string[] = [];
  const background: string[] = [];
  const text = reply
    .replace(MARKER, (_m, when: string, prompt: string) => {
      const w = parseWhen(when, now);
      if (w) schedules.push({ when: w, prompt: prompt.trim() });
      else bad.push(when.trim());
      return "";
    })
    .replace(BG_MARKER, (_m, task: string) => {
      const t = task.trim();
      if (t) background.push(t);
      return "";
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text, schedules, bad, background };
}

/** Fire-loop: poll interval for due tasks. */
export const SCHEDULER_TICK_MS = 5000;
