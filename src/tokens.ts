import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const DAY_MS = 24 * 60 * 60 * 1000;
const ACCESS_TTL_MS = 60 * 60 * 1000;
/** A client that hasn't been used for this long has to sign in again. */
const REFRESH_TTL_MS = 30 * DAY_MS;
/** However busy a client is, its access ends this long after the passkey approved it. */
const GRANT_TTL_MS = 90 * DAY_MS;
// A client whose refresh response got lost will retry with the old token, so
// a just-rotated refresh token stays usable briefly. After that, seeing it
// again means it was copied, and the whole grant is revoked.
const ROTATION_GRACE_MS = 60 * 1000;

/** One sign-in, approved with a passkey. Every token refreshed from it shares its details. */
interface Grant {
  grantId: string;
  clientId: string;
  /** The passkey that approved it */
  credentialId: string;
  approvedAt: number;
}

interface TokenRecord extends Grant {
  hash: string;
  type: "access" | "refresh";
  expires: number;
  rotatedAt?: number;
}

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
}

// Tokens are 256-bit random values, so a plain fast hash is enough here.
function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function isRecord(value: unknown): value is Omit<TokenRecord, "approvedAt"> & { approvedAt?: number } {
  if (!value || typeof value !== "object") return false;
  const r = value as Partial<TokenRecord>;
  return (
    typeof r.hash === "string" &&
    (r.type === "access" || r.type === "refresh") &&
    typeof r.grantId === "string" &&
    typeof r.clientId === "string" &&
    // Missing on grants made with the old password sign-in, which must not work
    typeof r.credentialId === "string" &&
    Number.isFinite(r.expires)
  );
}

/**
 * OAuth tokens, persisted so restarts don't force a new sign-in. Only hashes
 * are written to disk. Every grant records the passkey that approved it and
 * stops working as soon as that passkey is removed.
 */
export class TokenStore {
  private readonly tokens = new Map<string, TokenRecord>();

  constructor(
    private readonly file: string,
    private readonly isCredentialActive: (credentialId: string) => boolean,
    private readonly now: () => number = Date.now,
  ) {
    this.load();
    // Also overwrites anything that was dropped, such as old plaintext tokens
    this.save();
  }

  /** Start a new grant for a client, approved with the given passkey. */
  issue(clientId: string, credentialId: string): IssuedTokens {
    if (!this.isCredentialActive(credentialId)) {
      throw new Error("Tokens can only be issued for an active passkey");
    }
    return this.issueFor({ grantId: randomUUID(), clientId, credentialId, approvedAt: this.now() });
  }

  /** The grant an access token belongs to, or undefined if the token isn't valid. */
  findGrant(accessToken: string): string | undefined {
    const record = this.tokens.get(hashToken(accessToken));
    if (record?.type !== "access" || this.now() >= record.expires) return undefined;
    return this.isCredentialActive(record.credentialId) ? record.grantId : undefined;
  }

  /** Exchange a refresh token for a new pair, or return null if it isn't valid. */
  refresh(token: string, clientId?: string): IssuedTokens | null {
    const record = this.tokens.get(hashToken(token));
    if (record?.type !== "refresh" || this.now() >= record.expires) return null;
    if (clientId !== undefined && clientId !== record.clientId) return null;
    if (!this.isCredentialActive(record.credentialId)) {
      this.revokeGrant(record.grantId);
      return null;
    }

    if (record.rotatedAt === undefined) {
      // A retry within the grace period leaves two unused refresh tokens. Using
      // one retires the other, so a copied token can't live on unnoticed.
      for (const other of this.tokens.values()) {
        if (other.type === "refresh" && other.grantId === record.grantId) other.rotatedAt ??= this.now();
      }
    } else if (this.now() - record.rotatedAt > ROTATION_GRACE_MS) {
      console.warn("[oauth] Rotated refresh token was reused, revoking its grant");
      this.revokeGrant(record.grantId);
      return null;
    }
    return this.issueFor(record);
  }

  /** End the grant that a token of either type belongs to. Unknown tokens are ignored. */
  revoke(token: string): void {
    const record = this.tokens.get(hashToken(token));
    if (record) this.revokeGrant(record.grantId);
  }

  private issueFor(grant: Grant): IssuedTokens {
    this.prune();
    const accessToken = this.add("access", grant, ACCESS_TTL_MS);
    const refreshToken = this.add("refresh", grant, REFRESH_TTL_MS);
    this.save();
    return { accessToken, refreshToken, expiresInSeconds: ACCESS_TTL_MS / 1000 };
  }

  private revokeGrant(grantId: string): void {
    for (const [hash, record] of this.tokens) {
      if (record.grantId === grantId) this.tokens.delete(hash);
    }
    this.save();
  }

  private add(type: TokenRecord["type"], grant: Grant, ttl: number): string {
    const { grantId, clientId, credentialId, approvedAt } = grant;
    const token = randomBytes(32).toString("hex");
    const hash = hashToken(token);
    const expires = Math.min(this.now() + ttl, approvedAt + GRANT_TTL_MS);
    this.tokens.set(hash, { hash, type, grantId, clientId, credentialId, approvedAt, expires });
    return token;
  }

  private prune(): void {
    for (const [hash, record] of this.tokens) {
      if (this.now() >= record.expires || !this.isCredentialActive(record.credentialId)) this.tokens.delete(hash);
    }
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    let records: unknown;
    try {
      records = (JSON.parse(readFileSync(this.file, "utf8")) as { tokens?: unknown } | null)?.tokens;
    } catch {
      console.warn("[oauth] Token file is unreadable, clients will need to sign in again");
      return;
    }
    if (!Array.isArray(records)) return;
    for (const record of records) {
      if (!isRecord(record)) continue;
      // Grants saved before there was an end date get the full time from now
      const approvedAt = record.approvedAt ?? this.now();
      const expires = Math.min(record.expires, this.now() + REFRESH_TTL_MS, approvedAt + GRANT_TTL_MS);
      this.tokens.set(record.hash, { ...record, approvedAt, expires });
    }
  }

  private save(): void {
    const data = { version: 3, tokens: [...this.tokens.values()] };
    // Write then rename, so a crash can't leave a half-written file, and so
    // the 0600 mode applies even if an older file was world-readable.
    const temp = `${this.file}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: "wx" });
    renameSync(temp, this.file);
  }
}
