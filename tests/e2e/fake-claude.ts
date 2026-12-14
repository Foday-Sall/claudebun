#!/usr/bin/env bun
// Stands in for the `claude` CLI in stream-json mode: one result per user line.
const args = process.argv.slice(2);
const at = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const sessionId = at("--resume") ?? at("--session-id") ?? "e2e-session";
const model = at("--model") ?? "?";
const decoder = new TextDecoder();
let buffer = "";
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk);
  let nl: number;
  while ((nl = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    if (!line.includes('"user"')) continue;
    const tags = line.match(/e2e-[a-z]+-\d+/g) ?? ["no-tag"];
    const reply = { type: "result", subtype: "success", is_error: false,
      result: `pong ${tags[tags.length - 1]} model=${model}`, session_id: sessionId };
    process.stdout.write(JSON.stringify(reply) + "\n");
  }
}
