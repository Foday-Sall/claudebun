/**
 * format.ts — markdown conversion + chunking for phone channels.
 * Claude writes markdown; WhatsApp renders only *bold* _italic_ ```blocks```,
 * Telegram renders a subset of HTML. Chunking respects Telegram's hard
 * 4096-char sendMessage cap (we stay under 3900 for headroom).
 */

/** Split text into chunks of <= limit chars, preferring newline boundaries. */
export function chunkText(text: string, limit = 3900, maxChunks = 8): string[] {
  const chunks: string[] = [];
  let cur = "";
  for (const line of text.split("\n")) {
    // A single line longer than the limit is hard-split.
    let remaining = line;
    while (remaining.length > limit) {
      if (cur) { chunks.push(cur); cur = ""; }
      chunks.push(remaining.slice(0, limit));
      remaining = remaining.slice(limit);
    }
    if ((cur + "\n" + remaining).length > limit && cur) {
      chunks.push(cur);
      cur = remaining;
    } else {
      cur = cur ? cur + "\n" + remaining : remaining;
    }
  }
  if (cur) chunks.push(cur);
  if (chunks.length > maxChunks) {
    const kept = chunks.slice(0, maxChunks);
    kept[maxChunks - 1] += "\n… (truncated)";
    return kept;
  }
  return chunks;
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Markdown → Telegram HTML (parse_mode: "HTML").
 * Supports: fenced code blocks, inline code, bold, italic, links, headers.
 * Everything else is escaped so raw HTML from the model can never inject.
 */
export function mdToTelegramHtml(md: string): string {
  const codeBlocks: string[] = [];
  // 1. Pull fenced code blocks out first so their content is never reformatted.
  let s = md.replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, (_m, code: string) => {
    codeBlocks.push(`<pre><code>${escapeHtml(code.replace(/\n$/, ""))}</code></pre>`);
    return `\u0000${codeBlocks.length - 1}\u0000`;
  });
  // 2. Escape the remaining text.
  s = escapeHtml(s);
  // 3. Inline markdown constructs (operate on escaped text; entities contain
  //    no &lt;/&gt; so the patterns below stay safe).
  s = s
    .replace(/`([^`\n]+)`/g, (_m, c: string) => `<code>${c}</code>`)
    .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
    .replace(/__([^_\n]+)__/g, "<i>$1</i>")
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, "$1<i>$2</i>")
    .replace(/(^|\s)_([^_\n]+)_(?=\s|$|[.,!?;:])/g, "$1<i>$2</i>")
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\)\s]+)\)/g,
      '<a href="$2">$1</a>')
    .replace(/^#{1,6}[ \t]+(.+)$/gm, "<b>$1</b>");
  // 4. Restore code blocks.
  s = s.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => codeBlocks[Number(i)] ?? "");
  // 5. Tidy bullet markers.
  return s.replace(/^[-*][ \t]+/gm, "• ").trim();
}

/** Markdown → WhatsApp markup (WhatsApp has no HTML). */
export function mdToWhatsApp(md: string): string {
  return md
    .replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, (_m, c: string) => "```" + c + "```")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\*\*([^*\n]+)\*\*/g, "*$1*")
    .replace(/__([^_\n]+)__/g, "_$1_")
    .replace(/^#{1,6}[ \t]+(.+)$/gm, "*$1*")
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\)\s]+)\)/g, "$1 ($2)")
    .replace(/^[-*][ \t]+/gm, "- ")
    .trim();
}
