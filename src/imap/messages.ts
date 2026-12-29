import type { ImapFlow } from "imapflow";
import type { Config, ImapAccountConfig } from "../config.js";
import { findAccount, ownAddresses } from "../config.js";
import type { JXAResult, MessageSummary, MessageDetail, Attachment } from "../types.js";
import { buildMailDeepLink, stripMessageIdBrackets, stripHtml, htmlToText, truncate } from "../utils.js";
import {
  withClient,
  withMailbox,
  encodeMessageRef,
  decodeMessageRef,
  closeClient,
} from "./client.js";

// Cap how much of a single text body part we pull over the wire. Plenty for
// any human-written email — this exists so a message with a huge inline
// image/attachment can't turn a text-part download into a multi-minute pull.
const MAX_BODY_PART_BYTES = 500_000;

// Only the start of the body is needed for a preview. Unbounded, this pulled
// every attachment on the page into memory: 100 large emails is gigabytes.
const PREVIEW_PART = { key: "TEXT", maxLength: 1000 };

// Cap the readable text we hand back. HTML marketing/booking emails can
// decode to 100k+ characters of body copy — far more than needed to
// understand the email, and enough on its own to blow a client's response
// budget (see 2026-07-04 investigation).
const MAX_RETURNED_BODY_CHARS = 20_000;

// get_message has no way to cancel an in-flight IMAP command, so if the
// connection has gone stale we bound how long we wait and force-drop the
// socket afterward — otherwise the next request would queue behind the same
// stuck command forever (see mailbox-lock deadlock investigated 2026-07-04).
const GET_MESSAGE_TIMEOUT_MS = 25_000;

async function withGetMessageTimeout<T>(
  promise: Promise<T>,
  account: ImapAccountConfig,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      closeClient(account);
      reject(new Error("Timed out reading message — the mailbox connection was reset, please retry"));
    }, GET_MESSAGE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

interface BodyStructureNode {
  part: string;
  type?: string;
  disposition?: string;
  size?: number;
  parameters?: Record<string, string>;
  dispositionParameters?: Record<string, string>;
  childNodes?: BodyStructureNode[];
}

interface CollectedBodyParts {
  plainPart?: string;
  htmlPart?: string;
  attachments: Attachment[];
}

/**
 * Walk BODYSTRUCTURE to find the plain/html body parts and attachment
 * metadata, without downloading anything. Lets getMessage fetch only the
 * text part(s) it actually needs instead of the whole raw message.
 */
function collectBodyParts(node: BodyStructureNode | undefined, acc: CollectedBodyParts): void {
  if (!node) return;
  if (node.childNodes?.length) {
    for (const child of node.childNodes) collectBodyParts(child, acc);
    return;
  }

  const type = (node.type ?? "").toLowerCase();
  const disposition = (node.disposition ?? "").toLowerCase();
  const filename = node.dispositionParameters?.filename ?? node.parameters?.name;
  const isBodyText = (type === "text/plain" || type === "text/html") && disposition !== "attachment" && !filename;

  // ImapFlow only assigns a numbered `part` (e.g. "1", "2.1") to children of
  // an actual multipart structure. A message with no multipart wrapper at
  // all — a plain single-part text/plain reply, the common case for mail
  // typed directly in Mail.app — has no childNodes and no `part` on its one
  // node either, since IMAP part numbering doesn't apply to it. Treating
  // that as "no body part found" silently produced an empty body for any
  // such message; "1" is the implicit part id ImapFlow's own download()
  // already expects (and internally maps to "TEXT") for this exact case.
  const part = node.part ?? "1";

  if (isBodyText && type === "text/plain" && !acc.plainPart) {
    acc.plainPart = part;
  } else if (isBodyText && type === "text/html" && !acc.htmlPart) {
    acc.htmlPart = part;
  } else if (disposition === "attachment" || filename) {
    acc.attachments.push({
      name: filename ?? type ?? "attachment",
      size: node.size ?? 0,
      mimeType: type || "application/octet-stream",
    });
  }
}

async function downloadTextPart(client: ImapFlow, uid: number, part: string): Promise<string> {
  const { content } = await client.download(String(uid), part, {
    uid: true,
    maxBytes: MAX_BODY_PART_BYTES,
  });
  if (!content) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of content as AsyncIterable<Buffer>) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf-8");
}

function envelopeAddressList(addrs: unknown): string[] {
  if (!Array.isArray(addrs)) return [];
  return (addrs as Array<Record<string, string>>)
    .map((a) => a.address)
    .filter((a): a is string => Boolean(a));
}

