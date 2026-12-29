import { describe, it, expect } from "vitest";
import { listAccounts } from "../../imap/accounts.js";
import type { Config } from "../../config.js";

const config: Config = {
  transport: "stdio",
  port: 0,
  host: "127.0.0.1",
  attachmentsDirectory: "/tmp",
  password: "",
  maxResults: 50,
  accounts: [
    {
      name: "iCloud",
      host: "imap.mail.me.com",
      port: 993,
      user: "adam@me.com",
      password: "secret",
    },
    {
      name: "Work",
      host: "imap.work.com",
      port: 993,
      user: "adam@work.com",
      password: "secret",
    },
  ],
};

describe("listAccounts", () => {
  it("returns one entry per configured account", async () => {
    const result = await listAccounts(config);
    expect(result.success).toBe(true);
    expect(result.data).toHaveLength(2);
  });

  it("maps user field to email", async () => {
    const result = await listAccounts(config);
    expect(result.data![0].email).toBe("adam@me.com");
    expect(result.data![1].email).toBe("adam@work.com");
  });

  it("includes aliases array with at least the primary address", async () => {
    const result = await listAccounts(config);
    expect(result.data![0].aliases).toContain("adam@me.com");
  });

  it("lists configured aliases after the main address, without duplicates", async () => {
    const accounts = [{ ...config.accounts[0], aliases: ["a@example.com", "Adam@me.com"] }];
    const result = await listAccounts({ ...config, accounts });
    expect(result.data![0].aliases).toHaveLength(2);
    expect(result.data![0].aliases[1]).toBe("a@example.com");
  });

  it("returns empty list when no accounts configured", async () => {
    const empty: Config = { ...config, accounts: [] };
    const result = await listAccounts(empty);
    expect(result.success).toBe(true);
    expect(result.data).toHaveLength(0);
  });
});
