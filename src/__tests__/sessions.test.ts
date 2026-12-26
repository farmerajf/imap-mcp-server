import { EventEmitter } from "node:events";
import { describe, it, expect, vi } from "vitest";
import type { Request, Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SessionStore } from "../sessions.js";

const HOUR = 60 * 60 * 1000;

async function makeSession(onclose: () => void) {
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => "x" });
  const server = new McpServer({ name: "test", version: "0.0.0" });
  await server.connect(transport);
  transport.onclose = onclose;
  return { transport, server };
}

describe("SessionStore", () => {
  it("closes sessions idle past the limit and keeps recent ones", async () => {
    let now = 0;
    const store = new SessionStore({ idleMs: HOUR, now: () => now });
    const closed: string[] = [];

    const a = await makeSession(() => closed.push("a"));
    store.add("a", "g", a.transport, a.server);
    now = 30 * 60 * 1000;
    const b = await makeSession(() => closed.push("b"));
    store.add("b", "g", b.transport, b.server);

    now = HOUR + 1;
    expect(await store.sweep()).toBe(1);
    expect(closed).toEqual(["a"]);
    expect(store.has("a", "g")).toBe(false);
    expect(store.has("b", "g")).toBe(true);
    expect(store.has("b", "other")).toBe(false);
  });

  it("does not expire a session while a request or stream is open", async () => {
    let now = 0;
    const store = new SessionStore({ idleMs: HOUR, now: () => now });
    const s = await makeSession(() => {});
    const handleRequest = vi.spyOn(s.transport, "handleRequest").mockResolvedValue();
    store.add("s", "g", s.transport, s.server);

    const res = new EventEmitter() as unknown as Response;
    await store.handle("s", {} as Request, res);
    expect(handleRequest).toHaveBeenCalledOnce();

    now = 5 * HOUR;
    expect(await store.sweep()).toBe(0);

    // Stream ends: idle time counts from then.
    (res as unknown as EventEmitter).emit("close");
    now = 5 * HOUR + HOUR - 1;
    expect(await store.sweep()).toBe(0);
    now = 6 * HOUR + 1;
    expect(await store.sweep()).toBe(1);
  });

  it("closeAll closes every session", async () => {
    const store = new SessionStore();
    const closed: string[] = [];
    for (const id of ["a", "b"]) {
      const s = await makeSession(() => closed.push(id));
      store.add(id, "g", s.transport, s.server);
    }
    await store.closeAll();
    expect(store.size).toBe(0);
    expect(closed.sort()).toEqual(["a", "b"]);
  });
});
