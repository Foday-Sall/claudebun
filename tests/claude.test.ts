/**
 * claude.test.ts — one-shot wrapper units: arg building (roles, resume,
 * deny-list), output parsing, model routing, and the process-tree kill.
 */
import "./setup";
import { existsSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { buildClaudeArgs, parseClaudeOutput, pickModel, TOOLS_ADMIN, TOOLS_GUEST, DENIED_TOOLS } from "../src/claude";
import { killTree, spawnGroup } from "../src/proc";

describe("buildClaudeArgs", () => {
  test("admin gets write tools + MCP; guest gets NO tools at all", () => {
    const adm = buildClaudeArgs({ prompt: "p", role: "admin", staticContext: "CTX" });
    const gst = buildClaudeArgs({ prompt: "p", role: "guest", staticContext: "CTX" });
    expect(adm.join(" ")).toContain(TOOLS_ADMIN);
    expect(adm.join(" ")).toContain("--disallowedTools");
    expect(gst.join(" ")).toContain("--tools=");
    expect(gst.join(" ")).toContain("--disallowedTools=");
    expect(gst.join(" ")).toContain("Bash"); // …and Bash is on the deny list
    expect(gst.join(" ")).toContain("--strict-mcp-config"); // no MCP servers for guests
    expect(gst.join(" ")).not.toContain("--allowedTools");
    expect(gst.join(" ")).not.toContain("mcp__github"); // no MCP server allowlisted
  });

  test("resume only when a session id is given; effort passes through", () => {
    const fresh = buildClaudeArgs({ prompt: "p", role: "admin", staticContext: "CTX" });
    const resumed = buildClaudeArgs({ prompt: "p", role: "admin", sessionId: "sid-1", staticContext: "CTX" });
    expect(fresh.join(" ")).not.toContain("--resume");
    expect(resumed.join(" ")).toContain("--resume");
    const low = buildClaudeArgs({ prompt: "p", role: "admin", effort: "low", staticContext: "CTX" });
    expect(low.join(" ")).toContain("--effort");
    expect(low.join(" ")).toContain("low");
  });
});

describe("parseClaudeOutput", () => {
  test("parses the event-array shape and finds the result", () => {
    const out = JSON.stringify([
      { type: "system", subtype: "init", session_id: "s1" },
      { type: "assistant", message: { content: [{ type: "text", text: "partial" }] } },
      { type: "result", result: "final answer", session_id: "s1", is_error: false },
    ]);
    const r = parseClaudeOutput(out, 0, "");
    expect(r.text).toBe("final answer");
    expect(r.sessionId).toBe("s1");
  });

  test("parses the single-object shape", () => {
    const r = parseClaudeOutput(JSON.stringify({ type: "result", result: "solo", session_id: "s2" }), 0, "");
    expect(r.text).toBe("solo");
    expect(r.sessionId).toBe("s2");
  });

  test("nonzero exit with no stdout is an error", () => {
    const r = parseClaudeOutput("", 1, "boom");
    expect(r.text).toBe("");
    expect(r.error).toContain("boom");
  });

  test("unparseable output still surfaces the raw text", () => {
    const r = parseClaudeOutput("raw text not json", 0, "");
    expect(r.text).toBe("raw text not json");
    expect(r.error).toBe("unparseable output");
  });
});

describe("pickModel routing", () => {
  test("clear chit-chat goes to the fast model", () => {
    for (const t of ["hi", "thanks!", "OK", "lol", "🤣🤣", "you there?", "good night", "nope"]) {
      expect(pickModel(t, "sonnet")).toBe("haiku");
    }
  });

  test("real work stays on the default even when short", () => {
    for (const t of ["restart the server", "check the logs for errors", "fix the bug in api.ts"]) {
      expect(pickModel(t, "sonnet")).toBe("sonnet");
    }
  });

  test("explicit /model pin wins over the heuristic", () => {
    expect(pickModel("thanks!", "opus")).toBe("opus");
    expect(pickModel("build a website", "haiku")).toBe("haiku");
  });

  test("event/scheduled turns never downgrade", () => {
    expect(pickModel("thanks!", "sonnet", true)).toBe("sonnet");
  });
});

describe("process-tree kill (linux + setsid)", () => {
  test.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/setsid"))(
    "killTree reaps the whole process group, not just the leader",
    async () => {
      const g = spawnGroup(["bash", "-c", "sleep 41 & sleep 41 & wait"], { cwd: "/tmp" });
      expect(g.grouped).toBe(true);
      await new Promise((r) => setTimeout(r, 400)); // let children spawn
      killTree(g);
      await new Promise((r) => setTimeout(r, 400));
      const ps = Bun.spawnSync(["pgrep", "-f", "sleep 41"]);
      expect(ps.stdout.toString().trim()).toBe(""); // no orphans left behind
    },
  );
});
