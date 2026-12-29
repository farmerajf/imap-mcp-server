import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("fs", () => ({
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
}));

import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { loadConfig } from "../config.js";

const mockedExists = vi.mocked(existsSync);
const mockedRead = vi.mocked(readFileSync);

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  process.argv = process.argv.filter((a) => a !== "--stdio");
});

function withStdioFlag(fn: () => void) {
  process.argv = [...process.argv, "--stdio"];
  try {
    fn();
  } finally {
    process.argv = process.argv.filter((a) => a !== "--stdio");
  }
}

describe("loadConfig — stdio mode (--stdio flag)", () => {
  it("returns defaults when no config file exists", () => {
    mockedExists.mockReturnValue(false);
    withStdioFlag(() => {
      const cfg = loadConfig();
      expect(cfg.transport).toBe("stdio");
      expect(cfg.accounts).toEqual([]);
      expect(cfg.maxResults).toBe(50);
    });
  });

  // Regression: Archive used to be excluded from cross-mailbox search by
  // default, alongside true junk/trash mailboxes. For accounts that archive
  // handled mail (rather than deleting it), that silently hid most results —
  // confirmed against a real account where 7/8 sampled messages lived only
  // in Archive. Only genuinely-skippable mailboxes should default-exclude.
  it("does not exclude Archive from search by default", () => {
    mockedExists.mockReturnValue(false);
    withStdioFlag(() => {
      const cfg = loadConfig();
      expect(cfg.excludeSearchMailboxes).not.toContain("Archive");
      expect(cfg.excludeSearchMailboxes).toEqual(["Junk", "Deleted Messages", "Trash", "Spam"]);
    });
  });

  it.each([["a@example.com"], [["not an address"]], [[1]]])("rejects invalid aliases: %j", (aliases) => {
    mockedExists.mockReturnValue(true);
    mockedRead.mockReturnValue(JSON.stringify({ accounts: [{ name: "Home", aliases }] }));
    withStdioFlag(() => expect(() => loadConfig()).toThrow('aliases for account "Home"'));
  });

  it("merges config file accounts", () => {
    mockedExists.mockReturnValue(true);
    mockedRead.mockReturnValue(
      JSON.stringify({
        port: 3031,
        accounts: [
          { name: "iCloud", host: "imap.mail.me.com", port: 993, user: "a@b.com", password: "x" },
        ],
      }),
    );
    withStdioFlag(() => {
      const cfg = loadConfig();
      expect(cfg.transport).toBe("stdio");
      expect(cfg.accounts).toHaveLength(1);
      expect(cfg.accounts[0].name).toBe("iCloud");
    });
  });
});

describe("loadConfig — http mode (no --stdio flag)", () => {
  it("throws when port is missing", () => {
    mockedExists.mockReturnValue(true);
    mockedRead.mockReturnValue(JSON.stringify({ publicUrl: "https://imap.example.com" }));
    expect(() => loadConfig()).toThrow("valid port");
  });

  const PUBLIC = "https://imap.example.com";
  const load = (extra: object = {}) => {
    mockedExists.mockReturnValue(true);
    mockedRead.mockReturnValue(JSON.stringify({ port: 3031, publicUrl: PUBLIC, ...extra }));
    return loadConfig();
  };

  it("loads valid http config", () => {
    const cfg = load();
    expect(cfg.transport).toBe("http");
    expect(cfg.port).toBe(3031);
    expect(cfg.publicUrl).toBe(PUBLIC);
  });

  it("needs the server's https address, which passkeys are tied to", () => {
    for (const publicUrl of [undefined, "imap.example.com", "http://imap.example.com", "https://user:pw@imap.example.com"]) {
      expect(() => load({ publicUrl })).toThrow("publicUrl");
    }
  });

  it("refuses to start with password sign-in, rather than ignoring the setting", () => {
    expect(() => load({ signIn: "password", password: "secret" })).toThrow("removed");
    expect(() => load({ signIn: "magic" })).toThrow("signIn");
  });

  it("still loads a config from before passwords were removed, without the password", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cfg = load({ signIn: "passkey", password: "hunter2-secret" });
    expect(JSON.stringify(cfg)).not.toContain("hunter2-secret");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("no longer used"));
    expect(warn.mock.calls.join()).not.toContain("hunter2-secret");
    warn.mockRestore();
  });

  it("listens on this machine only unless told otherwise", () => {
    expect(load({}).host).toBe("127.0.0.1");
    expect(load({ host: "0.0.0.0" }).host).toBe("0.0.0.0");
  });

  it("confines attachments to ~/Downloads by default", () => {
    expect(load({}).attachmentsDirectory).toBe(join(homedir(), "Downloads"));
    expect(load({ attachmentsDirectory: "~/Mail" }).attachmentsDirectory).toBe(join(homedir(), "Mail"));
  });
});

describe("loadConfig — maxSendsPerHour", () => {
  const load = (maxSendsPerHour?: unknown) => {
    mockedExists.mockReturnValue(true);
    mockedRead.mockReturnValue(JSON.stringify({ port: 3031, publicUrl: "https://imap.example.com", maxSendsPerHour }));
    return loadConfig().maxSendsPerHour;
  };

  it("defaults to 20 and accepts 0 or more", () => {
    expect(load()).toBe(20);
    expect(load(0)).toBe(0);
    expect(load(5)).toBe(5);
  });

  it("rejects values that would silently disable the limit", () => {
    expect(() => load("lots")).toThrow("maxSendsPerHour");
    expect(() => load(-1)).toThrow("maxSendsPerHour");
  });
});
