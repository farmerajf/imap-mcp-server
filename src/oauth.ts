import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import express, { type Request, type RequestHandler, type Response, type Router } from "express";
import type { Config } from "./config.js";
import { LoginLimiter } from "./login-limiter.js";
import { describeDestination, escapeHtml, LOOPBACK_HOSTS, PAGE_STYLES, PAGE_STYLES_HASH, SCRIPTED_PAGE_REFERRER_POLICY } from "./pages.js";
import { createPasskeyRouter, renderPasskeySignInPage } from "./passkey-auth.js";
import type { PasskeyStore } from "./passkeys.js";
import type { TokenStore } from "./tokens.js";

const CODE_TTL_MS = 5 * 60 * 1000;

// Where an authorization code may be delivered. Anyone can send a sign-in link
// to this server, so an open redirect_uri would hand mailbox access to whoever
// wrote the link as soon as the password was typed.
const HOSTED_REDIRECT_URIS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
];
const CHATGPT_CONNECTOR_REDIRECT = /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]+$/;

function isLoopbackRedirect(uri: string): boolean {
  if (!URL.canParse(uri)) return false;
  const url = new URL(uri);
  // Any port and path: native apps listen on a random port (RFC 8252)
  return (
    url.protocol === "http:" &&
    LOOPBACK_HOSTS.includes(url.hostname) &&
    !url.username &&
    !url.password &&
    !url.hash
  );
}

export function isAllowedRedirectUri(uri: string, extra: string[] = []): boolean {
  return (
    HOSTED_REDIRECT_URIS.includes(uri) ||
    extra.includes(uri) ||
    CHATGPT_CONNECTOR_REDIRECT.test(uri) ||
    isLoopbackRedirect(uri)
  );
}


/** Hashing first gives equal lengths, which timingSafeEqual needs. */
function secretsMatch(a: string, b: string): boolean {
  const digest = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(a), digest(b));
}

/** Read string parameters, ignoring anything a client sent as an array or object. */
export function stringParams(source: unknown): Record<string, string | undefined> {
  if (!source || typeof source !== "object") return {};
  return Object.fromEntries(
    Object.entries(source).filter(([, value]) => typeof value === "string"),
  );
}

export function externalBase(req: Request, config: Config): string {
  if (config.publicUrl) return new URL(config.publicUrl).origin;
  const host = req.get("host") ?? "";
  if (!/^[A-Za-z0-9.\-:[\]]+$/.test(host)) return `http://localhost:${config.port}`;
  return `${req.protocol}://${host}`;
}


export interface AuthorizeParams {
  redirectUri: string;
  state: string;
  codeChallenge: string;
  clientId: string;
}


export type AuthorizeCheck =
  | { ok: true; params: AuthorizeParams }
  | { ok: false; status: number; message: string };

/** Validate an authorization request's parameters, without answering it. */
export function checkAuthorizeParams(source: unknown, extraRedirectUris: string[] = []): AuthorizeCheck {
  const params = stringParams(source);
  const redirectUri = params.redirect_uri ?? "";
  const codeChallenge = params.code_challenge ?? "";
  // Never redirect to an unverified address, not even to report an error
  if (!isAllowedRedirectUri(redirectUri, extraRedirectUris)) {
    console.warn("[oauth] Rejected authorization: redirect URI is not allowed");
    return {
      ok: false,
      status: 400,
      message: "This redirect_uri is not allowed. If you trust it, add it to allowedRedirectUris in config.json.",
    };
  }
  if (
    !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge) ||
    (params.code_challenge_method ?? "S256") !== "S256" ||
    (params.response_type ?? "code") !== "code" ||
    (params.state ?? "").length > 1024 ||
    (params.client_id ?? "").length > 256
  ) {
    return { ok: false, status: 400, message: "Missing or invalid parameters" };
  }
  return {
    ok: true,
    params: { redirectUri, codeChallenge, state: params.state ?? "", clientId: params.client_id ?? "" },
  };
}

function renderAuthPage(params: AuthorizeParams, error?: string): string {
  const destination = describeDestination(params.redirectUri);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>IMAP MCP: Authorize</title>
  <style>${PAGE_STYLES}</style>
</head>
<body>
  <div class="card">
    <h1>IMAP MCP</h1>
    <p>Enter your password to give <strong>${escapeHtml(destination)}</strong> full access to your email. Only continue if you started this yourself.</p>
    ${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}">
      <input type="hidden" name="state" value="${escapeHtml(params.state)}">
      <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}">
      <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}">
      <label for="password">Password</label>
      <input type="password" id="password" name="password" autofocus autocomplete="current-password">
      <button type="submit">Authorize</button>
    </form>
  </div>
