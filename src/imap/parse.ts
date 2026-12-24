import { simpleParser, type ParsedMail } from "mailparser";
import { htmlToText } from "../utils.js";

/**
 * Parse a raw message. mailparser's own HTML conversion walks the document in
 * ways a hostile email can make extremely slow (see the domutils advisories),
 * so it is switched off and HTML-only mail is converted with htmlToText.
 */
export async function parseMessage(source: Buffer): Promise<ParsedMail> {
  const parsed = await simpleParser(source, {
    skipHtmlToText: true,
    skipTextToHtml: true,
    skipTextLinks: true,
    skipImageLinks: true,
  });
  if (!parsed.text?.trim() && parsed.html) parsed.text = htmlToText(parsed.html);
  return parsed;
}
