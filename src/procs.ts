/**
 * procs.ts — kill the whole process TREE, not just the leader.
 *
 * `claude` spawns its own children (bun, curl, shells…). A bare proc.kill()
 * on timeout used to orphan them: they kept running, held ports and burned
 * quota while the runtime believed the turn was over. Two mechanisms, belt
 * and braces:
 *   1. Spawns use Bun.spawn({ processGroup: true }) so the child leads its
 *      own process group — signal(-pid) reaches the entire group at once.
 *   2. This /proc scan walks children recursively and signals each pid, so
 *      trees still die even without the group (or on a Bun without
 *      processGroup support).
 * Captured pids are reused for the SIGKILL sweep: after the leader dies,
 * orphans reparent to init and a fresh scan would miss them.
 */
import { readdirSync, readFileSync } from "node:fs";

/** Direct children of `pid`, read from /proc (no deps, Linux-only — this bot is a VPS creature). */
export function childPids(pid: number): number[] {
  const out: number[] = [];
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!/^\d+$/.test(e) || Number(e) === pid) continue;
    try {
      const stat = readFileSync(`/proc/${e}/stat`, "utf8");
      // comm may contain spaces/parens — parse after the LAST ')'.
      const close = stat.lastIndexOf(")");
      if (close < 0) continue;
      const fields = stat.slice(close + 2).split(" ");
      const ppid = Number(fields[1]);
      if (ppid === pid) out.push(Number(e));
    } catch { /* raced — that process is already gone */ }
  }
  return out;
}

/** Every descendant of `pid` (excluding `pid`). */
export function descendants(pid: number): number[] {
  const out: number[] = [];
  const walk = (p: number) => {
    for (const c of childPids(p)) {
      out.push(c);
      walk(c);
    }
  };
  walk(pid);
  return out;
}

function signal(pids: number[], sig: NodeJS.Signals): void {
  for (const p of pids) {
    try { process.kill(p, sig); } catch { /* already gone */ }
  }
}

/**
 * Bun.spawn with the tree in its own process group WHEN the runtime honors
 * `processGroup` (newer Bun). Bun 1.3.x silently ignores unknown spawn keys,
 * so on those versions the group never forms — which is exactly why killTree
 * also walks /proc and signals every descendant by pid. Centralized here so
 * every spawn site gets both behaviors.
 */
export function spawnTree(cmd: string[], opts: Record<string, unknown>): any {
  return Bun.spawn(cmd, { ...opts, processGroup: true } as any);
}

/** SIGTERM the leader and every descendant, right now, synchronously. */
export function killTreeNow(pid: number): void {
  const kids = descendants(pid);
  signal(kids, "SIGTERM");           // children first: no window to reparent away
  try { process.kill(pid, "SIGTERM"); } catch { /* gone */ }
  try { process.kill(-pid, "SIGTERM"); } catch { /* not a group leader — fine */ }
}

/** SIGTERM the tree now; whatever is still alive after `graceMs` gets SIGKILL. */
export async function killTree(pid: number, graceMs = 2500): Promise<void> {
  const kids = new Set(descendants(pid));
  signal([...kids], "SIGTERM");
  try { process.kill(pid, "SIGTERM"); } catch { /* gone */ }
  try { process.kill(-pid, "SIGTERM"); } catch { /* no group */ }
  if (!graceMs) return;
  await new Promise((r) => setTimeout(r, graceMs));
  // Sweep the CAPTURED pids (they stay valid even after reparenting).
  signal([...kids, pid], "SIGKILL");
  try { process.kill(-pid, "SIGKILL"); } catch { /* no group */ }
}