</body>
</html>`;
}

interface PendingCode {
  codeChallenge: string;
  redirectUri: string;
  clientId: string;
  expires: number;
  /** The passkey that approved the request, when passkeys are in use */
  credentialId?: string;
}

// Unredeemed codes are dropped once there are this many, oldest first, so
// sign-ins that are never finished can't use up memory.
const MAX_PENDING_CODES = 100;

export function createOAuth(
  config: Config,
  tokens: TokenStore,
  now: () => number = Date.now,
  passkeys?: PasskeyStore,
): { router: Router; requireToken: RequestHandler } {
  const usePasskeys = config.signIn === "passkey";
  if (usePasskeys && !passkeys) throw new Error("Passkey sign-in needs a passkey store");
  const pendingCodes = new Map<string, PendingCode>();
  const limiter = new LoginLimiter(now);
  const router = express.Router();

  /** Make a single-use authorization code and return the address to send the browser to. */
  function issueCode(params: AuthorizeParams, credentialId?: string): string {
    for (const [key, pending] of pendingCodes) {
      if (now() >= pending.expires) pendingCodes.delete(key);
    }
    while (pendingCodes.size >= MAX_PENDING_CODES) {
      pendingCodes.delete(pendingCodes.keys().next().value!);
    }
    const code = randomBytes(32).toString("hex");
    pendingCodes.set(code, {
      codeChallenge: params.codeChallenge,
      redirectUri: params.redirectUri,
      clientId: params.clientId,
      expires: now() + CODE_TTL_MS,
      ...(credentialId !== undefined ? { credentialId } : {}),
    });
    const dest = new URL(params.redirectUri);
    dest.searchParams.set("code", code);
    if (params.state) dest.searchParams.set("state", params.state);
    return dest.toString();
  }

  // --- Discovery ---

  router.get("/.well-known/oauth-protected-resource", (req, res) => {
    const base = externalBase(req, config);
    res.json({ resource: base, authorization_servers: [base] });
  });

  router.get("/.well-known/oauth-authorization-server", (req, res) => {
    const base = externalBase(req, config);
    res.json({
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  });

  router.use("/oauth", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.use("/oauth", express.json({ limit: "16kb" }), express.urlencoded({ extended: false, limit: "16kb" }));

  // Dynamic client registration (RFC 7591). Nothing is stored: every client is
  // public, and what protects the flow is the redirect allowlist plus PKCE.
  router.post("/oauth/register", (req, res) => {
    const body = (req.body ?? {}) as { redirect_uris?: unknown; client_name?: unknown };
    const requested = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    const redirectUris = requested.filter(
      (uri): uri is string =>
        typeof uri === "string" && isAllowedRedirectUri(uri, config.allowedRedirectUris),
    );
    if (redirectUris.length === 0) {
      console.warn("[oauth] Rejected registration: no allowed redirect URI");
      res.status(400).json({
        error: "invalid_redirect_uri",
        error_description: "Add the redirect URI to allowedRedirectUris in config.json to allow it",
      });
      return;
    }
    res.status(201).json({
      client_id: randomBytes(16).toString("hex"),
      client_id_issued_at: Math.floor(now() / 1000),
      ...(typeof body.client_name === "string" ? { client_name: body.client_name } : {}),
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  });

  // --- Authorization endpoint: show password form, then redirect with code ---

  /** Validate the request, answering it with an error and returning null if it's bad. */
  function readAuthorizeParams(source: unknown, res: Response): AuthorizeParams | null {
    const check = checkAuthorizeParams(source, config.allowedRedirectUris);
    if (check.ok) return check.params;
    res.status(check.status).type("text/plain").send(check.message);
    return null;
  }

  function sendAuthPage(res: Response, status: number, params: AuthorizeParams, error?: string) {
    res
      .status(status)
      .set(
        "Content-Security-Policy",
        `default-src 'none'; style-src 'sha256-${PAGE_STYLES_HASH}'; frame-ancestors 'none'; base-uri 'none'`,
      )
      .type("html")
      .send(renderAuthPage(params, error));
  }

  router.get("/oauth/authorize", (req, res) => {
    const params = readAuthorizeParams(req.query, res);
    if (!params) return;
    if (!usePasskeys) return void sendAuthPage(res, 200, params);
    const page = renderPasskeySignInPage(params, passkeys!.count > 0);
    res
      .status(200)
      .set({ "Content-Security-Policy": page.csp, "Referrer-Policy": SCRIPTED_PAGE_REFERRER_POLICY })
      .type("html")
      .send(page.html);
  });

  router.post("/oauth/authorize", (req, res) => {
    if (usePasskeys) {
      // Never accept a password when passkeys are on, even a correct one
      console.warn(`[oauth] Refused a password sign-in from ${req.ip}: passkeys are required`);
      res.status(403).type("text/plain").send("Password sign-in is turned off. Sign in with a passkey.");
      return;
    }
    const params = readAuthorizeParams(req.body, res);
    if (!params) return;

    const ip = req.ip ?? "unknown";
    // Checked before the password, so a correct guess is refused too
    if (limiter.isBlocked(ip)) {
      console.warn(`[oauth] Too many failed attempts, refusing ${ip}`);
      sendAuthPage(res, 429, params, "Too many failed attempts. Please try again later.");
      return;
    }
    if (!secretsMatch(stringParams(req.body).password ?? "", config.password)) {
      limiter.recordFailure(ip);
      console.warn(`[oauth] Failed authorization attempt from ${ip}`);
      sendAuthPage(res, 401, params, "Incorrect password. Please try again.");
      return;
    }
    limiter.recordSuccess(ip);

    const dest = issueCode(params);
    console.log(`[oauth] Password accepted from ${ip}, redirecting to ${new URL(dest).host}`);
    res.redirect(dest);
  });

  if (passkeys) {
    router.use(
      createPasskeyRouter({
        config,
        store: passkeys,
        now,
        signInEnabled: usePasskeys,
        checkAuthorize: (source) => checkAuthorizeParams(source, config.allowedRedirectUris),
        issueCode,
      }),
    );
  }

  // --- Token endpoint ---

  router.post("/oauth/token", (req, res) => {
    const params = stringParams(req.body);
    const invalidGrant = () => res.status(400).json({ error: "invalid_grant" });

    let issued;
    if (params.grant_type === "authorization_code") {
      const pending = pendingCodes.get(params.code ?? "");
      if (!pending) return void invalidGrant();
      // Single use, whether or not the rest of the request checks out
      pendingCodes.delete(params.code!);

      const digest = createHash("sha256").update(params.code_verifier ?? "").digest("base64url");
      if (
        now() >= pending.expires ||
        !secretsMatch(digest, pending.codeChallenge) ||
        (params.client_id ?? pending.clientId) !== pending.clientId ||
        (params.redirect_uri ?? pending.redirectUri) !== pending.redirectUri
      ) {
        console.warn("[oauth] Rejected authorization code");
        return void invalidGrant();
      }
      if (usePasskeys && (pending.credentialId === undefined || !passkeys!.has(pending.credentialId))) {
        console.warn("[oauth] Rejected authorization code: its passkey was removed");
        return void invalidGrant();
      }
      issued = tokens.issue(pending.clientId, undefined, pending.credentialId);
    } else if (params.grant_type === "refresh_token") {
      issued = tokens.refresh(params.refresh_token ?? "", params.client_id);
      if (!issued) return void invalidGrant();
    } else {
      res.status(400).json({ error: "unsupported_grant_type" });
      return;
    }

    res.json({
      access_token: issued.accessToken,
      token_type: "Bearer",
      expires_in: issued.expiresInSeconds,
      refresh_token: issued.refreshToken,
    });
  });

  const requireToken: RequestHandler = (req, res, next) => {
    const token = /^Bearer (\S+)$/i.exec(req.get("authorization") ?? "")?.[1];
    if (token && tokens.isValidAccessToken(token)) return next();

    console.warn(`[http] Unauthorized request from ${req.ip}`);
    const base = externalBase(req, config);
    res
      .status(401)
      .set(
        "WWW-Authenticate",
        `Bearer realm="${base}", resource_metadata="${base}/.well-known/oauth-protected-resource"`,
      )
      .json({ error: "Unauthorized" });
  };

  return { router, requireToken };
}
