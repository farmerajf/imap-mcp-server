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
});
