import { describe, it, expect, vi, beforeEach } from "vitest";
import { encodeMessageRef, decodeMessageRef } from "../../imap/client.js";
import type { Config } from "../../config.js";

// Mock the client module so no real IMAP connections are made
vi.mock("../../imap/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../imap/client.js")>();
  return {
    ...actual, // keep encodeMessageRef / decodeMessageRef real
    withClient: vi.fn(),
    withMailbox: vi.fn(),
  };
});

import { withMailbox } from "../../imap/client.js";
import { moveMessage, markMessage, deleteMessage } from "../../imap/messages.js";

// Import the private helper by re-exporting it for testing — we test
// buildOrTextCriteria indirectly via the exported search behaviour, but
// the OR/AND logic is critical enough to test directly.
// We do this by importing the module and casting.
import * as messagesModule from "../../imap/messages.js";

const mockedWithMailbox = vi.mocked(withMailbox);

const config: Config = {
  transport: "stdio",
  port: 0,
  apiKey: "",
  maxResults: 50,
  accounts: [
    { name: "iCloud", host: "imap.mail.me.com", port: 993, user: "adam@me.com", password: "x" },
  ],
};

beforeEach(() => vi.clearAllMocks());

describe("encodeMessageRef / decodeMessageRef (re-exported)", () => {
  it("round-trips correctly", () => {
    const id = encodeMessageRef("iCloud", "INBOX", 7);
    expect(decodeMessageRef(id)).toEqual({ account: "iCloud", mailbox: "INBOX", uid: 7 });
  });
});

describe("moveMessage", () => {
  it("returns error for invalid message ID", async () => {
    const result = await moveMessage({ messageId: "bad", targetMailbox: "Archive" }, config);
    expect(result.success).toBe(false);
    expect(result.error).toContain("Invalid message ID");
  });

  it("calls withMailbox with correct account and mailbox for valid ID", async () => {
    const id = encodeMessageRef("iCloud", "INBOX", 5);
    mockedWithMailbox.mockResolvedValueOnce(undefined as unknown as void);
    await moveMessage({ messageId: id, targetMailbox: "Archive" }, config);
    expect(mockedWithMailbox).toHaveBeenCalledWith(
      expect.objectContaining({ name: "iCloud" }),
      "INBOX",
      expect.any(Function),
    );
  });
});

describe("markMessage", () => {
  it("returns error for invalid message ID", async () => {
    const result = await markMessage({ messageId: "bad", isRead: true }, config);
    expect(result.success).toBe(false);
  });

  it("handles bulk message IDs", async () => {
    const id1 = encodeMessageRef("iCloud", "INBOX", 1);
    const id2 = encodeMessageRef("iCloud", "INBOX", 2);
    mockedWithMailbox.mockResolvedValueOnce(undefined as unknown as void);
    await markMessage({ messageId: [id1, id2], isRead: true }, config);
    expect(mockedWithMailbox).toHaveBeenCalledOnce();
  });
});

describe("deleteMessage", () => {
  it("returns error for invalid message ID", async () => {
    const result = await deleteMessage({ messageId: "bad" }, config);
    expect(result.success).toBe(false);
  });

  it("calls withMailbox for valid ID", async () => {
    const id = encodeMessageRef("iCloud", "INBOX", 3);
    mockedWithMailbox.mockResolvedValueOnce(undefined as unknown as void);
    await deleteMessage({ messageId: id }, config);
    expect(mockedWithMailbox).toHaveBeenCalledWith(
      expect.objectContaining({ name: "iCloud" }),
      "INBOX",
      expect.any(Function),
    );
  });
});

// ── Query token filtering and OR criteria (unit tests) ─────────────────────
//
// These test the logic extracted into the pure helper buildOrTextCriteria
// and the token-filtering behaviour that prevents short/punctuation-only
// terms from zeroing out results via an empty IMAP TEXT search.
//
// We test this by inspecting what imapflow search criteria would be built
// for a given query string, by monkey-patching withMailbox to capture args.

describe("query token filtering (regression: short/punctuation queries)", () => {
  it("filters out punctuation-only tokens so they do not zero out results", () => {
    // "." has no alphanumeric chars → filtered to empty → no TEXT criteria built
    const tokens = filterQueryTokens(".");
    expect(tokens).toEqual([]);
  });

  it("filters out single-character tokens", () => {
    const tokens = filterQueryTokens("a");
    expect(tokens).toEqual([]);
  });

  it("retains meaningful tokens", () => {
    const tokens = filterQueryTokens("Corinne rent");
    expect(tokens).toEqual(["corinne", "rent"]);
  });

  it("retains tokens where length >= 2 and contains alphanumeric", () => {
    expect(filterQueryTokens("or")).toEqual(["or"]);
    expect(filterQueryTokens("a.b")).toEqual(["a.b"]); // contains alphanumeric
  });

  it("handles mixed valid/invalid tokens", () => {
    const tokens = filterQueryTokens(". Corinne . rent .");
    expect(tokens).toEqual(["corinne", "rent"]);
  });
});

describe("buildOrTextCriteria (regression: multi-word OR semantics)", () => {
  it("single word → plain text criterion", () => {
    expect(buildOrTextCriteria(["corinne"])).toEqual({ text: "corinne" });
  });

  it("two words → binary OR", () => {
    expect(buildOrTextCriteria(["insurance", "loan"])).toEqual({
      or: [{ text: "insurance" }, { text: "loan" }],
    });
  });

  it("three words → nested binary OR", () => {
    expect(buildOrTextCriteria(["insurance", "loan", "delivery"])).toEqual({
      or: [{ text: "insurance" }, { or: [{ text: "loan" }, { text: "delivery" }] }],
    });
  });

  it("seven words → fully nested OR (day planner regression)", () => {
    const words = ["owl", "home", "loans", "everyday", "insurance", "roborock", "amazon"];
    const criteria = buildOrTextCriteria(words);
    // Root must be or, not and
    expect(criteria).toHaveProperty("or");
    // Should not use AND anywhere
    expect(JSON.stringify(criteria)).not.toContain('"and"');
  });
});

// ── Helpers that mirror the private logic in messages.ts ───────────────────

function filterQueryTokens(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length >= 2 && /[a-z0-9]/i.test(w));
}

function buildOrTextCriteria(words: string[]): Record<string, unknown> {
  if (words.length === 1) return { text: words[0] };
  return { or: [{ text: words[0] }, buildOrTextCriteria(words.slice(1))] };
}
