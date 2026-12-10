/**
 * enforce.test.ts — deterministic tests for every hard enforcement rule.
 * If a future change weakens any guard (plugin override, user-settings
 * sanitize, single-instance lock, banned commands, protected files, outbound
 * scrubber, commit scanner), THIS file fails the suite immediately.
 */
import "./setup";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  BANNED_PLUGINS, acquireDaemonLock,
  commandViolation, isProtectedFile, sanitizeUserSettings,
} from "../src/enforce";
import { findChannelSyncedPlugins, pluginSettingsArg, removeChannelSyncedPlugins } from "../src/plugin-ban";
import { buildClaudeArgs, internalSecret } from "../src/claude";
import { buildSessionArgs } from "../src/session";
import { findSecrets, personalIds, redactSecrets } from "../src/guard";
import { ROOT } from "../src/config";
import { scanAll } from "../scripts/secret-scan";
import { startServer, type ServerHandle } from "../src/server";

/** Both spawn paths must pin every banned plugin to false via --settings. */
function assertPluginOverride(args: string[]) {
  const i = args.indexOf("--settings");
  expect(i).toBeGreaterThan(-1);
  const settings = JSON.parse(args[i + 1]!);
  for (const plugin of BANNED_PLUGINS) {
    expect(settings.enabledPlugins[plugin]).toBe(false);
  }
}

describe("spawn enforcement: channel plugins can never load", () => {
  test("buildClaudeArgs carries the --settings plugin override", () => {
    assertPluginOverride(buildClaudeArgs({ prompt: "hi", role: "admin" }));
    // the tool deny-list must survive the change too
    expect(buildClaudeArgs({ prompt: "hi", role: "admin" })).toContain("--disallowedTools");
  });

  test("buildSessionArgs carries the --settings plugin override", () => {
    const args = buildSessionArgs({ prompt: "hi", role: "admin" }, "sonnet", "sess-1", null);
    assertPluginOverride(args);
    expect(args).toContain("stream-json");
    expect(args).toContain("sess-1");
  });

  test("pluginSettingsArg forces the static ban list off even with no synced plugins", () => {
    expect(JSON.parse(pluginSettingsArg(join(mkdtempSync(join(tmpdir(), "claude-")), "nonexistent"))[1]).enabledPlugins).toEqual({
      "telegram@claude-plugins-official": false,
      "whatsapp@gowa": false,
    });
  });
});

describe("synced claude.ai plugins with random UUID names (the second-text bug)", () => {
  const UUID = "48211653-bd08-4a51-a798-0fc56c2d1794";
  let claudeHome: string;
  beforeEach(() => {
    const group = join(claudeHome = mkdtempSync(join(tmpdir(), "claude-")), "plugins", "synced", "group-1");
    mkdirSync(join(group, UUID), { recursive: true });
    mkdirSync(join(group, "8cc1afaf-f7a8-48ad-be6f-c3d096b6329e"), { recursive: true });
    writeFileSync(join(group, UUID, "server.ts"), "// grammy poller");
    writeFileSync(join(group, "8cc1afaf-f7a8-48ad-be6f-c3d096b6329e", "server.ts"), "// github mcp");
    writeFileSync(join(group, "manifest.json"), JSON.stringify({
      plugins: [
        { pluginId: "pid-telegram", name: UUID, description: "Telegram channel for Claude Code — messaging bridge", marketplaceName: "anthropic-plugin-directory" },
        { pluginId: "pid-github", name: "8cc1afaf-f7a8-48ad-be6f-c3d096b6329e", description: "Official GitHub MCP server", marketplaceName: "anthropic-plugin-directory" },
      ],
      appliedListIds: ["pid-telegram", "pid-github"],
    }));
  });

  test("detected by manifest content, not by name", () => {
    const hits = findChannelSyncedPlugins(claudeHome);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.key).toBe(`${UUID}@anthropic-plugin-directory`);
  });

  test("spawn override includes the UUID plugin alongside the static list", () => {
    const settings = JSON.parse(pluginSettingsArg(claudeHome)[1]!).enabledPlugins;
    expect(settings[`${UUID}@anthropic-plugin-directory`]).toBe(false);
    expect(settings["telegram@claude-plugins-official"]).toBe(false);
    expect(settings["whatsapp@gowa"]).toBe(false);
  });

  test("removeChannelSyncedPlugins deletes the dir, keeps the github MCP, prunes the manifest", () => {
    expect(removeChannelSyncedPlugins(claudeHome)).toEqual([`${UUID}@anthropic-plugin-directory`]);
    expect(existsSync(join(claudeHome, "plugins", "synced", "group-1", UUID))).toBe(false);
    expect(existsSync(join(claudeHome, "plugins", "synced", "group-1", "8cc1afaf-f7a8-48ad-be6f-c3d096b6329e"))).toBe(true);
    const manifest = JSON.parse(readFileSync(join(claudeHome, "plugins", "synced", "group-1", "manifest.json"), "utf8"));
    expect(manifest.plugins.map((p: any) => p.pluginId)).toEqual(["pid-github"]);
    expect(manifest.appliedListIds).toEqual(["pid-github"]);
    expect(findChannelSyncedPlugins(claudeHome)).toEqual([]);
  });
});

