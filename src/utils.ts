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
  return `message://${encodeURIComponent(`<${bare}>`)}`;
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
 * Strip HTML tags and collapse whitespace for plain-text preview.
 */
export function stripHtml(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}
