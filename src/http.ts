import { randomUUID } from "node:crypto";
import express, { type ErrorRequestHandler, type Express, type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Config } from "./config.js";
import { createOAuth, HOSTED_REDIRECT_URIS } from "./oauth.js";
import { LOOPBACK_HOSTS } from "./pages.js";
import { passkeySite } from "./passkey-auth.js";
import type { PasskeyStore } from "./passkeys.js";
import { createServer } from "./server.js";
import type { SessionStore } from "./sessions.js";
import type { TokenStore } from "./tokens.js";

function isLoopbackHost(host: string): boolean {
  return URL.canParse(`http://${host}`) && LOOPBACK_HOSTS.includes(new URL(`http://${host}`).hostname);
}

function isLoopbackOrigin(origin: string): boolean {
  return URL.canParse(origin) && LOOPBACK_HOSTS.includes(new URL(origin).hostname);
}

export function createApp(
  config: Config,
  sessions: SessionStore,
  tokens: TokenStore,
  passkeys: PasskeyStore,
  now: () => number = Date.now,
): Express {
  const site = passkeySite(config);
  const publicHost = new URL(site.origin).host;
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
      "Strict-Transport-Security": "max-age=31536000",
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cache-Control": "no-store",
      // The sign-in pages replace this with their own
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    });
    next();
  });

  // Only answer to our own names. Otherwise a web page could point its own
  // domain at this computer and talk to the server as if it were same-origin.
  app.use((req, res, next) => {
    const host = req.get("host") ?? "";
    if (host === publicHost || isLoopbackHost(host)) return next();
    console.warn("[http] Refused a request for another host name");
    res.status(421).json({ error: "Unknown host" });
  });

  const { router, requireToken } = createOAuth(config, tokens, passkeys, now);
  app.use(router);

  // --- MCP endpoints ---

  // Some clients connect to the root address, so it answers like /mcp: same
  // token check, same sessions.
  const mcpPaths = ["/", "/mcp"];

  // The MCP spec requires this check. Apps' own servers send no Origin.
  const allowedOrigins = [site.origin, ...HOSTED_REDIRECT_URIS.map((uri) => new URL(uri).origin)];
  app.all(mcpPaths, (req, res, next) => {
    const origin = req.get("origin");
    if (origin === undefined || allowedOrigins.includes(origin) || isLoopbackOrigin(origin)) return next();
    console.warn("[http] Refused an MCP request from another site");
    res.status(403).json({ error: "Origin not allowed" });
  });

  app.post(mcpPaths, requireToken, express.json(), async (req: Request, res: Response) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    console.log(`[http] POST /mcp session=${sessionId ?? "none"} (active: ${sessions.size})`);

    if (sessionId && sessions.has(sessionId, res.locals.grantId)) {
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
      sessions.add(transport.sessionId, res.locals.grantId, transport, mcpServer);
      console.log(`[http] Session initialized: ${transport.sessionId} (active: ${sessions.size})`);
    } else {
      // Not an initialize request, so no session was created: release it now.
      await mcpServer.close();
    }
  });

  app.get(mcpPaths, requireToken, async (req: Request, res: Response) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    console.log(`[http] GET /mcp session=${sessionId ?? "none"}`);
    if (!sessionId || !sessions.has(sessionId, res.locals.grantId)) {
      console.warn(`[http] GET with unknown session: ${sessionId ?? "none"}`);
      res.status(400).json({ error: "Invalid or missing session ID" });
      return;
    }
    await sessions.handle(sessionId, req, res);
  });

  app.delete(mcpPaths, requireToken, async (req: Request, res: Response) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    console.log(`[http] DELETE /mcp session=${sessionId ?? "none"}`);
    if (!sessionId || !sessions.has(sessionId, res.locals.grantId)) {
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
    res.set({ "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" });
    res.send(FAVICON_SVG);
  });
  app.get("/favicon.svg", (_req: Request, res: Response) => {
    res.set({ "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" });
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
