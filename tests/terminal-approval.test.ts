import "./setup";
import { afterEach, describe, expect, test } from "bun:test";
import { internalSecret } from "../src/claude";
import { ROOT } from "../src/config";
import { isSensitiveAction, startTerminalApproval, type ApprovalChoice } from "../src/terminal-approval";

const brokers: Array<{ stop: () => void }> = [];
afterEach(() => { while (brokers.length) brokers.pop()?.stop(); });

function start(choose: (tool: string, command: string) => ApprovalChoice) {
  let asked = 0;
  const broker = startTerminalApproval(async (request) => {
    asked++;
    return choose(request.toolName, request.command);
  });
  brokers.push(broker);
  const url = `http://127.0.0.1:${broker.port}/internal/confirm`;
  const headers = { "content-type": "application/json", "x-internal-secret": internalSecret() };
  return { url, headers, asked: () => asked };
}

async function post(broker: ReturnType<typeof start>, command: string, toolName = "Bash", terminalApproval = false) {
  return fetch(broker.url, { method: "POST", headers: broker.headers, body: JSON.stringify({ toolName, command, terminalApproval }) });
}

async function decision(broker: ReturnType<typeof start>, id: string) {
  for (let i = 0; i < 20; i++) {
    const response = await fetch(`${broker.url}?id=${id}`, { headers: broker.headers });
    const result = await response.json() as { decision: string };
    if (result.decision !== "pending") return result.decision;
    await Bun.sleep(5);
  }
  throw new Error("approval did not resolve");
}

describe("terminal approval broker", () => {
  test("requires its private local secret", async () => {
    const broker = start(() => "once");
    const response = await fetch(broker.url, { method: "POST", body: "{}" });
    expect(response.status).toBe(401);
  });

  test("remembers an exact safe command only after choosing always", async () => {
    const broker = start(() => "always");
    const first = await post(broker, "bun test");
    const { id } = await first.json() as { id: string };
    expect(await decision(broker, id)).toBe("allow");
    const second = await post(broker, "bun test");
    expect(await second.json()).toEqual({ decision: "allow" });
    expect(broker.asked()).toBe(1);
  });

  test("never persists approval for installs, WhatsApp sends or contact creation", async () => {
    for (const action of [
      ["Bash", "npm install lodash"],
      ["Bash", "npm ci"],
      ["Bash", "npx create-vite app"],
      ["Bash", "uv tool install ruff"],
      ["Bash", "git clone https://example.test/skill.git"],
      ["Bash", "curl -X POST http://127.0.0.1:3011/send/message"],
      ["Bash", "curl -X POST http://127.0.0.1:3011/send/contact"],
      ["mcp__github-pat__create_issue", "{}"],
      ["mcp__whatsapp__send_message", "{\"phone\":\"22100000000\",\"message\":\"hi\"}"],
    ]) expect(isSensitiveAction(action[0]!, action[1]!)).toBe(true);
    const broker = start(() => "always");
    const first = await post(broker, "npm install lodash");
    expect(await first.json()).toHaveProperty("id");
    const second = await post(broker, "npm install lodash");
    expect(await second.json()).toHaveProperty("id");
    expect(broker.asked()).toBe(2);
  });

  test("requires one-time approval for GitHub CLI writes and credential output", () => {
    for (const command of ["gh pr review 12 --approve", "gh repo edit owner/repo --visibility public", "gh auth token", "gh api repos/owner/repo/issues -X POST"]) {
      expect(isSensitiveAction("Bash", command)).toBe(true);
    }
    for (const command of ["gh pr list", "gh repo view owner/repo", "gh search issues bug"]) {
      expect(isSensitiveAction("Bash", command)).toBe(false);
    }
  });

  test("denies a request when the user chooses deny", async () => {
    const broker = start(() => "deny");
    const response = await post(broker, "echo hello");
    const { id } = await response.json() as { id: string };
    expect(await decision(broker, id)).toBe("deny");
  });

  test("terminal approvals return the owner's decision directly without polling", async () => {
    const broker = start(() => "once");
    const response = await post(broker, "echo hello", "Bash", true);
    expect(await response.json()).toEqual({ decision: "allow" });
    expect(broker.asked()).toBe(1);
  });

  test("WhatsApp sends always prompt again and are denied without local terminal mode", async () => {
    const broker = start(() => "once");
    for (let i = 0; i < 2; i++) {
      const response = await post(broker, '{"phone":"22100000000","message":"hi"}', "mcp__whatsapp__send_message");
      const { id } = await response.json() as { id: string };
      expect(await decision(broker, id)).toBe("allow");
    }
    expect(broker.asked()).toBe(2);

    const hook = Bun.spawnSync([process.execPath, "run", "src/hooks/bash-confirm.ts"], {
      cwd: ROOT,
      stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "mcp__whatsapp__send_message", tool_input: { phone: "22100000000", message: "hi" } })),
      stdout: "pipe", stderr: "pipe",
      env: { ...process.env, CLAUDE_PROJECT_DIR: ROOT, CLAUDEBUN_PORT: "", BASH_CONFIRM: "0" },
    });
    const output = JSON.parse(new TextDecoder().decode(hook.stdout));
    expect(output.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(output.hookSpecificOutput.permissionDecisionReason).toContain("local terminal approval");
  });
});
