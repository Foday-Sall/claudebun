/**
 * unit.test.ts — pure units across the stack: scheduler parsing, formatting,
 * guard redaction, memory context building (incl. the prompt-dedupe
 * regression check), admission and recall.
 */
import "./setup";
import { describe, expect, test } from "bun:test";
import { extractSchedules, humanDelay, parseWhen } from "../src/scheduler";
import { chunkText, mdToTelegramHtml, mdToWhatsApp } from "../src/format";
import { redactSecrets } from "../src/guard";
import {
  admitSender, buildStaticContext, classifySender, fnv1a, loadBrain,
  rateLimitStranger, recallKeywords, saveAccess,
} from "../src/memory";

describe("parseWhen", () => {
  const NOW = Date.UTC(2026, 11, 9, 10, 0, 0); // 2026-12-09 10:00 UTC

  test("relative offsets", () => {
    expect(parseWhen("+5m", NOW)).not.toBeNull();
    expect(parseWhen("+5m", NOW)!.at).toBe(NOW + 5 * 60_000);
    expect(parseWhen("+30s", NOW)!.at).toBe(NOW + 30_000);
    expect(parseWhen("in 2 hours", NOW)!.at).toBe(NOW + 2 * 3_600_000);
  });

  test("time of day rolls to tomorrow when already past", () => {
    const morning = parseWhen("09:00", NOW); // 10:00 now → tomorrow
    expect(morning!.at).toBe(NOW + 24 * 3_600_000 - 3_600_000);
    const evening = parseWhen("23:30", NOW);
    expect(evening!.at).toBe(NOW + 13.5 * 3_600_000);
  });

  test("recurring and daily", () => {
    expect(parseWhen("every 10m", NOW)!.repeatMs).toBe(600_000);
    expect(parseWhen("daily 09:00", NOW)!.repeatMs).toBe(86_400_000);
    expect(parseWhen("every 1s", NOW)).toBeNull(); // sub-5min loops rejected
    expect(parseWhen("every 1m", NOW)).toBeNull(); // sub-5min loops rejected
  });

  test("garbage is rejected", () => {
    expect(parseWhen("whenever", NOW)).toBeNull();
    expect(parseWhen("99:99", NOW)).toBeNull();
    expect(parseWhen("", NOW)).toBeNull();
  });

  test("humanDelay phrasing", () => {
    expect(humanDelay(Date.now() + 30_000)).toBe("in 30s");
    expect(humanDelay(Date.now() + 5 * 60_000)).toBe("in 5m");
    expect(humanDelay(Date.now() - 1000)).toBe("now");
  });
});

describe("extractSchedules", () => {
  test("markers are pulled out and the text cleaned", () => {
    const r = extractSchedules("On it.\nSCHEDULE: +5m :: check the deploy\nDone!");
    expect(r.schedules.length).toBe(1);
    expect(r.schedules[0]!.prompt).toBe("check the deploy");
    expect(r.text).not.toContain("SCHEDULE");
    expect(r.text).toContain("On it.");
  });

  test("unparseable whens are reported, not scheduled", () => {
    const r = extractSchedules("ok\nSCHEDULE: someday :: fly");
    expect(r.schedules.length).toBe(0);
    expect(r.bad).toEqual(["someday"]);
  });
});

describe("format", () => {
  test("chunkText respects the limit and maxChunks", () => {
    const text = Array.from({ length: 300 }, (_, i) => `line ${i}`).join("\n");
    const chunks = chunkText(text, 700, 3); // ~2600 chars → 4 chunks → truncated to 3
    expect(chunks.length).toBe(3);
    expect(chunks[2]).toContain("… (truncated)");
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(700 + 20); // suffix may overhang
  });

  test("mdToTelegramHtml escapes raw HTML and formats markdown", () => {
    const html = mdToTelegramHtml("**bold** `code` <script>alert(1)</script>\n# Title\n- item");
    expect(html).toContain("<b>bold</b>");
    expect(html).toContain("<code>code</code>");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("<b>Title</b>");
    expect(html).toContain("• item");
  });

  test("mdToWhatsApp converts emphasis and strips links", () => {
    const wa = mdToWhatsApp("**bold** [link](https://x.dev) `code`");
    expect(wa).toContain("*bold*");
    expect(wa).toContain("link (https://x.dev)");
    expect(wa).not.toContain("`");
  });
});

