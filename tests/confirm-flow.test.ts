/**
 * confirm-flow.test.ts — the harness-level Bash gate, end to end through the
 * real HTTP layer: the PreToolUse-hook endpoint (secret-gated), the chat
 * approval reply arriving on the WhatsApp webhook, and the /mode command.
 * The model must NEVER see the "yes"/"no" — it resolves the pending command.
 */
import "./setup";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../src/config";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { startServer, type ServerHandle } from "../src/server";
import { internalSecret } from "../src/claude";
import { saveAccess } from "../src/memory";
import { handleCommand, type CmdCtx } from "../src/commands";
import { getLevel, setLevel } from "../src/security";
import { pendingForChat, __resetForTests } from "../src/confirm";

const WA_ADMIN = "1000000001@s.whatsapp.net";
const CHAT_KEY = `whatsapp:${WA_ADMIN}`; // exactly what envFor() passes to the hook

const servers: ServerHandle[] = [];
beforeEach(() => {
  __resetForTests(); // module-global confirm state must not leak between tests
  saveAccess({
    admins: { whatsapp: ["1000000001"], telegram: ["7000000001"] },
    guests: { whatsapp: [], telegram: [] },
    settings: { replyMode: "whitelist" },
  });
});
afterEach(() => {
  while (servers.length) servers.pop()?.stop();
  setLevel("unrestricted");
});

function makeServer() {
  const calls: any[] = [];
  const sentWA: [string, string][] = [];
  const server = startServer({
    run: async (t: any) => { calls.push(t); return { text: "test reply", sessionId: "sess-1" }; },
    runOnce: async (t: any) => { calls.push(t); return { text: "summary", sessionId: null }; },
    sendWA: async (phone: string, text: string) => { sentWA.push([phone, text]); },
    sendTG: async () => {},
    downloadWA: async () => undefined,
    downloadTG: async () => undefined,
    peekSession: () => null,
    noteBrainHash: () => {},
    killSession: () => {},
    compactAfterTurns: 999,
  });
  servers.push(server);
  return { server, calls, sentWA };
}

async function postWa(server: ServerHandle, payload: unknown) {
  return fetch(`http://localhost:${server.port}/webhook/whatsapp`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-webhook-token": "test-hook-token" },
    body: JSON.stringify(payload),
  });
}

const waMsg = (body: string) => ({
  event: "message",
  payload: { id: "wamid." + Math.random().toString(36).slice(2), from: WA_ADMIN, from_name: "Alex", body },
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, ms = 4000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("waitFor timeout");
    await sleep(25);
  }
}

describe("/internal/confirm (hook endpoint, secret-gated)", () => {
  test("rejects wrong or missing secret", async () => {
    const c = makeServer();
    const no = await fetch(`http://localhost:${c.server.port}/internal/confirm`, { method: "POST", body: "{}" });
    expect(no.status).toBe(401);
    const bad = await fetch(`http://localhost:${c.server.port}/internal/confirm`, {
      method: "POST", headers: { "x-internal-secret": "wrong" }, body: "{}",
    });
    expect(bad.status).toBe(401);
  });

  test("creates a pending confirm and answers polls", async () => {
    const c = makeServer();
    const r = await fetch(`http://localhost:${c.server.port}/internal/confirm`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": internalSecret() },
      body: JSON.stringify({ chatKey: CHAT_KEY, command: "echo hello" }),
    });
    expect(r.status).toBe(200);
    const { id } = await r.json() as { id: string };
    expect(id).toBeTruthy();

    const poll = await fetch(`http://localhost:${c.server.port}/internal/confirm?id=${id}`, {
      headers: { "x-internal-secret": internalSecret() },
    });
    expect(((await poll.json()) as any).decision).toBe("pending");

    // The bot asked the chat for approval.
    await waitFor(() => c.sentWA.some(([, t]) => t.includes("Bash approval needed")));
    expect(c.sentWA.some(([, t]) => t.includes("echo hello"))).toBe(true);
    expect(pendingForChat(CHAT_KEY)?.id).toBe(id);
  });

  test("bad payloads → 400, unknown id → 404", async () => {
    const c = makeServer();
    const b = await fetch(`http://localhost:${c.server.port}/internal/confirm`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": internalSecret() },
      body: JSON.stringify({ chatKey: "nocolon", command: "x" }),
    });
    expect(b.status).toBe(400);
    const nf = await fetch(`http://localhost:${c.server.port}/internal/confirm?id=nope`, {
      headers: { "x-internal-secret": internalSecret() },
    });
    expect(nf.status).toBe(404);
  });
});

