import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../config.js";
import { createApp } from "../http.js";
import { PASSKEY_TOKEN_BINDING, PasskeyStore } from "../passkeys.js";
import { runPasskeysCommand } from "../passkeys-cli.js";
import { SessionStore } from "../sessions.js";
import { TokenStore } from "../tokens.js";
import { createAuthenticator } from "./helpers/authenticator.js";

// The server only knows its public address from config; requests reach it on
// a random local port, as they would through a tunnel.
const ORIGIN = "http://localhost";
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";

let dir: string;
let server: Server;
let sessions: SessionStore;
let passkeys: PasskeyStore;
let base: string;
let clock: number;

async function start(overrides: Partial<Config> = {}) {
  const config: Config = {
    transport: "http",
    port: 0,
    host: "127.0.0.1",
    signIn: "passkey",
    password: "",
    publicUrl: ORIGIN,
    attachmentsDirectory: dir,
    maxResults: 50,
    accounts: [],
    ...overrides,
  };
  const now = () => clock;
  sessions = new SessionStore();
  passkeys = new PasskeyStore(join(dir, "passkeys.json"), now);
  const tokens =
    config.signIn === "passkey"
      ? new TokenStore(join(dir, "tokens.json"), PASSKEY_TOKEN_BINDING, now, {
          isCredentialActive: (id) => passkeys.has(id),
        })
      : new TokenStore(join(dir, "tokens.json"), config.password, now);
  const app = createApp(config, sessions, tokens, now, passkeys);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function stop() {
  await sessions.closeAll();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

beforeEach(async () => {
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  dir = mkdtempSync(join(tmpdir(), "imap-mcp-passkey-"));
  clock = Date.now();
  await start();
});

afterEach(async () => {
  await stop();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const verifier = randomBytes(32).toString("base64url");
const codeChallenge = createHash("sha256").update(verifier).digest("base64url");
const authorizeParams = {
  redirect_uri: CLAUDE,
  state: "s1",
  code_challenge: codeChallenge,
  client_id: "c1",
};

/** A browser: keeps its own cookies and sends this site's Origin. */
function browser(origin = ORIGIN) {
  const jar = new Map<string, string>();
  async function postJson(path: string, body: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(base + path, {
      method: "POST",
      redirect: "manual",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
        Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
        ...headers,
      },
      body: JSON.stringify(body),
    });
    for (const cookie of res.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const [name, ...value] = pair.split("=");
      if (/Max-Age=0/.test(cookie)) jar.delete(name);
      else jar.set(name, value.join("="));
    }
    return res;
  }
  return { jar, postJson };
}

async function json(res: Response, status = 200) {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return JSON.parse(text);
}

const key = () => createAuthenticator({ origin: ORIGIN });
type Key = ReturnType<typeof key>;

async function enroll(k: Key, name = "iPhone") {
  const { out } = runPasskeysCommand(["add", name], passkeys, ORIGIN);
  const token = /#([A-Za-z0-9_-]{43})/.exec(out)![1];
  const b = browser();
  const options = await json(await b.postJson("/oauth/passkey/enroll/options", { token }));
  return json(await b.postJson("/oauth/passkey/enroll/verify", k.registration(options)));
}

async function signInWith(k: Key, b = browser()) {
  const options = await json(await b.postJson("/oauth/passkey/options", authorizeParams));
  return { b, options, res: await b.postJson("/oauth/passkey/verify", k.assertion(options)) };
}

async function getTokens(k: Key) {
  const { res } = await signInWith(k);
  const { redirect } = await json(res);
  const url = new URL(redirect);
  expect(url.origin + url.pathname).toBe(CLAUDE);
  expect(url.searchParams.get("state")).toBe("s1");
  const tokenRes = await fetch(base + "/oauth/token", {
    method: "POST",
    body: new URLSearchParams({ grant_type: "authorization_code", code: url.searchParams.get("code")!, code_verifier: verifier }),
  });
  return (await json(tokenRes)) as { access_token: string; refresh_token: string };
}

function initialize(token: string) {
  return fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    }),
  });
}

