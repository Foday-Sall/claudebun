/**
 * secret-scan.ts — deterministic secret/PII gate for git operations.
 *
 *   bun scripts/secret-scan.ts          → scan staged files (pre-commit hook)
 *   bun scripts/secret-scan.ts --all    → scan every tracked file (CI)
 *
 * Blocks tokens (ghp_, github_pat_, sk-, xoxb-, AKIA, …), private keys, and
 * the admin's personal IDs (from brain/ACCESS.json) from ever being committed.
 * Exits 1 with the offenders, so `git commit` / CI fails on the spot.
 *
 * Paths that intentionally contain FAKE tokens (the scrubber tests, docs with
 * placeholder examples) are skipped — listed in IGNORED_PATHS.
 */
import { readFileSync } from "node:fs";
import { findSecrets } from "../src/guard";

/** Files whose fake tokens are deliberate (test fixtures + docs templates). */
const IGNORED_PATHS = [/^tests\//, /^docs\//, /\.example\.(json|md)$/, /\.env\.example$/, /^\.github\//, /^scripts\/secret-scan\.ts$/, /^src\/guard\.ts$/];

function isIgnored(path: string): boolean {
  return IGNORED_PATHS.some((re) => re.test(path));
}

function gitFiles(stagedOnly: boolean): string[] {
  const args = stagedOnly
    ? ["diff", "--cached", "--name-only", "--diff-filter=ACM"]
    : ["ls-files"];
  const proc = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "ignore" });
  if (proc.exitCode !== 0) return [];
  return proc.stdout.toString().split("\n").map((l) => l.trim()).filter(Boolean);
}

/** Scan one file; returns "path:line → secret" strings for each finding. */
function scanFile(path: string): string[] {
  if (isIgnored(path)) return [];
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return []; // binary/unreadable (media, lock files) — nothing to scan
  }
  const findings: string[] = [];
  text.split("\n").forEach((line, i) => {
    for (const hit of findSecrets(line)) {
      findings.push(`${path}:${i + 1} → ${hit.slice(0, 12)}…`);
    }
  });
  return findings;
}

export function scanAll(paths: string[]): string[] {
  return paths.flatMap((p) => scanFile(p));
}

if (import.meta.main) {
  const stagedOnly = !process.argv.includes("--all");
  const findings = scanAll(gitFiles(stagedOnly));
  if (findings.length) {
    console.error(`secret-scan: REFUSING — ${findings.length} secret(s)/personal ID(s) found:`);
    for (const f of findings) console.error(`  ${f}`);
    console.error("Remove/rotate them before committing (tests and examples are auto-skipped).");
    process.exit(1);
  }
  console.log(`secret-scan: clean (${stagedOnly ? "staged" : "all tracked"} files scanned)`);
}
