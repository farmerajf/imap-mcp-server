import { createTransport } from "nodemailer";
import type { ImapAccountConfig } from "./config.js";

export interface SmtpEnvelope {
  from: string;
  to: string[];
}

export interface SmtpResult {
  accepted: string[];
  rejected: string[];
}

/**
 * Thrown when the connection failed after the message had started transmitting,
 * so the server may or may not have accepted it. Callers must not present this
 * as "not sent": retrying blindly could deliver the email twice.
 */
export class DeliveryUnknownError extends Error {}

function addressOf(entry: string | { address: string }): string {
  return typeof entry === "string" ? entry : entry.address;
}

/** Deliver an already-built RFC 2822 message through the account's SMTP server. */
export async function sendRaw(
  account: ImapAccountConfig,
  envelope: SmtpEnvelope,
  raw: Buffer,
): Promise<SmtpResult> {
  const smtp = account.smtp;
  if (!smtp) {
    throw new Error(
      `Sending is not enabled for account "${account.name}". Add an "smtp" block to it in config.json.`,
    );
  }

  const secure = smtp.secure ?? smtp.port === 465;
  const transport = createTransport({
    host: smtp.host,
    port: smtp.port,
    secure,
    // Refuse to continue in plaintext if the server doesn't offer STARTTLS,
    // so credentials and mail are never sent unencrypted.
    requireTLS: !secure,
    auth: { user: smtp.user ?? account.user, pass: smtp.password ?? account.password },
    connectionTimeout: 30_000,
    greetingTimeout: 30_000,
    socketTimeout: 60_000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });

  try {
    // Connect and log in first. Any failure here is definitely "not sent",
    // which leaves only failures during sendMail() as potentially ambiguous.
    await transport.verify();

    try {
      const info = await transport.sendMail({ envelope: { from: envelope.from, to: envelope.to }, raw });
      return {
        accepted: (info.accepted ?? []).map(addressOf),
        rejected: (info.rejected ?? []).map(addressOf),
      };
    } catch (e: unknown) {
      // A response code means the server explicitly refused the message.
      if (typeof (e as { responseCode?: unknown }).responseCode === "number") throw e;
      throw new DeliveryUnknownError(e instanceof Error ? e.message : String(e));
    }
  } finally {
    transport.close();
  }
}
