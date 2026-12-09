/**
 * proc.ts — process-group helpers.
 *
 * `claude` runs its tools (Bash, curl, bun scripts…) as child processes, so a
 * timeout must kill the WHOLE tree, not just the CLI. Children are spawned
 * through `setsid`, which execs into a new session (verified: same PID, new
 * process group), so `kill(-pid)` reliably reaps every descendant. Without
 * setsid (macOS dev boxes) we fall back to killing the direct child only.
 */
import { existsSync } from "node:fs";
import { ROOT } from "./config";

const SETSID = "/usr/bin/setsid";

export function setsidAvailable(): boolean {
  return existsSync(SETSID);
}

export interface GroupSpawn {
  proc: Bun.Subprocess;
  /** true when the child leads its own process group (tree kill possible) */
  grouped: boolean;
}

/** Spawn a command in its own process group so killTree() can reap it fully. */
export function spawnGroup(
  cmd: string[],
  opts: { cwd?: string; env?: Record<string, string>; stdin?: "pipe" | "ignore" } = {},
): GroupSpawn {
  const common = {
    cwd: opts.cwd ?? ROOT,
    stdin: opts.stdin ?? "pipe" as const,
    stdout: "pipe" as const,
    stderr: "pipe" as const,
    env: opts.env,
  };
  if (setsidAvailable()) {
    return { proc: Bun.spawn([SETSID, ...cmd], common), grouped: true };
  }
  return { proc: Bun.spawn(cmd, common), grouped: false };
}

/** Kill a spawned group: the child plus every descendant it created. */
export function killTree(g: GroupSpawn): void {
  const pid = g.proc.pid;
  try {
    if (g.grouped && pid) process.kill(-pid, "SIGKILL");
    else g.proc.kill();
  } catch {
    try { g.proc.kill(); } catch { /* already gone */ }
  }
  try { g.proc.stdin?.end(); } catch { /* already closed */ }
}