/**
 * Build a nested binary OR criteria for IMAP TEXT search across multiple words.
 * IMAP OR takes exactly two operands, so for N>2 words we nest recursively:
 *   OR(w1, OR(w2, OR(w3, w4)))
 *
 * OR semantics: a message matches if it contains ANY of the words anywhere
 * (subject, sender, body, headers). For exact field matching use `subject`,
 * `from`, or `to` filters instead.
 */
function buildOrTextCriteria(words: string[]): Record<string, unknown> {
  if (words.length === 1) return { text: words[0] };
  return { or: [{ text: words[0] }, buildOrTextCriteria(words.slice(1))] };
}

function hasAttachmentParts(bodyStructure: unknown): boolean {
  if (!bodyStructure || typeof bodyStructure !== "object") return false;
  const bs = bodyStructure as Record<string, unknown>;
  if (typeof bs.disposition === "string" && bs.disposition.toLowerCase() === "attachment") return true;
  if (Array.isArray(bs.childNodes)) {
    return bs.childNodes.some((child) => hasAttachmentParts(child));
  }
  return false;
}

/**
 * Extract a plain-text preview from a raw body buffer.
 * Takes the first 1000 bytes, strips HTML, collapses whitespace, truncates to 200 chars.
 */
function extractPreview(bodyBuffer: Buffer | undefined): string {
  if (!bodyBuffer || bodyBuffer.length === 0) return "";
  const raw = bodyBuffer.subarray(0, 1000).toString("utf-8");
  return stripHtml(raw).slice(0, 200).trim();
}

/** The first of these that is a real date. Senders can put anything in a Date header. */
function firstValidDate(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value !== "string" && !(value instanceof Date)) continue;
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return new Date().toISOString();
}

function formatSummary(
  msg: Record<string, unknown>,
  mailbox: string,
  accountName: string,
  bodyBuffer?: Buffer,
): MessageSummary {
  const envelope = (msg.envelope as Record<string, unknown>) ?? {};
  const flags = (msg.flags as Set<string>) ?? new Set();
  const uid = msg.uid as number;

  const from = (envelope.from as Array<Record<string, string>> | undefined)?.[0];
  const sender = from
    ? `${from.name ? `${from.name} ` : ""}<${from.address}>`.trim()
    : "";

  const rawMessageId = (envelope.messageId as string | undefined) ?? "";
  const bareMessageId = stripMessageIdBrackets(rawMessageId);

  // One message with a bad date must not break listing the whole mailbox
  const dateSent = firstValidDate(envelope.date, msg.internalDate);
  const dateReceived = firstValidDate(msg.internalDate, dateSent);

  return {
    id: encodeMessageRef(accountName, mailbox, uid),
    messageId: rawMessageId,
    deepLink: bareMessageId ? buildMailDeepLink(bareMessageId) : "",
    subject: (envelope.subject as string | undefined) ?? "",
    sender,
    dateSent,
    dateReceived,
    isRead: flags.has("\\Seen"),
    isFlagged: flags.has("\\Flagged"),
    hasAttachments: hasAttachmentParts(msg.bodyStructure),
    previewText: extractPreview(bodyBuffer ?? (msg.bodyParts as Map<string, Buffer> | undefined)?.get("TEXT")),
    mailbox,
    account: accountName,
  };
}

