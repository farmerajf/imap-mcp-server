import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import express, { type Request, type Response, type Router } from "express";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { decodeAttestationObject, isoBase64URL } from "@simplewebauthn/server/helpers";
import { isPasskeyOrigin, type Config } from "./config.js";
import { LoginLimiter } from "./login-limiter.js";
import type { AuthorizeCheck, AuthorizeParams } from "./oauth.js";
import { describeDestination, escapeHtml, PAGE_STYLES, PAGE_STYLES_HASH, SCRIPTED_PAGE_REFERRER_POLICY } from "./pages.js";
import { MAX_PASSKEYS, type PasskeyStore } from "./passkeys.js";

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const CEREMONY_TIMEOUT_MS = 2 * 60 * 1000;
// Browsers drop cookies over 4096 bytes, name and attributes included
const MAX_COOKIE_LENGTH = 3800;
// ES256 and RS256 cover iCloud Keychain, Google, Windows Hello and security keys
const ALGORITHMS = [-7, -257];
const COOKIE = "imap-mcp-passkey";
const RP_NAME = "IMAP MCP";

const MINUTE = 60 * 1000;
// Starting a sign-in only costs a little memory, so allow a fair number.
const START_LIMIT = { max: 30, windowMs: 15 * MINUTE };
// A passkey can't be guessed, so a failed check is a bug, a cancelled retry or
// an attack. There is no global limit: it would only let a stranger lock you out.
const FAILURE_LIMIT = { max: 10, windowMs: 15 * MINUTE };

interface PendingSignIn {
  kind: "sign-in";
  challenge: string;
  params: AuthorizeParams;
  expires: number;
}

interface PendingEnrollment {
  kind: "enroll";
  challenge: string;
  enrollmentHash: string;
  expires: number;
}

type Pending = PendingSignIn | PendingEnrollment;

export interface PasskeySite {
  origin: string;
  rpID: string;
}

export function passkeySite(config: Config): PasskeySite {
  if (!config.publicUrl || !isPasskeyOrigin(config.publicUrl)) {
    throw new Error("Signing in needs publicUrl set to the server's https address");
  }
  const url = new URL(config.publicUrl);
  return { origin: url.origin, rpID: url.hostname };
}

function scriptHash(script: string): string {
  return createHash("sha256").update(script).digest("base64");
}

