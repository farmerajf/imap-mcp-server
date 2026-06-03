import { describe, it, expect } from "vitest";

// Test the origin-allowlist and bearer-token logic by extracting it as pure functions
// mirroring what index.ts does, so we can verify the rules without spinning up Express.

function extractBearerToken(authHeader: string | undefined): string | undefined {
  if (!authHeader) return undefined;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match?.[1];
}

function isOriginAllowed(
  origin: string | undefined,
  allowedOrigins: string[] | undefined,
): boolean {
  // No allowlist configured — permit everything
  if (!allowedOrigins || allowedOrigins.length === 0) return true;
  // No Origin header (headless/server-side client) — permit
  if (!origin) return true;
  // Browser origin must be in allowlist
  return allowedOrigins.includes(origin);
}

function resolveApiKey(
  urlKey: string | undefined,
  authHeader: string | undefined,
  requireAuthHeader: boolean,
): string | undefined {
  const bearerKey = extractBearerToken(authHeader);
  if (requireAuthHeader) return bearerKey;
  return bearerKey ?? urlKey;
}

describe("extractBearerToken", () => {
  it("extracts token from valid Authorization header", () => {
    expect(extractBearerToken("Bearer my-secret-key")).toBe("my-secret-key");
  });

  it("is case-insensitive on Bearer prefix", () => {
    expect(extractBearerToken("bearer my-key")).toBe("my-key");
    expect(extractBearerToken("BEARER my-key")).toBe("my-key");
  });

  it("returns undefined for missing header", () => {
    expect(extractBearerToken(undefined)).toBeUndefined();
  });

  it("returns undefined for non-Bearer scheme", () => {
    expect(extractBearerToken("Basic dXNlcjpwYXNz")).toBeUndefined();
  });

  it("handles tokens with special characters", () => {
    expect(extractBearerToken("Bearer abc-123_xyz.==")).toBe("abc-123_xyz.==");
  });
});

describe("isOriginAllowed", () => {
  it("allows everything when no allowedOrigins configured", () => {
    expect(isOriginAllowed("https://evil.com", undefined)).toBe(true);
    expect(isOriginAllowed("https://evil.com", [])).toBe(true);
  });

  it("allows requests with no Origin header (headless clients)", () => {
    expect(isOriginAllowed(undefined, ["https://claude.ai"])).toBe(true);
  });

  it("allows claude.ai when it is in the allowlist", () => {
    expect(isOriginAllowed("https://claude.ai", ["https://claude.ai"])).toBe(true);
  });

  it("blocks origins not in the allowlist", () => {
    expect(isOriginAllowed("https://evil.com", ["https://claude.ai"])).toBe(false);
  });

  it("allows multiple configured origins", () => {
    const origins = ["https://claude.ai", "https://app.anthropic.com"];
    expect(isOriginAllowed("https://app.anthropic.com", origins)).toBe(true);
    expect(isOriginAllowed("https://other.com", origins)).toBe(false);
  });
});

describe("resolveApiKey", () => {
  it("prefers Authorization header over URL key", () => {
    expect(resolveApiKey("url-key", "Bearer header-key", false)).toBe("header-key");
  });

  it("falls back to URL key when no Authorization header", () => {
    expect(resolveApiKey("url-key", undefined, false)).toBe("url-key");
  });

  it("when requireAuthHeader=true, ignores URL key", () => {
    expect(resolveApiKey("url-key", undefined, true)).toBeUndefined();
    expect(resolveApiKey("url-key", "Bearer header-key", true)).toBe("header-key");
  });

  it("returns undefined when no key is available", () => {
    expect(resolveApiKey(undefined, undefined, false)).toBeUndefined();
  });
});