export async function listMessages(
  params: {
    mailbox: string;
    account?: string;
    limit?: number;
    offset?: number;
    unreadOnly?: boolean;
    dateFrom?: string;
    dateTo?: string;
    sort?: "date_desc" | "date_asc";
  },
  config: Config,
): Promise<JXAResult<{ messages: MessageSummary[]; total: number; hasMore: boolean }>> {
  try {
    const account = findAccount(config, params.account);
    const limit = Math.min(params.limit ?? 25, 100);
    const offset = params.offset ?? 0;
    const sortAsc = params.sort === "date_asc";

    return await withMailbox(account, params.mailbox, async (client) => {
      // Build search criteria — all are server-side IMAP operations
      const criteria: Record<string, unknown> = {};
      if (params.unreadOnly) criteria.seen = false;
      if (params.dateFrom) criteria.since = new Date(params.dateFrom);
      if (params.dateTo) criteria.before = new Date(params.dateTo);

      const rawUids = await client.search(
        Object.keys(criteria).length ? criteria : { all: true },
        { uid: true },
      );
      const allUids: number[] = rawUids || [];

      // Higher UIDs correspond to newer messages
      allUids.sort((a, b) => (sortAsc ? a - b : b - a));
      const total = allUids.length;
      const pageUids = allUids.slice(offset, offset + limit);

      if (pageUids.length === 0) {
        return { success: true, data: { messages: [], total, hasMore: false } };
      }

      const messages: MessageSummary[] = [];
      for await (const msg of client.fetch(
        pageUids as unknown as string,
        { uid: true, envelope: true, flags: true, internalDate: true, bodyStructure: true, bodyParts: [PREVIEW_PART] },
        { uid: true },
      )) {
        messages.push(formatSummary(msg as unknown as Record<string, unknown>, params.mailbox, account.name));
      }

      // Re-sort to match the requested direction (fetch order is not guaranteed)
      messages.sort((a, b) => {
        const ra = decodeMessageRef(a.id);
        const rb = decodeMessageRef(b.id);
        return sortAsc
          ? (ra?.uid ?? 0) - (rb?.uid ?? 0)
          : (rb?.uid ?? 0) - (ra?.uid ?? 0);
      });

      return { success: true, data: { messages, total, hasMore: offset + limit < total } };
    });
  } catch (e: unknown) {
    return { success: false, error: String(e) };
  }
}

export async function getMessage(
  params: { messageId: string },
  config: Config,
): Promise<JXAResult<MessageDetail>> {
  try {
    const ref = decodeMessageRef(params.messageId);
    if (!ref) return { success: false, error: `Invalid message ID: ${params.messageId}` };

    const account = findAccount(config, ref.account);

    return await withGetMessageTimeout(
      withMailbox(account, ref.mailbox, async (client) => {
        let msgData: Record<string, unknown> | null = null;

        for await (const msg of client.fetch(
          String(ref.uid),
          { uid: true, envelope: true, flags: true, internalDate: true, bodyStructure: true },
          { uid: true },
        )) {
          msgData = msg as unknown as Record<string, unknown>;
        }

        if (!msgData) return { success: false, error: "Message not found" };

        const summary = formatSummary(msgData, ref.mailbox, account.name);
        const envelope = (msgData.envelope as Record<string, unknown>) ?? {};

        // Fetch only the text part(s) we need to read the email — never the
        // whole raw message — so large attachments/inline images (the thing
        // that was making this call hang) are never pulled over the wire.
        const bodyParts: CollectedBodyParts = { attachments: [] };
        collectBodyParts(msgData.bodyStructure as BodyStructureNode, bodyParts);

        const [plainBody, htmlBody] = await Promise.all([
          bodyParts.plainPart ? downloadTextPart(client, ref.uid, bodyParts.plainPart) : Promise.resolve(""),
          bodyParts.htmlPart ? downloadTextPart(client, ref.uid, bodyParts.htmlPart) : Promise.resolve(""),
        ]);
        // Prefer the real plain-text part, but only if it looks like actual
        // content — some multipart/alternative emails ship a stub plain part
        // ("view this in your browser") and put everything that matters in HTML.
        const readableBody =
          plainBody.trim().length > 40 ? plainBody : htmlBody ? htmlToText(htmlBody) : plainBody;
        const body = truncate(readableBody.trim(), MAX_RETURNED_BODY_CHARS);

        const detail: MessageDetail = {
          ...summary,
          body,
          previewText: stripHtml(body).slice(0, 200),
          hasAttachments: bodyParts.attachments.length > 0,
          recipients: {
            to: envelopeAddressList(envelope.to),
            cc: envelopeAddressList(envelope.cc),
            bcc: envelopeAddressList(envelope.bcc),
          },
          attachments: bodyParts.attachments,
        };

        return { success: true, data: detail };
      }),
      account,
    );
  } catch (e: unknown) {
    return { success: false, error: String(e) };
  }
}

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

