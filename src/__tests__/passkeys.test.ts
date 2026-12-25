import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_PASSKEYS, PasskeyStore } from "../passkeys.js";
import { runPasskeysCommand } from "../passkeys-cli.js";

let dir: string;
let file: string;
let clock: number;
const open = () => new PasskeyStore(file, () => clock);

const passkey = (id: string) => ({ id, publicKey: "cHVi", counter: 0, transports: ["internal"] });
const tokenFrom = (out: string) => /#([A-Za-z0-9_-]{43})/.exec(out)![1];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "passkeys-"));
  file = join(dir, "passkeys.json");
  clock = 1_000_000;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function addWithLink(store: PasskeyStore, id: string): string {
  const { token } = store.createEnrollment("Phone");
  return store.addPasskey(store.findEnrollment(token)!.hash, passkey(id));
}

describe("PasskeyStore", () => {
  it("keeps only a hash of each link, in a file only the owner can read", () => {
    const { token } = open().createEnrollment("Phone");
    expect(readFileSync(file, "utf8")).not.toContain(token);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("uses each link once", () => {
    const store = open();
    const { token } = store.createEnrollment("Phone");
    const { hash } = store.findEnrollment(token)!;
    expect(store.addPasskey(hash, passkey("a"))).toBe("added");
    expect(store.findEnrollment(token)).toBeUndefined();
    expect(store.addPasskey(hash, passkey("b"))).toBe("enrollment-used");
    expect(store.list().map((p) => p.name)).toEqual(["Phone"]);
  });

  it("lets links expire", () => {
    const store = open();
    const { token } = store.createEnrollment("Phone");
    const { hash } = store.findEnrollment(token)!;
    clock += 10 * 60 * 1000;
    expect(store.findEnrollment(token)).toBeUndefined();
    expect(store.addPasskey(hash, passkey("a"))).toBe("enrollment-used");
  });

  it("ignores tokens that aren't the right shape", () => {
    expect(open().findEnrollment("../../etc")).toBeUndefined();
  });

  it(`holds at most ${MAX_PASSKEYS} passkeys, and no duplicates`, () => {
    const store = open();
    for (let i = 0; i < MAX_PASSKEYS; i++) expect(addWithLink(store, `k${i}`)).toBe("added");
    expect(addWithLink(store, "extra")).toBe("full");
    store.remove("k0");
    expect(addWithLink(store, "k1")).toBe("duplicate");
  });

  it("sees changes another process makes", () => {
    const server = open();
    addWithLink(server, "a");
    const cli = open();
    expect(cli.remove("a")).toBe(true);
    expect(server.has("a")).toBe(false);
  });

  it("waits for a change another process is making, so a removal can't be undone", async () => {
    const store = open();
    addWithLink(store, "a");
    // The other process holds the lock, removes the passkey, then lets go
    const emptied = JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), passkeys: [] });
    const script = `const fs = require("fs"); const [file, data] = process.argv.slice(1);
      fs.writeFileSync(file + ".lock", "", { flag: "wx" }); console.log("locked");
      setTimeout(() => { fs.writeFileSync(file, data); fs.rmSync(file + ".lock"); }, 300);`;
    const other = spawn(process.execPath, ["-e", script, file, emptied]);
    await new Promise((resolve) => other.stdout.once("data", resolve));
    expect(store.recordUse("a", 0, 1)).toBe(false);
    expect(store.has("a")).toBe(false);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  it("refuses a change it can't get the lock for, and clears a lock left by a crash", () => {
    const store = open();
    addWithLink(store, "a");
    writeFileSync(`${file}.lock`, "");
    expect(() => store.remove("a")).toThrow("busy");
    expect(store.has("a")).toBe(true);
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${file}.lock`, old, old);
    expect(store.remove("a")).toBe(true);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  it("records a sign-in only if the counter hasn't moved", () => {
    const store = open();
    addWithLink(store, "a");
    expect(store.recordUse("a", 0, 5)).toBe(true);
    expect(store.recordUse("a", 0, 6)).toBe(false);
    expect(store.get("a")!.counter).toBe(5);
    expect(store.get("a")!.lastUsedAt).toBe(clock);
  });

  it("refuses to run on a damaged file, rather than starting empty", () => {
    writeFileSync(file, "{not json");
    expect(() => open()).toThrow("unreadable");
    writeFileSync(file, JSON.stringify({ version: 1, passkeys: "nope" }));
    expect(() => open()).toThrow("not a valid");
  });

  it("keeps the same user handle once saved", () => {
    const first = open();
    first.createEnrollment("Phone");
    expect(open().userId).toBe(first.userId);
  });

  it("keeps only the newest few unused links", () => {
    const store = open();
    const tokens = Array.from({ length: 7 }, () => store.createEnrollment("Phone").token);
    expect(store.findEnrollment(tokens[0])).toBeUndefined();
    expect(store.findEnrollment(tokens[6])).toBeDefined();
  });
});

describe("passkeys command", () => {
  it("prints a link on the server's own address, with the token after the #", () => {
    const { out, code } = runPasskeysCommand(["add", "Adam's", "iPhone"], open(), "https://imap.example.com/ignored");
    expect(code).toBe(0);
    expect(out).toMatch(/https:\/\/imap\.example\.com\/oauth\/passkey\/enroll#[A-Za-z0-9_-]{43}/);
    expect(out).toContain(`"Adam's iPhone"`);
  });

  it("needs an https public address", () => {
    expect(runPasskeysCommand(["add"], open(), undefined).code).toBe(1);
    expect(runPasskeysCommand(["add"], open(), "http://imap.example.com").code).toBe(1);
  });

  it("strips control characters from names", () => {
    const store = open();
    const { out } = runPasskeysCommand(["add", "Bad\u001b[31mname\u202e"], store, "https://imap.example.com");
    const { hash } = store.findEnrollment(tokenFrom(out))!;
    store.addPasskey(hash, passkey("a"));
    expect(store.list()[0].name).toBe("Bad[31mname");
  });

  it("lists and removes passkeys by the start of their id", () => {
    const store = open();
    addWithLink(store, "abcdefgh-1");
    addWithLink(store, "abcdefgh-2");
    expect(runPasskeysCommand(["list"], store, undefined).out).toContain("abcdefgh-1");
    expect(runPasskeysCommand(["remove", "abc"], store, undefined).code).toBe(1);
    expect(runPasskeysCommand(["remove", "abcdefgh"], store, undefined).out).toContain("More than one");
    expect(runPasskeysCommand(["remove", "abcdefgh-2"], store, undefined).code).toBe(0);
    expect(store.list().map((p) => p.id)).toEqual(["abcdefgh-1"]);
  });

  it("explains itself", () => {
    expect(runPasskeysCommand([], open(), undefined).out).toContain("Usage");
    expect(runPasskeysCommand(["bogus"], open(), undefined).code).toBe(1);
  });
});