describe("adding a passkey", () => {
  it("needs a one-time link from the passkeys command", async () => {
    const b = browser();
    const res = await b.postJson("/oauth/passkey/enroll/options", { token: randomBytes(32).toString("base64url") });
    expect(res.status).toBe(403);
    expect(passkeys.count).toBe(0);
  });

  it("adds the passkey with the link's name, and the link works once", async () => {
    const { out } = runPasskeysCommand(["add", "Adam's iPhone"], passkeys, ORIGIN);
    const token = /#([A-Za-z0-9_-]{43})/.exec(out)![1];
    const k = key();
    const b = browser();
    const options = await json(await b.postJson("/oauth/passkey/enroll/options", { token }));
    expect(options.authenticatorSelection).toMatchObject({ residentKey: "required", userVerification: "required" });
    expect(options.attestation).toBe("none");
    expect(await json(await b.postJson("/oauth/passkey/enroll/verify", k.registration(options)))).toEqual({
      name: "Adam's iPhone",
    });
    expect(passkeys.list().map((p) => p.name)).toEqual(["Adam's iPhone"]);

    const again = browser();
    expect((await again.postJson("/oauth/passkey/enroll/options", { token })).status).toBe(403);
  });

  it("refuses an expired link", async () => {
    const { out } = runPasskeysCommand(["add"], passkeys, ORIGIN);
    const token = /#([A-Za-z0-9_-]{43})/.exec(out)![1];
    clock += 11 * 60 * 1000;
    expect((await browser().postJson("/oauth/passkey/enroll/options", { token })).status).toBe(403);
  });

  it("keeps the link after a failed check, and spends it on success", async () => {
    const { out } = runPasskeysCommand(["add"], passkeys, ORIGIN);
    const token = /#([A-Za-z0-9_-]{43})/.exec(out)![1];
    const b = browser();
    const options = await json(await b.postJson("/oauth/passkey/enroll/options", { token }));
    const res = await b.postJson("/oauth/passkey/enroll/verify", createAuthenticator({ origin: "https://evil.example" }).registration(options));
    expect(res.status).toBe(400);
    expect(passkeys.count).toBe(0);
    // A fresh challenge for the same link still works, because the failed
    // check never reached the store. The link is spent only by a success.
    const b2 = browser();
    const options2 = await json(await b2.postJson("/oauth/passkey/enroll/options", { token }));
    await json(await b2.postJson("/oauth/passkey/enroll/verify", key().registration(options2)));
    expect((await browser().postJson("/oauth/passkey/enroll/options", { token })).status).toBe(403);
  });

  it("refuses passkeys that skip Face ID or Touch ID", async () => {
    const { out } = runPasskeysCommand(["add"], passkeys, ORIGIN);
    const token = /#([A-Za-z0-9_-]{43})/.exec(out)![1];
    const b = browser();
    const options = await json(await b.postJson("/oauth/passkey/enroll/options", { token }));
    const weak = createAuthenticator({ origin: ORIGIN, skipUserVerification: true });
    expect((await b.postJson("/oauth/passkey/enroll/verify", weak.registration(options))).status).toBe(400);
    expect(passkeys.count).toBe(0);
  });

  it("refuses attestation it didn't ask for", async () => {
    const { out } = runPasskeysCommand(["add"], passkeys, ORIGIN);
    const token = /#([A-Za-z0-9_-]{43})/.exec(out)![1];
    const b = browser();
    const options = await json(await b.postJson("/oauth/passkey/enroll/options", { token }));
    expect((await b.postJson("/oauth/passkey/enroll/verify", key().registration(options, { fmt: "packed" }))).status).toBe(400);
  });

  it("refuses a response from inside another site's frame", async () => {
    const { out } = runPasskeysCommand(["add"], passkeys, ORIGIN);
    const token = /#([A-Za-z0-9_-]{43})/.exec(out)![1];
    const b = browser();
    const options = await json(await b.postJson("/oauth/passkey/enroll/options", { token }));
    expect((await b.postJson("/oauth/passkey/enroll/verify", key().registration(options, { crossOrigin: true }))).status).toBe(400);
  });

  it("ties the challenge to the browser that asked for it", async () => {
    const { out } = runPasskeysCommand(["add"], passkeys, ORIGIN);
    const token = /#([A-Za-z0-9_-]{43})/.exec(out)![1];
    const options = await json(await browser().postJson("/oauth/passkey/enroll/options", { token }));
    expect((await browser().postJson("/oauth/passkey/enroll/verify", key().registration(options))).status).toBe(400);
    expect(passkeys.count).toBe(0);
  });
});