function pageCsp(script: string): string {
  return [
    "default-src 'none'",
    `style-src 'sha256-${PAGE_STYLES_HASH}'`,
    `script-src 'sha256-${scriptHash(script)}'`,
    "connect-src 'self'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join("; ");
}

// Shared by both pages. The server sends options in WebAuthn's JSON form;
// browsers want ArrayBuffers, and back again for the response.
const SCRIPT_HELPERS = `
const decode = (v) => Uint8Array.from(atob(v.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - v.length % 4) % 4)), (c) => c.charCodeAt(0));
const encode = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
async function post(path, data) {
  const res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data), credentials: "same-origin" });
  let body = {};
  try { body = await res.json(); } catch {}
  if (!res.ok) throw new Error(body.error_description || "Something went wrong. Please try again.");
  return body;
}
function serialize(cred) {
  const r = cred.response;
  const response = { clientDataJSON: encode(r.clientDataJSON) };
  for (const name of ["attestationObject", "authenticatorData", "signature", "userHandle"]) {
    if (r[name]) response[name] = encode(r[name]);
  }
  if (r.getTransports) response.transports = r.getTransports();
  return { id: cred.id, rawId: encode(cred.rawId), type: cred.type, response,
    clientExtensionResults: cred.getClientExtensionResults(), authenticatorAttachment: cred.authenticatorAttachment };
}
const status = document.getElementById("status");
const button = document.getElementById("go");
function supported() {
  return window.PublicKeyCredential && window.isSecureContext;
}
async function run(work) {
  button.disabled = true;
  status.textContent = "";
  try { await work(); }
  catch (e) { status.textContent = e && e.name === "NotAllowedError" ? "Passkey cancelled or not available. Try again when you're ready." : (e && e.message) || "Something went wrong."; }
  finally { button.disabled = false; }
}
if (!supported()) { button.disabled = true; status.textContent = "This browser can't use passkeys here. Open the page in Safari or Chrome over https."; }
`;

const SIGN_IN_SCRIPT = `${SCRIPT_HELPERS}
button.addEventListener("click", () => run(async () => {
  const form = document.getElementById("request");
  const request = Object.fromEntries(new FormData(form));
  const options = await post("/oauth/passkey/options", request);
  const publicKey = { ...options, challenge: decode(options.challenge),
    allowCredentials: (options.allowCredentials || []).map((c) => ({ ...c, id: decode(c.id) })) };
  const cred = await navigator.credentials.get({ publicKey });
  if (!cred) throw new Error("Passkey sign-in was cancelled.");
  const result = await post("/oauth/passkey/verify", serialize(cred));
  status.textContent = "Signed in. Returning to the app...";
  location.assign(result.redirect);
}));
`;

const ENROLL_SCRIPT = `${SCRIPT_HELPERS}
// The token is in the fragment so it never reaches a server log. Take it out
// of the address bar and history straight away.
const token = location.hash.slice(1);
history.replaceState(null, "", location.pathname);
if (!/^[A-Za-z0-9_-]{43}$/.test(token)) { button.disabled = true; status.textContent = "This link is incomplete. Make a new one with: npm run passkeys -- add"; }
button.addEventListener("click", () => run(async () => {
  const options = await post("/oauth/passkey/enroll/options", { token });
  const publicKey = { ...options, challenge: decode(options.challenge),
    user: { ...options.user, id: decode(options.user.id) },
    excludeCredentials: (options.excludeCredentials || []).map((c) => ({ ...c, id: decode(c.id) })) };
  const cred = await navigator.credentials.create({ publicKey });
  if (!cred) throw new Error("Passkey creation was cancelled.");
  const result = await post("/oauth/passkey/enroll/verify", serialize(cred));
  button.hidden = true;
  status.textContent = "Passkey \\u201c" + result.name + "\\u201d added. You can close this page.";
}));
`;

const SIGN_IN_CSP = pageCsp(SIGN_IN_SCRIPT);
const ENROLL_CSP = pageCsp(ENROLL_SCRIPT);

function pageShell(title: string, body: string, script: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>${PAGE_STYLES}</style>
</head>
<body>
  <div class="card">
    <h1>IMAP MCP</h1>
    ${body}
    <p class="status" id="status" role="status"></p>
  </div>
  <script>${script}</script>
</body>
</html>`;
}

/** The authorization page. Nothing on it is secret. */
export function renderPasskeySignInPage(params: AuthorizeParams, hasPasskeys: boolean): { html: string; csp: string } {
  const destination = escapeHtml(describeDestination(params.redirectUri));
  const body = hasPasskeys
    ? `<p>Sign in with your passkey to give <strong>${destination}</strong> full access to your email. Only continue if you started this yourself.</p>
    <form id="request">
      <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}">
      <input type="hidden" name="state" value="${escapeHtml(params.state)}">
      <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}">
      <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}">
    </form>
    <button type="button" id="go">Sign in with a passkey</button>`
    : `<p>No passkeys have been added yet. On the computer running this server, run <strong>npm run passkeys -- add</strong> and open the link it prints.</p>
    <button type="button" id="go" hidden></button>`;
  return { html: pageShell("IMAP MCP: Authorize", body, SIGN_IN_SCRIPT), csp: SIGN_IN_CSP };
}

export function renderEnrollPage(): { html: string; csp: string } {
  const body = `<p>Create a passkey that can give apps access to your email. Only continue if you made this link yourself in the last few minutes.</p>
    <button type="button" id="go">Create a passkey</button>`;
  return { html: pageShell("IMAP MCP: Add a passkey", body, ENROLL_SCRIPT), csp: ENROLL_CSP };
}

function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.get("cookie") ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return undefined;
}

function sendError(res: Response, status: number, description: string) {
  res.status(status).json({ error: status === 429 ? "slow_down" : "invalid_request", error_description: description });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const isB64url = (v: unknown, max = 4096): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= max && /^[A-Za-z0-9_-]+$/.test(v);

/** Check the shape before any parsing library sees it. */
function credentialShape(body: unknown, fields: string[]): body is { id: string; rawId: string; type: string; response: Record<string, unknown> } {
  if (!isRecord(body)) return false;
  const response = body.response;
  if (!isRecord(response)) return false;
  if (body.type !== "public-key" || !isB64url(body.id, 1024) || body.rawId !== body.id) return false;
  return fields.every((f) => isB64url(response[f], 16384));
}

/**
 * Reject responses made inside a frame on another site. The library only
 * checks this when the browser reports the top origin, which Safari doesn't.
 */
function isCrossOrigin(clientDataJSON: string): boolean {
  try {
    const data = JSON.parse(isoBase64URL.toUTF8String(clientDataJSON)) as { crossOrigin?: unknown };
    return data.crossOrigin === true;
  } catch {
    return true;
  }
}

export interface PasskeyRouterOptions {
  config: Config;
  store: PasskeyStore;
  now: () => number;
  checkAuthorize: (source: unknown) => AuthorizeCheck;
  issueCode: (params: AuthorizeParams, credentialId: string) => string;
}

export function createPasskeyRouter(options: PasskeyRouterOptions): Router {
  const { config, store, now, checkAuthorize, issueCode } = options;
  const site = passkeySite(config);
  const router = express.Router();
  // Ceremonies in progress live in a signed cookie, not in memory, so a flood of
  // unfinished sign-ins can't push out a real one. The key lasts until restart.
  const cookieKey = randomBytes(32);
  // Challenges that have been answered correctly, kept until they expire
  const answered = new Map<string, number>();
  const starts = new LoginLimiter(now, START_LIMIT);
  const failures = new LoginLimiter(now, FAILURE_LIMIT);
  const secureCookie = site.origin.startsWith("https:");
  const cookieName = secureCookie ? `__Host-${COOKIE}` : COOKIE;

  function setCookie(res: Response, value: string, maxAgeMs: number) {
    res.append(
      "Set-Cookie",
      `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(maxAgeMs / 1000)}${secureCookie ? "; Secure" : ""}`,
    );
  }

  const signature = (payload: string) => createHmac("sha256", cookieKey).update(payload).digest();

  /** Start a ceremony by giving this browser its signed details. False if they don't fit in a cookie. */
  function begin(res: Response, entry: Pending): boolean {
    const payload = Buffer.from(JSON.stringify(entry)).toString("base64url");
    const value = `${payload}.${signature(payload).toString("base64url")}`;
    if (value.length > MAX_COOKIE_LENGTH) return false;
    setCookie(res, value, CHALLENGE_TTL_MS);
    return true;
  }

  /** Read the ceremony this browser started, and clear its cookie. */
  function take<K extends Pending["kind"]>(req: Request, res: Response, kind: K): Extract<Pending, { kind: K }> | null {
    const [payload, mac, ...rest] = (readCookie(req, cookieName) ?? "").split(".");
    setCookie(res, "", 0);
    if (!payload || !mac || rest.length > 0) return null;
    const expected = signature(payload);
    const actual = Buffer.from(mac, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    const entry = JSON.parse(Buffer.from(payload, "base64url").toString()) as Pending;
    if (entry.kind !== kind || now() >= entry.expires) return null;
    return entry as Extract<Pending, { kind: K }>;
  }

  /** Use up a challenge that was answered correctly. False if it already was. */
  function claimChallenge(entry: Pending): boolean {
    for (const [challenge, expires] of answered) {
      if (now() >= expires) answered.delete(challenge);
    }
    if (answered.has(entry.challenge)) return false;
    answered.set(entry.challenge, entry.expires);
    return true;
  }

  // Every passkey route: our own pages only, JSON only, and never cached.
  // Requiring JSON means another site's form can't post here without a
  // CORS preflight, which this server never approves.
  router.use("/oauth/passkey", (req, res, next) => {
    if (req.method === "POST") {
      if (req.get("origin") !== site.origin || !req.is("application/json")) {
        console.warn(`[passkey] Refused a request from another site (${req.get("origin") ?? "no origin"})`);
        return void sendError(res, 403, "This request must come from the sign-in page.");
      }
      if (failures.isBlocked(req.ip ?? "unknown")) {
        console.warn(`[passkey] Too many failed attempts, refusing ${req.ip}`);
        return void sendError(res, 429, "Too many failed attempts. Please try again later.");
      }
    }
    next();
  });

  const fail = (req: Request, res: Response, status: number, description: string, log: string) => {
    failures.recordFailure(req.ip ?? "unknown");
    console.warn(`[passkey] ${log} (from ${req.ip})`);
    sendError(res, status, description);
  };

  // --- Sign-in ---

  router.post("/oauth/passkey/options", async (req, res) => {
    const ip = req.ip ?? "unknown";
    if (starts.isBlocked(ip)) return void sendError(res, 429, "Too many sign-in attempts. Please try again later.");
    starts.recordFailure(ip);
    const check = checkAuthorize(req.body);
    if (!check.ok) return void sendError(res, check.status, check.message);
    if (store.count === 0) return void sendError(res, 409, "No passkeys have been added yet.");

    // No allowCredentials: passkeys are discoverable, and leaving them out
    // means the page doesn't hand credential IDs to whoever opens it.
    const opts = await generateAuthenticationOptions({
      rpID: site.rpID,
      userVerification: "required",
      timeout: CEREMONY_TIMEOUT_MS,
    });
    const begun = begin(res, { kind: "sign-in", challenge: opts.challenge, params: check.params, expires: now() + CHALLENGE_TTL_MS });
    if (!begun) return void sendError(res, 400, "Missing or invalid parameters");
    res.json(opts);
  });

  router.post("/oauth/passkey/verify", async (req, res) => {
    const entry = take(req, res, "sign-in");
    if (!entry) return void fail(req, res, 400, "This sign-in expired. Please start again.", "Sign-in with no matching challenge");

    const body: unknown = req.body;
    if (!credentialShape(body, ["clientDataJSON", "authenticatorData", "signature"])) {
      return void fail(req, res, 400, "The passkey could not be verified.", "Malformed sign-in response");
    }
    const passkey = store.get(body.id);
    const userHandle = body.response.userHandle;
    if (!passkey || (userHandle !== undefined && userHandle !== store.userId)) {
      return void fail(req, res, 400, "The passkey could not be verified.", "Unknown passkey");
    }
    if (isCrossOrigin(body.response.clientDataJSON as string)) {
      return void fail(req, res, 400, "The passkey could not be verified.", "Cross-origin sign-in response");
    }

    let newCounter: number;
    try {
      const result = await verifyAuthenticationResponse({
        response: body as unknown as AuthenticationResponseJSON,
        expectedChallenge: entry.challenge,
        expectedOrigin: site.origin,
        expectedRPID: site.rpID,
        requireUserVerification: true,
        credential: {
          id: passkey.id,
          publicKey: isoBase64URL.toBuffer(passkey.publicKey),
          counter: passkey.counter,
          transports: passkey.transports,
        },
      });
      if (!result.verified || !result.authenticationInfo.userVerified) throw new Error("not verified");
      newCounter = result.authenticationInfo.newCounter;
    } catch {
      return void fail(req, res, 400, "The passkey could not be verified.", `Failed check for passkey "${passkey.name}"`);
    }
    // Counters stay at 0 for iCloud Keychain, so this is what stops a replay
    if (!claimChallenge(entry)) {
      return void fail(req, res, 400, "This sign-in was already used. Please start again.", "Replayed sign-in response");
    }
    if (!store.recordUse(passkey.id, passkey.counter, newCounter)) {
      return void fail(req, res, 409, "This sign-in was already used. Please start again.", "Passkey counter changed during sign-in");
    }

    failures.recordSuccess(req.ip ?? "unknown");
    const redirect = issueCode(entry.params, passkey.id);
    console.log(`[passkey] Passkey "${passkey.name}" accepted from ${req.ip}, redirecting to ${new URL(redirect).host}`);
    res.json({ redirect });
  });

  // --- Adding a passkey, with a one-time link from `npm run passkeys -- add` ---

  router.get("/oauth/passkey/enroll", (_req, res) => {
    const page = renderEnrollPage();
    res
      .status(200)
      .set({ "Content-Security-Policy": page.csp, "Referrer-Policy": SCRIPTED_PAGE_REFERRER_POLICY })
      .type("html")
      .send(page.html);
  });

  router.post("/oauth/passkey/enroll/options", async (req, res) => {
    const token = isRecord(req.body) && typeof req.body.token === "string" ? req.body.token : "";
    const enrollment = store.findEnrollment(token);
    if (!enrollment) {
      return void fail(req, res, 403, "This link is invalid, expired or already used. Make a new one with: npm run passkeys -- add", "Invalid enrollment link");
    }
    const existing = store.list();
    if (existing.length >= MAX_PASSKEYS) {
      return void sendError(res, 409, `There are already ${MAX_PASSKEYS} passkeys. Remove one first.`);
    }
    const opts = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID: site.rpID,
      userID: isoBase64URL.toBuffer(store.userId),
      userName: `IMAP MCP (${site.rpID})`,
      userDisplayName: "IMAP MCP",
      attestationType: "none",
      supportedAlgorithmIDs: ALGORITHMS,
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      excludeCredentials: existing.map((p) => ({ id: p.id, transports: p.transports })),
      timeout: CEREMONY_TIMEOUT_MS,
    });
    begin(res, { kind: "enroll", challenge: opts.challenge, enrollmentHash: enrollment.hash, expires: now() + CHALLENGE_TTL_MS });
    res.json(opts);
  });

  router.post("/oauth/passkey/enroll/verify", async (req, res) => {
    const entry = take(req, res, "enroll");
    if (!entry) return void fail(req, res, 400, "This step expired. Open the link again.", "Enrollment with no matching challenge");

    const body: unknown = req.body;
    if (!credentialShape(body, ["clientDataJSON", "attestationObject"])) {
      return void fail(req, res, 400, "The passkey could not be verified.", "Malformed enrollment response");
    }
    if (isCrossOrigin(body.response.clientDataJSON as string)) {
      return void fail(req, res, 400, "The passkey could not be verified.", "Cross-origin enrollment response");
    }
    // We asked for no attestation, and browsers honour that. Refusing anything
    // else keeps the library's certificate-chain code out of reach.
    try {
      const attestation = decodeAttestationObject(isoBase64URL.toBuffer(body.response.attestationObject as string));
      if (attestation.get("fmt") !== "none") throw new Error("attestation");
    } catch {
      return void fail(req, res, 400, "The passkey could not be verified.", "Enrollment with unexpected attestation");
    }

    let credential;
    try {
      const result = await verifyRegistrationResponse({
        response: body as unknown as RegistrationResponseJSON,
        expectedChallenge: entry.challenge,
        expectedOrigin: site.origin,
        expectedRPID: site.rpID,
        requireUserVerification: true,
        supportedAlgorithmIDs: ALGORITHMS,
      });
      if (!result.verified || !result.registrationInfo.userVerified) throw new Error("not verified");
      credential = result.registrationInfo.credential;
      if (credential.id !== body.id) throw new Error("id mismatch");
    } catch {
      return void fail(req, res, 400, "The passkey could not be verified.", "Failed enrollment check");
    }

    if (!claimChallenge(entry)) {
      return void fail(req, res, 400, "This step was already used. Open the link again.", "Replayed enrollment response");
    }
    const outcome = store.addPasskey(entry.enrollmentHash, {
      id: credential.id,
      publicKey: isoBase64URL.fromBuffer(credential.publicKey),
      counter: credential.counter,
      transports: (credential.transports ?? []).filter((t): t is string => typeof t === "string").slice(0, 8),
    });
    if (outcome === "enrollment-used") return void sendError(res, 403, "This link was already used or has expired.");
    if (outcome === "full") return void sendError(res, 409, `There are already ${MAX_PASSKEYS} passkeys. Remove one first.`);
    if (outcome === "duplicate") return void sendError(res, 409, "That passkey was already added.");

    const added = store.get(credential.id)!;
    console.log(`[passkey] Added passkey "${added.name}" from ${req.ip}`);
    res.json({ name: added.name });
  });

  return router;
}
