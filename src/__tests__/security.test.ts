import { describe, it, expect } from "vitest";

// Mirror the pure logic from index.ts so we can test it without Express.

function extractBearerToken(authHeader: string | undefined): string | undefined {
  if (!authHeader) return undefined;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match?.[1];
}

function isOriginAllowed(
  origin: string | undefined,
  allowedOrigins: string[] | undefined,
): boolean {
  if (!allowedOrigins || allowedOrigins.length === 0) return true;
  if (!origin) return true; // headless/server-side clients have no Origin header
  return allowedOrigins.includes(origin);
}

// URL key is primary (Claude puts the key in the URL); Bearer header is a fallback.
function resolveApiKey(
  urlKey: string | undefined,
  authHeader: string | undefined,
): string | undefined {
  return urlKey ?? extractBearerToken(authHeader);
}

describe("extractBearerToken", () => {
  it("extracts token from a valid Authorization header", () => {
    expect(extractBearerToken("Bearer my-secret-key")).toBe("my-secret-key");
  });

  it("is case-insensitive on the Bearer prefix", () => {
    expect(extractBearerToken("bearer my-key")).toBe("my-key");
    expect(extractBearerToken("BEARER my-key")).toBe("my-key");
  });

  it("returns undefined for a missing header", () => {
    expect(extractBearerToken(undefined)).toBeUndefined();
  });

  it("returns undefined for non-Bearer schemes", () => {
    expect(extractBearerToken("Basic dXNlcjpwYXNz")).toBeUndefined();
  });

  it("handles tokens with special characters", () => {
    expect(extractBearerToken("Bearer abc-123_xyz.==")).toBe("abc-123_xyz.==");
  });
});

describe("isOriginAllowed", () => {
  it("allows everything when allowedOrigins is not configured", () => {
    expect(isOriginAllowed("https://evil.com", undefined)).toBe(true);
    expect(isOriginAllowed("https://evil.com", [])).toBe(true);
  });

  it("allows requests with no Origin header (headless/server-side clients)", () => {
    expect(isOriginAllowed(undefined, ["https://claude.ai"])).toBe(true);
  });

  it("allows claude.ai when it is in the allowlist", () => {
    expect(isOriginAllowed("https://claude.ai", ["https://claude.ai"])).toBe(true);
  });

  it("blocks browser origins not in the allowlist", () => {
    expect(isOriginAllowed("https://evil.com", ["https://claude.ai"])).toBe(false);
  });

  it("allows any of multiple configured origins", () => {
    const origins = ["https://claude.ai", "https://app.anthropic.com"];
    expect(isOriginAllowed("https://app.anthropic.com", origins)).toBe(true);
    expect(isOriginAllowed("https://other.com", origins)).toBe(false);
  });
});

describe("resolveApiKey", () => {
  it("prefers URL key over Authorization header", () => {
    expect(resolveApiKey("url-key", "Bearer header-key")).toBe("url-key");
  });

  it("falls back to Authorization header when URL key is absent", () => {
    expect(resolveApiKey(undefined, "Bearer header-key")).toBe("header-key");
  });

  it("returns undefined when neither is provided", () => {
    expect(resolveApiKey(undefined, undefined)).toBeUndefined();
  });
});
