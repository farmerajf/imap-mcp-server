import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("fs", () => ({
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
}));

import { existsSync, readFileSync } from "fs";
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

  it("merges config file accounts", () => {
    mockedExists.mockReturnValue(true);
    mockedRead.mockReturnValue(
      JSON.stringify({
        port: 3031,
        apiKey: "key",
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
    mockedRead.mockReturnValue(JSON.stringify({ apiKey: "secret" }));
    expect(() => loadConfig()).toThrow("valid port");
  });

  it("throws when apiKey is missing", () => {
    mockedExists.mockReturnValue(true);
    mockedRead.mockReturnValue(JSON.stringify({ port: 3031 }));
    expect(() => loadConfig()).toThrow("apiKey");
  });

  it("loads valid http config", () => {
    mockedExists.mockReturnValue(true);
    mockedRead.mockReturnValue(JSON.stringify({ port: 3031, apiKey: "secret" }));
    const cfg = loadConfig();
    expect(cfg.transport).toBe("http");
    expect(cfg.port).toBe(3031);
    expect(cfg.apiKey).toBe("secret");
  });

  it("normalises basePath — adds leading slash and strips trailing slash", () => {
    mockedExists.mockReturnValue(true);
    mockedRead.mockReturnValue(
      JSON.stringify({ port: 3031, apiKey: "key", basePath: "apple-mail/" }),
    );
    const cfg = loadConfig();
    expect(cfg.basePath).toBe("/apple-mail");
  });
});
