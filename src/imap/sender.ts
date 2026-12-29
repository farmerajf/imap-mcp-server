import type { ParsedMail } from "mailparser";
import type { Config, ImapAccountConfig } from "../config.js";
import { addressList, allRecipients, isValidAddress, uniqueAddresses } from "./addresses.js";
import { withClient, withMailbox } from "./client.js";
import { parseMessage } from "./parse.js";

// IMAP can't list an account's aliases, so whether an address belongs to the
// account is worked out from its mail. This guards against mistakes and forged
// recipients; the SMTP server has the final say when the draft is sent.

// Where mail servers record the address they delivered to, most specific first
const DELIVERY_HEADERS = ["original-recipient", "x-original-to", "delivered-to"];

// Sign in with Apple addresses only forward: Apple expects replies to come from the main address
const RECEIVE_ONLY = /@privaterelay\.appleid\.com$/;

const MAX_LOOKUPS = 20;

const lower = (list: string[]) => uniqueAddresses(list).map((address) => address.toLowerCase());
const mainAddress = (account: ImapAccountConfig) => account.user.toLowerCase();
const sentMailbox = (account: ImapAccountConfig) => account.sentMailbox ?? "Sent Messages";

/** The address the mail server says it delivered to. Undefined if it doesn't say, or is ambiguous. */
function deliveredTo(mail: ParsedMail): string | undefined {
  for (const name of DELIVERY_HEADERS) {
    const values = mail.headerLines
      .filter(({ key }) => key === name)
      .map(({ line }) => line.slice(line.indexOf(":") + 1).replace(/^\s*rfc822;/i, "").trim());
    if (values.length === 0) continue;
    // A second value may have been forged by the sender
    const found = lower(values);
    return found.length === 1 && isValidAddress(found[0]) ? found[0] : undefined;
  }
  return undefined;
}

/** The only address a message is visibly addressed to, unless that is a mailing list or the sender. */
function onlyRecipient(mail: ParsedMail): string | undefined {
  const recipients = lower(allRecipients(mail));
  if (recipients.length !== 1 || !isValidAddress(recipients[0])) return undefined;
  if (mail.headerLines.some(({ key }) => key === "list-post")) return undefined;
  const senders = lower([...addressList(mail.from), ...addressList(mail.replyTo)]);
  return senders.includes(recipients[0]) ? undefined : recipients[0];
}

/** Whether the sent mailbox holds mail from this address. */
async function hasSentFrom(account: ImapAccountConfig, address: string): Promise<boolean> {
  try {
    return await withMailbox(account, sentMailbox(account), async (client) => {
      const uids = (await client.search({ from: address }, { uid: true })) || [];
      if (uids.length === 0) return false;
      let found = false;
      // The search matches substrings, so compare the whole address
      for await (const msg of client.fetch(uids.slice(-MAX_LOOKUPS), { uid: true, envelope: true }, { uid: true })) {
        if (msg.envelope?.from?.some((entry) => entry.address?.toLowerCase() === address)) found = true;
      }
      return found;
    });
  } catch {
    return false; // e.g. no such mailbox
  }
}

async function isOwn(account: ImapAccountConfig, address: string): Promise<boolean> {
  return address === mainAddress(account) || (isValidAddress(address) && (await hasSentFrom(account, address)));
}

/** Whether the account holds mail that was sent to this address. */
async function hasReceivedOn(account: ImapAccountConfig, address: string, config: Config): Promise<boolean> {
  const skipped = lower([
    ...(config.excludeSearchMailboxes ?? []),
    account.draftsMailbox ?? "Drafts",
    sentMailbox(account),
  ]);
  const mains = config.accounts.map(mainAddress);
  const mailboxes = await withClient(account, (client) => client.list());
  for (const mailbox of mailboxes) {
    if (mailbox.flags.has("\\Noselect") || skipped.includes(mailbox.path.toLowerCase())) continue;
    const found: Buffer[] = [];
    try {
      await withMailbox(account, mailbox.path, async (client) => {
        const uids = (await client.search({ to: address }, { uid: true })) || [];
        if (uids.length === 0) return;
        for await (const msg of client.fetch(uids.slice(-MAX_LOOKUPS), { uid: true, headers: true }, { uid: true })) {
          if (msg.headers) found.push(msg.headers);
        }
      });
    } catch {
      continue; // skip inaccessible mailboxes
    }
    for (const headers of found) {
      const mail = await parseMessage(headers);
      if (deliveredTo(mail) === address) return true;
      // The user's own mail to someone else, from any account, can be filed here too
      const from = addressList(mail.from)[0]?.toLowerCase();
      if (onlyRecipient(mail) === address && from && !mains.includes(from) && !(await isOwn(account, from))) {
        return true;
      }
    }
  }
  return false;
}

/** Whether the account's own mail shows that the address belongs to it. */
export async function canSendFrom(account: ImapAccountConfig, address: string, config: Config): Promise<boolean> {
  const wanted = address.trim().toLowerCase();
  if (wanted === mainAddress(account)) return true;
  if (!isValidAddress(wanted)) return false;
  return (await hasSentFrom(account, wanted)) || (await hasReceivedOn(account, wanted, config));
}

/**
 * The address to answer a message from: the one it was received on or, when
 * following up on the user's own message, the one it was sent from.
 */
export async function replySender(
  account: ImapAccountConfig,
  mailbox: string,
  original: ParsedMail,
): Promise<{ from: string; own: string[] }> {
  const main = mainAddress(account);
  const recipients = lower(allRecipients(original));
  const own: string[] = [];
  for (const address of recipients.slice(0, MAX_LOOKUPS)) {
    if (await isOwn(account, address)) own.push(address);
  }

  const author = addressList(original.from)[0]?.toLowerCase();
  const delivered = deliveredTo(original);
  const only = onlyRecipient(original);

  let from = main;
  if (author && isValidAddress(author) && mailbox === sentMailbox(account)) from = author;
  else if (delivered && recipients.includes(delivered)) from = delivered;
  else if (own.length > 0) from = own[0];
  else if (author && (await isOwn(account, author))) from = author;
  // Some servers record the main address for mail sent to an alias
  else if (delivered && delivered !== main) from = delivered;
  else if (only) from = only;

  if (RECEIVE_ONLY.test(from)) from = main;
  return { from: from === main ? account.user : from, own: uniqueAddresses([account.user, from, ...own]) };
}
