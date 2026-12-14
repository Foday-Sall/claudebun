/**
 * commands.ts — slash commands handled in-channel, never sent to Claude.
 * Anything not handled here falls through to the model (handled: false),
 * so unknown /commands still get a smart answer.
 */
import { writeFileSync, existsSync, rmSync, cpSync, mkdirSync, readFileSync, statfsSync } from "node:fs";
import { cpus, freemem, loadavg, totalmem, uptime } from "node:os";
import { join } from "node:path";
import { ROOT, VERSION, cfg } from "./config";
import {
  addTask, cancelTask, clearSession, countPendingTasks, delFact, getModel, getSession,
  listFacts, messageStats, pendingTasks, recentUploads, searchFacts, searchMessages,
  setModel,
} from "./db";
import {
  BRAIN_BUDGET, STYLE_BUDGET, listContacts, listSkills, loadAccess, loadBrain,
  saveAccess, type ReplyMode,
} from "./memory";
import { humanDelay, parseWhen } from "./scheduler";
import { getLevel, LEVEL_HELP, SECURITY_LEVELS, setLevel } from "./security";
import { safeJoin } from "./paths";
import type { Role } from "./memory";

export interface CmdCtx {
  channel: "whatsapp" | "telegram" | "cli";
  chatKey: string;
  senderName: string;
  role: Role;
  startedAt: number;
}

export interface CmdResult {
  handled: boolean;
  reply?: string;
  /** server performs this after the reply is sent */
  action?: "restart" | "update" | "resetSession" | "cycleSessions";
}

export const MODEL_ALIASES: Record<string, string> = {
  haiku: "haiku", fast: "haiku", fastest: "haiku", cheap: "haiku", cheapest: "haiku",
  sonnet: "sonnet", balanced: "sonnet", smart: "sonnet", default: "sonnet",
  opus: "opus", best: "opus", max: "opus", powerful: "opus",
};

export function normalizeModel(arg: string): string | null {
  const s = arg.trim().toLowerCase().replace(/\s+/g, "-").replace(/_/g, "-");
  if (!s) return null;
  if (s === "claude-haiku" || s === "claude-sonnet" || s === "claude-opus") {
    return MODEL_ALIASES[s.replace("claude-", "")]!;
  }
  const bare = s.replace(/^claude-/, "");
  if (MODEL_ALIASES[bare]) return MODEL_ALIASES[bare]!;
  if (/^claude-[a-z0-9][a-z0-9.\[\]-]{6,60}$/.test(s)) return s;
  const fam = bare.match(/^(sonnet|opus|haiku)[-\d.\[\]]*$/);
  if (fam) return fam[1]!;
  return null; // unknown words must not become a model id that breaks the chat
}

/**
 * "change model to opus", "use haiku", "switch to sonnet" → the model word.
 * "" means the owner asked to change it without naming one (show the menu).
 * Only short, anchored phrases count, so normal sentences never flip the model.
 */
const MODEL_INTENT = new RegExp(
  "^(?:please\\s+|pls\\s+)?(?:" +
  "(?:change|switch|set)\\s+(?:the\\s+)?(?:model|brain)(?:\\s+(?:to|=))?\\s*(.*?)" +
  "|(?:use|switch\\s+to|change\\s+to|go\\s+to)\\s+(?:the\\s+)?(.+?)" +
  ")(?:\\s+(?:model|please|pls))?[.!]*$", "i",
);

export function modelIntent(text: string): string | null {
  const t = text.trim();
  if (!t || t.length > 60 || t.startsWith("/")) return null;
  const m = t.match(MODEL_INTENT);
  if (!m) return null;
  const word = (m[1] ?? m[2] ?? "").trim();
  if (!word) return m[1] !== undefined ? "" : null;
  return normalizeModel(word) ? word : null;
}

/** Server health from the OS itself: no shell, no model call, no cost. */
export function vpsStatus(): string {
  const gb = (n: number) => (n / 1073741824).toFixed(1);
  const [l1, l5, l15] = loadavg() as [number, number, number];
  let disk = "n/a";
  try {
    const s = statfsSync("/");
    const total = s.blocks * s.bsize;
    disk = `${gb(total - s.bavail * s.bsize)}/${gb(total)} GB used`;
  } catch { /* statfs unsupported: leave n/a */ }
  return [
    `up ${fmtUptime(uptime() * 1000)}`,
    `load ${l1.toFixed(2)} ${l5.toFixed(2)} ${l15.toFixed(2)} (${cpus().length} cpu)`,
    `ram ${gb(totalmem() - freemem())}/${gb(totalmem())} GB`,
    `disk ${disk}`,
  ].join("\n");
}