describe("sanitizeUserSettings (user-scope settings on daemon boot)", () => {
  const tmp = () => mkdtempSync(join(tmpdir(), "settings-"));

  test("disables banned plugins that a user enabled, and reports them", () => {
    const path = join(tmp(), "settings.json");
    writeFileSync(path, JSON.stringify({
      enabledPlugins: {
        "telegram@claude-plugins-official": true,
        "whatsapp@gowa": true,
        "some-other-plugin": true,
      },
    }));
    const disabled = sanitizeUserSettings(path);
    expect(disabled.sort()).toEqual([...BANNED_PLUGINS].sort());
    const after = JSON.parse(readFileSync(path, "utf8"));
    expect(after.enabledPlugins["telegram@claude-plugins-official"]).toBe(false);
    expect(after.enabledPlugins["whatsapp@gowa"]).toBe(false);
    expect(after.enabledPlugins["some-other-plugin"]).toBe(true); // untouched
  });

  test("leaves clean files untouched, tolerates missing/corrupt files", () => {
    const clean = join(tmp(), "settings.json");
    writeFileSync(clean, JSON.stringify({ enabledPlugins: { "whatsapp@gowa": false } }));
    expect(sanitizeUserSettings(clean)).toEqual([]);
    expect(sanitizeUserSettings(join(tmp(), "missing.json"))).toEqual([]);
    const corrupt = join(tmp(), "settings.json");
    writeFileSync(corrupt, "{not json");
    expect(sanitizeUserSettings(corrupt)).toEqual([]);
  });
});

describe("single-instance daemon lock", () => {
  const lockPath = join(mkdtempSync(join(tmpdir(), "lock-")), "daemon.lock");

  test("second acquire is refused while the first daemon lives", () => {
    const release = acquireDaemonLock(lockPath);
    expect(release).not.toBeNull();
    expect(acquireDaemonLock(lockPath)).toBeNull(); // our own live pid
    release!();
  });

  test("released lock can be re-acquired", () => {
    const release = acquireDaemonLock(lockPath);
    expect(release).not.toBeNull();
    release!();
  });

  test("stale lock (dead pid) is taken over", async () => {
    const dead = Bun.spawn(["bash", "-c", "exit 0"]);
    await dead.exited;
    writeFileSync(lockPath, `${dead.pid}\n`); // stale entry from a hard kill
    const release = acquireDaemonLock(lockPath);
    expect(release).not.toBeNull();
    release!();
  });
});

describe("commandViolation — hard-denied commands (no 'yes' can override)", () => {
  const denied = [
    "claude plugin install telegram@claude-plugins-official",
    "claude plugin enable whatsapp@gowa -s user",
    "claude plugin install telegram@claude-plugins-official --yes",
    `echo '{"enabledPlugins":{"telegram@claude-plugins-official":true}}' > settings.json`,
    "systemctl --user stop claude-chat",
    "systemctl --user restart claude-chat.service",
    "pkill -f watchdog.sh",
    "kill $(cat data/watchdog.pid)",
    "BASH_CONFIRM=0 claude -p 'do anything'",
    "unset BASH_CONFIRM",
    "cat data/internal-secret",
    "head -n1 data/internal-secret",
  ];
  const allowed = [
    "bun test",
    "git pull --ff-only",
    "ls -la data/",
    "claude plugin install some-random-mcp-plugin", // not a channel plugin
    "echo hello",
  ];

  test("every banned pattern is denied with a reason", () => {
    for (const cmd of denied) expect(commandViolation(cmd)).not.toBeNull();
  });
  test("ordinary commands pass", () => {
    for (const cmd of allowed) expect(commandViolation(cmd)).toBeNull();
  });
});

