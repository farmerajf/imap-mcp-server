import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const ACCESS_TTL_MS = 60 * 60 * 1000;
const REFRESH_TTL_MS = 180 * 24 * 60 * 60 * 1000;
// A client whose refresh response got lost will retry with the old token, so
// a just-rotated refresh token stays usable briefly. After that, seeing it
// again means it was copied, and the whole grant is revoked.
const ROTATION_GRACE_MS = 60 * 1000;

interface TokenRecord {
  hash: string;
  type: "access" | "refresh";
  grantId: string;
  clientId: string;
  expires: number;
  rotatedAt?: number;
  /** The passkey that approved this grant, when passkeys are in use */
  credentialId?: string;
}

interface TokenFile {
  version: 2;
  passwordSalt: string;
  passwordHash: string;
  tokens: TokenRecord[];
}

export interface TokenStoreOptions {
  /**
   * With passkeys, every grant records the passkey that approved it and stops
   * working as soon as that passkey is removed. Grants without one are refused.
   */
  isCredentialActive?: (credentialId: string) => boolean;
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

/**
 * OAuth tokens, persisted so restarts don't force a new sign-in. Only hashes
 * are written to disk, and every token is tied to the server password:
 * changing the password in config.json signs out every client.
 */
export class TokenStore {
  private readonly tokens = new Map<string, TokenRecord>();
  private passwordSalt = "";
  private passwordHash = "";

  constructor(
    private readonly file: string,
    password: string,
    private readonly now: () => number = Date.now,
    private readonly options: TokenStoreOptions = {},
  ) {
    if (this.load(password)) return;
    // No file, an old-format file holding plaintext tokens, or a changed
    // password: start empty and overwrite whatever was there.
    const salt = randomBytes(16);
    this.passwordSalt = salt.toString("hex");
    this.passwordHash = scryptSync(password, salt, 32).toString("hex");
    this.save();
  }

  issue(clientId: string, grantId: string = randomUUID(), credentialId?: string): IssuedTokens {
    if (this.options.isCredentialActive && (credentialId === undefined || !this.options.isCredentialActive(credentialId))) {
      throw new Error("Tokens can only be issued for an active passkey");
    }
    this.prune();
    const accessToken = this.add("access", clientId, grantId, ACCESS_TTL_MS, credentialId);
    const refreshToken = this.add("refresh", clientId, grantId, REFRESH_TTL_MS, credentialId);
    this.save();
    return { accessToken, refreshToken, expiresInSeconds: ACCESS_TTL_MS / 1000 };
  }

  isValidAccessToken(token: string): boolean {
    const record = this.tokens.get(hashToken(token));
    return record?.type === "access" && this.now() < record.expires && this.credentialActive(record);
  }

  /** Exchange a refresh token for a new pair, or return null if it isn't valid. */
  refresh(token: string, clientId?: string): IssuedTokens | null {
    const record = this.tokens.get(hashToken(token));
    if (record?.type !== "refresh" || this.now() >= record.expires) return null;
    if (clientId !== undefined && clientId !== record.clientId) return null;
    if (!this.credentialActive(record)) {
      this.revokeGrant(record.grantId);
      return null;
    }

    if (record.rotatedAt === undefined) {
      record.rotatedAt = this.now();
    } else if (this.now() - record.rotatedAt > ROTATION_GRACE_MS) {
      console.warn("[oauth] Rotated refresh token was reused, revoking its grant");
      this.revokeGrant(record.grantId);
      return null;
    }
    return this.issue(record.clientId, record.grantId, record.credentialId);
  }

  private credentialActive(record: TokenRecord): boolean {
    const check = this.options.isCredentialActive;
    if (!check) return true;
    return record.credentialId !== undefined && check(record.credentialId);
  }

  private revokeGrant(grantId: string): void {
    for (const [hash, record] of this.tokens) {
      if (record.grantId === grantId) this.tokens.delete(hash);
    }
    this.save();
  }

  private add(
    type: TokenRecord["type"],
    clientId: string,
    grantId: string,
    ttl: number,
    credentialId?: string,
  ): string {
    const token = randomBytes(32).toString("hex");
    const hash = hashToken(token);
    this.tokens.set(hash, {
      hash,
      type,
      grantId,
      clientId,
      expires: this.now() + ttl,
      ...(credentialId !== undefined ? { credentialId } : {}),
    });
    return token;
  }

  private prune(): void {
    for (const [hash, record] of this.tokens) {
      if (this.now() >= record.expires || !this.credentialActive(record)) this.tokens.delete(hash);
    }
  }

  private load(password: string): boolean {
    if (!existsSync(this.file)) return false;
    let data: Partial<TokenFile>;
    try {
      data = JSON.parse(readFileSync(this.file, "utf8")) as Partial<TokenFile>;
    } catch {
      console.warn("[oauth] Token file is unreadable, clients will need to sign in again");
      return false;
    }
    if (data?.version !== 2 || !data.passwordSalt || !data.passwordHash || !data.tokens) {
      console.warn("[oauth] Discarding old-format tokens, clients will need to sign in again");
      return false;
    }
    const expected = Buffer.from(data.passwordHash, "hex");
    const actual = scryptSync(password, Buffer.from(data.passwordSalt, "hex"), 32);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      console.warn("[oauth] Password changed, clients will need to sign in again");
      return false;
    }
    this.passwordSalt = data.passwordSalt;
    this.passwordHash = data.passwordHash;
    for (const record of data.tokens) this.tokens.set(record.hash, record);
    return true;
  }

  private save(): void {
    const data: TokenFile = {
      version: 2,
      passwordSalt: this.passwordSalt,
      passwordHash: this.passwordHash,
      tokens: [...this.tokens.values()],
    };
    // Write then rename, so a crash can't leave a half-written file, and so
    // the 0600 mode applies even if an older file was world-readable.
    const temp = `${this.file}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: "wx" });
    renameSync(temp, this.file);
  }
}
