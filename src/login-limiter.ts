import { isIPv6 } from "node:net";

export interface Limit {
  max: number;
  windowMs: number;
}

export interface Limits {
  perClient: Limit;
  /** Backstop for guessing spread over many addresses. Leave out for none. */
  global?: Limit;
}

const PASSWORD_LIMITS: Limits = {
  perClient: { max: 5, windowMs: 15 * 60 * 1000 },
  global: { max: 50, windowMs: 60 * 60 * 1000 },
};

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
 * Counts attempts per client address, by default wrong passwords. Clients that
 * already hold a token are unaffected.
 */
export class LoginLimiter {
  private readonly clients = new Map<string, Counter>();
  private global: Counter = { count: 0, resetAt: 0 };

  constructor(
    private readonly now: () => number = Date.now,
    private readonly limits: Limits = PASSWORD_LIMITS,
  ) {}

  isBlocked(ip: string): boolean {
    this.expire();
    const { perClient, global } = this.limits;
    return (
      (global !== undefined && this.global.count >= global.max) ||
      (this.clients.get(clientKey(ip))?.count ?? 0) >= perClient.max
    );
  }

  recordFailure(ip: string): void {
    this.expire();
    const { perClient, global } = this.limits;
    if (global) {
      if (this.global.count === 0) this.global.resetAt = this.now() + global.windowMs;
      this.global.count++;
    }

    const key = clientKey(ip);
    const counter = this.clients.get(key);
    if (counter) counter.count++;
    else this.clients.set(key, { count: 1, resetAt: this.now() + perClient.windowMs });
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