describe("signing in with a passkey", () => {
  it("gives the app a working token", async () => {
    const k = key();
    await enroll(k);
    const { access_token } = await getTokens(k);
    expect((await initialize(access_token)).status).toBe(200);
    expect(passkeys.list()[0].lastUsedAt).toBe(clock);
  });

  it("works with passkeys whose counter stays at 0, like iCloud Keychain", async () => {
    const k = createAuthenticator({ origin: ORIGIN, zeroCounter: true });
    await enroll(k);
    await getTokens(k);
    await getTokens(k);
  });

  it("refuses a password, even the right one", async () => {
    await stop();
    await start({ password: "correct horse battery staple" });
    const res = await fetch(base + "/oauth/authorize", {
      method: "POST",
      redirect: "manual",
      body: new URLSearchParams({ ...authorizeParams, password: "correct horse battery staple" }),
    });
    expect(res.status).toBe(403);
    expect(res.headers.get("location")).toBeNull();
  });

  it("shows a passkey button, with a strict content security policy", async () => {
    await enroll(key());
    const res = await fetch(`${base}/oauth/authorize?${new URLSearchParams(authorizeParams)}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Sign in with a passkey");
    expect(html).not.toContain('type="password"');
    expect(html).toContain("claude.ai");
    const csp = res.headers.get("content-security-policy")!;
    expect(csp).toMatch(/default-src 'none'/);
    expect(csp).toMatch(/script-src 'sha256-[A-Za-z0-9+/=]+'/);
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it("lets its pages send their real origin, which the passkey routes check", async () => {
    for (const path of [`/oauth/authorize?${new URLSearchParams(authorizeParams)}`, "/oauth/passkey/enroll"]) {
      const res = await fetch(`${base}${path}`);
      expect(res.headers.get("referrer-policy")).toBe("same-origin");
    }
  });

  it("says how to add a passkey when there are none", async () => {
    const res = await fetch(`${base}/oauth/authorize?${new URLSearchParams(authorizeParams)}`);
    expect(await res.text()).toContain("npm run passkeys -- add");
    expect((await browser().postJson("/oauth/passkey/options", authorizeParams)).status).toBe(409);
  });

  it("still refuses redirect addresses that aren't allowed", async () => {
    await enroll(key());
    const res = await browser().postJson("/oauth/passkey/options", { ...authorizeParams, redirect_uri: "https://evil.example/cb" });
    expect(res.status).toBe(400);
  });

  it("refuses requests from other sites, and form posts", async () => {
    await enroll(key());
    expect((await browser("https://evil.example").postJson("/oauth/passkey/options", authorizeParams)).status).toBe(403);
    const form = await fetch(base + "/oauth/passkey/options", {
      method: "POST",
      headers: { Origin: ORIGIN },
      body: new URLSearchParams(authorizeParams),
    });
    expect(form.status).toBe(403);
  });

  it("refuses a replayed response", async () => {
    const k = key();
    await enroll(k);
    const { b, options, res } = await signInWith(k);
    expect(res.status).toBe(200);
    // The challenge was used up, so the same answer can't be sent again
    expect((await b.postJson("/oauth/passkey/verify", k.assertion(options))).status).toBe(400);
  });

  it("refuses a response for another browser's challenge", async () => {
    const k = key();
    await enroll(k);
    const options = await json(await browser().postJson("/oauth/passkey/options", authorizeParams));
    expect((await browser().postJson("/oauth/passkey/verify", k.assertion(options))).status).toBe(400);
  });

  it("refuses a response made for another site", async () => {
    const k = key();
    await enroll(k);
    const b = browser();
    const options = await json(await b.postJson("/oauth/passkey/options", authorizeParams));
    expect((await b.postJson("/oauth/passkey/verify", k.assertion(options, { origin: "https://evil.example" }))).status).toBe(400);
  });

  it("refuses a response made inside a frame", async () => {
    const k = key();
    await enroll(k);
    const b = browser();
    const options = await json(await b.postJson("/oauth/passkey/options", authorizeParams));
    expect((await b.postJson("/oauth/passkey/verify", k.assertion(options, { crossOrigin: true }))).status).toBe(400);
  });

  it("refuses an expired challenge", async () => {
    const k = key();
    await enroll(k);
    const b = browser();
    const options = await json(await b.postJson("/oauth/passkey/options", authorizeParams));
    clock += 6 * 60 * 1000;
    expect((await b.postJson("/oauth/passkey/verify", k.assertion(options))).status).toBe(400);
  });

  it("refuses a passkey that was never added", async () => {
    await enroll(key());
    const b = browser();
    const options = await json(await b.postJson("/oauth/passkey/options", authorizeParams));
    expect((await b.postJson("/oauth/passkey/verify", key().assertion(options))).status).toBe(400);
  });

  it("refuses a forged signature", async () => {
    const k = key();
    await enroll(k);
    const b = browser();
    const options = await json(await b.postJson("/oauth/passkey/options", authorizeParams));
    const assertion = k.assertion(options);
    assertion.response.signature = key().assertion(options).response.signature;
    expect((await b.postJson("/oauth/passkey/verify", assertion)).status).toBe(400);
  });

  it("refuses a sign-in without Face ID or Touch ID", async () => {
    const k = key();
    await enroll(k);
    k.skipUserVerification();
    const b = browser();
    const options = await json(await b.postJson("/oauth/passkey/options", authorizeParams));
    expect((await b.postJson("/oauth/passkey/verify", k.assertion(options))).status).toBe(400);
  });

  it("refuses a response whose user handle is someone else's", async () => {
    const k = key();
    await enroll(k);
    const b = browser();
    const options = await json(await b.postJson("/oauth/passkey/options", authorizeParams));
    const res = await b.postJson("/oauth/passkey/verify", k.assertion(options, { userHandle: randomBytes(32).toString("base64url") }));
    expect(res.status).toBe(400);
  });

  it("refuses a counter that went backwards, which means a cloned passkey", async () => {
    const k = key();
    await enroll(k);
    const first = browser();
    const second = browser();
    const older = k.assertion(await json(await first.postJson("/oauth/passkey/options", authorizeParams)));
    const newer = k.assertion(await json(await second.postJson("/oauth/passkey/options", authorizeParams)));
    await json(await second.postJson("/oauth/passkey/verify", newer));
    expect((await first.postJson("/oauth/passkey/verify", older)).status).toBe(400);
  });

  it("blocks an address after repeated failures", async () => {
    const k = key();
    await enroll(k);
    for (let i = 0; i < 10; i++) {
      expect((await browser().postJson("/oauth/passkey/verify", { id: "x" })).status).toBe(400);
    }
    expect((await browser().postJson("/oauth/passkey/options", authorizeParams)).status).toBe(429);
    clock += 16 * 60 * 1000;
    expect((await signInWith(k)).res.status).toBe(200);
  });

  it("limits how many sign-ins one address can start", async () => {
    await enroll(key());
    for (let i = 0; i < 30; i++) {
      expect((await browser().postJson("/oauth/passkey/options", authorizeParams)).status).toBe(200);
    }
    expect((await browser().postJson("/oauth/passkey/options", authorizeParams)).status).toBe(429);
  });
});

describe("removing a passkey", () => {
  it("signs out the apps it approved, straight away", async () => {
    const phone = key();
    const laptop = key();
    await enroll(phone, "iPhone");
    await enroll(laptop, "Laptop");
    const fromPhone = await getTokens(phone);
    const fromLaptop = await getTokens(laptop);

    const id = passkeys.list().find((p) => p.name === "iPhone")!.id;
    expect(runPasskeysCommand(["remove", id.slice(0, 10)], passkeys, ORIGIN).code).toBe(0);

    expect((await initialize(fromPhone.access_token)).status).toBe(401);
    const refresh = await fetch(base + "/oauth/token", {
      method: "POST",
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: fromPhone.refresh_token }),
    });
    expect(refresh.status).toBe(400);
    expect((await initialize(fromLaptop.access_token)).status).toBe(200);
  });

  it("works when the command runs in another process", async () => {
    const k = key();
    await enroll(k);
    const { access_token } = await getTokens(k);
    // A second store on the same file stands in for the command line
    const other = new PasskeyStore(join(dir, "passkeys.json"), () => clock);
    other.remove(other.list()[0].id);
    expect((await initialize(access_token)).status).toBe(401);
  });

  it("voids codes it approved that haven't been exchanged yet", async () => {
    const k = key();
    await enroll(k);
    const { redirect } = await json((await signInWith(k)).res);
    passkeys.remove(passkeys.list()[0].id);
    const res = await fetch(base + "/oauth/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: new URL(redirect).searchParams.get("code")!,
        code_verifier: verifier,
      }),
    });
    expect(res.status).toBe(400);
  });
});

describe("switching from password sign-in", () => {
  it("signs out clients that signed in with the password", async () => {
    await stop();
    await start({ signIn: "password", password: "correct horse battery staple" });
    const signIn = await fetch(base + "/oauth/authorize", {
      method: "POST",
      redirect: "manual",
      body: new URLSearchParams({ ...authorizeParams, password: "correct horse battery staple" }),
    });
    const code = new URL(signIn.headers.get("location")!).searchParams.get("code")!;
    const { access_token } = await json(
      await fetch(base + "/oauth/token", {
        method: "POST",
        body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier }),
      }),
    );
    expect((await initialize(access_token)).status).toBe(200);

    await stop();
    await start({ signIn: "passkey", password: "correct horse battery staple" });
    expect((await initialize(access_token)).status).toBe(401);
  });

  it("lets a passkey be added before passkey sign-in is turned on", async () => {
    await stop();
    await start({ signIn: "password", password: "correct horse battery staple" });
    await enroll(key());
    expect(passkeys.count).toBe(1);
    // ...but it can't sign in until signIn is "passkey"
    expect((await browser().postJson("/oauth/passkey/options", authorizeParams)).status).toBe(404);
  });
});
