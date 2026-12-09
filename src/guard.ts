/**
 * guard.ts — outbound guardrails, enforced in code so they hold even when a
 * prompt is ignored. Currently: credential redaction on everything the agent
 * sends (model replies, command output, heartbeat lines).
 */

/** Token shapes that must never reach a phone, whatever the model decided. */
const TOKEN_RE = new RegExp(
  "\\b(?:ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}" +
    "|sk-ant-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}" +
    "|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}" +
    "|-----BEGIN [A-Z ]*PRIVATE KEY-----)",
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

/**
 * Strip credentials from anything the agent tries to send. The agent can still
 * USE secrets via its tools; it just can't echo them into a chat (where
 * guests, screenshots, or a stolen phone would see them). "[redacted]" tells
 * the owner exactly what was withheld.
 */
export function redactSecrets(text: string): string {
  let out = text.replace(TOKEN_RE, "[redacted]");
  for (const v of collectEnvSecrets()) {
    // Also strip base64/hex encodings — classic exfil trick.
    for (const form of [v, Buffer.from(v).toString("base64"), Buffer.from(v).toString("hex")]) {
      if (out.includes(form)) out = out.split(form).join("[redacted]");
    }
  }
  return out;
}
