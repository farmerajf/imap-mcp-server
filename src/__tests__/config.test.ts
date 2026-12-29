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
        password: "key",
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
    mockedRead.mockReturnValue(JSON.stringify({ password: "secret" }));
    expect(() => loadConfig()).toThrow("valid port");
  });

  it("throws when password is missing", () => {
    mockedExists.mockReturnValue(true);
    mockedRead.mockReturnValue(JSON.stringify({ port: 3031 }));
    expect(() => loadConfig()).toThrow("password");
  });

  it("loads valid http config", () => {
    mockedExists.mockReturnValue(true);
    mockedRead.mockReturnValue(JSON.stringify({ port: 3031, password: "secret" }));
    const cfg = loadConfig();
    expect(cfg.transport).toBe("http");
    expect(cfg.port).toBe(3031);
    expect(cfg.password).toBe("secret");
  });

  const load = (extra: object) => {
    mockedExists.mockReturnValue(true);
    mockedRead.mockReturnValue(JSON.stringify({ port: 3031, password: "secret", ...extra }));
    return loadConfig();
  };

  it("listens on this machine only unless told otherwise", () => {
    expect(load({}).host).toBe("127.0.0.1");
    expect(load({ host: "0.0.0.0" }).host).toBe("0.0.0.0");
  });

  it("confines attachments to ~/Downloads by default", () => {
    expect(load({}).attachmentsDirectory).toBe(join(homedir(), "Downloads"));
    expect(load({ attachmentsDirectory: "~/Mail" }).attachmentsDirectory).toBe(join(homedir(), "Mail"));
  });

  it("rejects a publicUrl that isn't a URL", () => {
    expect(() => load({ publicUrl: "imap.example.com" })).toThrow("publicUrl");
  });
});

describe("loadConfig — signIn", () => {
  const load = (config: object) => {
    mockedExists.mockReturnValue(true);
    mockedRead.mockReturnValue(JSON.stringify({ port: 3031, ...config }));
    return loadConfig();
  };

  it("keeps password sign-in unless told otherwise", () => {
    expect(load({ password: "secret" }).signIn).toBe("password");
  });

  it("needs no password with passkeys", () => {
    const cfg = load({ signIn: "passkey", publicUrl: "https://imap.example.com" });
    expect(cfg.signIn).toBe("passkey");
  });

  it("needs the server's https address with passkeys", () => {
    expect(() => load({ signIn: "passkey" })).toThrow("publicUrl");
    expect(() => load({ signIn: "passkey", publicUrl: "http://imap.example.com" })).toThrow("https");
    expect(() => load({ signIn: "passkey", publicUrl: "https://user:pw@imap.example.com" })).toThrow("https");
  });

  it("rejects an unknown sign-in method", () => {
    expect(() => load({ signIn: "magic", password: "secret" })).toThrow("signIn");
  });
});

describe("loadConfig — maxSendsPerHour", () => {
  const load = (maxSendsPerHour?: unknown) => {
    mockedExists.mockReturnValue(true);
    mockedRead.mockReturnValue(JSON.stringify({ port: 3031, password: "secret", maxSendsPerHour }));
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
