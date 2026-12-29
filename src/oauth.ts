import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import express, { type RequestHandler, type Response, type Router } from "express";
import type { Config } from "./config.js";
import { LOOPBACK_HOSTS, SCRIPTED_PAGE_REFERRER_POLICY } from "./pages.js";
import { createPasskeyRouter, passkeySite, renderPasskeySignInPage } from "./passkey-auth.js";
import type { PasskeyStore } from "./passkeys.js";
import type { TokenStore } from "./tokens.js";

const CODE_TTL_MS = 5 * 60 * 1000;

// Where an authorization code may be delivered. Anyone can send a sign-in link
// to this server, so an open redirect_uri would hand mailbox access to whoever
// wrote the link as soon as the passkey was used.
export const HOSTED_REDIRECT_URIS = [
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
    redirectUri.length > 512 ||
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

interface PendingCode {
  codeChallenge: string;
  redirectUri: string;
  clientId: string;
  expires: number;
  /** The passkey that approved the request */
  credentialId: string;
}

// Unredeemed codes are dropped once there are this many, oldest first, so
// sign-ins that are never finished can't use up memory.
const MAX_PENDING_CODES = 100;

export function createOAuth(
  config: Config,
  tokens: TokenStore,
  passkeys: PasskeyStore,
  now: () => number = Date.now,
): { router: Router; requireToken: RequestHandler } {
  const base = passkeySite(config).origin;
  const pendingCodes = new Map<string, PendingCode>();
  const router = express.Router();

  /** Make a single-use authorization code and return the address to send the browser to. */
  function issueCode(params: AuthorizeParams, credentialId: string): string {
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
      credentialId,
    });
    const dest = new URL(params.redirectUri);
    dest.searchParams.set("code", code);
    if (params.state) dest.searchParams.set("state", params.state);
    return dest.toString();
  }

  // --- Discovery ---

  router.get("/.well-known/oauth-protected-resource", (_req, res) => {
    res.json({ resource: base, authorization_servers: [base] });
  });

  router.get("/.well-known/oauth-authorization-server", (_req, res) => {
    res.json({
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      revocation_endpoint: `${base}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
    });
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

  // --- Authorization endpoint: show the passkey page ---

  /** Validate the request, answering it with an error and returning null if it's bad. */
  function readAuthorizeParams(source: unknown, res: Response): AuthorizeParams | null {
    const check = checkAuthorizeParams(source, config.allowedRedirectUris);
    if (check.ok) return check.params;
    res.status(check.status).type("text/plain").send(check.message);
    return null;
  }

  router.get("/oauth/authorize", (req, res) => {
    const params = readAuthorizeParams(req.query, res);
    if (!params) return;
    const page = renderPasskeySignInPage(params, passkeys.count > 0);
    res
      .status(200)
      .set({ "Content-Security-Policy": page.csp, "Referrer-Policy": SCRIPTED_PAGE_REFERRER_POLICY })
      .type("html")
      .send(page.html);
  });

  router.use(
    createPasskeyRouter({
      config,
      store: passkeys,
      now,
      checkAuthorize: (source) => checkAuthorizeParams(source, config.allowedRedirectUris),
      issueCode,
    }),
  );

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
      if (!passkeys.has(pending.credentialId)) {
        console.warn("[oauth] Rejected authorization code: its passkey was removed");
        return void invalidGrant();
      }
      issued = tokens.issue(pending.clientId, pending.credentialId);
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

  // Lets a client end its own access, e.g. when it is disconnected (RFC 7009).
  // The answer is the same for unknown tokens, so it reveals nothing.
  router.post("/oauth/revoke", (req, res) => {
    tokens.revoke(stringParams(req.body).token ?? "");
    res.status(200).end();
  });

  const requireToken: RequestHandler = (req, res, next) => {
    const token = /^Bearer (\S+)$/i.exec(req.get("authorization") ?? "")?.[1];
    const grantId = token && tokens.findGrant(token);
    if (grantId) {
      res.locals.grantId = grantId;
      return next();
    }

    console.warn(`[http] Unauthorized request from ${req.ip}`);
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
