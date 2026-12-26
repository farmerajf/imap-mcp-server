import type { Config } from "../config.js";
import { findAccount } from "../config.js";
import type { JXAResult } from "../types.js";
import { DeliveryUnknownError, sendRaw, type SmtpResult } from "../smtp.js";
import { addressList, allRecipients, isValidAddress, uniqueAddresses } from "./addresses.js";
import { decodeMessageRef, withClient, withMailbox } from "./client.js";
import { parseMessage } from "./parse.js";

export interface SendResult {
  success: boolean;
  message: string;
  subject: string;
  accepted: string[];
  rejected: string[];
  warnings?: string[];
}

// Limits the damage if a client is tricked into sending mail
const MAX_RECIPIENTS = 50;

// Drafts being sent now, or already accepted by the SMTP server. Guards against
// a duplicate email when a client retries, or when removing the draft failed.
const claimed = new Set<string>();

const HOUR_MS = 60 * 60 * 1000;
let recentSends: number[] = [];

/** Count a delivery attempt against the rolling hourly limit. False if it is used up. */
function takeSendSlot(limit: number): boolean {
  const now = Date.now();
  recentSends = recentSends.filter((time) => now - time < HOUR_MS);
  if (recentSends.length >= limit) return false;
  recentSends.push(now);
  return true;
}

// Bcc must never reach recipients. The X- headers are Mail.app's draft
// bookkeeping, and Date is replaced with the actual time of sending.
const DROPPED_HEADERS =
  /^(bcc|date|x-uniform-type-identifier|x-universally-unique-identifier|x-apple-[^:\s]*)\s*:/i;

/** Turn a stored draft into the message to transmit. The body is left untouched. */
export function prepareForSending(source: Buffer, date: Date): Buffer {
  // latin1 maps bytes 1:1, so 8-bit content survives the round trip
  const text = source.toString("latin1");
  const separator = /\r?\n\r?\n/.exec(text);
  const head = separator ? text.slice(0, separator.index) : text.replace(/(\r?\n)+$/, "");
  const body = separator ? text.slice(separator.index + separator[0].length) : "";

  const kept: string[] = [];
  let dropping = false;
  for (const line of head.split(/\r?\n/)) {
    // Folded continuation lines belong to the header above them
    if (!/^[ \t]/.test(line)) dropping = DROPPED_HEADERS.test(line);
    if (!dropping) kept.push(line);
  }
  const dateHeader = `Date: ${date.toUTCString().replace("GMT", "+0000")}`;
  const normalizedBody = body.replace(/\r?\n/g, "\r\n");
  return Buffer.from([dateHeader, ...kept, "", normalizedBody].join("\r\n"), "latin1");
}

function sameAddresses(a: string[], b: string[]): boolean {
  const normalize = (list: string[]) =>
    uniqueAddresses(list).map((x) => x.toLowerCase()).sort().join("\n");
  return normalize(a) === normalize(b);
}

export async function sendDraft(
  params: { draftId: string; recipients: string[] },
  config: Config,
): Promise<JXAResult<SendResult>> {
  let claim: string | undefined;
  let sent = false;

  try {
    const ref = decodeMessageRef(params.draftId);
    if (!ref) return { success: false, error: `Invalid draft ID: ${params.draftId}` };

    const account = findAccount(config, ref.account);
    const drafts = account.draftsMailbox ?? "Drafts";
    if (ref.mailbox !== drafts) {
      return { success: false, error: `Not a draft: only messages in "${drafts}" can be sent` };
    }
    if (!account.smtp) {
      return {
        success: false,
        error: `Sending is not enabled for account "${account.name}". Add an "smtp" block to it in config.json.`,
      };
    }

    const key = JSON.stringify([ref.account, ref.mailbox, ref.uid]);
    if (claimed.has(key)) {
      return { success: false, error: "This draft has already been sent, or is being sent now" };
    }
    claimed.add(key);
    claim = key;

    const source = await withMailbox(account, drafts, async (client) => {
      const msg = await client.fetchOne(
        String(ref.uid),
        { uid: true, source: true },
        { uid: true },
      );
      return msg ? msg.source : undefined;
    });
    if (!source) {
      return { success: false, error: "Draft not found. It may have been edited, sent or deleted" };
    }

    const draft = await parseMessage(source);
    const from = addressList(draft.from)[0];
    if (!from || !isValidAddress(from)) return { success: false, error: "Draft has no valid From address" };

    const recipients = allRecipients(draft);
    if (recipients.length === 0) return { success: false, error: "Draft has no recipients" };
    if (recipients.length > MAX_RECIPIENTS) {
      return {
        success: false,
        error: `Not sent: ${recipients.length} recipients is over the limit of ${MAX_RECIPIENTS}`,
      };
    }
    const invalid = recipients.filter((address) => !isValidAddress(address));
    if (invalid.length > 0) {
      return { success: false, error: `Not sent: invalid address ${invalid.join(", ")}` };
    }
    if (!sameAddresses(recipients, params.recipients)) {
      return {
        success: false,
        error: `Not sent: recipients do not match the draft, which is addressed to ${recipients.join(", ")}`,
      };
    }

    const raw = prepareForSending(source, new Date());

    // Failed attempts count too, so the limit holds even when delivery is unknown
    const limit = config.maxSendsPerHour ?? 20;
    if (!takeSendSlot(limit)) {
      return {
        success: false,
        error: `Not sent: the limit of ${limit} emails an hour has been reached. The draft was kept. The user can raise maxSendsPerHour in config.json`,
      };
    }

    let delivery: SmtpResult;
    try {
      delivery = await sendRaw(account, { from, to: recipients }, raw);
    } catch (e: unknown) {
      if (e instanceof DeliveryUnknownError) {
        return {
          success: false,
          error: `Connection lost while sending (${e.message}). The email may or may not have been delivered, so check with the user before trying again`,
        };
      }
      return { success: false, error: `Not sent: ${e instanceof Error ? e.message : String(e)}` };
    }
    sent = true;

    // The email has gone out. Nothing below may turn this into an error, or the
    // caller would reasonably retry and send it twice.
    const warnings: string[] = [];
    if (delivery.rejected.length > 0) {
      warnings.push(`The server refused these recipients: ${delivery.rejected.join(", ")}`);
    }

    let hasCopy = true;
    if (account.smtp.saveToSent ?? true) {
      const sentMailbox = account.sentMailbox ?? "Sent Messages";
      try {
        await withClient(account, (client) =>
          client.append(sentMailbox, raw, ["\\Seen"], new Date()),
        );
      } catch (e: unknown) {
        hasCopy = false;
        warnings.push(`Could not save a copy to "${sentMailbox}", so the draft was kept: ${String(e)}`);
      }
    }
    if (hasCopy) {
      try {
        await withMailbox(account, drafts, (client) =>
          client.messageDelete(String(ref.uid), { uid: true }),
        );
      } catch (e: unknown) {
        warnings.push(`Could not remove the draft: ${String(e)}`);
      }
    }

    return {
      success: true,
      data: {
        success: true,
        message: "Email sent",
        subject: draft.subject ?? "",
        accepted: delivery.accepted,
        rejected: delivery.rejected,
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    };
  } catch (e: unknown) {
    return { success: false, error: String(e) };
  } finally {
    if (claim && !sent) claimed.delete(claim);
  }
}
