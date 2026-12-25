import { isIPv6 } from "node:net";

const PER_CLIENT = { max: 5, windowMs: 15 * 60 * 1000 };
// Backstop for guessing spread over many addresses.
const GLOBAL = { max: 50, windowMs: 60 * 60 * 1000 };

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

/** Limits wrong password attempts. Clients that already hold a token are unaffected. */
export class LoginLimiter {
  private readonly clients = new Map<string, Counter>();
  private global: Counter = { count: 0, resetAt: 0 };

  constructor(private readonly now: () => number = Date.now) {}

  isBlocked(ip: string): boolean {
    this.expire();
    return (
      this.global.count >= GLOBAL.max ||
      (this.clients.get(clientKey(ip))?.count ?? 0) >= PER_CLIENT.max
    );
  }

  recordFailure(ip: string): void {
    this.expire();
    if (this.global.count === 0) this.global.resetAt = this.now() + GLOBAL.windowMs;
    this.global.count++;

    const key = clientKey(ip);
    const counter = this.clients.get(key);
    if (counter) counter.count++;
    else this.clients.set(key, { count: 1, resetAt: this.now() + PER_CLIENT.windowMs });
  }

  recordSuccess(ip: string): void {
    this.clients.delete(clientKey(ip));
  }

  private expire(): void {
    const now = this.now();
    if (now >= this.global.resetAt) this.global = { count: 0, resetAt: 0 };
    for (const [key, counter] of this.clients) {
      if (now >= counter.resetAt) this.clients.delete(key);
    }
  }
}
