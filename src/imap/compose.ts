import { createTransport } from "nodemailer";
import type { Config, ImapAccountConfig } from "../config.js";
import { findAccount, ownAddresses } from "../config.js";
import type { JXAResult } from "../types.js";
import { addressList, allRecipients, findAddress } from "./addresses.js";
import { withClient, withMailbox, decodeMessageRef, encodeMessageRef } from "./client.js";
import { parseMessage } from "./parse.js";

async function buildRawMessage(options: Parameters<ReturnType<typeof createTransport>["sendMail"]>[0]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const transport = createTransport({ jsonTransport: true });
    // Use nodemailer's internal message builder via a custom stream approach
    // We create a mail object and stream its output
    const mail = transport.sendMail(options, (err) => {
      if (err) reject(err);
    });

    // For raw MIME generation without transport, use nodemailer's MailComposer directly
    // via the internal compile path
    void mail;
    reject(new Error("Use buildRaw instead"));
  });
}

// Build a raw RFC 2822 message buffer using nodemailer's internal MailComposer
async function buildRaw(options: {
  from?: string;
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  text?: string;
  html?: string;
  headers?: Record<string, string>;
}): Promise<Buffer> {
  // nodemailer exposes its internal MailComposer via the stream API
  const transport = createTransport({
    streamTransport: true,
    newline: "unix",
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  return new Promise((resolve, reject) => {
    transport.sendMail(options, (err, info) => {
      if (err) return reject(err);
      const chunks: Buffer[] = [];
      const stream = info.message as NodeJS.ReadableStream;
      stream.on("data", (chunk: Buffer | string) =>
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
      );
      stream.on("end", () => resolve(Buffer.concat(chunks)));
      stream.on("error", reject);
    });
  });
}

/** The requested sender as configured, or an error if the account can't send from it. */
function checkedSender(account: ImapAccountConfig, from: string): string {
  const own = ownAddresses(account);
  const match = findAddress(own, from);
  if (!match) {
    throw new Error(
      `Cannot send from ${from}. Account "${account.name}" can send from ${own.join(", ")}. The user can add other addresses to its "aliases" in config.json`,
    );
  }
  return match;
}

export interface DraftResult {
  success: boolean;
  message: string;
  /** Pass to sendDraft. Absent if the server didn't report the new message's UID. */
  draftId?: string;
  /** The address the draft will be sent from. */
  from: string;
  /** Everyone the draft is addressed to, including CC and BCC. */
  recipients: string[];
}

async function saveDraft(
  account: ImapAccountConfig,
  raw: Buffer,
  label: string,
): Promise<DraftResult> {
  const drafts = account.draftsMailbox ?? "Drafts";
  const appended = await withClient(account, (client) =>
    client.append(drafts, raw, ["\\Draft", "\\Seen"], new Date()),
  );
  const uid = appended ? appended.uid : undefined;
  const parsed = await parseMessage(raw);
  return {
    success: true,
    message: `${label} created, not sent. Review it in the Drafts mailbox, or send it with send_draft`,
    ...(uid ? { draftId: encodeMessageRef(account.name, drafts, uid) } : {}),
    from: addressList(parsed.from)[0] ?? account.user,
    recipients: allRecipients(parsed),
  };
}

export async function createDraft(
  params: {
    to: string[];
    subject: string;
    body: string;
    cc?: string[];
    bcc?: string[];
    fromAccount?: string;
    /** One of the account's own addresses. Without fromAccount, also picks the account. */
    from?: string;
    isHtml?: boolean;
  },
  config: Config,
): Promise<JXAResult<DraftResult>> {
  try {
    const { from } = params;
    const owner =
      from !== undefined && params.fromAccount === undefined
        ? config.accounts.find((a) => findAddress(ownAddresses(a), from))
        : undefined;
    const account = owner ?? findAccount(config, params.fromAccount);

    const raw = await buildRaw({
      from: from === undefined ? account.user : checkedSender(account, from),
      to: params.to.join(", "),
      cc: params.cc?.join(", "),
      bcc: params.bcc?.join(", "),
      subject: params.subject,
      ...(params.isHtml ? { html: params.body } : { text: params.body }),
    });

    return {
      success: true,
      data: await saveDraft(account, raw, "Draft"),
    };
  } catch (e: unknown) {
    return { success: false, error: String(e) };
  }
}

export async function replyToMessage(
  params: {
    messageId: string;
    body: string;
    replyAll?: boolean;
    /** One of the account's own addresses. Defaults to the one the original was sent to. */
    from?: string;
    isHtml?: boolean;
  },
  config: Config,
): Promise<JXAResult<DraftResult>> {
  try {
    const ref = decodeMessageRef(params.messageId);
    if (!ref) return { success: false, error: `Invalid message ID: ${params.messageId}` };

    const account = findAccount(config, ref.account);

    let originalSource: Buffer | null = null;
    await withMailbox(account, ref.mailbox, async (client) => {
      for await (const msg of client.fetch(
        String(ref.uid),
        { uid: true, source: true },
        { uid: true },
      )) {
        originalSource = msg.source as Buffer | null;
      }
    });

    if (!originalSource) return { success: false, error: "Original message not found" };

    const original = await parseMessage(originalSource);
    const originalMessageId = original.messageId ?? "";
    const existingRefs = original.references ?? [];
    const refList = Array.isArray(existingRefs) ? existingRefs : [existingRefs];
    const references = [...refList, originalMessageId].filter(Boolean).join(" ");

    // Answer from the address the original was sent to, or, when following up
    // on the user's own message, the address it was sent from.
    const own = ownAddresses(account);
    const from =
      params.from === undefined
        ? [...allRecipients(original), ...addressList(original.from)]
            .map((address) => findAddress(own, address))
            .find((address) => address !== undefined) ?? account.user
        : checkedSender(account, params.from);

    // Reply-To is where the sender asked for replies to go
    const replyTo = addressList(original.replyTo);
    const to = replyTo.length > 0 ? replyTo : addressList(original.from);
    const cc: string[] = [];
    if (params.replyAll) {
      const seen = new Set([...own, ...to].map((a) => a.toLowerCase()));
      const addOthers = (target: string[], found: string[]) => {
        for (const addr of found) {
          if (seen.has(addr.toLowerCase())) continue;
          seen.add(addr.toLowerCase());
          target.push(addr);
        }
      };
      addOthers(to, addressList(original.to));
      addOthers(cc, addressList(original.cc));
    }
    if (to.length === 0) return { success: false, error: "Original message has no address to reply to" };

    const subject = original.subject?.startsWith("Re:")
      ? original.subject
      : `Re: ${original.subject ?? ""}`;

    const raw = await buildRaw({
      from,
      to: to.join(", "),
      cc: cc.join(", ") || undefined,
      subject,
      ...(params.isHtml ? { html: params.body } : { text: params.body }),
      headers: { "In-Reply-To": originalMessageId, References: references },
    });

    return {
      success: true,
      data: await saveDraft(account, raw, "Reply draft"),
    };
  } catch (e: unknown) {
    return { success: false, error: String(e) };
  }
}

export async function forwardMessage(
  params: {
    messageId: string;
    to: string[];
    body?: string;
    /** One of the account's own addresses. Defaults to the main one. */
    from?: string;
    isHtml?: boolean;
  },
  config: Config,
): Promise<JXAResult<DraftResult>> {
  try {
    const ref = decodeMessageRef(params.messageId);
    if (!ref) return { success: false, error: `Invalid message ID: ${params.messageId}` };

    const account = findAccount(config, ref.account);

    let originalSource: Buffer | null = null;
    await withMailbox(account, ref.mailbox, async (client) => {
      for await (const msg of client.fetch(
        String(ref.uid),
        { uid: true, source: true },
        { uid: true },
      )) {
        originalSource = msg.source as Buffer | null;
      }
    });

    if (!originalSource) return { success: false, error: "Original message not found" };

    const original = await parseMessage(originalSource);
    const subject = original.subject?.startsWith("Fwd:")
      ? original.subject
      : `Fwd: ${original.subject ?? ""}`;

    const forwardedText = [
      params.body ?? "",
      "",
      "---------- Forwarded message ----------",
      `From: ${original.from?.text ?? ""}`,
      `Date: ${original.date?.toISOString() ?? ""}`,
      `Subject: ${original.subject ?? ""}`,
      "",
      original.text ?? "",
    ].join("\n");

    const raw = await buildRaw({
      from: params.from === undefined ? account.user : checkedSender(account, params.from),
      to: params.to.join(", "),
      subject,
      text: forwardedText,
    });

    return {
      success: true,
      data: await saveDraft(account, raw, "Forward draft"),
    };
  } catch (e: unknown) {
    return { success: false, error: String(e) };
  }
}
