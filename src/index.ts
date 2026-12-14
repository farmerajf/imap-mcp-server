#!/usr/bin/env node

import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import express, { Request, Response, NextFunction } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, type Config } from "./config.js";
import { createServer } from "./server.js";
import { SessionStore } from "./sessions.js";

const config = loadConfig(process.env.CONFIG_PATH);
console.log(`[server] Config loaded (transport: ${config.transport})`);

if (config.transport === "stdio") {
  startStdioServer(config);
} else {
  startHttpServer(config);
}

async function startStdioServer(config: Config): Promise<void> {
  const server = createServer(config);
  const transport = new StdioServerTransport();
  console.log("[server] Starting in stdio mode");
  await server.connect(transport);
}

function startHttpServer(config: Config): void {
  const sessions = new SessionStore();
  sessions.start();

  // --- Token store (persisted to disk so restarts don't force re-auth) ---
  const TOKENS_FILE = "./tokens.json";
  const validTokens = new Set<string>(
    existsSync(TOKENS_FILE)
      ? (JSON.parse(readFileSync(TOKENS_FILE, "utf8")) as string[])
      : []
  );
  function saveTokens() {
    writeFileSync(TOKENS_FILE, JSON.stringify([...validTokens]));
  }

  // Short-lived auth codes: code → { codeChallenge, expires }
  const pendingCodes = new Map<string, { codeChallenge: string; expires: number }>();

  const app = express();
  app.use((req, _res, next) => {
    console.log(`[http] --> ${req.method} ${req.path} from ${req.ip}`);
    next();
  });
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));

  function externalBase(req: Request): string {
    const proto = (req.headers["x-forwarded-proto"] as string)?.split(",")[0] ?? req.protocol;
    return `${proto}://${req.get("host")}`;
  }

  // --- OAuth discovery ---

  app.get("/.well-known/oauth-protected-resource", (req: Request, res: Response) => {
    const base = externalBase(req);
    res.json({ resource: base, authorization_servers: [base] });
  });

  app.get("/.well-known/oauth-authorization-server", (req: Request, res: Response) => {
    const base = externalBase(req);
    res.json({
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
    });
  });

  // Dynamic client registration (RFC 7591) — accepts any client, issues a client_id
  app.post("/oauth/register", (req: Request, res: Response) => {
    const clientId = randomBytes(16).toString("hex");
    console.log(`[oauth] Client registered: ${clientId}`);
    res.status(201).json({
      ...req.body,
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
    });
  });

  // --- Authorization endpoint: show password form, then redirect with code ---

  const PAGE_STYLES = `
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
           background: #f5f5f5; display: flex; align-items: center;
           justify-content: center; min-height: 100vh; }
    .card { background: white; border-radius: 12px; padding: 2rem;
            box-shadow: 0 4px 24px rgba(0,0,0,.08); width: 100%; max-width: 360px; }
    h1 { font-size: 1.2rem; margin-bottom: .25rem; }
    p  { font-size: .875rem; color: #666; margin-bottom: 1.5rem; }
    label { display: block; font-size: .875rem; font-weight: 500; margin-bottom: .4rem; }
    input[type=password] { width: 100%; padding: .6rem .8rem; border: 1px solid #ddd;
                           border-radius: 8px; font-size: 1rem; outline: none; }
    input[type=password]:focus { border-color: #6366f1; box-shadow: 0 0 0 3px rgba(99,102,241,.15); }
    .error { color: #dc2626; font-size: .875rem; margin-bottom: 1rem; }
    button { width: 100%; margin-top: 1rem; padding: .65rem; background: #6366f1;
             color: white; border: none; border-radius: 8px; font-size: 1rem;
             cursor: pointer; font-weight: 500; }
    button:hover { background: #4f46e5; }`;

  function renderAuthPage(params: {
    redirect_uri: string;
    state: string;
    code_challenge: string;
    code_challenge_method: string;
    client_id: string;
    error?: string;
  }): string {
    const { redirect_uri, state, code_challenge, code_challenge_method, client_id, error } = params;
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>IMAP MCP — Authorize</title>
  <style>${PAGE_STYLES}</style>
</head>
<body>
  <div class="card">
    <h1>IMAP MCP</h1>
    <p>Enter your password to authorize access.</p>
    ${error ? `<p class="error">${error}</p>` : ""}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="redirect_uri" value="${encodeURIComponent(redirect_uri)}">
      <input type="hidden" name="state" value="${encodeURIComponent(state ?? "")}">
      <input type="hidden" name="code_challenge" value="${encodeURIComponent(code_challenge)}">
      <input type="hidden" name="code_challenge_method" value="${encodeURIComponent(code_challenge_method ?? "S256")}">
      <input type="hidden" name="client_id" value="${encodeURIComponent(client_id ?? "")}">
      <label for="password">Password</label>
      <input type="password" id="password" name="password" autofocus autocomplete="current-password">
      <button type="submit">Authorize</button>
    </form>
  </div>
</body>
</html>`;
  }

  app.get("/oauth/authorize", (req: Request, res: Response) => {
    const { redirect_uri, state, code_challenge, code_challenge_method, client_id } =
      req.query as Record<string, string>;
    if (!redirect_uri || !code_challenge) {
      res.status(400).send("Missing required parameters");
      return;
    }
    res.setHeader("Content-Type", "text/html");
    res.send(renderAuthPage({ redirect_uri, state: state ?? "", code_challenge, code_challenge_method: code_challenge_method ?? "S256", client_id: client_id ?? "" }));
  });

  app.post("/oauth/authorize", (req: Request, res: Response) => {
    const { password, redirect_uri, state, code_challenge, code_challenge_method, client_id } =
      req.body as Record<string, string>;

    const redirectUri = decodeURIComponent(redirect_uri ?? "");
    if (!redirectUri) { res.status(400).send("Missing redirect_uri"); return; }

    if (password !== config.password) {
      console.warn("[oauth] Failed authorization attempt");
      res.setHeader("Content-Type", "text/html");
      res.send(renderAuthPage({
        redirect_uri: redirectUri,
        state: state ?? "",
        code_challenge,
        code_challenge_method: code_challenge_method ?? "S256",
        client_id: client_id ?? "",
        error: "Incorrect password. Please try again.",
      }));
      return;
    }

    // Generate short-lived auth code, store with PKCE challenge
    const code = randomBytes(32).toString("hex");
    pendingCodes.set(code, {
      codeChallenge: decodeURIComponent(code_challenge),
      expires: Date.now() + 5 * 60 * 1000, // 5 minutes
    });

    const dest = new URL(redirectUri);
    dest.searchParams.set("code", code);
    const decodedState = decodeURIComponent(state ?? "");
    if (decodedState) dest.searchParams.set("state", decodedState);

    console.log("[oauth] Password accepted, redirecting with code");
    res.redirect(dest.toString());
  });

  // --- Token endpoint: verify code + PKCE, issue access token ---

  app.post("/oauth/token", (req: Request, res: Response) => {
    const { code, grant_type, code_verifier } = req.body as Record<string, string>;

    if (grant_type !== "authorization_code") {
      res.status(400).json({ error: "unsupported_grant_type" }); return;
    }

    const pending = pendingCodes.get(code);
    if (!pending || Date.now() > pending.expires) {
      pendingCodes.delete(code);
      res.status(400).json({ error: "invalid_grant" }); return;
    }

    // Verify PKCE: SHA256(code_verifier) must equal stored code_challenge
    const digest = createHash("sha256").update(code_verifier).digest("base64url");
    if (digest !== pending.codeChallenge) {
      console.warn("[oauth] PKCE verification failed");
      res.status(400).json({ error: "invalid_grant" }); return;
    }

    pendingCodes.delete(code);

    const token = randomBytes(32).toString("hex");
    validTokens.add(token);
    saveTokens();

    console.log("[oauth] Token issued");
    res.json({ access_token: token, token_type: "bearer" });
  });

  // --- MCP auth middleware ---

  function validateToken(req: Request, res: Response, next: NextFunction): void {
    const authHeader = req.headers["authorization"];
    const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : undefined;
    if (!token || !validTokens.has(token)) {
      console.warn(`[http] Unauthorized request from ${req.ip}`);
      const base = externalBase(req);
      res
        .status(401)
        .set("WWW-Authenticate", `Bearer realm="${base}", resource_metadata="${base}/.well-known/oauth-protected-resource"`)
        .json({ error: "Unauthorized" });
      return;
    }
    next();
  }

  // --- MCP endpoints ---

  app.post("/mcp", validateToken, async (req: Request, res: Response) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    console.log(`[http] POST /mcp session=${sessionId ?? "none"} (active: ${sessions.size})`);

    if (sessionId && sessions.has(sessionId)) {
      await sessions.handle(sessionId, req, res, req.body);
      return;
    }
    if (sessionId) {
      console.warn(`[http] POST with stale session: ${sessionId}`);
      res.status(404).json({ error: "Session not found" });
      return;
    }

    console.log("[http] Creating new session");
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
    });
    transport.onclose = () => {
      if (transport.sessionId) {
        sessions.remove(transport.sessionId);
        console.log(`[http] Session closed: ${transport.sessionId} (active: ${sessions.size})`);
      }
    };

    const mcpServer = createServer(config);
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, req.body);

    if (transport.sessionId) {
      sessions.add(transport.sessionId, transport, mcpServer);
      console.log(`[http] Session initialized: ${transport.sessionId} (active: ${sessions.size})`);
    } else {
      // Not an initialize request, so no session was created: release it now.
      await mcpServer.close();
    }
  });

  app.get("/mcp", validateToken, async (req: Request, res: Response) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    console.log(`[http] GET /mcp session=${sessionId ?? "none"}`);
    if (!sessionId || !sessions.has(sessionId)) {
      console.warn(`[http] GET with unknown session: ${sessionId ?? "none"}`);
      res.status(400).json({ error: "Invalid or missing session ID" });
      return;
    }
    await sessions.handle(sessionId, req, res);
  });

  app.delete("/mcp", validateToken, async (req: Request, res: Response) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    console.log(`[http] DELETE /mcp session=${sessionId ?? "none"}`);
    if (!sessionId || !sessions.has(sessionId)) {
      console.warn(`[http] DELETE for unknown session: ${sessionId ?? "none"}`);
      res.status(400).json({ error: "Invalid or missing session ID" });
      return;
    }
    await sessions.handle(sessionId, req, res);
  });

  // Favicon — Lucide-style lightning bolt on indigo background
  // Claude Code Desktop fetches this to show as the connector icon
  const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32">
  <rect width="32" height="32" rx="7" fill="#6366f1"/>
  <g transform="translate(4,4)" fill="none" stroke="white" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/>
  </g>
</svg>`;
  app.get("/favicon.ico", (_req: Request, res: Response) => {
    res.setHeader("Content-Type", "image/svg+xml");
    res.send(FAVICON_SVG);
  });
  app.get("/favicon.svg", (_req: Request, res: Response) => {
    res.setHeader("Content-Type", "image/svg+xml");
    res.send(FAVICON_SVG);
  });

  // Health check — unauthenticated so uptime monitors work
  app.get("/health", (_req: Request, res: Response) => {
    res.json({ status: "ok" });
  });

  const server = app.listen(config.port, () => {
    console.log(`[server] Listening on port ${config.port}`);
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
