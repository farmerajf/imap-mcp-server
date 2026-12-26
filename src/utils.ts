/**
 * Strip leading/trailing angle brackets from an RFC 822 Message-ID.
 */
export function stripMessageIdBrackets(messageId: string): string {
  return messageId.replace(/^<|>$/g, "");
}

/**
 * Build a message:// deep link from an RFC 822 Message-ID.
 * Handles IDs with or without surrounding angle brackets.
 */
export function buildMailDeepLink(messageId: string): string {
  const bare = stripMessageIdBrackets(messageId);
  // encodeURIComponent throws on broken Unicode, which a sender can put here.
  // A trip through UTF-8 replaces it.
  const wellFormed = Buffer.from(bare).toString();
  return `message://${encodeURIComponent(`<${wellFormed}>`)}`;
}

/**
 * Remove Unicode "tag" characters. They are invisible to people but readable
 * by an AI client, so an email can use them to hide instructions.
 */
export function stripInvisibleTags(text: string): string {
  return text.replace(/[\u{E0000}-\u{E007F}]/gu, "");
}

/**
 * Test whether subject+sender match all words in a query string (AND logic).
 */
export function matchesQuery(
  subject: string,
  sender: string,
  query: string,
): boolean {
  const combined = `${subject} ${sender}`.toLowerCase();
  const words = query
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 0);
  return words.every((w) => combined.includes(w));
}

/**
 * Truncate text to a maximum length, appending "..." if truncated.
 */
export function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength) + "...";
}

/**
 * Split HTML into tags ("<p class=x>") and the text between them.
 * Each character is visited once. The regex /<[^>]*>/ takes quadratic time on
 * a body full of "<" with no ">", which let a single email freeze the server.
 */
function* tokenizeHtml(html: string): Generator<{ tag: string } | { text: string }> {
  // Searching for a missing closing tag again and again would be quadratic too
  const unclosed = new Set<string>();
  let pos = 0;
  while (pos < html.length) {
    const open = html.indexOf("<", pos);
    const close = open === -1 ? -1 : html.indexOf(">", open);
    if (close === -1) break;
    if (open > pos) yield { text: html.slice(pos, open) };
    pos = close + 1;
    const tag = html.slice(open, pos);
    yield { tag };

    const raw = /^<(script|style)\b/i.exec(tag)?.[1].toLowerCase();
    if (raw && !unclosed.has(raw)) {
      const closing = new RegExp(`</${raw}`, "gi");
      closing.lastIndex = pos;
      const match = closing.exec(html);
      // Skip the contents: the next token is the closing tag
      if (match) pos = match.index;
      else unclosed.add(raw);
    }
  }
  if (pos < html.length) yield { text: html.slice(pos) };
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function tagsToSpaces(html: string): string {
  let out = "";
  for (const token of tokenizeHtml(html)) out += "text" in token ? token.text : " ";
  return out;
}

/**
 * Strip HTML tags, scripts and styles, and collapse whitespace for plain-text preview.
 */
export function stripHtml(html: string): string {
  return decodeEntities(tagsToSpaces(html)).replace(/\s+/g, " ").trim();
}

/**
 * Convert an HTML email body to readable plain text, preserving paragraph
 * breaks and link URLs (unlike stripHtml, which is a single-line preview
 * extractor). <script>/<style> contents are dropped entirely rather than
 * leaking through as text.
 */
export function htmlToText(html: string): string {
  let out = "";
  let link: { href: string; text: string } | null = null;

  for (const token of tokenizeHtml(html)) {
    let piece = "";
    if ("text" in token) {
      piece = token.text;
    } else if (link && /^<\/a\s*>/i.test(token.tag)) {
      const label = link.text.trim();
      out += label && label !== link.href ? `${label} (${link.href})` : link.href;
      link = null;
    } else if (!link && /^<a\s/i.test(token.tag)) {
      const href = /\bhref\s*=\s*["']([^"']*)["']/i.exec(token.tag)?.[1];
      if (href !== undefined) link = { href, text: "" };
    } else if (/^<(br\b|\/(p|div|tr|li|h[1-6])\s*>)/i.test(token.tag)) {
      piece = "\n";
    }
    if (link) link.text += piece;
    else out += piece;
  }
  if (link) out += link.text;

  return decodeEntities(out)
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
