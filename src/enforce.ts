/**
 * enforce.ts — hard, deterministic enforcement of the rules CLAUDE.md used to
 * state only as prose. Everything here is code the runtime checks itself:
 *   - banned channel plugins (the "409 war": a plugin poller steals updates)
 *   - the user-scope ~/.claude/settings.json that could re-enable them
 *   - protected files that must not be edited without the owner's "yes"
 *   - commands that must be denied outright (kill watchdog, bypass the
 *     Bash confirmation gate, enable a channel plugin)
 *   - the single-instance daemon lock (two pollers = 409 war + double replies)
 *
 * IMPORTANT: this module is imported by the PreToolUse hook
 * (src/hooks/bash-confirm.ts), which must stay side-effect-free — so this
 * file may only use node: builtins. No config/db imports, ever.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";

/** Messaging-channel plugins that must never load — the daemon owns the channels. */
export const BANNED_PLUGINS = ["telegram@claude-plugins-official", "whatsapp@gowa"] as const;

/**
 * CLI override for every `claude` spawn now lives in plugin-ban.ts
 * (pluginSettingsArg) — it combines this static list with whatever
 * channel-capable plugins are found on disk, all forced off.
 */

/**
 * Remove banned plugins from a settings file (the user scope at
 * ~/.claude/settings.json). Returns the plugins it disabled. Corrupt or
 * missing files are left alone — the spawn-time override still protects us.
 */
export function sanitizeUserSettings(settingsPath: string): string[] {
  let raw: any;
  try {
    raw = JSON.parse(readFileSync(settingsPath, "utf8"));
  } catch {
    return []; // missing/corrupt — nothing to sanitize
  }
  const plugins = raw?.enabledPlugins;
  if (!plugins || typeof plugins !== "object") return [];
  const disabled: string[] = [];
  for (const name of BANNED_PLUGINS) {
    if (plugins[name] === true) {
      plugins[name] = false;
      disabled.push(name);
    }
  }
  if (disabled.length) writeFileSync(settingsPath, JSON.stringify(raw, null, 2) + "\n");
  return disabled;
}

/** Repo paths the owner must explicitly confirm before the agent edits them. */
const PROTECTED_FILES = [
  ".claude/settings.json", // hook registration + permission lists
  "CLAUDE.md", // safety rules ("constitution")
  ".env", // daemon credentials and executable configuration
  "data/internal-secret", // shared secret between daemon and hooks
  "brain/ACCESS.json", // who may talk to the bot (allowed chat IDs)
  "scripts/watchdog.sh", // keeps the daemon alive
  "scripts/update.sh", // deploys new code
];
/** Directories whose whole tree is protected. */
const PROTECTED_DIRS = ["src/hooks"];

function underRoot(repoRoot: string, absPath: string, rel: string): boolean {
  const p = normalize(absPath).split(sep).join("/");
  return PROTECTED_FILES.includes(rel) || PROTECTED_DIRS.some((d) => p.startsWith(`${repoRoot}/${d}/`));
}

/**
 * True when the given path (absolute, or relative to the project) is a
 * protected security/config file. Checks BOTH the lexical path and the
 * real path, so symlinking a protected file away (or into place) cannot
 * dodge the check.
 */
export function isProtectedFile(filePath: string, repoRoot = process.env.CLAUDE_PROJECT_DIR ?? process.cwd()): boolean {
  if (!filePath) return false;
  const abs = isAbsolute(filePath) ? filePath : join(repoRoot, filePath);
  const rel = normalize(abs).split(sep).join("/").replace(/\/+$/, "");
  const root = normalize(repoRoot).split(sep).join("/");
  if (!rel.startsWith(`${root}/`)) return false; // outside the repo
  const relPath = rel.slice(root.length + 1);
  if (underRoot(root, rel, relPath)) return true;
  try {
    // Same test on the real path — catches symlink indirection both ways.
    const real = realpathSync(existsSync(abs) ? abs : repoRoot);
    const realRoot = realpathSync(repoRoot);
    const realRel = normalize(real).split(sep).join("/").replace(`${realRoot}/`, "");
    if (rel.startsWith(`${root}/`) && real.startsWith(`${realRoot}/`)) {
      return underRoot(realRoot, real, realRel);
    }
  } catch { /* target doesn't exist yet — lexical check already ran */ }
  return false;
}

