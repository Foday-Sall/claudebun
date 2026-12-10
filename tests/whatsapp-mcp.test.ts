import "./setup";
import { describe, expect, test } from "bun:test";
import { ROOT } from "../src/config";

describe("WhatsApp MCP server", () => {
  test("initializes and exposes only one-to-one message and contact-card sends", () => {
    const requests = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
    ].map((request) => JSON.stringify(request)).join("\n") + "\n";
    const run = Bun.spawnSync([process.execPath, "run", "src/whatsapp-mcp.ts"], {
      cwd: ROOT, stdin: new TextEncoder().encode(requests), stdout: "pipe", stderr: "pipe",
      env: { ...process.env, PATH: process.env.PATH },
    });
    expect(run.exitCode).toBe(0);
    const responses = new TextDecoder().decode(run.stdout).trim().split("\n").map((line) => JSON.parse(line));
    expect(responses[0].result.serverInfo.name).toBe("claudebun-whatsapp");
    expect(responses[1].result.tools.map((tool: { name: string }) => tool.name)).toEqual(["send_message", "send_contact"]);
    expect(JSON.stringify(responses)).not.toContain("GOWA_BASIC_AUTH_PASSWORD");
  });
});