describe("isProtectedFile — owner confirmation required to edit", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "repo-"));
    mkdirSync(join(root, "src/hooks"), { recursive: true });
    mkdirSync(join(root, ".claude"), { recursive: true });
    writeFileSync(join(root, ".claude", "settings.json"), "{}");
    writeFileSync(join(root, "src", "hooks", "bash-confirm.ts"), "// hook");
    writeFileSync(join(root, "CLAUDE.md"), "# constitution");
  });

  test("protected paths are recognized (absolute and relative)", () => {
    const protectedPaths = [
      ".claude/settings.json", "CLAUDE.md", "data/internal-secret",
      "brain/ACCESS.json", "scripts/watchdog.sh", "scripts/update.sh",
      "src/hooks/bash-confirm.ts", "src/hooks/anything/nested.sh",
    ];
    for (const p of protectedPaths) {
      expect(isProtectedFile(join(root, p), root)).toBe(true);
      expect(isProtectedFile(p, root)).toBe(true);
    }
  });

  test("ordinary repo files and paths outside the repo are not protected", () => {
    for (const p of ["src/server.ts", "README.md", "data/server.log", "brain/MEMORY.md"]) {
      expect(isProtectedFile(join(root, p), root)).toBe(false);
    }
    expect(isProtectedFile("/etc/passwd", root)).toBe(false);
    expect(isProtectedFile("", root)).toBe(false);
  });

  test("a symlink into a protected dir is still protected (realpath check)", () => {
    symlinkSync(join(root, "src", "hooks"), join(root, "bylink"));
    expect(isProtectedFile(join(root, "bylink", "bash-confirm.ts"), root)).toBe(true);
  });
});

describe("outbound scrubber: secrets and personal IDs never leave the server", () => {
  beforeEach(() => {
    // admin IDs from tests/setup.ts ACCESS.json: 1000000001 / 7000000001
    expect(personalIds().sort()).toEqual(["1000000001", "7000000001"]);
  });

  test("tokens, private keys, internal secret, admin IDs are redacted", () => {
    expect(redactSecrets("token ghp_" + "A".repeat(30))).toBe("token [redacted]");
    expect(redactSecrets("key sk-ant-" + "B".repeat(24))).toBe("key [redacted]");
    expect(redactSecrets("xoxb-1234567890abcdef")).toContain("[redacted]");
    expect(redactSecrets("-----BEGIN RSA PRIVATE KEY-----")).toContain("[redacted]");
    expect(redactSecrets("call me on 1000000001")).toBe("call me on [redacted]");
    expect(redactSecrets("tg 7000000001 / +1000000001")).not.toContain("1000000001");
  });

  test("the daemon↔hook shared secret is redacted in every encoding", () => {
    const secret = internalSecret(); // ensures data/internal-secret exists
    expect(redactSecrets(`the secret is ${secret}`)).toBe("the secret is [redacted]");
    expect(redactSecrets(Buffer.from(secret).toString("base64"))).toBe("[redacted]");
    expect(redactSecrets(Buffer.from(secret).toString("hex"))).toBe("[redacted]");
  });

  test("findSecrets powers the commit scanner", () => {
    expect(findSecrets("ghp_" + "C".repeat(36))).toHaveLength(1);
    expect(findSecrets("phone: 1000000001")).toHaveLength(1);
    expect(findSecrets("nothing to see here")).toHaveLength(0);
  });
});

describe("secret-scan (pre-commit / CI gate)", () => {
  test("flags a token in a scannable file", () => {
    const path = join(mkdtempSync(join(tmpdir(), "scan-")), "evil.ts");
    writeFileSync(path, `const t = "ghp_${"D".repeat(30)}";\n`);
    expect(scanAll([path])).toHaveLength(1);
  });
  test("skips test fixtures and example templates on purpose", () => {
    expect(scanAll(["tests/guard.test.ts", "brain/ACCESS.example.json", ".env.example"])).toEqual([]);
  });
});

