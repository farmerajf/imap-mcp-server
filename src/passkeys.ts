import { createHash, randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";

/** Relative to the working directory, like tokens.json */
export const PASSKEYS_FILE = "./passkeys.json";
/**
 * Stands in for the password that tokens are tied to. Switching between
 * password and passkey sign-in therefore signs out every client.
 */
export const PASSKEY_TOKEN_BINDING = "passkey sign-in";
export const MAX_PASSKEYS = 10;
export const ENROLLMENT_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_ENROLLMENTS = 5;
const LOCK_WAIT_MS = 2000;
const LOCK_RETRY_MS = 10;
// Changes take a few milliseconds, so an older lock was left by a crash
const LOCK_STALE_MS = 10 * 1000;

export interface StoredPasskey {
  /** Credential ID, base64url */
  id: string;
  /** COSE public key, base64url */
  publicKey: string;
  counter: number;
  transports: string[];
  name: string;
  createdAt: number;
  lastUsedAt?: number;
}

interface Enrollment {
  /** SHA-256 of the one-time token, hex. The token itself is never stored. */
  hash: string;
  name: string;
  expires: number;
}

interface PasskeyFile {
  version: 1;
  /** The WebAuthn user handle for the one person this server serves, base64url */
  userId: string;
  passkeys: StoredPasskey[];
  enrollments: Enrollment[];
}

export function hashEnrollmentToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

const isString = (v: unknown): v is string => typeof v === "string";

function validFile(data: unknown): data is PasskeyFile {
  if (!data || typeof data !== "object") return false;
  const file = data as Partial<PasskeyFile>;
  return (
    file.version === 1 &&
    isString(file.userId) &&
    Array.isArray(file.passkeys) &&
    file.passkeys.every(
      (p) =>
        p &&
        isString(p.id) &&
        isString(p.publicKey) &&
        Number.isSafeInteger(p.counter) &&
        Array.isArray(p.transports) &&
        isString(p.name),
    ) &&
    Array.isArray(file.enrollments) &&
    file.enrollments.every((e) => e && isString(e.hash) && Number.isFinite(e.expires))
  );
}

/**
 * Passkeys that may sign in, and one-time links that may add one. Kept in a
 * small file that both the server and the `passkeys` command write, so it is
 * read again on every use: removing a passkey takes effect at once, without a
 * restart. (Caching by modification time could miss a change made in the same
 * millisecond, and a missed removal would leave a passkey working.)
 *
 * Every change holds a lock file while it reads, edits and writes. Without it,
 * a sign-in finishing during a removal could write the removed passkey back.
 *
 * A file that exists but can't be read is an error, never an empty list, so
 * a damaged file can't be silently replaced.
 */
export class PasskeyStore {
  private data: PasskeyFile;
  private saved = false;

  constructor(
    private readonly file: string,
    private readonly now: () => number = Date.now,
  ) {
    this.data = this.empty();
    this.reload();
  }

  get userId(): string {
    this.reload();
    return this.data.userId;
  }

  list(): StoredPasskey[] {
    this.reload();
    return this.data.passkeys.map((p) => ({ ...p, transports: [...p.transports] }));
  }

  get(id: string): StoredPasskey | undefined {
    this.reload();
    const found = this.data.passkeys.find((p) => p.id === id);
    return found && { ...found, transports: [...found.transports] };
  }

  has(id: string): boolean {
    this.reload();
    return this.data.passkeys.some((p) => p.id === id);
  }

  get count(): number {
    this.reload();
    return this.data.passkeys.length;
  }

  /** Make a one-time token that lets one new passkey be added. */
  createEnrollment(name: string): { token: string; expires: number } {
    return this.locked(() => this.createEnrollmentLocked(name));
  }

  private createEnrollmentLocked(name: string): { token: string; expires: number } {
    this.reload();
    this.pruneEnrollments();
    if (this.data.enrollments.length >= MAX_PENDING_ENROLLMENTS) {
      // Only the newest links stay usable
      this.data.enrollments.splice(0, this.data.enrollments.length - MAX_PENDING_ENROLLMENTS + 1);
    }
    const token = randomBytes(32).toString("base64url");
    const expires = this.now() + ENROLLMENT_TTL_MS;
    this.data.enrollments.push({ hash: hashEnrollmentToken(token), name, expires });
    this.save();
    return { token, expires };
  }

  /** The enrollment a token belongs to, if it is still unused and unexpired. */
  findEnrollment(token: string): { hash: string; name: string } | undefined {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
    this.reload();
    const hash = hashEnrollmentToken(token);
    const found = this.data.enrollments.find((e) => e.hash === hash && this.now() < e.expires);
    return found && { hash: found.hash, name: found.name };
  }

  /**
   * Use up an enrollment and add its passkey, as one change. Returns why it
   * failed, if it did.
   */
  addPasskey(
    enrollmentHash: string,
    passkey: Omit<StoredPasskey, "createdAt" | "name">,
  ): "added" | "enrollment-used" | "full" | "duplicate" {
    return this.locked(() => this.addPasskeyLocked(enrollmentHash, passkey));
  }

  private addPasskeyLocked(
    enrollmentHash: string,
    passkey: Omit<StoredPasskey, "createdAt" | "name">,
  ): "added" | "enrollment-used" | "full" | "duplicate" {
    this.reload();
    const index = this.data.enrollments.findIndex(
      (e) => e.hash === enrollmentHash && this.now() < e.expires,
    );
    if (index === -1) return "enrollment-used";
    const [enrollment] = this.data.enrollments.splice(index, 1);
    let result: "added" | "full" | "duplicate" = "added";
    if (this.data.passkeys.length >= MAX_PASSKEYS) result = "full";
    else if (this.data.passkeys.some((p) => p.id === passkey.id)) result = "duplicate";
    else {
      this.data.passkeys.push({
        ...passkey,
        transports: [...passkey.transports],
        name: enrollment.name,
        createdAt: this.now(),
      });
    }
    // The link is used up whatever happened, so it can't be tried again
    this.save();
    return result;
  }

  /** Record a sign-in. Fails if the counter moved since it was read, which means a race or a replay. */
  recordUse(id: string, expectedCounter: number, newCounter: number): boolean {
    return this.locked(() => {
      this.reload();
      const passkey = this.data.passkeys.find((p) => p.id === id);
      if (!passkey || passkey.counter !== expectedCounter) return false;
      passkey.counter = newCounter;
      passkey.lastUsedAt = this.now();
      this.save();
      return true;
    });
  }

  remove(id: string): boolean {
    return this.locked(() => {
      this.reload();
      const before = this.data.passkeys.length;
      this.data.passkeys = this.data.passkeys.filter((p) => p.id !== id);
      if (this.data.passkeys.length === before) return false;
      this.save();
      return true;
    });
  }

  /** Run a change while no other process can make one. Refuses if it can't get the lock. */
  private locked<T>(change: () => T): T {
    const lock = `${this.file}.lock`;
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        closeSync(openSync(lock, "wx", 0o600));
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      const madeAt = statSync(lock, { throwIfNoEntry: false })?.mtimeMs;
      if (madeAt !== undefined && Date.now() - madeAt > LOCK_STALE_MS) {
        rmSync(lock, { force: true });
        continue;
      }
      if (Date.now() >= deadline) throw new Error(`[passkeys] ${this.file} is busy. Try again.`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_RETRY_MS);
    }
    try {
      return change();
    } finally {
      rmSync(lock, { force: true });
    }
  }

  private empty(): PasskeyFile {
    return { version: 1, userId: randomBytes(32).toString("base64url"), passkeys: [], enrollments: [] };
  }

  private pruneEnrollments(): void {
    this.data.enrollments = this.data.enrollments.filter((e) => this.now() < e.expires);
  }

  private reload(): void {
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      // Nothing saved yet, or the file was deleted: no passkeys. Keep the
      // user handle made at start until something is saved.
      if (this.saved) this.data = this.empty();
      this.saved = false;
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`[passkeys] ${this.file} is unreadable. Fix or remove it; passkey sign-in is refused until then.`);
    }
    if (!validFile(parsed)) {
      throw new Error(`[passkeys] ${this.file} is not a valid passkey file; passkey sign-in is refused until it is fixed.`);
    }
    this.data = parsed;
    this.saved = true;
  }

  private save(): void {
    // Write then rename, so a crash can't leave a half-written file, and so
    // the 0600 mode applies even if an older file was readable by others.
    const temp = `${this.file}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(temp, JSON.stringify(this.data, null, 2), { mode: 0o600, flag: "wx" });
    renameSync(temp, this.file);
    this.saved = true;
  }
}