describe("guard", () => {
  test("token-shaped secrets are redacted from outbound text, incl. base64/hex", () => {
    process.env.TEST_SECRET_TOKEN = "supersecretvalue123";
    const b64 = Buffer.from("supersecretvalue123").toString("base64");
    const out = redactSecrets(
      `my key is ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567, the password is supersecretvalue123, b64 ${b64}`);
    expect(out).not.toContain("ghp_");
    expect(out).not.toContain("supersecretvalue123");
    expect(out).not.toContain(b64);
    expect(out.match(/\[redacted\]/g)!.length).toBe(3);
    delete process.env.TEST_SECRET_TOKEN;
  });
});

describe("memory context", () => {
  test("admin context carries memory + facts; guest context never does", () => {
    const adm = buildStaticContext("admin");
    const gst = buildStaticContext("guest");
    expect(adm).toContain("Test memory line");
    expect(adm).toContain("test style rule");
    expect(gst).toContain("test style rule");
    expect(gst).not.toContain("Test memory line");
  });

  test("regression: static context no longer duplicates CLAUDE.md rules", () => {
    // The old buildContext repeated the scheduling protocol, style rules and
    // recall commands on every message — a few thousand wasted tokens per turn.
    const ctx = buildStaticContext("admin");
    expect(ctx).not.toContain("SCHEDULE:");
    expect(ctx).not.toContain("bun scripts/search.ts");
    expect(ctx).not.toContain("Phone chat: 1-3 short sentences");
  });

  test("fnv1a is stable and change-sensitive", () => {
    expect(fnv1a("abc")).toBe(fnv1a("abc"));
    expect(fnv1a("abc")).not.toBe(fnv1a("abd"));
  });
});

describe("admission", () => {
  test("whatsapp full-number matching, modes, and stranger limiter", () => {
    // exact full number (entries must be ≥8 digits — short suffixes no longer match)
    expect(classifySender("whatsapp", "2203552116@s.whatsapp.net")).toBe("admin");
    saveAccess({
      admins: { whatsapp: ["2203552116"], telegram: [] },
      guests: { whatsapp: [], telegram: [] },
      settings: { replyMode: "all" },
    });
    // same number with a short country prefix is still the same person
    expect(classifySender("whatsapp", "02203552116@s.whatsapp.net")).toBe("admin");
    // a number sharing the suffix but with a 4+ digit prefix is a DIFFERENT number
    expect(classifySender("whatsapp", "99992203552116@s.whatsapp.net")).toBeNull();
    expect(admitSender("whatsapp", "1112223333@s.whatsapp.net").allowed).toBe(true);
    expect(admitSender("whatsapp", "1112223333@s.whatsapp.net").role).toBe("guest");
    saveAccess({
      admins: { whatsapp: ["2203552116"], telegram: [] },
      guests: { whatsapp: [], telegram: [] },
      settings: { replyMode: "mute" },
    });
    expect(admitSender("whatsapp", "1112223333@s.whatsapp.net").allowed).toBe(false);
    expect(admitSender("whatsapp", "2203552116@s.whatsapp.net").allowed).toBe(true); // never locked out
    // limiter: 8 per hour per stranger
    const sid = "unit:stranger:" + Date.now();
    for (let i = 0; i < 8; i++) expect(rateLimitStranger(sid)).toBe(true);
    expect(rateLimitStranger(sid)).toBe(false);
  });

  test("recallKeywords drops stopwords and short words", () => {
    const kws = recallKeywords("the deploy of the api failed what how");
    expect(kws).toContain("deploy");
    expect(kws).toContain("api");
    expect(kws).toContain("failed");
    expect(kws).not.toContain("the");
    expect(kws).not.toContain("of");
  });

  test("brain budgets warn on oversized files", () => {
    // loadBrain truncates hard at budget and reports a warning
    const { writeFileSync } = require("node:fs");
    const { join } = require("node:path");
    const brain = loadBrain();
    const file = join(brainDir(), "MEMORY.md");
    writeFileSync(file, "x".repeat(2500));
    const b = loadBrain();
    expect(b.memory.length).toBeLessThanOrEqual(2000);
    expect(b.warnings.some((w) => w.includes("MEMORY.md"))).toBe(true);
    writeFileSync(file, "- Test memory line.");
  });
});

function brainDir(): string {
  // resolved from env the same way config does
  return process.env.BRAIN_DIR!;
}
