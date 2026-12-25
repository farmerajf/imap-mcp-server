import { randomUUID } from "node:crypto";
import express, { type ErrorRequestHandler, type Express, type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Config } from "./config.js";
import { createOAuth } from "./oauth.js";
import type { PasskeyStore } from "./passkeys.js";
import { createServer } from "./server.js";
import type { SessionStore } from "./sessions.js";
import type { TokenStore } from "./tokens.js";

export function createApp(
  config: Config,
  sessions: SessionStore,
  tokens: TokenStore,
  now: () => number = Date.now,
  passkeys?: PasskeyStore,
): Express {
  const app = express();
  app.disable("x-powered-by");
  // The tunnel connects from this machine, so believe its X-Forwarded-*
  // headers and nobody else's. Without this every visitor shares one IP.
  app.set("trust proxy", "loopback");

  app.use((req, res, next) => {
    console.log(`[http] --> ${req.method} ${req.path} from ${req.ip}`);
    res.set({
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
    });
    next();
  });

  const { router, requireToken } = createOAuth(config, tokens, now, passkeys);
  app.use(router);

  // --- MCP endpoints ---

  // Some clients connect to the root address, so it answers like /mcp: same
  // token check, same sessions.
  const mcpPaths = ["/", "/mcp"];

  app.post(mcpPaths, requireToken, express.json(), async (req: Request, res: Response) => {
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

  app.get(mcpPaths, requireToken, async (req: Request, res: Response) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    console.log(`[http] GET /mcp session=${sessionId ?? "none"}`);
    if (!sessionId || !sessions.has(sessionId)) {
      console.warn(`[http] GET with unknown session: ${sessionId ?? "none"}`);
      res.status(400).json({ error: "Invalid or missing session ID" });
      return;
    }
    await sessions.handle(sessionId, req, res);
  });

  app.delete(mcpPaths, requireToken, async (req: Request, res: Response) => {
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

  // Express's default handler shows stack traces unless NODE_ENV=production
  const onError: ErrorRequestHandler = (err, _req, res, next) => {
    if (res.headersSent) return next(err);
    const status = Number(err?.status);
    if (status >= 400 && status < 500) {
      res.status(status).json({ error: "Bad request" });
      return;
    }
    console.error("[http] Unexpected error:", err);
    res.status(500).json({ error: "Internal server error" });
  };
  app.use(onError);

  return app;
}
