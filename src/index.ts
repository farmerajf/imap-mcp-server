#!/usr/bin/env node

import { statSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, type Config } from "./config.js";
import { createApp } from "./http.js";
import { createServer } from "./server.js";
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

function warnAboutWeakSetup(config: Config): void {
  if (config.password.length < MIN_PASSWORD_LENGTH) {
    console.warn(
      `[security] The server password is short. Use at least ${MIN_PASSWORD_LENGTH} random characters: it protects all of your email.`,
    );
  }
  const configPath = process.env.CONFIG_PATH || "./config.json";
  if (process.platform !== "win32" && (statSync(configPath).mode & 0o077) !== 0) {
    console.warn(
      `[security] Other users on this computer can read ${configPath}, which holds your email password. Run: chmod 600 ${configPath}`,
    );
  }
}

function startHttpServer(config: Config): void {
  warnAboutWeakSetup(config);
  const sessions = new SessionStore();
  sessions.start();
  const app = createApp(config, sessions, new TokenStore(TOKENS_FILE, config.password));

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
