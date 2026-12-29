import { readFileSync, existsSync } from "fs";
import { homedir } from "os";
import { join, resolve } from "path";
import { isValidAddress, uniqueAddresses } from "./imap/addresses.js";

export type TransportMode = "stdio" | "http";

/** How people prove who they are on the HTTP sign-in page. */
export type SignInMethod = "passkey" | "password";

export interface SmtpConfig {
  host: string;
  port: number;
  /** TLS from the first byte. Defaults to true on port 465; otherwise STARTTLS is required. */
  secure?: boolean;
  /** Default to the account's IMAP credentials. */
  user?: string;
  password?: string;
  /** Save a copy to sentMailbox (default true). Turn off if the provider already does, e.g. Gmail. */
  saveToSent?: boolean;
}

export interface ImapAccountConfig {
  name: string;
  host: string;
  port: number;
  secure?: boolean;
  user: string;
  password: string;
  /**
   * Other addresses that deliver to this account and that it may send from.
   * IMAP has no way to look these up, so they have to be listed.
   */
  aliases?: string[];
  draftsMailbox?: string;
  sentMailbox?: string;
  trashMailbox?: string;
  /** Sending is disabled for the account unless this is set. */
  smtp?: SmtpConfig;
}

export interface Config {
  transport: TransportMode;
  port: number;
  /**
   * Address the HTTP server listens on. Defaults to 127.0.0.1, which is what a
   * tunnel or reverse proxy on the same machine needs. The server itself only
   * speaks plain HTTP, so don't expose it directly to a network you don't trust.
   */
  host: string;
  /**
   * "passkey" turns password sign-in off: only a passkey added with
   * `npm run passkeys -- add` can give a client access. Defaults to "password".
   */
  signIn?: SignInMethod;
  /** Sign-in password. Only used, and only required, when signIn is "password". */
  password: string;
  /** Public origin, e.g. "https://imap-mcp.example.com". Otherwise taken from each request. */
  publicUrl?: string;
  /** Extra OAuth callback URLs to accept, matched exactly. Claude, ChatGPT and localhost are built in. */
  allowedRedirectUris?: string[];
  /** The only directory attachments can be saved to. Defaults to ~/Downloads. */
  attachmentsDirectory: string;
  maxResults: number;
  accounts: ImapAccountConfig[];
  /** Emails send_draft may send in any rolling hour, across all accounts. Defaults to 20. */
  maxSendsPerHour?: number;
  /**
   * Mailboxes to skip when running cross-mailbox searches (no mailbox filter).
   * FROM/DATE/FLAG criteria are server-indexed and fast regardless; TEXT/BODY
   * criteria trigger a full per-message scan on iCloud which makes large or
   * rarely-used mailboxes disproportionately slow.
   *
   * Does NOT default to excluding "Archive" — investigation on 2026-07-04
   * found that most real mail (property/rent history, support threads, order
   * confirmations) ends up there once handled, so treating it like Junk/Trash
   * made every mailbox-less search silently miss it. Confirmed via direct
   * IMAP SEARCH: 7 of 8 sampled messages lived only in Archive (plus a Sent
   * Messages reply) and were invisible to search/subject/from lookups with
   * the old default.
   * Defaults to ["Junk", "Deleted Messages", "Trash", "Spam"].
   */
  excludeSearchMailboxes?: string[];
}

const DEFAULT_CONFIG_PATH = "./config.json";

export function loadConfig(configPath?: string): Config {
  const resolvedPath = resolve(configPath || DEFAULT_CONFIG_PATH);

  if (!existsSync(resolvedPath)) {
    return applyDefaults({});
  }

  const raw = readFileSync(resolvedPath, "utf-8");
  const config = JSON.parse(raw) as Partial<Config>;
  return applyDefaults(config);
}

/** Every address the account can send from, main address first. */
export function ownAddresses(account: ImapAccountConfig): string[] {
  return uniqueAddresses([account.user, ...(account.aliases ?? [])]);
}

export function findAccount(
  config: Config,
  name?: string,
): ImapAccountConfig {
  if (config.accounts.length === 0)
    throw new Error(
      "No accounts configured. Add an 'accounts' array to config.json.",
    );
  if (!name) return config.accounts[0];
  const found = config.accounts.find((a) => a.name === name);
  if (!found) throw new Error(`Account not found: ${name}`);
  return found;
}

function applyDefaults(config: Partial<Config>): Config {
  const transport: TransportMode = process.argv.includes("--stdio")
    ? "stdio"
    : "http";

  if (transport === "http") {
    if (typeof config.port !== "number" || config.port <= 0) {
      throw new Error("Config must have a valid port number for HTTP mode");
    }
    if (config.signIn !== undefined && config.signIn !== "passkey" && config.signIn !== "password") {
      throw new Error('Config signIn must be "passkey" or "password"');
    }
    if (config.publicUrl !== undefined && !URL.canParse(config.publicUrl)) {
      throw new Error("Config publicUrl must be a full URL, e.g. https://imap-mcp.example.com");
    }
    if (config.signIn === "passkey") {
      // Passkeys are bound to one site, so the server has to know its own
      // address rather than trust each request's Host header.
      if (config.publicUrl === undefined || !isPasskeyOrigin(config.publicUrl)) {
        throw new Error(
          "Passkey sign-in needs publicUrl set to the server's https address, e.g. https://imap-mcp.example.com",
        );
      }
    } else if (typeof config.password !== "string" || config.password.length === 0) {
      throw new Error("Config must have a non-empty password for HTTP mode");
    }
  }

  const maxSendsPerHour = config.maxSendsPerHour ?? 20;
  if (!Number.isInteger(maxSendsPerHour) || maxSendsPerHour < 0) {
    throw new Error("Config maxSendsPerHour must be a whole number, 0 or more");
  }

  for (const { name, aliases } of config.accounts ?? []) {
    if (aliases === undefined) continue;
    if (!Array.isArray(aliases) || !aliases.every((a) => typeof a === "string" && isValidAddress(a))) {
      throw new Error(`Config aliases for account "${name}" must be a list of email addresses`);
    }
  }

  return {
    transport,
    port: config.port || 0,
    host: config.host || "127.0.0.1",
    signIn: config.signIn ?? "password",
    password: config.password || "",
    publicUrl: config.publicUrl,
    allowedRedirectUris: config.allowedRedirectUris,
    attachmentsDirectory: config.attachmentsDirectory
      ? resolve(config.attachmentsDirectory.replace(/^~(?=\/|$)/, homedir()))
      : join(homedir(), "Downloads"),
    maxResults: config.maxResults || 50,
    accounts: config.accounts || [],
    maxSendsPerHour,
    excludeSearchMailboxes: config.excludeSearchMailboxes ?? [
      "Junk",
      "Deleted Messages",
      "Trash",
      "Spam",
    ],
  };
}

/**
 * Browsers only allow passkeys on https sites, and on localhost for testing.
 * The address must be a bare origin, since passkeys belong to the host name.
 */
export function isPasskeyOrigin(publicUrl: string): boolean {
  if (!URL.canParse(publicUrl)) return false;
  const url = new URL(publicUrl);
  const local = url.protocol === "http:" && url.hostname === "localhost";
  return (url.protocol === "https:" || local) && !url.username && !url.password;
}