describe("chat approval flow (yes / no)", () => {
  test('replying "yes" on the webhook approves the pending and never reaches the model', async () => {
    const c = makeServer();
    const r = await fetch(`http://localhost:${c.server.port}/internal/confirm`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": internalSecret() },
      body: JSON.stringify({ chatKey: CHAT_KEY, command: "echo hi" }),
    });
    const { id } = await r.json() as { id: string };
    await waitFor(() => c.sentWA.some(([, t]) => t.includes("Bash approval needed")));

    // The owner answers "yes" in the SAME chat (arrives via the webhook).
    await postWa(c.server, waMsg("yes"));
    await waitFor(() => c.sentWA.some(([, t]) => t.includes("Approved — the command will run now")));

    // The hook's poll now sees allow.
    const poll = await fetch(`http://localhost:${c.server.port}/internal/confirm?id=${id}`, {
      headers: { "x-internal-secret": internalSecret() },
    });
    expect(((await poll.json()) as any).decision).toBe("allow");

    // The approval was consumed by the harness — the model never saw it.
    expect(c.calls.length).toBe(0);
    expect(pendingForChat(CHAT_KEY)).toBeNull();
  });

  test('replying "no" denies; "yes all" opens the auto window', async () => {
    const c = makeServer();
    const mk = async () => (await (await fetch(`http://localhost:${c.server.port}/internal/confirm`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": internalSecret() },
      body: JSON.stringify({ chatKey: CHAT_KEY, command: "ls" }),
    })).json() as { id: string });

    const id1 = (await mk()).id;
    await postWa(c.server, waMsg("no"));
    await waitFor(() => c.sentWA.some(([, t]) => t.includes("Denied")));
    const poll1 = await fetch(`http://localhost:${c.server.port}/internal/confirm?id=${id1}`, {
      headers: { "x-internal-secret": internalSecret() },
    });

    expect(((await poll1.json()) as any).decision).toBe("deny");

    // "yes all": the NEXT request is auto-allowed without asking.
    const id2 = (await mk()).id;
    await postWa(c.server, waMsg("yes all"));
    await waitFor(() => c.sentWA.some(([, t]) => t.includes("without asking")));
    const poll2 = await fetch(`http://localhost:${c.server.port}/internal/confirm?id=${id2}`, {
      headers: { "x-internal-secret": internalSecret() },
    });
    expect(((await poll2.json()) as any).decision).toBe("allow");
    expect(c.calls.length).toBe(0); // still never reached the model
  });

  test("ordinary messages still flow to the model when nothing is pending", async () => {
    const c = makeServer();
    await postWa(c.server, waMsg("what is 2+2"));
    await c.server.idle();
    expect(c.calls.length).toBe(1);
  });
});

describe("/mode command", () => {
  const ctx = (role: "admin" | "guest"): CmdCtx => ({
    channel: "whatsapp", chatKey: "whatsapp:1000000001", senderName: "Alex", role, startedAt: Date.now(),
  });

  test("shows the current level and options", async () => {
    const r = await handleCommand("/mode", ctx("admin"));
    expect(r.handled).toBe(true);
    expect(r.reply).toContain(getLevel());
    expect(r.reply).toContain("locked");
    expect(r.reply).toContain("unrestricted");
  });

  test("admin can hot-switch; sessions are cycled after the reply", async () => {
    const r = await handleCommand("/mode strict", ctx("admin"));
    expect(r.handled).toBe(true);
    expect(r.action).toBe("cycleSessions");
    expect(getLevel()).toBe("strict");
    const r2 = await handleCommand("/mode moderate", ctx("admin"));
    expect(getLevel()).toBe("moderate");
  });

  test("guests and bad levels are rejected", async () => {
    const before = getLevel();
    const g = await handleCommand("/mode locked", ctx("guest"));
    expect(g.reply).toContain("admin only");
    expect(getLevel()).toBe(before); // unchanged by the guest attempt
    const bad = await handleCommand("/mode yolo", ctx("admin"));
    expect(bad.reply).toContain("Unknown level");
    expect(getLevel()).toBe(before); // unchanged by the bad level
  });
});

describe("bash-confirm hook script (fail closed)", () => {
  test.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/env"))(
    "unreachable confirmation service → JSON deny (never allow)",
    async () => {
      // A dead port must produce a deny decision — the hook fails closed.
      const proc = Bun.spawnSync(
        ["bash", join(ROOT, "src/hooks/bash-confirm.sh")],
        {
          stdin: new TextEncoder().encode(JSON.stringify({
            tool_name: "Bash",
            tool_input: { command: "echo should-not-run", description: "test" },
          })),
          env: {
            ...process.env,
            CLAUDE_PROJECT_DIR: ROOT,
            CLAUDEBUN_PORT: "1", // nothing listens here
            CLAUDEBUN_INTERNAL_SECRET: "x",
            CLAUDEBUN_CHAT_KEY: "whatsapp:12345",
            CONFIRM_TIMEOUT_MS: "3000",
          },
        },
      );
      const out = proc.stdout.toString().trim();
      expect(proc.exitCode).toBe(0);
      const j = JSON.parse(out);
      expect(j.hookSpecificOutput.permissionDecision).toBe("deny");
    },
  );

  test.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/env"))(
    "no CLAUDEBUN_PORT (owner's interactive claude) → no opinion, exit 0",
    async () => {
      const proc = Bun.spawnSync(
        ["bash", join(ROOT, "src/hooks/bash-confirm.sh")],
        {
          stdin: new TextEncoder().encode(JSON.stringify({
            tool_name: "Bash",
            tool_input: { command: "echo hi" },
          })),
          env: { ...process.env, CLAUDE_PROJECT_DIR: ROOT, CLAUDEBUN_PORT: "", BASH_CONFIRM: "1" },
        },
      );
      expect(proc.exitCode).toBe(0);
      expect(proc.stdout.toString().trim()).toBe(""); // no decision = no opinion
    },
  );
});
