import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../config.js";
import { createApp } from "../http.js";
import { SessionStore } from "../sessions.js";
import { TokenStore } from "../tokens.js";

const PASSWORD = "correct horse battery staple";
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const HOUR = 60 * 60 * 1000;

let dir: string;
let server: Server;
let sessions: SessionStore;
let base: string;
let clock: number;

async function start(overrides: Partial<Config> = {}) {
  const config: Config = {
    transport: "http",
    port: 0,
    host: "127.0.0.1",
    password: PASSWORD,
    attachmentsDirectory: dir,
    maxResults: 50,
    accounts: [],
    ...overrides,
  };
  const now = () => clock;
  sessions = new SessionStore();
  const app = createApp(config, sessions, new TokenStore(join(dir, "tokens.json"), PASSWORD, now), now);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(async () => {
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  dir = mkdtempSync(join(tmpdir(), "imap-mcp-"));
  clock = Date.now();
  await start();
});

afterEach(async () => {
  await sessions.closeAll();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");

function post(path: string, fields: Record<string, string>, headers: Record<string, string> = {}) {
  return fetch(base + path, {
    method: "POST",
    body: new URLSearchParams(fields),
    headers,
    redirect: "manual",
  });
}

function signIn(fields: Record<string, string> = {}, ip = "203.0.113.1") {
  return post(
    "/oauth/authorize",
    { password: PASSWORD, redirect_uri: CLAUDE, code_challenge: challenge, client_id: "c1", ...fields },
    { "X-Forwarded-For": ip },
  );
}

async function getCode(fields: Record<string, string> = {}): Promise<string> {
  const res = await signIn(fields);
  expect(res.status).toBe(302);
  return new URL(res.headers.get("location")!).searchParams.get("code")!;
}

function exchange(code: string, fields: Record<string, string> = {}) {
  return post("/oauth/token", {
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    ...fields,
  });
}

async function getTokens() {
  const res = await exchange(await getCode());
  expect(res.status).toBe(200);
  return (await res.json()) as { access_token: string; refresh_token: string; expires_in: number };
}

function initialize(token?: string, path = "/mcp") {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    }),
  });
}

