import { createTransport } from "nodemailer";
import type { AddressObject } from "mailparser";
import type { Config } from "../config.js";
import { findAccount } from "../config.js";
import type { JXAResult } from "../types.js";
import { withClient, withMailbox, decodeMessageRef } from "./client.js";
import { parseMessage } from "./parse.js";

function addressList(obj: AddressObject | AddressObject[] | undefined): string[] {
  if (!obj) return [];
  const items = Array.isArray(obj) ? obj : [obj];
  return items.flatMap((ao) => ao.value.map((e) => e.address).filter(Boolean) as string[]);
}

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
  const transport = createTransport({ streamTransport: true, newline: "unix" });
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

export async function createDraft(
  params: {
    to: string[];
    subject: string;
    body: string;
    cc?: string[];
    bcc?: string[];
    fromAccount?: string;
    isHtml?: boolean;
  },
  config: Config,
): Promise<JXAResult<{ success: boolean; message: string }>> {
  try {
    const account = findAccount(config, params.fromAccount);
    const drafts = account.draftsMailbox ?? "Drafts";

    const raw = await buildRaw({
      from: account.user,
      to: params.to.join(", "),
      cc: params.cc?.join(", "),
      bcc: params.bcc?.join(", "),
      subject: params.subject,
      ...(params.isHtml ? { html: params.body } : { text: params.body }),
    });

    await withClient(account, async (client) => {
      await client.append(drafts, raw, ["\\Draft", "\\Seen"], new Date());
    });

    return {
      success: true,
      data: { success: true, message: "Draft created — open Drafts in Mail.app to review and send" },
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
    isHtml?: boolean;
  },
  config: Config,
): Promise<JXAResult<{ success: boolean; message: string }>> {
  try {
    const ref = decodeMessageRef(params.messageId);
    if (!ref) return { success: false, error: `Invalid message ID: ${params.messageId}` };

    const account = findAccount(config, ref.account);
    const drafts = account.draftsMailbox ?? "Drafts";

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
    const originalFrom = original.from?.value?.[0];
    const originalMessageId = original.messageId ?? "";
    const existingRefs = original.references ?? [];
    const refList = Array.isArray(existingRefs) ? existingRefs : [existingRefs];
    const references = [...refList, originalMessageId].filter(Boolean).join(" ");

    const replyTo = [originalFrom?.address].filter(Boolean) as string[];
    if (params.replyAll) {
      for (const addr of addressList(original.to)) {
        if (addr !== account.user) replyTo.push(addr);
      }
    }

    const subject = original.subject?.startsWith("Re:")
      ? original.subject
      : `Re: ${original.subject ?? ""}`;

    const raw = await buildRaw({
      from: account.user,
      to: replyTo.join(", "),
      subject,
      ...(params.isHtml ? { html: params.body } : { text: params.body }),
      headers: { "In-Reply-To": originalMessageId, References: references },
    });

    await withClient(account, async (client) => {
      await client.append(drafts, raw, ["\\Draft", "\\Seen"], new Date());
    });

    return {
      success: true,
      data: { success: true, message: "Reply draft created — open Drafts in Mail.app to review and send" },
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
    isHtml?: boolean;
  },
  config: Config,
): Promise<JXAResult<{ success: boolean; message: string }>> {
  try {
    const ref = decodeMessageRef(params.messageId);
    if (!ref) return { success: false, error: `Invalid message ID: ${params.messageId}` };

    const account = findAccount(config, ref.account);
    const drafts = account.draftsMailbox ?? "Drafts";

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
      from: account.user,
      to: params.to.join(", "),
      subject,
      text: forwardedText,
    });

    await withClient(account, async (client) => {
      await client.append(drafts, raw, ["\\Draft", "\\Seen"], new Date());
    });

    return {
      success: true,
      data: { success: true, message: "Forward draft created — open Drafts in Mail.app to review and send" },
    };
  } catch (e: unknown) {
    return { success: false, error: String(e) };
  }
}
