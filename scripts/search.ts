/**
 * search.ts — deep history search CLI (FTS5 messages + facts table).
 *
 *   bun scripts/search.ts "deploy failed"            (everything, all chats)
 *   bun scripts/search.ts "invoice" --chat 8951871808
 *   bun scripts/search.ts "cron" --limit 30
 *
 * Used by /search, by the recall engine, and by Claude itself (documented in
 * CLAUDE.md) so the agent can look up anything from any past conversation —
 * cross-session, cross-month. Facts (exact details) are shown first.
 */
import { closeDb, searchFacts, searchMessages } from "../src/db";

const args = process.argv.slice(2);

// Positional words only — skip "--flag value" and "--flag=value" pairs.
const positional: string[] = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a.startsWith("--")) {
    if (!a.includes("=")) i++; // swallow the flag's value
    continue;
  }
  positional.push(a);
}
const opt = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  if (i >= 0) return args[i + 1];
  const pfx = `--${name}=`;
  const inline = args.find((a) => a.startsWith(pfx));
  return inline ? inline.slice(pfx.length) : undefined;
};

const query = positional.join(" ").trim();
if (!query) {
  console.log('usage: bun scripts/search.ts "query" [--chat <id>] [--limit 10]');
  process.exit(1);
}

const facts = searchFacts(query, 5);
if (facts.length) {
  console.log("facts:");
  for (const f of facts) console.log(`  ${f.key} = ${f.value} (updated ${f.updated.slice(0, 10)})`);
}

const hits = searchMessages(query, {
  chatId: opt("chat"),
  limit: Number(opt("limit") ?? 10) || 10,
});

if (!hits.length && !facts.length) {
  console.log(`no matches for "${query}"`);
} else if (hits.length) {
  if (facts.length) console.log("messages:");
  for (const h of hits) {
    const who = h.sender_id === "agent" ? "agent" : h.sender_id;
    console.log(`[${h.ts}] ${h.channel}/${who}: ${h.text}`);
  }
}

closeDb();
