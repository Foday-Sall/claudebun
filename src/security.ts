/**
 * security.ts — four security levels for ADMIN Claude sessions, hot-switchable
 * from chat with /mode (pattern ported from claudeclaw, adapted to claudebun).
 *
 *   locked        — read-only tools (Read, Grep, Glob). No edits, no shell.
 *   strict        — no Bash and no web tools; files and MCP stay available.
 *   moderate      — all tools, but the system prompt pins the agent to the
 *                   project directory (dirScopePrompt).
 *   unrestricted  — all tools, no directory constraint (previous default
 *                   behavior; Bash is still gated by the confirmation hook).
 *
 * Guests are unaffected: they run with no tools at all in every level.
 *
 * The level lives in data/SECURITY_LEVEL so it survives restarts and applies
 * instantly to every new spawn (warm sessions are cycled on change via /mode).
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { cfg, ROOT } from "./config";
import type { Role } from "./memory";

export type SecurityLevel = "locked" | "strict" | "moderate" | "unrestricted";

export const SECURITY_LEVELS: SecurityLevel[] = [
  "locked", "strict", "moderate", "unrestricted",
];

export const LEVEL_HELP: Record<SecurityLevel, string> = {
  locked: "read-only tools (Read/Grep/Glob)",
  strict: "no Bash, no web tools",
  moderate: "all tools, pinned to the project directory",
  unrestricted: "all tools, no directory constraint",
};

function levelFile(): string {
  return join(cfg().dataDir, "SECURITY_LEVEL");
}

/** Current level: data/SECURITY_LEVEL → env SECURITY_LEVEL → unrestricted. */
export function getLevel(): SecurityLevel {
  if (process.env.CLAUDEBUN_TERMINAL_APPROVAL === "1") return "unrestricted";
  try {
    if (existsSync(levelFile())) {
      const raw = readFileSync(levelFile(), "utf8").trim() as SecurityLevel;
      if ((SECURITY_LEVELS as string[]).includes(raw)) return raw;
    }
  } catch { /* unreadable — fall through */ }
  const env = process.env.SECURITY_LEVEL as SecurityLevel | undefined;
  if (env && (SECURITY_LEVELS as string[]).includes(env)) return env;
  return "unrestricted";
}

export function setLevel(level: SecurityLevel): void {
  mkdirSync(cfg().dataDir, { recursive: true });
  writeFileSync(levelFile(), level + "\n");
}

/**
 * Directory containment instruction injected into the system prompt at
 * `moderate` — the prompt-side half of the containment (the realpath side
 * lives in paths.ts and covers the paths the harness itself touches).
 */
export function dirScopePrompt(): string {
  return [
    `CRITICAL SECURITY CONSTRAINT: You are scoped to the project directory: ${ROOT}`,
    "You MUST NOT read, write, edit, or delete any file outside this directory.",
    "You MUST NOT run bash commands that modify anything outside this directory " +
      "(no cd /, no /etc, no ~/, no ../.. escapes).",
    "If a request requires accessing files outside the project, refuse and explain why.",
  ].join("\n");
}

/** True when the system prompt should carry the directory-scope constraint. */
export function dirScoped(): boolean {
  return getLevel() === "moderate";
}

/**
 * Tool flags for a role under the current security level. Guests always get
 * the no-tools treatment; admins get the level-specific restriction. This
 * replaces the plain role check claude.ts/session.ts used before.
 */
export function securityArgs(
  role: Role,
  adminTools: string,
  guestDeny: string,
): string[] {
  if (role === "guest") {
    // unchanged: guests never get tools, whatever the level says
    return ["--tools=", "--disallowedTools=" + guestDeny];
  }
  switch (getLevel()) {
    case "locked":
      // Read-only: no edits, no shell, no web — regardless of allowedTools.
      return ["--tools=Read,Grep,Glob"];
    case "strict":
      // no Bash / web; deny wins over allow in Claude Code's permission system
      return ["--allowedTools", adminTools, "--disallowedTools=Bash,WebFetch,WebSearch"];
    case "moderate":
    case "unrestricted":
    default:
      return ["--allowedTools", adminTools];
  }
}
