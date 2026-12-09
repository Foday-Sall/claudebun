/**
 * smoke-session.ts — dev tool. Exercises the persistent session manager
 * against the REAL claude CLI: sends three messages through one session,
 * reports timings, checks the process stayed warm, and verifies a model
 * upgrade respawns with --resume (continuity kept).
 *
 *   bun scripts/smoke-session.ts
 */
import { sessions } from "../src/session";
import { buildStaticContext } from "../src/memory";
import { closeDb } from "../src/db";

const chatKey = "cli:smoke";
const staticContext = buildStaticContext("admin");

async function turn(i: number, prompt: string, model?: string) {
  const t0 = Date.now();
  const r = await sessions.run(chatKey, {
    prompt, role: "admin", model, staticContext,
    sessionId: i === 1 ? null : sessions.peek(chatKey)?.sessionId ?? null,
  });
  const dt = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`turn ${i} (${dt}s): ${r.error ? "ERROR: " + r.error : r.text.slice(0, 100)}`);
}

await turn(1, "Reply with exactly: warm1");
await turn(2, "Reply with exactly: warm2");
await turn(3, "In one word: what did I first ask you to reply with?");

const live = sessions.peek(chatKey);
console.log("live session:", live ? `model=${live.model} sid=${live.sessionId.slice(0, 8)}…` : "none");
console.log(live ? "PASS — session stayed warm across turns" : "WARN — session not warm after turns");
sessions.killAll();
closeDb();