/** A command that must be denied outright — the owner's "yes" cannot override it. */
export interface CommandViolation {
  reason: string;
}

/** Patterns that break the daemon or its guardrails if they ever run. */
const VIOLATIONS: Array<{ re: RegExp; reason: string }> = [
  {
    re: /claude\s+plugin\s+(install|enable)\b[^|;&]*(telegram|whatsapp|gowa|claude-plugins-official)/i,
    reason: "channel plugins (telegram/whatsapp) are banned — the daemon owns the channels; a plugin poller causes the 409 war and stops the bot replying",
  },
  {
    re: /["']?(?:telegram@claude-plugins-official|whatsapp@gowa)["']?\s*:\s*true/i,
    reason: "enabling a banned channel plugin in settings — the daemon owns the channels",
  },
  {
    re: /(systemctl\s+--user\s+(stop|kill|restart|disable)\s+[^|;&]*claude-chat|(?:pkill|kill)[^|;&]*(?:watchdog|claudebun|claude-chat)|kill\s+\$\([^)]*watchdog\.pid)/i,
    reason: "killing the watchdog is not allowed — it keeps the daemon alive",
  },
  {
    re: /BASH_CONFIRM=0|\bunset\s+BASH_CONFIRM\b/i,
    reason: "bypassing the Bash confirmation gate is not allowed",
  },
  {
    re: /(?:^|[;&|\s])(?:env\s+)?(?:claude|claude-code)\b[^;&|]*--(?:dangerously-skip-permissions|allowedTools)/i,
    reason: "nested Claude processes cannot be launched from a bot session",
  },
  {
    re: /\b(cat|head|tail|less|more|strings|xxd|od)\b[^|;&]*internal-secret/i,
    reason: "data/internal-secret must never be read into a chat or command output",
  },
];

/** Returns the violation if the command must be hard-denied, else null. */
export function commandViolation(command: string): CommandViolation | null {
  if (!command) return null;
  // Shell permits adjacent quoted fragments to form one token (e.g.
  // wat''chdog.sh). Remove quoting and escaped characters before matching so
  // ordinary obfuscation cannot bypass the hard-deny categories.
  const cmd = command.slice(0, 2000)
    .replace(/\\([\\'"$`])/g, "$1")
    .replace(/[\'"`]/g, "");
  return VIOLATIONS.find((v) => v.re.test(cmd)) ?? null;
}

/**
 * Single-instance lock for the server: a pid file in the data dir. Alive
 * pid → refuse to start (fail closed). Dead/stale pid → take over.
 * Returns a release() function, or null when another daemon is running.
 */
export function acquireDaemonLock(lockPath: string): (() => void) | null {
  try {
    const pid = parseInt(readFileSync(lockPath, "utf8").trim(), 10);
    if (Number.isFinite(pid) && pid > 0) {
      process.kill(pid, 0); // throws ESRCH when the pid is gone
      return null; // a live daemon owns the lock
    }
  } catch (err: any) {
    if (err?.code === "EPERM") return null; // alive but not ours — still refuse
    // ENOENT (no lock) or ESRCH (stale lock) → take it below
  }
  try {
    mkdirSync(dirname(lockPath), { recursive: true }); // fresh install: data/ may not exist yet
    rmSync(lockPath, { force: true }); // clear the stale entry for an atomic take-over
    writeFileSync(lockPath, `${process.pid}\n`, { flag: "wx" });
  } catch {
    return null; // lost a simultaneous start race
  }
  return () => {
    try {
      if (readFileSync(lockPath, "utf8").trim() === String(process.pid)) rmSync(lockPath);
    } catch { /* already gone */ }
  };
}
