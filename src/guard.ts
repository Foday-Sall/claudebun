/**
 * guard.ts — outbound guardrails, enforced in code so they hold even when a
 * prompt is ignored. Currently: credential redaction on everything the agent
 * sends (model replies, command output, heartbeat lines, Bash-confirmation
 * prompts) and personal-ID redaction (admin phones / Telegram chat ids).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cfg } from "./config";

/** Token shapes that must never reach a phone, whatever the model decided. */
const TOKEN_RE = new RegExp(
  "\\b(?:ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}" +
    "|sk-ant-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}" +
    "|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})" +
    // Private-key headers: no \b — a leading "-" is a non-word char, so a
    // word boundary can never exist before them.
    "|-----BEGIN [A-Z ]*PRIVATE KEY-----",
  "g",
);
const SECRET_NAME_RE = /(token|key|pass|secret|password|auth|webhook)/i;

/**
 * Values from .env (secret-looking names). Scanned fresh on every call — env
 * is small and this runs once per outbound message, so staleness is the only
 * thing a cache would buy.
 */
function collectEnvSecrets(): string[] {
  return Object.entries(process.env)
    .filter(([k, v]) => SECRET_NAME_RE.test(k) && typeof v === "string" && v.length >= 8)
    .map(([, v]) => v as string);
}

/** The daemon↔hook shared secret — if it ever lands in a chat, kill it. */
function internalSecretValue(): string {
  try {
    return readFileSync(join(cfg().dataDir, "internal-secret"), "utf8").trim();
  } catch {
    return ""; // not created yet — nothing to redact
  }
}

/**
 * Personal identifiers (admin WhatsApp numbers / Telegram chat ids from
 * brain/ACCESS.json) — the owner's identity must never be echoed to guests
 * or into logs that get screenshotted. Skipped in one place on purpose:
 * scripts/secret-scan.ts reads this same file for its checks.
 */
export function personalIds(): string[] {
  try {
    const raw = JSON.parse(readFileSync(join(cfg().brainDir, "ACCESS.json"), "utf8"));
    const admins = raw?.admins ?? {};
    return [...(admins.whatsapp ?? []), ...(admins.telegram ?? [])]
      .filter((s: unknown) => typeof s === "string" && s.length >= 7 && !String(s).startsWith("<"));
  } catch {
    return []; // no ACCESS.json (tests / fresh checkout) — nothing personal to strip
  }
}

/**
 * Strip credentials and personal IDs from anything the agent tries to send.
 * The agent can still USE secrets via its tools; it just can't echo them
 * into a chat (where guests, screenshots, or a stolen phone would see them).
 * "[redacted]" tells the owner exactly what was withheld.
 */
export function redactSecrets(text: string): string {
  let out = text.replace(TOKEN_RE, "[redacted]");
  const secrets = [...collectEnvSecrets(), internalSecretValue()];
  for (const v of secrets) {
    if (!v) continue;
    // Also strip base64/hex encodings — classic exfil trick.
    for (const form of [v, Buffer.from(v).toString("base64"), Buffer.from(v).toString("hex")]) {
      if (out.includes(form)) out = out.split(form).join("[redacted]");
    }
  }
  for (const id of personalIds()) {
    out = out.split(id).join("[redacted]").split(`+${id}`).join("[redacted]");
  }
  return out;
}

/** Detect secrets in arbitrary text (pre-commit scanner + tests use this). */
export function findSecrets(text: string): string[] {
  const hits = [...text.matchAll(TOKEN_RE)].map((m) => m[0]);
  for (const id of personalIds()) {
    if (text.includes(id)) hits.push(id);
  }
  return hits;
}
