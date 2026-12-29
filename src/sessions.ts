import type { Request, Response } from "express";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

/**
 * Tracks live Streamable HTTP sessions and expires idle ones.
 *
 * Clients rarely send DELETE when they are done with a session; they just
 * stop using it. Each session pins a transport plus a full McpServer with
 * every tool registered, so without expiry the map grows for the life of the
 * process (observed: hundreds of sessions, well over 1 GB). A session with no
 * request or stream open for `idleMs` is closed; a client that comes back
 * after that gets a 404 and starts a new session, as the MCP spec requires.
 */
export interface SessionStoreOptions {
  idleMs?: number;
  sweepMs?: number;
  now?: () => number;
}

interface Session {
  /** The sign-in that opened it. Tokens from any other sign-in can't use it. */
  grantId: string;
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  lastSeen: number;
  inFlight: number;
}

export class SessionStore {
  private readonly sessions = new Map<string, Session>();
  private readonly idleMs: number;
  private readonly sweepMs: number;
  private readonly now: () => number;
  private timer?: NodeJS.Timeout;

  constructor(options: SessionStoreOptions = {}) {
    this.idleMs = options.idleMs ?? 60 * 60 * 1000;
    this.sweepMs = options.sweepMs ?? 5 * 60 * 1000;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.sessions.size;
  }

  /** Whether the session exists and was opened by this sign-in. */
  has(id: string, grantId: string): boolean {
    return this.sessions.get(id)?.grantId === grantId;
  }

  add(id: string, grantId: string, transport: StreamableHTTPServerTransport, server: McpServer): void {
    this.sessions.set(id, { grantId, transport, server, lastSeen: this.now(), inFlight: 0 });
  }

  /** Forget a session whose transport has already closed. */
  remove(id: string): void {
    this.sessions.delete(id);
  }

  /** Route a request to its session, keeping it alive while the response is open. */
  async handle(id: string, req: Request, res: Response, body?: unknown): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Unknown session: ${id}`);
    session.lastSeen = this.now();
    session.inFlight++;
    res.once("close", () => {
      session.inFlight--;
      session.lastSeen = this.now();
    });
    await session.transport.handleRequest(req, res, body);
  }

  /** Close sessions idle longer than idleMs with nothing open. Returns how many closed. */
  async sweep(): Promise<number> {
    const cutoff = this.now() - this.idleMs;
    const expired = [...this.sessions].filter(
      ([, s]) => s.inFlight <= 0 && s.lastSeen < cutoff,
    );
    for (const [id, session] of expired) {
      this.sessions.delete(id);
      await closeQuietly(session);
    }
    if (expired.length > 0) {
      console.log(`[http] Expired ${expired.length} idle session(s) (active: ${this.sessions.size})`);
    }
    return expired.length;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.sweep(), this.sweepMs);
    this.timer.unref();
  }

  async closeAll(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    const all = [...this.sessions.values()];
    this.sessions.clear();
    for (const session of all) await closeQuietly(session);
  }
}

async function closeQuietly(session: Session): Promise<void> {
  try {
    // Closes the transport too, which fires its onclose handler.
    await session.server.close();
  } catch (err) {
    console.error("[http] Error closing session:", (err as Error).message ?? err);
  }
}