/** WhatsApp pairing CODE (no QR): the owner types it into Linked Devices. */
async function pairWhatsApp(phone: string): Promise<string> {
  try {
    const { gowa } = await import("./channels/whatsapp");
    const dev = encodeURIComponent(cfg().gowaDevice);
    const grab = async (path: string, post: boolean) =>
      ((await (await gowa(path, post ? {} : undefined)).text())
        .match(/"pair_code"\s*:\s*"([A-Z0-9-]{8,12})"/) ?? [])[1];
    const code = (await grab(`/devices/${dev}/login/code?phone=${phone}`, true))
      ?? (await grab(`/app/login-with-code?phone=${phone}`, false));
    if (!code) return "GOWA gave no code — check it is running and this device is not already linked.";
    return [
      `Pairing code: ${code}`,
      "On that phone: WhatsApp → Settings → Linked Devices → Link a Device → Link with phone number → enter the code.",
      "It expires in about 2 minutes.",
    ].join("\n");
  } catch (e) {
    return `Could not reach GOWA: ${(e as Error).message}`;
  }
}

function fmtUptime(ms: number): string {
  const m = Math.floor(ms / 60000);
  const h = Math.floor(m / 60);
  return h > 0 ? `${h}h ${m % 60}m` : `${m}m`;
}

const ADMIN_ONLY = "admin only — ask the owner to run this.";

export function helpMenu(ctx: CmdCtx): string {
  const model = getModel(ctx.chatKey);
  const adminNote = ctx.role === "admin" ? "" : "  (admin)";
  return [
    "claude-chat — your personal Claude agent on WhatsApp + Telegram",
    "",
    `Chat    model: ${model} · just talk to it, no command needed`,
    "",
    "Commands",
    "/help — this menu",
    `/model [name] — show or switch model (sonnet | opus | haiku | full id) — or just say "use opus"`,
    "/vps — server load, memory, disk",
    "/pair <number> — WhatsApp pairing code, no QR",
    "/new — fresh conversation (clears history, keeps long-term memory)",
    "/status — uptime, model, session, message counts",
    "/search <words> — search everything we ever said (chats + facts)",
    "/history is not needed — ask me directly, I remember via /search + memory",
    "/files — files you've sent me",
    "/trigger <when> <task> — schedule me: /trigger +10m check the deploy",
    "/tasks — my pending triggers",
    "/task cancel <id> — cancel a trigger",
    "/compact — summarize this conversation now (keeps it fast)",
    "/mode [level] — security level: locked | strict | moderate | unrestricted",
    "/skills — my skill playbooks",
    `/skill install <git-url> — install a skill from a repo${adminNote}`,
    `/skill remove <name>${adminNote}`,
    `/replymode [whitelist|all|mute] — who I reply to${adminNote}`,
    `/style [rule|clear] — standing reply-style rules (I follow them exactly)`,
    `/contacts [remove <id>] — per-person playbooks (how I treat each contact)`,
    "/facts [del <key>] — exact details I remember (numbers, names, configs)",
    `/mcp list | add <name> <cmd…> | remove <name> — MCP servers${adminNote}`,
    `/access <whatsapp|telegram> <id> <admin|guest|blocked> — who can talk to me${adminNote}`,
    `/update — pull latest code and restart myself${adminNote}`,
    `/restart — restart myself${adminNote}`,
    "/memory — brain file sizes and warnings",
    "",
    "When: +30s +5m +2h +1d · 15:30 · tomorrow 09:00 · daily 09:00 · every 10m",
    "Or just say \"in 5 minutes check the api\" — I schedule it myself.",
  ].join("\n");
}

/** Run a shell command, return trimmed output (used by /mcp, /update). */
export async function sh(bin: string, args: string[], timeoutMs = 20000): Promise<{ code: number; out: string }> {
  try {
    const proc = Bun.spawn([bin, ...args], {
      cwd: ROOT, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      env: { ...process.env, NO_COLOR: "1" },
    });
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    const out = await new Response(proc.stdout).text();
    const err = await new Response(proc.stderr).text();
    const code = await proc.exited;
    clearTimeout(timer);
    return { code, out: (out + err).trim() };
  } catch (e) {
    return { code: 1, out: String(e) };
  }
}

