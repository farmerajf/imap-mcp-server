import { createHash } from "node:crypto";

// Shared by the password and passkey sign-in pages.

export const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Where an authorization code will go, in words for the sign-in page. */
export function describeDestination(redirectUri: string): string {
  const { host, hostname } = new URL(redirectUri);
  return LOOPBACK_HOSTS.includes(hostname) ? `an app on this device (${host})` : host;
}

export const PAGE_STYLES = `
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
           background: #f5f5f5; display: flex; align-items: center;
           justify-content: center; min-height: 100vh; }
    .card { background: white; border-radius: 12px; padding: 2rem;
            box-shadow: 0 4px 24px rgba(0,0,0,.08); width: 100%; max-width: 360px; }
    h1 { font-size: 1.2rem; margin-bottom: .25rem; }
    p  { font-size: .875rem; color: #666; margin-bottom: 1.5rem; }
    strong { color: #111; overflow-wrap: anywhere; }
    label { display: block; font-size: .875rem; font-weight: 500; margin-bottom: .4rem; }
    input[type=password] { width: 100%; padding: .6rem .8rem; border: 1px solid #ddd;
                           border-radius: 8px; font-size: 1rem; outline: none; }
    input[type=password]:focus { border-color: #6366f1; box-shadow: 0 0 0 3px rgba(99,102,241,.15); }
    .error { color: #dc2626; font-size: .875rem; margin-bottom: 1rem; }
    button { width: 100%; margin-top: 1rem; padding: .65rem; background: #6366f1;
             color: white; border: none; border-radius: 8px; font-size: 1rem;
             cursor: pointer; font-weight: 500; }
    button:hover { background: #4f46e5; }
    button:disabled { opacity: .6; cursor: default; }
    .status { font-size: .875rem; color: #444; margin: 1rem 0 0; }`;
export const PAGE_STYLES_HASH = createHash("sha256").update(PAGE_STYLES).digest("base64");

/**
 * For pages whose scripts post back here. The site-wide "no-referrer" can make
 * a browser send "Origin: null" on those posts, which the passkey routes
 * refuse. "same-origin" still tells other sites nothing.
 */
export const SCRIPTED_PAGE_REFERRER_POLICY = "same-origin";
