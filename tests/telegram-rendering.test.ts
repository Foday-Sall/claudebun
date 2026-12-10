import { describe, expect, test } from "bun:test";
import {
  extractButtonsDirective,
  extractFileDirectives,
  extractReactionDirective,
  extractVoiceDirectives,
  resolveButtonId,
} from "../src/telegram/sender";

describe("Telegram rendering directives", () => {
  test("extracts and removes reactions", () => {
    expect(extractReactionDirective("Ready [react:👍]\n")).toEqual({ cleanedText: "Ready", emoji: "👍" });
  });

  test("extracts file and voice directives", () => {
    expect(extractFileDirectives("See [send-file:/tmp/report.pdf]")).toEqual({
      cleanedText: "See", paths: ["/tmp/report.pdf"],
    });
    expect(extractVoiceDirectives("[voice:/missing/audio.ogg]")).toEqual({ cleanedText: "", paths: [] });
  });

  test("stores button labels behind opaque callback ids", () => {
    const parsed = extractButtonsDirective("Choose:\n[buttons:Approve|Reject\nLater]");
    expect(parsed.cleanedText).toBe("Choose:");
    expect(parsed.rows).toEqual([["Approve", "Reject"], ["Later"]]);
  });

  test("unknown callback ids do not resolve", () => {
    expect(resolveButtonId("btn:not-real")).toBeUndefined();
  });
});
