import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TokenStore } from "../tokens.js";

let dir: string;
let file: string;
let clock: number;
let active: Set<string>;
const DAY = 24 * 60 * 60 * 1000;
const open = () => new TokenStore(file, (id) => active.has(id), () => clock);

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  dir = mkdtempSync(join(tmpdir(), "tokens-"));
  file = join(dir, "tokens.json");
  clock = 1_000_000;
  active = new Set(["key-1", "key-2"]);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("TokenStore", () => {
  it("survives a restart", () => {
    const { accessToken } = open().issue("c", "key-1");
    expect(open().findGrant(accessToken)).toBeDefined();
  });

  it("keeps no usable token on disk, and only the owner can read the file", () => {
    writeFileSync(file, "[]", { mode: 0o644 });
    const { accessToken, refreshToken } = open().issue("c", "key-1");
    const saved = readFileSync(file, "utf8");
    expect(saved).not.toContain(accessToken);
    expect(saved).not.toContain(refreshToken);
    expect(saved).toContain("key-1");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it.each([["old plaintext tokens", '["oldtoken"]'], ["a corrupt file", "{oldtoken"], ["null", "null"], ["bad records", '{"tokens":[null,1,{"hash":"oldtoken"}]}']])(
    "starts empty with %s, and removes it from disk",
    (_name, contents) => {
      writeFileSync(file, contents);
      expect(open().findGrant("oldtoken")).toBeUndefined();
      expect(readFileSync(file, "utf8")).not.toContain("oldtoken");
    },
  );

  // The live server's file is from before password sign-in was removed
  it("keeps passkey grants from the previous version, and drops password grants", () => {
    const hash = (token: string) => createHash("sha256").update(token).digest("hex");
    const record = { type: "refresh", clientId: "c", expires: clock + 180 * DAY };
    writeFileSync(
      file,
      JSON.stringify({
        version: 2,
        passwordSalt: "aa",
        passwordHash: "bb",
        tokens: [
          { ...record, hash: hash("from-passkey"), grantId: "1", credentialId: "key-1" },
          { ...record, hash: hash("from-password"), grantId: "2" },
        ],
      }),
    );
    const store = open();
    expect(readFileSync(file, "utf8")).not.toMatch(/password/i);
    expect(store.refresh("from-password")).toBeNull();
    expect(store.refresh("from-passkey", "c")).not.toBeNull();
  });

  it("allows a prompt retry of a rotated refresh token, but revokes the grant on later reuse", () => {
    const store = open();
    const first = store.issue("c", "key-1");
    const second = store.refresh(first.refreshToken)!;
    clock += 30_000;
    const retried = store.refresh(first.refreshToken)!;
    expect(store.findGrant(retried.accessToken)).toBeDefined();

    clock += 60_000;
    expect(store.refresh(first.refreshToken)).toBeNull();
    expect(store.findGrant(second.accessToken)).toBeUndefined();
    expect(store.refresh(retried.refreshToken)).toBeNull();
  });

  // Regression: a thief who used a copied token within the retry minute got a
  // second chain of tokens that nothing ever noticed
  it("notices when both tokens from a retry are used", () => {
    const store = open();
    const first = store.issue("c", "key-1");
    const owner = store.refresh(first.refreshToken)!;
    const thief = store.refresh(first.refreshToken)!;
    clock += 60 * 60 * 1000;
    const next = store.refresh(owner.refreshToken)!;
    expect(next).not.toBeNull();
    clock += 60 * 60 * 1000;
    expect(store.refresh(thief.refreshToken)).toBeNull();
    expect(store.refresh(next.refreshToken)).toBeNull();
  });

  it("refuses a refresh token from another client, or an access token", () => {
    const store = open();
    const { accessToken, refreshToken } = store.issue("c", "key-1");
    expect(store.refresh(refreshToken, "other")).toBeNull();
    expect(store.refresh(accessToken)).toBeNull();
    expect(store.findGrant(refreshToken)).toBeUndefined();
  });

  it("ends access after 30 days unused", () => {
    const store = open();
    const { refreshToken } = store.issue("c", "key-1");
    clock += 30 * DAY;
    expect(store.refresh(refreshToken)).toBeNull();
  });

  it("ends access 90 days after sign-in, however often it is used", () => {
    let { refreshToken } = open().issue("c", "key-1");
    let accessToken = "";
    for (let day = 0; day < 85; day += 17) {
      clock += 17 * DAY;
      ({ refreshToken, accessToken } = open().refresh(refreshToken)!);
    }
    clock += 5 * DAY - 1;
    ({ refreshToken, accessToken } = open().refresh(refreshToken)!);
    expect(open().findGrant(accessToken)).toBeDefined();
    clock += 1;
    expect(open().findGrant(accessToken)).toBeUndefined();
    expect(open().refresh(refreshToken)).toBeNull();
  });

  it("stops a grant working once its passkey is removed", () => {
    const store = open();
    const one = store.issue("c", "key-1");
    const two = store.issue("c", "key-2");
    active.delete("key-1");
    expect(store.findGrant(one.accessToken)).toBeUndefined();
    expect(store.refresh(one.refreshToken)).toBeNull();
    expect(store.findGrant(two.accessToken)).toBeDefined();
    // Putting the same id back doesn't revive the grant: refreshing revoked it
    active.add("key-1");
    expect(store.refresh(one.refreshToken)).toBeNull();
  });

  it("keeps the passkey through refreshes and restarts", () => {
    const { refreshToken } = open().issue("c", "key-2");
    const next = open().refresh(refreshToken)!;
    active.delete("key-2");
    expect(open().findGrant(next.accessToken)).toBeUndefined();
  });

  it("refuses to issue a grant without an active passkey", () => {
    expect(() => open().issue("c", "gone")).toThrow();
  });

  it("revokes the whole grant from either token, and no other", () => {
    const store = open();
    for (const type of ["accessToken", "refreshToken"] as const) {
      const mine = store.issue("c", "key-1");
      const other = store.issue("c", "key-1");
      store.revoke(mine[type]);
      expect(store.findGrant(mine.accessToken)).toBeUndefined();
      expect(store.refresh(mine.refreshToken)).toBeNull();
      expect(store.findGrant(other.accessToken)).toBeDefined();
    }
  });
});
