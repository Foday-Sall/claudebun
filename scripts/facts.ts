/**
 * facts.ts — exact-memory CLI over the facts table.
 *
 *   bun scripts/facts.ts add <key> "<exact value>"   (store/update a fact)
 *   bun scripts/facts.ts get <key>
 *   bun scripts/facts.ts del <key>
 *   bun scripts/facts.ts list
 *   bun scripts/facts.ts search <term>
 *
 * Used by Claude (Bash tool, documented in CLAUDE.md) the moment it learns a
 * precise durable detail, and by /facts in-channel. Facts are injected into
 * every admin prompt as ground truth.
 */
import { closeDb, delFact, getFact, listFacts, searchFacts, setFact } from "../src/db";

const [cmd, ...rest] = process.argv.slice(2);
const arg = rest.join(" ").trim();

function fail(msg: string): never {
  console.log(msg);
  process.exit(1);
}

switch ((cmd ?? "").toLowerCase()) {
  case "add": {
    const m = arg.match(/^(\S+)\s+([\s\S]+)$/);
    if (!m) fail('usage: bun scripts/facts.ts add <key> "<exact value>"');
    setFact(m[1]!, m[2]!);
    console.log(`stored: ${m[1]} = ${m[2]!.slice(0, 120)}`);
    break;
  }
  case "get": {
    if (!arg) fail("usage: bun scripts/facts.ts get <key>");
    const f = getFact(arg);
    console.log(f ? `${f.key} = ${f.value} (updated ${f.updated})` : `no fact "${arg}"`);
    break;
  }
  case "del": case "rm": case "remove": {
    if (!arg) fail("usage: bun scripts/facts.ts del <key>");
    console.log(delFact(arg) ? `forgot: ${arg}` : `no fact "${arg}"`);
    break;
  }
  case "list": {
    const facts = listFacts();
    if (!facts.length) console.log("no facts stored yet");
    for (const f of facts) console.log(`[${f.updated}] ${f.key} = ${f.value}`);
    break;
  }
  case "search": {
    if (!arg) fail("usage: bun scripts/facts.ts search <term>");
    const facts = searchFacts(arg, 20);
    if (!facts.length) console.log(`no facts matching "${arg}"`);
    for (const f of facts) console.log(`[${f.updated}] ${f.key} = ${f.value}`);
    break;
  }
  default:
    console.log(
      "usage: bun scripts/facts.ts add <key> \"<value>\" | get <key> | del <key> | list | search <term>",
    );
}

closeDb();
