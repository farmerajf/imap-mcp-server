#!/usr/bin/env node

import { statSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, type Config } from "./config.js";
import { createApp } from "./http.js";
import { createServer } from "./server.js";
import { PASSKEYS_FILE, PASSKEY_TOKEN_BINDING, PasskeyStore } from "./passkeys.js";
import { SessionStore } from "./sessions.js";
import { TokenStore } from "./tokens.js";

const TOKENS_FILE = "./tokens.json";
const MIN_PASSWORD_LENGTH = 16;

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

function warnAboutWeakSetup(config: Config, passkeys: PasskeyStore): void {
  if (config.signIn === "passkey") {
    if (config.password) {
      console.warn("[security] password in config.json is ignored with passkey sign-in. You can remove it.");
    }
    if (passkeys.count === 0) {
      console.warn("[security] No passkeys yet, so nobody can sign in. Run: npm run passkeys -- add");
    }
  } else {
    console.warn(
      '[security] Password sign-in is on. Passkeys are safer: run npm run passkeys -- add, then set "signIn": "passkey" in config.json.',
    );
    if (config.password.length < MIN_PASSWORD_LENGTH) {
      console.warn(
        `[security] The server password is short. Use at least ${MIN_PASSWORD_LENGTH} random characters: it protects all of your email.`,
      );
    }
  }
  warnIfReadableByOthers(process.env.CONFIG_PATH || "./config.json", "your email password");
  warnIfReadableByOthers(PASSKEYS_FILE, "your passkeys");
  warnIfReadableByOthers(TOKENS_FILE, "your sign-in tokens");
}

function startHttpServer(config: Config): void {
  const passkeys = new PasskeyStore(PASSKEYS_FILE);
  warnAboutWeakSetup(config, passkeys);
  const sessions = new SessionStore();
  sessions.start();
  // Each grant is tied to the passkey that approved it, so removing a
  // passkey signs out its clients. Switching sign-in method signs out everyone.
  const tokens =
    config.signIn === "passkey"
      ? new TokenStore(TOKENS_FILE, PASSKEY_TOKEN_BINDING, Date.now, {
          isCredentialActive: (id) => passkeys.has(id),
        })
      : new TokenStore(TOKENS_FILE, config.password);
  const app = createApp(config, sessions, tokens, Date.now, passkeys);

  const server = app.listen(config.port, config.host, () => {
    console.log(`[server] Listening on ${config.host}:${config.port}`);
    console.log(`[server] MCP endpoint: http://localhost:${config.port}/mcp`);
  });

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