function listTasksReply(ctx: CmdCtx): string {
  const tasks = pendingTasks(ctx.chatKey);
  if (!tasks.length) return "No pending triggers. Make one: /trigger +10m <task>";
  const now = Date.now();
  return [
    "Pending triggers:",
    ...tasks.map((t) =>
      `#${t.id} · ${t.repeat_ms ? `recurring ${t.prompt.slice(0, 40)}…` : `${t.prompt.slice(0, 40)}…`} ` +
      `· fires ${humanDelay(t.run_at, now)}${t.repeat_ms ? " (repeats)" : ""}`),
    "Cancel: /task cancel <id>",
  ].join("\n");
}

async function installSkill(url: string): Promise<string> {
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+?(\.git)?\/?$/.test(url)) return "Give me a GitHub repo URL: /skill install https://github.com/user/repo";
  const name = url.replace(/\/+$/, "").split("/").pop()!.replace(/\.git$/, "") || "skill";
  const safe = name.replace(/[^a-zA-Z0-9._-]/g, "-");
  const tmp = join(ROOT, "data", "skill-tmp", `${safe}-${Date.now()}`);
  const clone = await sh("git", ["clone", "--depth", "1", "--", url, tmp], 60000);
  if (clone.code !== 0) return `clone failed: ${clone.out.slice(0, 200)}`;
  try {
    // Accept: repo with SKILL.md, repo of *.md playbooks, or repo with skills/ dir
    const candidates = [
      join(tmp, "SKILL.md"), join(tmp, "skills"), join(tmp),
    ];
    let installed = 0;
    for (const c of candidates) {
      if (!existsSync(c)) continue;
      if (c.endsWith("SKILL.md")) {
        const dest = safeJoin(cfg().skillsDir, `${safe}.md`);
        if (!dest) return "Bad skill name — refusing."; // symlink/traversal guard
        cpSync(c, dest);
        installed = 1;
        break;
      }
    }
    if (!installed) {
      // copy every top-level .md (max 10) as playbooks
      const { readdirSync } = await import("node:fs");
      const mds = readdirSync(tmp).filter((f) => f.endsWith(".md")).slice(0, 10);
      if (!mds.length) return "No .md skill files found in that repo.";
      mkdirSync(cfg().skillsDir, { recursive: true });
      for (const f of mds) {
        const dest = safeJoin(cfg().skillsDir, f);
        if (!dest) continue; // traversal/symlink guard — skip, never escape
        cpSync(join(tmp, f), dest);
      }
      installed = mds.length;
    }
    return `Installed ${installed} skill file(s) from ${safe}. See /skills — active immediately.`;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function accessReply(args: string[]): string {
  const [channel, id, role] = args;
  if (!channel || !id || !role) {
    const a = loadAccess();
    return [
      "Usage: /access <whatsapp|telegram> <id> <admin|guest|blocked>",
      `admins — wa: ${a.admins.whatsapp.join(", ") || "—"} · tg: ${a.admins.telegram.join(", ") || "—"}`,
      `guests — wa: ${a.guests.whatsapp.join(", ") || "—"} · tg: ${a.guests.telegram.join(", ") || "—"}`,
      `reply mode: ${a.settings.replyMode} (/replymode)`,
    ].join("\n");
  }
  if (channel !== "whatsapp" && channel !== "telegram") return "Channel must be whatsapp or telegram.";
  if (!["admin", "guest", "blocked"].includes(role)) return "Role must be admin, guest or blocked.";
  const a = loadAccess();
  for (const grp of ["admins", "guests"] as const) {
    a[grp][channel] = a[grp][channel].filter((x) => x !== id && x !== String(Number(x)));
  }
  if (role === "admin") a.admins[channel].push(id);
  if (role === "guest") a.guests[channel].push(id);
  saveAccess(a);
  return `${id} is now ${role} on ${channel}. Hot-reloaded, no restart.`;
}

function replyModeReply(arg: string): string {
  const a = loadAccess();
  const mode = arg.trim().toLowerCase() as ReplyMode;
  if (!mode) {
    return [
      `Reply mode: ${a.settings.replyMode}`,
      "",
      "whitelist — only admins + listed guests get replies (default)",
      "all — reply to anyone (strangers rate-limited to 8/hour)",
      "mute — silence guests; admins always get through",
      "",
      "Change it: /replymode all · /replymode whitelist · /replymode mute",
    ].join("\n");
  }
  if (mode !== "whitelist" && mode !== "all" && mode !== "mute") {
    return "Mode must be whitelist, all or mute.";
  }
  saveAccess({ ...a, settings: { replyMode: mode } });
  const meaning = mode === "all"
    ? "I now reply to anyone who texts (strangers rate-limited)."
    : mode === "mute"
      ? "Guests are silenced — only admins get replies."
      : "Back to whitelist — only admins + listed guests get replies.";
  return `Reply mode: ${mode}. ${meaning}`;
}

function styleReply(ctx: CmdCtx, arg: string): string {
  const file = join(cfg().brainDir, "STYLE.md");
  const current = (() => {
    try { return readFileSync(file, "utf8").trim(); } catch { return ""; }
  })();
  const rest = arg.trim();
  if (!rest) {
    return [
      "Standing style rules — injected into EVERY reply I send:",
      current || "(none yet — set one: /style always reply in bullet points)",
      "",
      `/style <rule> — add a rule · /style clear — remove all (${current.length}/${STYLE_BUDGET} chars)`,
    ].join("\n");
  }
  if (rest.toLowerCase() === "clear") {
    if (ctx.role !== "admin") return ADMIN_ONLY;
    writeFileSync(file, "");
    return "Style rules cleared.";
  }
  if (ctx.role !== "admin") return ADMIN_ONLY;
  const next = (current ? current + "\n" : "") + `- ${rest}`;
  if (next.length > STYLE_BUDGET) {
    return `That would push STYLE.md to ${next.length} chars (budget ${STYLE_BUDGET}). Remove a rule first: /style clear.`;
  }
  writeFileSync(file, next + "\n");
  return `Rule added and live in every reply from now on: "${rest.slice(0, 80)}"`;
}

function contactsReply(ctx: CmdCtx, arg: string): string {
  const dir = join(cfg().brainDir, "contacts");
  const rest = arg.trim();
  const rm = rest.match(/^remove\s+(\S+)$/i);
  if (rm) {
    if (ctx.role !== "admin") return ADMIN_ONLY;
    const id = rm[1]!.replace(/\.md$/, "").replace(/[^a-zA-Z0-9._-]/g, "");
    if (!id || id.includes("..")) return "Bad contact id.";
    const file = join(dir, `${id}.md`);
    if (!existsSync(file)) return `No contact playbook "${rm[1]}" — see /contacts`;
    rmSync(file);
    return `Removed contact playbook ${id}.`;
  }
  const names = listContacts();
  if (!names.length) {
    return [
      "No contact playbooks yet.",
      "",
      "Tell me in chat how to treat someone (\"reply to my mom short and formal\")",
      "and I'll write brain/contacts/<number>.md — loaded automatically for them.",
    ].join("\n");
  }
  return [
    "Contact playbooks (loaded automatically when that person texts):",
    ...names.map((n) => {
      try {
        const first = readFileSync(join(dir, `${n}.md`), "utf8").trim().split("\n")[0];
        return `- ${n} — ${first.slice(0, 70)}`;
      } catch { return `- ${n}`; }
    }),
    "Remove: /contacts remove <id> · Edit: just tell me in chat.",
  ].join("\n");
}

function factsReply(arg: string): string {
  const rest = arg.trim();
  const del = rest.match(/^del\s+(.+)$/i);
  if (del) {
    if (!delFact(del[1]!.trim())) return `No fact "${del[1]!.trim()}".`;
    return `Forgot: ${del[1]!.trim()}`;
  }
  const term = rest.replace(/^(show|list)\s+/i, "").trim();
  const facts = term ? searchFacts(term, 15) : listFacts().slice(0, 15);
  if (!facts.length) {
    return term ? `No facts matching "${term}".` : "No facts stored yet. Tell me something exact to remember (a number, a name, a config) and I'll keep it.";
  }
  return [
    `Facts I remember${term ? ` matching "${term}"` : ""} (newest first):`,
    ...facts.map((f) => `- ${f.key}: ${f.value.slice(0, 120)} (${f.updated.slice(0, 10)})`),
    "Remove: /facts del <key> · Add: just tell me the exact detail.",
  ].join("\n");
}

export async function handleCommand(line: string, ctx: CmdCtx): Promise<CmdResult> {
  let trimmed = line.trim();
  const intent = ctx.role === "admin" ? modelIntent(trimmed) : null;
  if (intent !== null) trimmed = `/model ${intent}`.trim();
  const m = trimmed.match(/^(\/[a-zA-Z0-9_]+)(?:\s+([\s\S]+))?$/);
  if (!m) return { handled: false };
  const cmd = m[1].toLowerCase();
  const arg = (m[2] ?? "").trim();
  const admin = ctx.role === "admin";

  switch (cmd) {
    case "/help": case "/start": case "/menu": case "/commands":
      return { handled: true, reply: helpMenu(ctx) };

    case "/model": {
      if (!arg) {
        return {
          handled: true,
          reply: [
            `Current model: ${getModel(ctx.chatKey)}`,
            "",
            "/model sonnet — balanced, recommended",
            "/model opus — most capable",
            "/model haiku — fastest / cheapest",
            "/model <full-model-id> — anything `claude` accepts",
          ].join("\n"),
        };
      }
      if (!admin) return { handled: true, reply: ADMIN_ONLY };
      const model = normalizeModel(arg);
      if (!model) {
        return { handled: true, reply: `Unknown model "${arg}". Try: /model sonnet | opus | haiku` };
      }
      setModel(ctx.chatKey, model);
      // The running session keeps its model; the server kills it so the next
      // message respawns (resumed) on the new one.
      return { handled: true, reply: `Model set to ${model} for this chat — applies from your next message.`, action: "resetSession" };
    }

    case "/vps":
      return { handled: true, reply: admin ? vpsStatus() : ADMIN_ONLY };

    case "/pair": {
      if (!admin) return { handled: true, reply: ADMIN_ONLY };
      const phone = arg.replace(/[\s+()-]/g, "");
      if (!/^\d{8,15}$/.test(phone)) {
        return { handled: true, reply: "Usage: /pair <whatsapp number with country code>, e.g. /pair 2207123456" };
      }
      return { handled: true, reply: await pairWhatsApp(phone) };
    }

    case "/new": case "/clear": {
      clearSession(ctx.chatKey);
      return {
        handled: true,
        reply: "Fresh conversation started — previous history in this chat is cleared (long-term memory stays).",
        action: "resetSession", // also drop the warm process so it truly starts fresh
      };
    }

    case "/mode": {
      const cur = getLevel();
      if (!arg) {
        return {
          handled: true,
          reply: [
            `Security level: ${cur} — ${LEVEL_HELP[cur]}`,
            "",
            "locked — read-only tools (Read/Grep/Glob)",
            "strict — no Bash, no web tools",
            "moderate — all tools, pinned to the project directory",
            "unrestricted — all tools, no directory constraint",
            "",
            "Change it: /mode strict · /mode moderate · …",
            "(Guests are never affected — they get no tools at every level.)",
          ].join("\n"),
        };
      }
      if (!admin) return { handled: true, reply: ADMIN_ONLY };
      if (!(SECURITY_LEVELS as string[]).includes(arg.toLowerCase())) {
        return { handled: true, reply: `Unknown level "${arg}". Try: locked | strict | moderate | unrestricted` };
      }
      const level = arg.toLowerCase() as ReturnType<typeof getLevel>;
      setLevel(level);
      // Kill every warm session so the next message respawns with the new
      // flags and system prompt (--resume keeps conversation continuity).
      return {
        handled: true,
        reply: `Security level: ${cur} → ${level} (${LEVEL_HELP[level]}). Applies from the next message — warm sessions were cycled.`,
        action: "cycleSessions",
      };
    }

    case "/status": {
      if (!admin) {
        return { handled: true, reply: `uptime: ${fmtUptime(Date.now() - ctx.startedAt)} · model: ${getModel(ctx.chatKey)}` };
      }
      const stats = messageStats();
      const session = getSession(ctx.chatKey);
      const brain = loadBrain();
      const size = (s: string) => `${s.length}/${BRAIN_BUDGET}`;
      const tasks = pendingTasks(ctx.chatKey).length;
      return {
        handled: true,
        reply: [
          `claude-chat v${VERSION}`,
          `uptime: ${fmtUptime(Date.now() - ctx.startedAt)}`,
          `model: ${getModel(ctx.chatKey)} (this chat)`,
          `security: ${getLevel()} (/mode)`,
          session?.session_id
            ? `session: active · ${session.turns} turns${session.summary ? " (compacted before)" : ""}`
            : "session: fresh",
          `messages: ${stats.today} today, ${stats.total} total`,
          `triggers: ${tasks} pending`,
          `skills: ${listSkills().length} loaded`,
          `memory: USER ${size(brain.user)} · MEMORY ${size(brain.memory)}`,
          ...(brain.warnings.length ? [`warnings: ${brain.warnings.join("; ")}`] : []),
        ].join("\n"),
      };
    }

    case "/search": {
      if (!arg) return { handled: true, reply: "Search what? e.g. /search deploy quiz" };
      // Privacy guardrail: admins search everything; guests/strangers only
      // their own chat, and never see the (private) facts table.
      const [chan, ...rest] = ctx.chatKey.split(":");
      const facts = admin ? searchFacts(arg, 4) : [];
      const hits = searchMessages(arg, admin ? { limit: 8 } : { limit: 8, channel: chan, chatId: rest.join(":") });
      if (!hits.length && !facts.length) {
        return { handled: true, reply: admin ? `Nothing found for "${arg}".` : `Nothing in our conversation matches "${arg}".` };
      }
      const parts: string[] = [];
      if (facts.length) {
        parts.push("Facts:", ...facts.map((f) => `- ${f.key}: ${f.value.slice(0, 120)}`));
      }
      if (hits.length) {
        if (parts.length) parts.push("");
        parts.push("Messages:", ...hits.map((h) => {
          const who = h.sender_id === "agent" ? "me" : h.sender_id;
          return `[${h.ts.slice(5, 16)}] ${who}: ${h.text}`;
        }));
      }
      return { handled: true, reply: parts.join("\n") };
    }

    case "/files": {
      const files = recentUploads(ctx.chatKey, 10);
      if (!files.length) return { handled: true, reply: "No files sent yet. Send me anything — I keep and remember them." };
      return {
        handled: true,
        reply: [
          "Files you've sent me (newest last):",
          ...files.map((f) => {
            const kb = f.size ? ` · ${Math.max(1, Math.round(f.size / 1024))} KB` : "";
            return `- ${f.name ?? f.path.split("/").pop()} (${f.kind}${kb}) — ${f.ts.slice(0, 16)}`;
          }),
        ].join("\n"),
      };
    }

    case "/trigger": case "/task": {
      // /trigger +10m do X   |   /task cancel 3
      if (cmd === "/task" || arg.startsWith("cancel")) {
        const id = Number((arg.match(/cancel\s+(\d+)/) ?? [])[1]);
        if (!id) return { handled: true, reply: listTasksReply(ctx) };
        if (!admin) return { handled: true, reply: ADMIN_ONLY };
        return { handled: true, reply: cancelTask(id, ctx.chatKey) ? `Trigger #${id} cancelled.` : `No pending #${id} in this chat.` };
      }
      if (!admin) return { handled: true, reply: ADMIN_ONLY };
      const tm = arg.match(/^(\S+)\s+([\s\S]+)$/);
      if (!tm) return { handled: true, reply: "Usage: /trigger <when> <task> — e.g. /trigger +10m check the deploy" };
      const when = parseWhen(tm[1]!);
      if (!when) return { handled: true, reply: `Couldn't parse "${tm[1]}". Try +10m, 15:30, tomorrow 09:00, daily 09:00, every 10m.` };
      if (countPendingTasks(ctx.chatKey) >= 25) return { handled: true, reply: "Too many pending triggers (25) — cancel some with /tasks first." };
      const [channel, ...rest] = ctx.chatKey.split(":");
      addTask({
        runAt: when.at, repeatMs: when.repeatMs, channel, chatId: rest.join(":"),
        prompt: tm[2]!.trim(),
      });
      return {
        handled: true,
        reply: `⏰ Scheduled: ${tm[2]!.trim().slice(0, 80)}${tm[2]!.length > 80 ? "…" : ""} — fires ${humanDelay(when.at)}${when.repeatMs ? ", repeats" : ""}. I'll message you here.`,
      };
    }

    case "/tasks":
      return { handled: true, reply: listTasksReply(ctx) };

    case "/compact":
      return { handled: true, reply: "__COMPACT__" }; // server intercepts and runs compaction

    case "/skills": {
      const skills = listSkills();
      return {
        handled: true,
        reply: skills.length
          ? ["Skill playbooks:", ...skills.map((s) => `- ${s}`),
             "", "Claude reads skills/<name>.md automatically when a task matches.",
             admin ? "Add: /skill install <git-url>" : ""].filter(Boolean).join("\n")
          : "No skills yet. Drop a playbook in skills/ or /skill install <git-url>.",
      };
    }

    case "/skill": {
      if (!admin) return { handled: true, reply: ADMIN_ONLY };
      const op = arg.split(/\s+/)[0] ?? "";
      if (op === "install") {
        return { handled: true, reply: await installSkill(arg.split(/\s+/).slice(1).join(" ")) };
      }
      if (op === "remove" || op === "rm") {
        const name = arg.split(/\s+/)[1] ?? "";
        if (!name || !listSkills().includes(name)) return { handled: true, reply: `No skill "${name}" — see /skills` };
        // symlink/traversal guard: the name must resolve inside the skills dir
        const target = safeJoin(cfg().skillsDir, `${name}.md`);
        if (!target) return { handled: true, reply: `Refusing to remove "${name}" — resolves outside the skills dir.` };
        rmSync(target);
        return { handled: true, reply: `Removed skill ${name}.` };
      }
      return { handled: true, reply: "Usage: /skill install <git-url> | /skill remove <name>" };
    }

    case "/mcp": {
      if (!admin) return { handled: true, reply: ADMIN_ONLY };
      const [op, ...rest] = arg.split(/\s+/);
      if (!op || op === "list") {
        const r = await sh(cfg().claudeBin, ["mcp", "list"], 30000);
        return { handled: true, reply: r.out.slice(0, 1500) || "(no output)" };
      }
      if (op === "add" || op === "remove" || op === "remove-json" || op === "get") {
        if (!rest.length) return { handled: true, reply: `Usage: /mcp ${op} <name> …` };
        const r = await sh(cfg().claudeBin, ["mcp", op, ...rest], 30000);
        return { handled: true, reply: r.out.slice(0, 1200) || "done." };
      }
      return { handled: true, reply: "Usage: /mcp list | add <name> <command…> | remove <name>" };
    }

    case "/access":
      if (!admin) return { handled: true, reply: ADMIN_ONLY };
      return { handled: true, reply: accessReply(arg.split(/\s+/).filter(Boolean)) };

    case "/replymode":
    case "/mute":
    case "/unmute": {
      if (!admin) return { handled: true, reply: ADMIN_ONLY };
      const want = cmd === "/mute" ? "mute" : cmd === "/unmute" ? "whitelist" : arg;
      return { handled: true, reply: replyModeReply(want) };
    }

    case "/style":
      if (!admin) return { handled: true, reply: ADMIN_ONLY };
      return { handled: true, reply: styleReply(ctx, arg) };

    case "/contacts":
      if (!admin) return { handled: true, reply: ADMIN_ONLY };
      return { handled: true, reply: contactsReply(ctx, arg) };

    case "/facts":
      if (!admin) return { handled: true, reply: ADMIN_ONLY };
      return { handled: true, reply: factsReply(arg) };

    case "/update":
      if (!admin) return { handled: true, reply: ADMIN_ONLY };
      if (process.env.ALLOW_SELF_UPDATE !== "1") return { handled: true, reply: "Self-update is off. Set ALLOW_SELF_UPDATE=1 in .env to enable it." };
      if (!existsSync(join(ROOT, ".git"))) return { handled: true, reply: "This install isn't a git checkout — /update needs git." };
      return { handled: true, reply: "Pulling latest code and restarting…", action: "update" };

    case "/restart":
      if (!admin) return { handled: true, reply: ADMIN_ONLY };
      return { handled: true, reply: "Restarting — back in a few seconds.", action: "restart" };

    case "/memory": {
      if (!admin) return { handled: true, reply: ADMIN_ONLY };
      const brain = loadBrain();
      const facts = listFacts().length;
      return {
        handled: true,
        reply: [
          `USER.md — ${brain.user.length} chars`,
          `MEMORY.md — ${brain.memory.length} chars`,
          `HEARTBEAT.md — ${brain.heartbeat.length} chars`,
          `STYLE.md — ${brain.style.length} chars`,
          `facts — ${facts} stored`,
          `contacts — ${listContacts().length} playbooks`,
          ...(brain.warnings.length ? ["", `Warnings:\n- ${brain.warnings.join("\n- ")}`] : []),
        ].join("\n"),
      };
    }

    default:
      return { handled: false }; // unknown command → let Claude answer it
  }
}