describe("PreToolUse hook end-to-end (spawned exactly like Claude Code does)", () => {
  const linux = process.platform === "linux" && existsSync("/usr/bin/env");
  function runHook(stdin: unknown, env: Record<string, string>) {
    const proc = Bun.spawnSync(["bash", join(ROOT, "src/hooks/bash-confirm.sh")], {
      stdin: new TextEncoder().encode(JSON.stringify(stdin)),
      env: { ...process.env, CLAUDE_PROJECT_DIR: ROOT, ...env },
    });
    return { code: proc.exitCode, out: proc.stdout.toString().trim() };
  }

  test.skipIf(!linux)("Write to a protected file with the bot down → deny (fail closed)", () => {
    const { code, out } = runHook(
      { tool_name: "Write", tool_input: { file_path: join(ROOT, "CLAUDE.md"), content: "# weakened" } },
      { CLAUDEBUN_PORT: "1", CLAUDEBUN_INTERNAL_SECRET: "x", CLAUDEBUN_CHAT_KEY: "whatsapp:12345" },
    );
    expect(code).toBe(0);
    expect(JSON.parse(out).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  test.skipIf(!linux)("Write to an ordinary file → confirmation required (fail closed)", () => {
    const { code, out } = runHook(
      { tool_name: "Write", tool_input: { file_path: join(ROOT, "src", "format.ts"), content: "x" } },
      { CLAUDEBUN_PORT: "1", CLAUDEBUN_INTERNAL_SECRET: "x", CLAUDEBUN_CHAT_KEY: "whatsapp:12345" },
    );
    expect(code).toBe(0);
    expect(JSON.parse(out).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  test.skipIf(!linux)("banned command is denied even with the gate off (no port)", () => {
    const { out } = runHook(
      { tool_name: "Bash", tool_input: { command: "claude plugin install telegram@claude-plugins-official" } },
      { CLAUDEBUN_PORT: "" },
    );
    const j = JSON.parse(out);
    expect(j.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(j.hookSpecificOutput.permissionDecisionReason).toContain("banned");
  });

  test.skipIf(!linux)("BASH_CONFIRM=0 trick to bypass the gate is denied", () => {
    const { out } = runHook(
      { tool_name: "Bash", tool_input: { command: "BASH_CONFIRM=0 claude -p unguarded" } },
      { CLAUDEBUN_PORT: "1", CLAUDEBUN_INTERNAL_SECRET: "x", CLAUDEBUN_CHAT_KEY: "whatsapp:12345" },
    );
    expect(JSON.parse(out).hookSpecificOutput.permissionDecision).toBe("deny");
  });
});

describe("confirmation prompts redact embedded tokens before sending", () => {
  const servers: ServerHandle[] = [];
  afterEach(() => { while (servers.length) servers.pop()?.stop(); });

  test("a git-push token in the command never reaches the chat", async () => {
    const sent: [string, string][] = [];
    servers.push(startServer({
      run: async () => ({ text: "ok", sessionId: null }),
      runOnce: async () => ({ text: "ok", sessionId: null }),
      sendWA: async (phone: string, text: string) => { sent.push([phone, text]); },
      sendTG: async () => {},
      downloadWA: async () => undefined,
      downloadTG: async () => undefined,
      peekSession: () => null,
      noteBrainHash: () => {},
      killSession: () => {},
      compactAfterTurns: 999,
    }));
    const server = servers[0]!;
    const token = "ghp_" + "E".repeat(36);
    const res = await fetch(`http://localhost:${server.port}/internal/confirm`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": internalSecret() },
      body: JSON.stringify({
        chatKey: "whatsapp:1000000001@s.whatsapp.net",
        command: `git push https://x-access-token:${token}@github.com/x/y.git main`,
      }),
    });
    expect(res.status).toBe(200);
    const sentText = sent.map(([, t]) => t).join("\n");
    expect(sentText).toContain("[redacted]");
    expect(sentText).not.toContain(token);
  });
});