describe("redirect URI allowlist", () => {
  // Regression: a sign-in link with the attacker's own redirect_uri and PKCE
  // challenge handed them a working token once the password was entered.
  it.each([
    "https://evil.test/cb",
    "https://claude.ai.evil.test/api/mcp/auth_callback",
    "https://claude.ai@evil.test/api/mcp/auth_callback",
    "https://claude.ai/api/mcp/auth_callback/../../elsewhere",
    "http://claude.ai/api/mcp/auth_callback",
    "http://localhost@evil.test/callback",
    "http://localhost.evil.test/callback",
    "https://chatgpt.com/connector/oauth/../../g/evil",
    "javascript:alert(1)",
    "",
  ])("refuses %s, even with the right password", async (uri) => {
    const res = await signIn({ redirect_uri: uri });
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();

    const query = new URLSearchParams({ redirect_uri: uri, code_challenge: challenge });
    expect((await fetch(`${base}/oauth/authorize?${query}`)).status).toBe(400);
  });

  it.each([
    CLAUDE,
    "https://chatgpt.com/connector_platform_oauth_redirect",
    "https://chatgpt.com/connector/oauth/abc_123",
    "http://localhost:3118/callback",
    "http://127.0.0.1:49152/callback",
  ])("accepts %s", async (uri) => {
    const res = await signIn({ redirect_uri: uri });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")!.startsWith(`${uri}?code=`)).toBe(true);
  });

  it("accepts an extra URI from config, matched exactly", async () => {
    server.close();
    await start({ allowedRedirectUris: ["https://app.test/cb"] });
    expect((await signIn({ redirect_uri: "https://app.test/cb" })).status).toBe(302);
    expect((await signIn({ redirect_uri: "https://app.test/cb2" })).status).toBe(400);
  });

  it("applies to client registration", async () => {
    const register = (redirect_uris: unknown) =>
      fetch(`${base}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirect_uris }),
      });
    expect((await register(["https://evil.test/cb"])).status).toBe(400);
    expect((await register("nonsense")).status).toBe(400);
    const ok = await register([CLAUDE]);
    expect(ok.status).toBe(201);
    expect(await ok.json()).toMatchObject({ redirect_uris: [CLAUDE], token_endpoint_auth_method: "none" });
  });
});

describe("sign-in page", () => {
  it("shows where access is going, can't be framed, and escapes its inputs", async () => {
    const query = new URLSearchParams({
      redirect_uri: CLAUDE,
      code_challenge: challenge,
      state: '"><script>alert(1)</script>',
    });
    const res = await fetch(`${base}/oauth/authorize?${query}`);
    const html = await res.text();
    expect(html).toContain("<strong>claude.ai</strong>");
    expect(html).not.toContain("<script>");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("passes state back unchanged, also after a wrong password", async () => {
    const state = "a%2Fb+c/d=&é";
    const retry = await (await signIn({ state, password: "wrong" })).text();
    expect(retry).toContain('name="state" value="a%2Fb+c/d=&amp;é"');
    const res = await signIn({ state });
    expect(new URL(res.headers.get("location")!).searchParams.get("state")).toBe(state);
  });
});

describe("password guessing", () => {
  it("blocks a client after 5 failures, including the right password", async () => {
    for (let i = 0; i < 5; i++) expect((await signIn({ password: `x${i}` })).status).toBe(401);
    expect((await signIn()).status).toBe(429);
    expect((await signIn({}, "203.0.113.2")).status).toBe(302);
    clock += 15 * 60 * 1000;
    expect((await signIn()).status).toBe(302);
  });

  it("can't be dodged by sending a fake X-Forwarded-For entry", async () => {
    // The proxy appends the real address, so only the last entry counts
    for (let i = 0; i < 5; i++) await signIn({ password: "x" }, `198.51.100.${i}, 203.0.113.1`);
    expect((await signIn({}, "198.51.100.99, 203.0.113.1")).status).toBe(429);
  });

  it("caps guessing spread over many addresses", async () => {
    for (let i = 0; i < 50; i++) await signIn({ password: "x" }, `203.0.113.${i}`);
    expect((await signIn({}, "198.51.100.1")).status).toBe(429);
    clock += HOUR;
    expect((await signIn({}, "198.51.100.1")).status).toBe(302);
  });
});

describe("token endpoint", () => {
  it("issues a working, expiring access token", async () => {
    const tokens = await getTokens();
    expect(tokens.expires_in).toBe(3600);
    expect((await initialize(tokens.access_token)).status).toBe(200);
    clock += HOUR;
    expect((await initialize(tokens.access_token)).status).toBe(401);
  });

  it("refreshes an expired token", async () => {
    const { refresh_token } = await getTokens();
    clock += 2 * HOUR;
    const res = await post("/oauth/token", { grant_type: "refresh_token", refresh_token, client_id: "c1" });
    expect(res.status).toBe(200);
    const next = (await res.json()) as { access_token: string };
    expect((await initialize(next.access_token)).status).toBe(200);
  });

  it("accepts a code only once", async () => {
    const code = await getCode();
    expect((await exchange(code)).status).toBe(200);
    expect((await exchange(code)).status).toBe(400);
  });

  it("burns the code when the verifier is wrong", async () => {
    const code = await getCode();
    expect((await exchange(code, { code_verifier: "wrong" })).status).toBe(400);
    expect((await exchange(code)).status).toBe(400);
  });

  it.each<Record<string, string>>([
    { client_id: "other" },
    { redirect_uri: "http://localhost:1/callback" },
  ])(
    "refuses a code used with a different %o",
    async (fields) => {
      expect((await exchange(await getCode(), fields)).status).toBe(400);
    },
  );

  it("refuses an expired code", async () => {
    const code = await getCode();
    clock += 5 * 60 * 1000;
    expect((await exchange(code)).status).toBe(400);
  });
});

describe("MCP endpoint", () => {
  it("needs a token on the root address too, for every method", async () => {
    for (const path of ["/", "/mcp"]) {
      for (const method of ["POST", "GET", "DELETE"]) {
        expect((await fetch(base + path, { method })).status, `${method} ${path}`).toBe(401);
      }
    }
  });

  it("serves the root address and /mcp from the same sessions", async () => {
    const { access_token } = await getTokens();
    const res = await initialize(access_token, "/");
    expect(res.status).toBe(200);
    await res.text();
    const headers = { Authorization: `Bearer ${access_token}`, "Mcp-Session-Id": res.headers.get("mcp-session-id")! };
    expect((await fetch(`${base}/mcp`, { method: "DELETE", headers })).status).toBe(200);
    expect((await fetch(`${base}/`, { method: "DELETE", headers })).status).toBe(400);
  });

  it("rejects missing, wrong and refresh tokens", async () => {
    const { refresh_token } = await getTokens();
    for (const token of [undefined, "wrong", refresh_token]) {
      const res = await initialize(token);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource");
    }
  });
});

describe("error responses", () => {
  it.each([
    ["no body", undefined, undefined],
    ["broken JSON", "{", "application/json"],
    ["nested fields", '{"code":{"a":1},"grant_type":["x"]}', "application/json"],
  ])("never reveals internals for %s", async (_name, body, type) => {
    const res = await fetch(`${base}/oauth/token`, {
      method: "POST",
      body,
      headers: type ? { "Content-Type": type } : {},
    });
    expect(res.status).toBe(400);
    expect(await res.text()).not.toMatch(/node_modules|\.js|at /);
    expect(res.headers.get("x-powered-by")).toBeNull();
  });
});

describe("public URL", () => {
  it("uses publicUrl from config rather than the Host header", async () => {
    server.close();
    await start({ publicUrl: "https://mail.example.com/" });
    const meta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    expect(meta).toMatchObject({
      issuer: "https://mail.example.com",
      token_endpoint: "https://mail.example.com/oauth/token",
    });
  });

  it("otherwise follows the proxy's scheme", async () => {
    const res = await fetch(`${base}/.well-known/oauth-protected-resource`, {
      headers: { "X-Forwarded-Proto": "https" },
    });
    expect(((await res.json()) as { resource: string }).resource).toBe(base.replace("http:", "https:"));
  });
});
