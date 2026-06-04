import { simpleParser, type AddressObject } from "mailparser";
import type { Config } from "../config.js";
import { findAccount } from "../config.js";
import type { JXAResult, MessageSummary, MessageDetail, Attachment } from "../types.js";
import { buildMailDeepLink, stripMessageIdBrackets, stripHtml } from "../utils.js";
import {
  withClient,
  withMailbox,
  encodeMessageRef,
  decodeMessageRef,
} from "./client.js";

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
  if (bs.disposition && typeof bs.disposition === "object") {
    const disp = bs.disposition as Record<string, string>;
    if (disp.value?.toLowerCase() === "attachment") return true;
  }
  if (Array.isArray(bs.childNodes)) {
    return bs.childNodes.some((child) => hasAttachmentParts(child));
  }
  return false;
}

function addressList(obj: AddressObject | AddressObject[] | undefined): string[] {
  if (!obj) return [];
  const items = Array.isArray(obj) ? obj : [obj];
  return items.flatMap((ao) => ao.value.map((e) => e.address).filter(Boolean) as string[]);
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

  const dateSent = envelope.date
    ? new Date(envelope.date as string | Date).toISOString()
    : new Date((msg.internalDate as string | Date | undefined) ?? Date.now()).toISOString();
  const dateReceived = msg.internalDate
    ? new Date(msg.internalDate as string | Date).toISOString()
    : dateSent;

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

    return withMailbox(account, params.mailbox, async (client) => {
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
        { uid: true, envelope: true, flags: true, internalDate: true, bodyStructure: true, bodyParts: ["TEXT"] },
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

    return withMailbox(account, ref.mailbox, async (client) => {
      let msgData: Record<string, unknown> | null = null;
      let sourceBuffer: Buffer | null = null;

      for await (const msg of client.fetch(
        String(ref.uid),
        { uid: true, envelope: true, flags: true, internalDate: true, bodyStructure: true, source: true },
        { uid: true },
      )) {
        msgData = msg as unknown as Record<string, unknown>;
        sourceBuffer = msg.source as Buffer | null;
      }

      if (!msgData) return { success: false, error: "Message not found" };

      const summary = formatSummary(msgData, ref.mailbox, account.name);

      let body = "";
      let htmlBody: string | undefined;
      const attachments: Attachment[] = [];
      const recipients = { to: [] as string[], cc: [] as string[], bcc: [] as string[] };

      if (sourceBuffer) {
        const parsed = await simpleParser(sourceBuffer);
        body = parsed.text ?? "";
        htmlBody = parsed.html || undefined;

        recipients.to = addressList(parsed.to);
        recipients.cc = addressList(parsed.cc);
        recipients.bcc = addressList(parsed.bcc);

        for (const att of parsed.attachments ?? []) {
          if (att.contentDisposition === "attachment" || att.filename) {
            attachments.push({
              name: att.filename ?? "attachment",
              size: att.size ?? 0,
              mimeType: att.contentType ?? "application/octet-stream",
            });
          }
        }
      }

      const detail: MessageDetail = {
        ...summary,
        body,
        htmlBody,
        previewText: body.slice(0, 200),
        hasAttachments: attachments.length > 0 || summary.hasAttachments,
        recipients,
        attachments,
      };

      return { success: true, data: detail };
    });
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

    const ownAddresses = params.fromMe
      ? config.accounts.map((a) => a.user.toLowerCase())
      : [];

    const accounts = params.account
      ? [findAccount(config, params.account)]
      : config.accounts;

    const allMessages: MessageSummary[] = [];

    for (const account of accounts) {
      if (allMessages.length >= collectTarget) break;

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
          if (allMessages.length >= collectTarget) break;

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
              if (params.fromMe && ownAddresses.length > 0) {
                const fromMeSet = new Set<number>();
                for (const addr of ownAddresses) {
                  const raw = await client.search({ from: addr }, { uid: true });
                  for (const u of (raw || [])) fromMeSet.add(u);
                }
                uids = uids.filter((u) => fromMeSet.has(u));
              }

              if (uids.length === 0) return;

              // Sort by UID (proxy for date) and take enough to fill our collect target
              uids.sort((a, b) => (sortAsc ? a - b : b - a));
              const take = uids.slice(0, collectTarget - allMessages.length);

              for await (const msg of client.fetch(
                take as unknown as string,
                { uid: true, envelope: true, flags: true, internalDate: true, bodyStructure: true, bodyParts: ["TEXT"] },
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
