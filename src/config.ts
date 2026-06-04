import { readFileSync, existsSync } from "fs";
import { resolve } from "path";

export type TransportMode = "stdio" | "http";

export interface ImapAccountConfig {
  name: string;
  host: string;
  port: number;
  secure?: boolean;
  user: string;
  password: string;
  draftsMailbox?: string;
  sentMailbox?: string;
  trashMailbox?: string;
}

export interface Config {
  transport: TransportMode;
  port: number;
  apiKey: string;
  basePath?: string;
  maxResults: number;
  accounts: ImapAccountConfig[];
  allowedOrigins?: string[];
  /**
   * Mailboxes to skip when running cross-mailbox searches (no mailbox filter).
   * FROM/DATE/FLAG criteria are server-indexed and fast regardless; TEXT/BODY
   * criteria trigger a full per-message scan on iCloud which makes large or
   * rarely-used mailboxes (Junk, Trash, etc.) disproportionately slow.
   * Defaults to ["Junk", "Deleted Messages", "Trash", "Spam", "Archive"].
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
    if (typeof config.apiKey !== "string" || config.apiKey.length === 0) {
      throw new Error("Config must have a non-empty apiKey for HTTP mode");
    }

    if (config.basePath) {
      let bp = config.basePath;
      if (!bp.startsWith("/")) bp = "/" + bp;
      if (bp.endsWith("/")) bp = bp.slice(0, -1);
      config.basePath = bp;
    }
  }

  return {
    transport,
    port: config.port || 0,
    apiKey: config.apiKey || "",
    basePath: config.basePath,
    maxResults: config.maxResults || 50,
    accounts: config.accounts || [],
    allowedOrigins: config.allowedOrigins,
    excludeSearchMailboxes: config.excludeSearchMailboxes ?? [
      "Junk",
      "Deleted Messages",
      "Trash",
      "Spam",
      "Archive",
    ],
  };
}
