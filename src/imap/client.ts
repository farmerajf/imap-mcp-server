import { ImapFlow } from "imapflow";
import type { ImapAccountConfig } from "../config.js";

const clients = new Map<string, ImapFlow>();
// In-flight connect() per account, so concurrent callers share one connection
// instead of each replacing the cached client and orphaning the others' sockets.
const connecting = new Map<string, Promise<void>>();

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "::1"];

function createClient(account: ImapAccountConfig): ImapFlow {
  const secure = account.secure ?? true;
  const client = new ImapFlow({
    host: account.host,
    port: account.port,
    secure,
    // By default ImapFlow carries on in plaintext if STARTTLS isn't offered,
    // so anyone on the network path could strip it and read the password.
    // Local bridges are exempt: that traffic never leaves this machine.
    ...(!secure && !LOOPBACK_HOSTS.includes(account.host) ? { doSTARTTLS: true } : {}),
    auth: { user: account.user, pass: account.password },
    logger: false,
  });

  // ImapFlow emits 'error' for connection-level failures (idle TLS socket
  // timeouts, resets, etc.) that happen outside of any in-flight command —
  // EventEmitter's default behavior for an 'error' event with no listener is
  // to throw, which crashes the entire process (confirmed live: a single
  // idle-socket ETIMEDOUT took down the whole server, killing every active
  // session). ImapFlow already marks itself unusable and closes the socket
  // before emitting, so getClient()'s `usable` check transparently reconnects
  // on the next call — this listener only needs to stop the crash.
  client.on("error", (err: Error) => {
    console.error(`[imap] connection error on account "${account.name}":`, err.message ?? err);
  });

  return client;
}

export function getClient(account: ImapAccountConfig): ImapFlow {
  const existing = clients.get(account.name);
  if (existing && (existing.usable || connecting.has(account.name))) return existing;

  // ImapFlow instances cannot be reconnected once closed — create a fresh one,
  // making sure the one it replaces has released its socket.
  if (existing) {
    try {
      existing.close();
    } catch {
      // already closed/dead
    }
  }
  const client = createClient(account);
  clients.set(account.name, client);
  return client;
}

/**
 * Forcibly drop an account's connection. Used after an operation times out
 * so a stuck/dead socket doesn't get reused (and re-hang) by the next call —
 * getClient() will transparently reconnect since the closed client fails `usable`.
 */
export function closeClient(account: ImapAccountConfig): void {
  const existing = clients.get(account.name);
  if (!existing) return;
  try {
    existing.close();
  } catch {
    // already closed/dead — nothing to do
  }
}

export async function withClient<T>(
  account: ImapAccountConfig,
  fn: (client: ImapFlow) => Promise<T>,
): Promise<T> {
  const client = getClient(account);
  if (!client.usable) {
    let pending = connecting.get(account.name);
    if (!pending) {
      pending = client.connect().finally(() => connecting.delete(account.name));
      connecting.set(account.name, pending);
    }
    await pending;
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
    if (typeof parsed.a !== "string" || typeof parsed.m !== "string") return null;
    if (!parsed.a || !parsed.m || !Number.isSafeInteger(parsed.u) || parsed.u < 1) return null;
    return { account: parsed.a, mailbox: parsed.m, uid: parsed.u };
  } catch {
    return null;
  }
}
