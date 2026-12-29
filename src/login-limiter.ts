import { isIPv6 } from "node:net";

export interface Limit {
  max: number;
  windowMs: number;
}

// Enough for any real use. Past this, the oldest entries are forgotten, so a
// flood from many addresses can't use up memory.
const MAX_CLIENTS = 10_000;

interface Counter {
  count: number;
  resetAt: number;
}

/** An IPv6 user typically controls a whole /64, so count that as one client. */
function clientKey(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  if (!isIPv6(ip)) return ip;
  const [head, tail] = ip.split("%")[0].split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  return [...left, ...Array<string>(zeros).fill("0"), ...right].slice(0, 4).join(":");
}

/**
 * Counts attempts per client address. There is no limit across addresses: it
 * would let a stranger lock the owner out. Clients that already hold a token
 * are unaffected.
 */
export class LoginLimiter {
  // Every entry lasts equally long and a Map keeps insertion order, so the
  // first entry always expires first.
  private readonly clients = new Map<string, Counter>();

  constructor(
    private readonly now: () => number,
    private readonly limit: Limit,
  ) {}

  isBlocked(ip: string): boolean {
    this.expire();
    return (this.clients.get(clientKey(ip))?.count ?? 0) >= this.limit.max;
  }

  recordFailure(ip: string): void {
    this.expire();
    const key = clientKey(ip);
    const counter = this.clients.get(key);
    if (counter) {
      counter.count++;
      return;
    }
    if (this.clients.size >= MAX_CLIENTS) this.clients.delete(this.clients.keys().next().value!);
    this.clients.set(key, { count: 1, resetAt: this.now() + this.limit.windowMs });
  }

  recordSuccess(ip: string): void {
    this.clients.delete(clientKey(ip));
  }

  private expire(): void {
    const now = this.now();
    for (const [key, counter] of this.clients) {
      if (now < counter.resetAt) return;
      this.clients.delete(key);
    }
  }
}
