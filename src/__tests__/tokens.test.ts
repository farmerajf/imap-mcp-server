import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TokenStore } from "../tokens.js";

let dir: string;
let file: string;
let clock: number;
const open = (password = "pw") => new TokenStore(file, password, () => clock);

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  dir = mkdtempSync(join(tmpdir(), "tokens-"));
  file = join(dir, "tokens.json");
  clock = 1_000_000;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("TokenStore", () => {
  it("survives a restart", () => {
    const { accessToken } = open().issue("c");
    expect(open().isValidAccessToken(accessToken)).toBe(true);
  });

  it("keeps no usable token or password on disk, and only the owner can read the file", () => {
    writeFileSync(file, "[]", { mode: 0o644 });
    const { accessToken, refreshToken } = open("hunter2-secret").issue("c");
    const saved = readFileSync(file, "utf8");
    for (const secret of [accessToken, refreshToken, "hunter2-secret"]) {
      expect(saved).not.toContain(secret);
    }
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("signs everyone out when the password changes", () => {
    const { accessToken } = open().issue("c");
    expect(open("new").isValidAccessToken(accessToken)).toBe(false);
    expect(open("pw").isValidAccessToken(accessToken)).toBe(false);
  });

  it("discards old plaintext tokens and removes them from disk", () => {
    writeFileSync(file, JSON.stringify(["oldtoken"]));
    expect(open().isValidAccessToken("oldtoken")).toBe(false);
    expect(readFileSync(file, "utf8")).not.toContain("oldtoken");
  });

  it("starts empty if the file is corrupt", () => {
    writeFileSync(file, "{oops");
    expect(() => open()).not.toThrow();
  });

  it("allows a prompt retry of a rotated refresh token, but revokes the grant on later reuse", () => {
    const store = open();
    const first = store.issue("c");
    const second = store.refresh(first.refreshToken)!;
    clock += 30_000;
    const retried = store.refresh(first.refreshToken)!;
    expect(store.isValidAccessToken(retried.accessToken)).toBe(true);

    clock += 60_000;
    expect(store.refresh(first.refreshToken)).toBeNull();
    expect(store.isValidAccessToken(second.accessToken)).toBe(false);
    expect(store.refresh(retried.refreshToken)).toBeNull();
  });

  it("refuses a refresh token from another client, an access token, or an expired one", () => {
    const store = open();
    const { accessToken, refreshToken } = store.issue("c");
    expect(store.refresh(refreshToken, "other")).toBeNull();
    expect(store.refresh(accessToken)).toBeNull();
    clock += 180 * 24 * 60 * 60 * 1000;
    expect(store.refresh(refreshToken)).toBeNull();
  });

  describe("with passkeys", () => {
    const active = new Set(["key-1", "key-2"]);
    const withPasskeys = () =>
      new TokenStore(file, "passkey sign-in", () => clock, { isCredentialActive: (id) => active.has(id) });

    it("stops a grant working once its passkey is removed", () => {
      const store = withPasskeys();
      const one = store.issue("c", undefined, "key-1");
      const two = store.issue("c", undefined, "key-2");
      active.delete("key-1");
      expect(store.isValidAccessToken(one.accessToken)).toBe(false);
      expect(store.refresh(one.refreshToken)).toBeNull();
      expect(store.isValidAccessToken(two.accessToken)).toBe(true);
      // Putting the same id back doesn't revive the grant: refreshing revoked it
      active.add("key-1");
      expect(store.refresh(one.refreshToken)).toBeNull();
    });

    it("keeps the passkey through refreshes and restarts", () => {
      const { refreshToken } = withPasskeys().issue("c", undefined, "key-2");
      const next = withPasskeys().refresh(refreshToken)!;
      active.delete("key-2");
      expect(withPasskeys().isValidAccessToken(next.accessToken)).toBe(false);
      active.add("key-2");
    });

    it("refuses to issue a grant without an active passkey", () => {
      expect(() => withPasskeys().issue("c")).toThrow();
      expect(() => withPasskeys().issue("c", undefined, "gone")).toThrow();
    });

    it("refuses grants from password sign-in", () => {
      const { accessToken } = open("passkey sign-in").issue("c");
      expect(withPasskeys().isValidAccessToken(accessToken)).toBe(false);
    });

    it("records which passkey approved each grant, and no token", () => {
      const { accessToken } = withPasskeys().issue("c", undefined, "key-1");
      const saved = readFileSync(file, "utf8");
      expect(saved).toContain("key-1");
      expect(saved).not.toContain(accessToken);
    });
  });
});
