import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { cfg } from "./config";
import { internalSecret } from "./claude";
import { redactSecrets } from "./guard";

export type ApprovalChoice = "once" | "always" | "deny";
export interface ApprovalRequest { toolName: string; command: string; description?: string; sensitive: boolean; signal?: AbortSignal }

const grantsPath = () => join(cfg().dataDir, "terminal-approvals.json");
const fingerprint = (tool: string, command: string) => createHash("sha256").update(`${tool}\0${command}`).digest("hex");

export function isSensitiveAction(tool: string, command: string): boolean {
  if (tool.startsWith("mcp__whatsapp__")) return true;
  if (/^mcp__github-pat__/.test(tool) && !/__(?:search|list|get|fetch|read)_/i.test(tool)) return true;
  const safeGithubRead = /^gh\s+(?:auth\s+status|config\s+get|search|status|repo\s+(?:view|list)|pr\s+(?:view|list|status|checks)|issue\s+(?:view|list)|release\s+view|run\s+(?:view|list)|workflow\s+(?:view|list)|version|help)\b[^;&|\n]*$/i;
  if (/\bgh\s+/i.test(command) && !safeGithubRead.test(command.trim())) return true;
  return /(?:\b(?:npm|pnpm|yarn|bun)\s+(?:install|i|add|create|dlx|ci|exec)\b|\b(?:npx|bunx)\b|\b(?:pip3?|pipx|uv|apt(?:-get)?|dnf|yum|brew|gem|cargo|go|conda|mamba)\s+(?:install|tool\s+install)\b|\bclaude\s+(?:plugin|mcp)\s+(?:install|add)\b|\bgit\s+clone\b|\bgh\s+api\b|\b(?:gh\s+(?:pr\s+(?:create|merge|close|edit|comment)|issue\s+(?:create|close|edit|comment)|repo\s+(?:create|delete)|release\s+(?:create|edit|delete)|workflow\s+(?:enable|disable)|run\s+(?:rerun|cancel))|git\s+push)\b|\/send\/(?:message|contact|image|video|audio|file|sticker|link|location|poll)\b|\/group(?:\/participants)?\b|\b(?:gowa|whatsapp|wa-send|GOWA_URL)\b|\b(?:add|create)\s+(?:a\s+)?contact\b|\brm\b|\bmkfs\w*\b|\bdd\b[^\n]*\bof=\/dev\/|\b(?:chmod|chown)\b[^\n]*-R\b|\b(?:shutdown|reboot|pkill|kill|systemctl|sudo)\b|:\(\)\s*\{)/i.test(command);
}

function loadGrants(): Set<string> {
  try {
    const values = JSON.parse(readFileSync(grantsPath(), "utf8"));
    return new Set(Array.isArray(values) ? values.filter((v) => /^[a-f0-9]{64}$/.test(v)) : []);
  } catch { return new Set(); }
}

function saveGrant(hash: string): void {
  const grants = loadGrants();
  grants.add(hash);
  mkdirSync(cfg().dataDir, { recursive: true });
  writeFileSync(grantsPath(), JSON.stringify([...grants].slice(-500)) + "\n", { mode: 0o600 });
}

function secretMatches(value: string): boolean {
  const a = Buffer.from(value), b = Buffer.from(internalSecret());
  return a.length === b.length && timingSafeEqual(a, b);
}

export function startTerminalApproval(ask: (request: ApprovalRequest) => Promise<ApprovalChoice>) {
  const pending = new Map<string, "pending" | "allow" | "deny">();
  const grants = loadGrants();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 255,
    async fetch(request) {
      if (!secretMatches(request.headers.get("x-internal-secret") ?? "")) return Response.json({ error: "unauthorized" }, { status: 401 });
      const url = new URL(request.url);
      if (request.method === "POST" && url.pathname === "/internal/confirm") {
        let body: any;
        try { body = await request.json(); } catch { return Response.json({ error: "bad json" }, { status: 400 }); }
        const toolName = String(body?.toolName ?? "Bash").slice(0, 100);
        const command = String(body?.command ?? "").slice(0, 5000);
        if (!command) return Response.json({ error: "missing command" }, { status: 400 });
        const hash = fingerprint(toolName, command);
        const sensitive = isSensitiveAction(toolName, command);
        if (!sensitive && grants.has(hash)) return Response.json({ decision: "allow" });
        if (body?.terminalApproval === true) {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), Math.max(1000, Math.min(300_000, cfg().confirmTimeoutMs) - 10_000));
          timeout.unref?.();
          let choice: ApprovalChoice;
          try {
            choice = await ask({ toolName, command: redactSecrets(command), description: redactSecrets(String(body?.description ?? "").slice(0, 300)), sensitive, signal: controller.signal });
          } catch { choice = "deny"; }
          finally { clearTimeout(timeout); }
          if (choice === "always" && !sensitive) { grants.add(hash); saveGrant(hash); }
          return Response.json({ decision: choice === "deny" ? "deny" : "allow" });
        }
        const id = randomUUID();
        pending.set(id, "pending");
        void ask({ toolName, command: redactSecrets(command), description: redactSecrets(String(body?.description ?? "").slice(0, 300)), sensitive })
          .then((choice) => {
            if (choice === "always" && !sensitive) { grants.add(hash); saveGrant(hash); }
            pending.set(id, choice === "deny" ? "deny" : "allow");
          }).catch(() => pending.set(id, "deny"));
        return Response.json({ id });
      }
      if (request.method === "GET" && url.pathname === "/internal/confirm") {
        const id = url.searchParams.get("id") ?? "";
        const decision = pending.get(id);
        if (!decision) return Response.json({ error: "not found" }, { status: 404 });
        if (decision !== "pending") setTimeout(() => pending.delete(id), 120_000).unref?.();
        return Response.json({ decision });
      }
      return new Response("not found", { status: 404 });
    },
  });
  process.env.CLAUDEBUN_PORT = String(server.port);
  process.env.CLAUDEBUN_TERMINAL_APPROVAL = "1";
  process.env.BASH_CONFIRM = "1";
  return { port: server.port, stop: () => server.stop(true) };
}
