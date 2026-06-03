#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import express, { Request, Response, NextFunction } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, type Config } from "./config.js";
import { createServer } from "./server.js";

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
  const transports = new Map<string, StreamableHTTPServerTransport>();

  const app = express();
  app.use((req, _res, next) => {
    console.log(`[http] --> ${req.method} ${req.path} from ${req.ip}`);
    next();
  });
  app.use(express.json());

  // --- Security middleware ---

  /**
   * Validate API key. Accepts either:
   *   - URL path segment (/:apiKey/mcp) — for backwards compatibility
   *   - Authorization: Bearer <key> header — preferred; key never appears in logs
   *
   * When requireAuthHeader is true, the URL key is not accepted and the
   * Authorization header is mandatory.
   */
  function validateApiKey(req: Request, res: Response, next: NextFunction): void {
    const headerKey = extractBearerToken(req);
    const urlKey = Array.isArray(req.params.apiKey) ? req.params.apiKey[0] : req.params.apiKey;

    let providedKey: string | undefined;
    if (config.requireAuthHeader) {
      providedKey = headerKey;
    } else {
      providedKey = headerKey ?? urlKey;
    }

    if (!providedKey || providedKey !== config.apiKey) {
      console.warn(
        `[http] Unauthorized from ${req.ip}: ${providedKey ? "invalid key" : "no key"}`,
      );
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    next();
  }

  /**
   * Restrict by Origin header when allowedOrigins is configured.
   *
   * Requests with no Origin header are allowed through — server-side / headless
   * clients (including Anthropic's own proxy) don't send Origin. Only browsers
   * send it, and a browser request with an Origin not in the allowlist is blocked.
   *
   * This means setting allowedOrigins: ["https://claude.ai"] will:
   *   - Allow: headless / server-side Claude connections (no Origin)
   *   - Allow: browser connections from claude.ai (Origin: https://claude.ai)
   *   - Block: browser connections from any other origin
   */
  function validateOrigin(req: Request, res: Response, next: NextFunction): void {
    const { allowedOrigins } = config;
    if (!allowedOrigins || allowedOrigins.length === 0) {
      next();
      return;
    }

    const origin = req.headers.origin;
    if (!origin) {
      // No origin — headless/server-side client, allow through
      next();
      return;
    }

    if (!allowedOrigins.includes(origin)) {
      console.warn(`[http] Rejected request from disallowed origin: ${origin}`);
      res.status(403).json({ error: "Forbidden: origin not allowed" });
      return;
    }

    next();
  }

  // CORS preflight — must respond before auth so browsers can negotiate
  app.options("/:apiKey/mcp", (req: Request, res: Response) => {
    setCorsHeaders(req, res, config);
    res.status(204).end();
  });

  // Streamable HTTP endpoint — POST (new session or existing session message)
  app.post(
    "/:apiKey/mcp",
    validateOrigin,
    validateApiKey,
    async (req: Request, res: Response) => {
      setCorsHeaders(req, res, config);
      const sessionId = req.headers["mcp-session-id"] as string | undefined;
      console.log(
        `[http] POST /mcp session=${sessionId ?? "none"} (active: ${transports.size})`,
      );

      if (sessionId && transports.has(sessionId)) {
        const transport = transports.get(sessionId)!;
        await transport.handleRequest(req, res, req.body);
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
          console.log(
            `[http] Session closed: ${transport.sessionId} (active: ${transports.size - 1})`,
          );
          transports.delete(transport.sessionId);
        }
      };

      const mcpServer = createServer(config);
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);

      if (transport.sessionId) {
        transports.set(transport.sessionId, transport);
        console.log(
          `[http] Session initialized: ${transport.sessionId} (active: ${transports.size})`,
        );
      }
    },
  );

  // GET — server-initiated SSE notifications stream
  app.get(
    "/:apiKey/mcp",
    validateOrigin,
    validateApiKey,
    async (req: Request, res: Response) => {
      setCorsHeaders(req, res, config);
      const sessionId = req.headers["mcp-session-id"] as string | undefined;
      console.log(`[http] GET /mcp session=${sessionId ?? "none"}`);
      if (!sessionId || !transports.has(sessionId)) {
        console.warn(`[http] GET with unknown session: ${sessionId ?? "none"}`);
        res.status(400).json({ error: "Invalid or missing session ID" });
        return;
      }
      const transport = transports.get(sessionId)!;
      await transport.handleRequest(req, res);
    },
  );

  // DELETE — terminate session
  app.delete(
    "/:apiKey/mcp",
    validateOrigin,
    validateApiKey,
    async (req: Request, res: Response) => {
      setCorsHeaders(req, res, config);
      const sessionId = req.headers["mcp-session-id"] as string | undefined;
      console.log(`[http] DELETE /mcp session=${sessionId ?? "none"}`);
      if (!sessionId || !transports.has(sessionId)) {
        console.warn(`[http] DELETE for unknown session: ${sessionId ?? "none"}`);
        res.status(400).json({ error: "Invalid or missing session ID" });
        return;
      }
      const transport = transports.get(sessionId)!;
      await transport.handleRequest(req, res);
    },
  );

  // Health check — unauthenticated so uptime monitors work
  app.get("/health", (_req: Request, res: Response) => {
    res.json({ status: "ok" });
  });

  const basePath = config.basePath || "";
  const server = app.listen(config.port, () => {
    console.log(`[server] Listening on port ${config.port}`);
    console.log(`[server] MCP endpoint: http://localhost:${config.port}/{apiKey}/mcp`);
    if (basePath) console.log(`[server] External base path: ${basePath}`);
    if (config.allowedOrigins?.length) {
      console.log(`[server] Allowed origins: ${config.allowedOrigins.join(", ")}`);
    }
    if (config.requireAuthHeader) {
      console.log("[server] Requiring Authorization: Bearer header (URL key disabled)");
    }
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
    console.log(
      `[server] Shutting down (SIGINT), closing ${transports.size} session(s)...`,
    );
    for (const transport of transports.values()) {
      await transport.close();
    }
    server.close();
    process.exit(0);
  });
}

function extractBearerToken(req: Request): string | undefined {
  const auth = req.headers.authorization;
  if (!auth) return undefined;
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match?.[1];
}

function setCorsHeaders(req: Request, res: Response, config: Config): void {
  const origin = req.headers.origin;
  if (!origin) return;

  // Echo the allowed origin back, or allow any if no allowedOrigins configured
  const allow =
    !config.allowedOrigins?.length || config.allowedOrigins.includes(origin)
      ? origin
      : null;

  if (allow) {
    res.setHeader("Access-Control-Allow-Origin", allow);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, Mcp-Session-Id",
    );
    res.setHeader("Access-Control-Allow-Credentials", "true");
  }
}
