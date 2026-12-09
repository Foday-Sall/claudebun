/**
 * paths.ts — symlink-safe path containment (ported pattern from claudeclaw).
 *
 * A lexical startsWith() check is not sufficient: a symlink planted at any
 * level (uploads/<day>, skills/<name>, agents/<dir>…) can point outside the
 * base and still pass a string-prefix check. Every harness-side write or
 * copy resolves the REAL path first and verifies containment against the
 * resolved base.
 */
import { mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";

function real(p: string): string {
  try { return realpathSync(p); } catch { return resolve(p); } // not created yet
}

/**
 * Ensure `dir` exists and resolves inside `base` (both resolved via realpath).
 * Returns the resolved dir, or throws when containment fails. Mirrors
 * claudeclaw's ensureAgentDir: realpath AFTER mkdir so symlinks planted at
 * any level are caught before anything is written through them.
 */
export function containedDir(base: string, dir: string): string {
  mkdirSync(dir, { recursive: true });
  const realBase = real(base);
  const realDir = real(dir);
  if (!realDir.startsWith(realBase + sep)) {
    throw new Error(`"${dir}" resolves outside "${base}" via symlink — refusing`);
  }
  return realDir;
}

/**
 * Safely join an untrusted NAME onto a base dir: the name may not be
 * absolute, contain traversal segments, or be a symlink that escapes.
 * Returns the joined path (parents NOT created — callers decide), or null
 * when the name is unsafe. Use for filenames that arrive from chat.
 */
export function safeJoin(base: string, untrustedName: string): string | null {
  if (!untrustedName || untrustedName.includes("\0")) return null;
  if (isAbsolute(untrustedName)) return null;
  // Any traversal segment REJECTS the name outright — never silently rewrite
  // what an attacker handed us.
  const rawParts = untrustedName.split(/[\\/]/);
  if (rawParts.some((p) => p === "..")) return null;
  const parts = rawParts.filter((p) => p && p !== ".");
  if (!parts.length) return null;
  const lexical = join(resolve(base), ...parts);
  const realBase = real(base);
  const realTarget = real(lexical);
  // Either it doesn't exist yet (lexical containment is then sufficient —
  // parents are harness-created), or it exists and must resolve inside base.
  if (realTarget === lexical || realTarget.startsWith(realBase + sep)) return lexical;
  return null; // exists and resolves outside base via symlink
}

/**
 * Verify an EXISTING path (e.g. a file to copy/read) is really inside base
 * after symlink resolution. Returns the real path or null.
 */
export function isInside(base: string, target: string): string | null {
  const realBase = real(base);
  const realTarget = real(target);
  if (realTarget === realBase || realTarget.startsWith(realBase + sep)) return realTarget;
  return null;
}
