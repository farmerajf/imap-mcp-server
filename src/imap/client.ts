import { ImapFlow } from "imapflow";
import type { ImapAccountConfig } from "../config.js";

const clients = new Map<string, ImapFlow>();

export function getClient(account: ImapAccountConfig): ImapFlow {
  const existing = clients.get(account.name);
  if (existing) return existing;

  const client = new ImapFlow({
    host: account.host,
    port: account.port,
    secure: account.secure ?? true,
    auth: { user: account.user, pass: account.password },
    logger: false,
  });

  clients.set(account.name, client);
  return client;
}

export async function withClient<T>(
  account: ImapAccountConfig,
  fn: (client: ImapFlow) => Promise<T>,
): Promise<T> {
  const client = getClient(account);
  if (!client.usable) {
    await client.connect();
  }
  return fn(client);
}

export async function withMailbox<T>(
  account: ImapAccountConfig,
  mailbox: string,
  fn: (client: ImapFlow) => Promise<T>,
): Promise<T> {
  return withClient(account, async (client) => {
    const lock = await client.getMailboxLock(mailbox);
    try {
      return await fn(client);
    } finally {
      lock.release();
    }
  });
}

/**
 * Encode account + mailbox + IMAP UID into an opaque message ID string.
 * All list/search results use this as their `id` field so callers can pass
 * a single identifier back to move/mark/delete/reply/forward/get.
 */
export function encodeMessageRef(
  account: string,
  mailbox: string,
  uid: number,
): string {
  return Buffer.from(JSON.stringify({ a: account, m: mailbox, u: uid })).toString(
    "base64url",
  );
}

export function decodeMessageRef(
  id: string,
): { account: string; mailbox: string; uid: number } | null {
  try {
    const parsed = JSON.parse(Buffer.from(id, "base64url").toString());
    if (!parsed.a || !parsed.m || typeof parsed.u !== "number") return null;
    return { account: parsed.a, mailbox: parsed.m, uid: parsed.u };
  } catch {
    return null;
  }
}