export async function searchMessages(
  params: {
    query?: string;
    account?: string;
    mailbox?: string;
    from?: string;
    to?: string;
    subject?: string;
    bodyQuery?: string;
    dateFrom?: string;
    dateTo?: string;
    isUnread?: boolean;
    isFlagged?: boolean;
    fromMe?: boolean;
    allTime?: boolean;
    limit?: number;
    offset?: number;
    sort?: "date_desc" | "date_asc";
  },
  config: Config,
): Promise<JXAResult<{ messages: MessageSummary[]; total: number; hasMore: boolean }>> {
  try {
    const limit = Math.min(params.limit ?? 25, 100);
    const offset = params.offset ?? 0;
    const sortAsc = params.sort === "date_asc";
    const collectTarget = offset + limit + 1; // +1 so we can detect hasMore

    // Default to last 30 days unless date_from/date_to are set or all_time is true
    const effectiveDateFrom =
      params.dateFrom ?? (!params.allTime ? new Date(Date.now() - THIRTY_DAYS_MS).toISOString() : undefined);

    const myAddresses = params.fromMe
      ? config.accounts.flatMap(ownAddresses).map((a) => a.toLowerCase())
      : [];

    const accounts = params.account
      ? [findAccount(config, params.account)]
      : config.accounts;

    const allMessages: MessageSummary[] = [];

    // Every non-excluded mailbox is scanned — we used to bail out of this
    // loop once allMessages.length reached collectTarget, but that made
    // results depend on client.list()'s enumeration order: a mailbox with
    // many matches (e.g. Sent Messages, which iCloud lists before Archive)
    // could satisfy the quota on its own and starve out every mailbox
    // enumerated after it, even ones holding the actual message the caller
    // wanted (confirmed on a real account: Archive was never even searched
    // once Sent Messages alone hit the target). Each mailbox instead
    // contributes its own bounded pool of newest-by-UID candidates (below),
    // and the final sort+slice across all of them picks the true top N.
    for (const account of accounts) {
      await withClient(account, async (client) => {
        const excludeSet = new Set(
          (config.excludeSearchMailboxes ?? []).map((m) => m.toLowerCase()),
        );
        const mbList = params.mailbox
          ? [{ path: params.mailbox }]
          : (await client.list()).filter(
              (mb) =>
                !mb.flags.has("\\Noselect") &&
                !excludeSet.has(mb.path.toLowerCase()),
            );

        for (const mb of mbList) {
          try {
            await withMailbox(account, mb.path, async (client) => {
              // Build base IMAP criteria (all ANDed by IMAP protocol)
              const baseCriteria: Record<string, unknown> = {};
              if (params.from) baseCriteria.from = params.from;
              if (params.to) baseCriteria.to = params.to;
              if (params.subject) baseCriteria.subject = params.subject;
              if (params.bodyQuery) baseCriteria.body = params.bodyQuery;
              if (params.isUnread !== undefined) baseCriteria.seen = !params.isUnread;
              if (params.isFlagged !== undefined) baseCriteria.flagged = params.isFlagged;
              if (effectiveDateFrom) baseCriteria.since = new Date(effectiveDateFrom);
              if (params.dateTo) baseCriteria.before = new Date(params.dateTo);

              const rawBase = await client.search(
                Object.keys(baseCriteria).length ? baseCriteria : { all: true },
                { uid: true },
              );
              let uids: number[] = rawBase || [];

              // Query: OR semantics — match any word anywhere in the message
              // (subject, sender, body, headers via IMAP TEXT).
              // Tokens <2 chars or purely punctuation are stripped to avoid
              // iCloud stopword handling zeroing out the result set.
              if (params.query) {
                const words = params.query
                  .toLowerCase()
                  .split(/\s+/)
                  .filter((w) => w.length >= 2 && /[a-z0-9]/i.test(w));

                if (words.length > 0) {
                  const textCriteria = buildOrTextCriteria(words);
                  const raw = await client.search(textCriteria, { uid: true });
                  const textSet = new Set<number>(raw || []);
                  uids = uids.filter((u) => textSet.has(u));
                }
              }

              // fromMe: union of own-address FROM searches, then intersect
              if (params.fromMe && myAddresses.length > 0) {
                const fromMeSet = new Set<number>();
                for (const addr of myAddresses) {
                  const raw = await client.search({ from: addr }, { uid: true });
                  for (const u of (raw || [])) fromMeSet.add(u);
                }
                uids = uids.filter((u) => fromMeSet.has(u));
              }

              if (uids.length === 0) return;

              // Sort by UID (proxy for date) and cap the pool this mailbox
              // contributes — bounded per-mailbox rather than a shrinking
              // global remainder, so every matching mailbox gets a fair shot
              // at contributing to the final cross-mailbox ranking below.
              uids.sort((a, b) => (sortAsc ? a - b : b - a));
              const take = uids.slice(0, collectTarget);

              for await (const msg of client.fetch(
                take as unknown as string,
                { uid: true, envelope: true, flags: true, internalDate: true, bodyStructure: true, bodyParts: [PREVIEW_PART] },
                { uid: true },
              )) {
                allMessages.push(
                  formatSummary(msg as unknown as Record<string, unknown>, mb.path, account.name),
                );
              }
            });
          } catch {
            // Skip inaccessible mailboxes
          }
        }
      });
    }

    // Sort all collected results by dateReceived
    allMessages.sort((a, b) =>
      sortAsc
        ? a.dateReceived.localeCompare(b.dateReceived)
        : b.dateReceived.localeCompare(a.dateReceived),
    );

    const hasMore = allMessages.length > offset + limit;
    const page = allMessages.slice(offset, offset + limit);

    return { success: true, data: { messages: page, total: allMessages.length, hasMore } };
  } catch (e: unknown) {
    return { success: false, error: String(e) };
  }
}

