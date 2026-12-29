#!/usr/bin/env node

import { statSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, type Config } from "./config.js";
import { createApp } from "./http.js";
import { createServer } from "./server.js";
import { PASSKEYS_FILE, PasskeyStore } from "./passkeys.js";
import { SessionStore } from "./sessions.js";
import { TokenStore } from "./tokens.js";

const TOKENS_FILE = "./tokens.json";

const config = loadConfig(process.env.CONFIG_PATH);

if (config.transport === "stdio") {
  startStdioServer(config);
} else {
  startHttpServer(config);
}

async function startStdioServer(config: Config): Promise<void> {
  // stdout carries the protocol in this mode, so log to stderr only
  console.error("[server] Starting in stdio mode");
  const server = createServer(config);
  await server.connect(new StdioServerTransport());
}

function warnIfReadableByOthers(path: string, holds: string): void {
  if (process.platform === "win32") return;
  let mode: number;
  try {
    mode = statSync(path).mode;
  } catch {
    return;
  }
  if ((mode & 0o077) !== 0) {
    console.warn(`[security] Other users on this computer can read ${path}, which holds ${holds}. Run: chmod 600 ${path}`);
  }
}

function warnAboutWeakSetup(passkeys: PasskeyStore): void {
  if (passkeys.count === 0) {
    console.warn("[security] No passkeys yet, so nobody can sign in. Run: npm run passkeys -- add");
  }
  warnIfReadableByOthers(process.env.CONFIG_PATH || "./config.json", "your email password");
  warnIfReadableByOthers(PASSKEYS_FILE, "your passkeys");
  warnIfReadableByOthers(TOKENS_FILE, "your sign-in tokens");
}

function startHttpServer(config: Config): void {
  const passkeys = new PasskeyStore(PASSKEYS_FILE);
  warnAboutWeakSetup(passkeys);
  const sessions = new SessionStore();
  sessions.start();
  // Each grant is tied to the passkey that approved it, so removing a passkey
  // signs out its clients.
  const tokens = new TokenStore(TOKENS_FILE, (id) => passkeys.has(id));
  const app = createApp(config, sessions, tokens, passkeys);

  const server = app.listen(config.port, config.host, () => {
    console.log(`[server] Listening on ${config.host}:${config.port}`);
    console.log(`[server] MCP endpoint: http://localhost:${config.port}/mcp`);
  });

  // Requests are small, so don't let slow ones tie up connections for minutes.
  // Responses, including long-lived event streams, are not affected.
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;

  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      console.error(`[server] Port ${config.port} is already in use`);
    } else {
      console.error(`[server] Failed to start: ${err.message}`);
    }
    process.exit(1);
  });

  process.on("SIGINT", async () => {
    console.log(`[server] Shutting down (SIGINT), closing ${sessions.size} session(s)...`);
    await sessions.closeAll();
    server.close();
    process.exit(0);
  });
}