export async function moveMessage(
  params: { messageId: string; targetMailbox: string },
  config: Config,
): Promise<JXAResult<{ success: boolean }>> {
  try {
    const ref = decodeMessageRef(params.messageId);
    if (!ref) return { success: false, error: `Invalid message ID: ${params.messageId}` };

    const account = findAccount(config, ref.account);
    await withMailbox(account, ref.mailbox, async (client) => {
      await client.messageMove(String(ref.uid), params.targetMailbox, { uid: true });
    });

    return { success: true, data: { success: true } };
  } catch (e: unknown) {
    return { success: false, error: String(e) };
  }
}

export async function markMessage(
  params: { messageId: string | string[]; isRead?: boolean; isFlagged?: boolean },
  config: Config,
): Promise<JXAResult<{ success: boolean; updated: number }>> {
  try {
    const ids = Array.isArray(params.messageId) ? params.messageId : [params.messageId];
    let updated = 0;

    // Group by account+mailbox for efficient batching
    const groups = new Map<string, { account: string; mailbox: string; uids: number[] }>();
    for (const id of ids) {
      const ref = decodeMessageRef(id);
      if (!ref) continue;
      const key = `${ref.account}::${ref.mailbox}`;
      if (!groups.has(key)) groups.set(key, { account: ref.account, mailbox: ref.mailbox, uids: [] });
      groups.get(key)!.uids.push(ref.uid);
    }

    if (groups.size === 0) return { success: false, error: "No valid message IDs provided" };

    for (const { account: accountName, mailbox, uids } of groups.values()) {
      const account = findAccount(config, accountName);
      const uidSet = uids.join(",");

      await withMailbox(account, mailbox, async (client) => {
        if (params.isRead === true) await client.messageFlagsAdd(uidSet, ["\\Seen"], { uid: true });
        if (params.isRead === false) await client.messageFlagsRemove(uidSet, ["\\Seen"], { uid: true });
        if (params.isFlagged === true) await client.messageFlagsAdd(uidSet, ["\\Flagged"], { uid: true });
        if (params.isFlagged === false) await client.messageFlagsRemove(uidSet, ["\\Flagged"], { uid: true });
      });

      updated += uids.length;
    }

    return { success: true, data: { success: true, updated } };
  } catch (e: unknown) {
    return { success: false, error: String(e) };
  }
}

export async function deleteMessage(
  params: { messageId: string | string[]; permanent?: boolean },
  config: Config,
): Promise<JXAResult<{ success: boolean; deleted: number }>> {
  try {
    const ids = Array.isArray(params.messageId) ? params.messageId : [params.messageId];
    let deleted = 0;

    const groups = new Map<string, { account: string; mailbox: string; uids: number[] }>();
    for (const id of ids) {
      const ref = decodeMessageRef(id);
      if (!ref) continue;
      const key = `${ref.account}::${ref.mailbox}`;
      if (!groups.has(key)) groups.set(key, { account: ref.account, mailbox: ref.mailbox, uids: [] });
      groups.get(key)!.uids.push(ref.uid);
    }

    if (groups.size === 0) return { success: false, error: "No valid message IDs provided" };

    for (const { account: accountName, mailbox, uids } of groups.values()) {
      const account = findAccount(config, accountName);
      const trash = account.trashMailbox ?? "Deleted Messages";
      const uidSet = uids.join(",");

      await withMailbox(account, mailbox, async (client) => {
        if (params.permanent) {
          await client.messageDelete(uidSet, { uid: true });
        } else {
          await client.messageMove(uidSet, trash, { uid: true });
        }
      });

      deleted += uids.length;
    }

    return { success: true, data: { success: true, deleted } };
  } catch (e: unknown) {
    return { success: false, error: String(e) };
  }
}
