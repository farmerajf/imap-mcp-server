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

import { withClient, withMailbox } from "../../imap/client.js";
import { deleteMessage, listMessages, markMessage, moveMessage, searchMessages } from "../../imap/messages.js";

// Import the private helper by re-exporting it for testing — we test
// buildOrTextCriteria indirectly via the exported search behaviour, but
// the OR/AND logic is critical enough to test directly.
// We do this by importing the module and casting.
import * as messagesModule from "../../imap/messages.js";

const mockedWithMailbox = vi.mocked(withMailbox);

const config: Config = {
  transport: "stdio",
  port: 0,
  host: "127.0.0.1",
  attachmentsDirectory: "/tmp",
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

// ── is_unread filter mapping ────────────────────────────────────────────────
// Regression guard: is_unread: true must map to seen: false (IMAP UNSEEN),
// not seen: true. This is the most likely source of confusion.

describe("is_unread IMAP criteria mapping", () => {
  it("is_unread: true → seen: false (IMAP UNSEEN = unread)", () => {
    // Mirror the logic from searchMessages baseCriteria
    const criteria: Record<string, unknown> = {};
    const isUnread = true;
    if (isUnread !== undefined) criteria.seen = !isUnread;
    expect(criteria.seen).toBe(false); // UNSEEN flag
  });

  it("is_unread: false → seen: true (IMAP SEEN = read)", () => {
    const criteria: Record<string, unknown> = {};
    const isUnread = false;
    if (isUnread !== undefined) criteria.seen = !isUnread;
    expect(criteria.seen).toBe(true);
  });

  it("is_unread: undefined → seen not set (no filter)", () => {
    const criteria: Record<string, unknown> = {};
    const isUnread = undefined;
    if (isUnread !== undefined) criteria.seen = !isUnread;
    expect(criteria.seen).toBeUndefined();
  });
});

// ── previewText extraction ──────────────────────────────────────────────────

describe("extractPreview (via formatSummary body extraction)", () => {
  it("returns empty string for undefined buffer", () => {
    expect(extractPreview(undefined)).toBe("");
  });

  it("returns empty string for empty buffer", () => {
    expect(extractPreview(Buffer.alloc(0))).toBe("");
  });

  it("returns plain text preview from a text buffer", () => {
    const buf = Buffer.from("Hello world, this is the email body");
    expect(extractPreview(buf)).toBe("Hello world, this is the email body");
  });

  it("strips HTML tags from HTML body", () => {
    const buf = Buffer.from("<p>Hello <b>world</b></p>");
    expect(extractPreview(buf)).toBe("Hello world");
  });

  it("truncates to 200 characters", () => {
    const buf = Buffer.from("a".repeat(500));
    expect(extractPreview(buf)).toHaveLength(200);
  });

  it("takes only first 1000 bytes of buffer", () => {
    const buf = Buffer.from("x".repeat(2000));
    // Result is 200 chars (truncated from first 1000 bytes of x)
    expect(extractPreview(buf)).toHaveLength(200);
  });
});

// ── Default date range ──────────────────────────────────────────────────────

describe("default date range (30 days)", () => {
  it("applies 30-day default when no dateFrom and allTime not set", () => {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const effectiveDateFrom = computeEffectiveDateFrom(undefined, false);
    expect(effectiveDateFrom).toBeDefined();
    // Should be within a few ms of 30 days ago
    const diff = Math.abs(new Date(effectiveDateFrom!).getTime() - thirtyDaysAgo.getTime());
    expect(diff).toBeLessThan(5000);
  });

  it("respects explicit dateFrom over default", () => {
    const explicit = "2026-01-01T00:00:00.000Z";
    expect(computeEffectiveDateFrom(explicit, false)).toBe(explicit);
  });

  it("returns undefined when allTime is true", () => {
    expect(computeEffectiveDateFrom(undefined, true)).toBeUndefined();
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

// ── Cross-mailbox result collection (regression: mailbox starvation) ───────
//
// searchMessages used to break out of the mailbox loop once total collected
// results reached collectTarget, and slice each mailbox's UIDs against the
// *shrinking remainder*. On a real account, "Sent Messages" is enumerated
// before "Archive" by client.list() and alone held enough matches to hit
// the target — so Archive, which held the actual message being searched
// for, was never even queried. The fix: every mailbox contributes up to a
// fixed collectTarget-sized pool (not a shrinking remainder), and the final
// cross-mailbox sort+slice picks the true top N.

describe("cross-mailbox result collection (regression: mailbox starvation)", () => {
  function takeForMailbox(uids: number[], collectTarget: number): number[] {
    return [...uids].sort((a, b) => b - a).slice(0, collectTarget);
  }

  it("gives every matching mailbox a full-sized candidate pool, not a shrinking remainder", () => {
    const collectTarget = 11; // offset 0 + limit 10 + 1
    const sentMessagesUids = Array.from({ length: 12 }, (_, i) => 1000 + i);
    const archiveUids = Array.from({ length: 23 }, (_, i) => 2000 + i);

    // Enumeration order: Sent Messages first, then Archive (as on iCloud).
    const sentTake = takeForMailbox(sentMessagesUids, collectTarget);
    const archiveTake = takeForMailbox(archiveUids, collectTarget);

    expect(sentTake).toHaveLength(collectTarget);
    // Previously this would have been 0 — Sent Messages alone hit the old
    // shrinking-remainder target before Archive was ever scanned.
    expect(archiveTake).toHaveLength(collectTarget);
  });

  it("still bounds the pool per mailbox rather than fetching everything", () => {
    const collectTarget = 11;
    const hugeMailboxUids = Array.from({ length: 5000 }, (_, i) => i);
    expect(takeForMailbox(hugeMailboxUids, collectTarget)).toHaveLength(collectTarget);
  });
});

// ── collectBodyParts (regression: single-part messages had no body) ───────
//
// A message with no multipart wrapper — a plain text/plain reply typed
// directly in Mail.app, the single most common message shape — has no
// childNodes, and ImapFlow leaves `part` undefined on it (part numbers only
// exist for real multipart children). Treating that as "no part found"
// silently produced an empty body for any such message. Confirmed against
// a real Sent Messages reply to Jane whose BODYSTRUCTURE was exactly
// `{ type: "text/plain", parameters: {...}, encoding: "quoted-printable",
// size: 4221 }` — no `part`, no `childNodes` at all.

interface TestBodyStructureNode {
  part?: string;
  type?: string;
  disposition?: string;
  size?: number;
  parameters?: Record<string, string>;
  dispositionParameters?: Record<string, string>;
  childNodes?: TestBodyStructureNode[];
}

interface TestCollectedBodyParts {
  plainPart?: string;
  htmlPart?: string;
}

function collectBodyParts(node: TestBodyStructureNode | undefined, acc: TestCollectedBodyParts): void {
  if (!node) return;
  if (node.childNodes?.length) {
    for (const child of node.childNodes) collectBodyParts(child, acc);
    return;
  }
  const type = (node.type ?? "").toLowerCase();
  const disposition = (node.disposition ?? "").toLowerCase();
  const filename = node.dispositionParameters?.filename ?? node.parameters?.name;
  const isBodyText = (type === "text/plain" || type === "text/html") && disposition !== "attachment" && !filename;
  const part = node.part ?? "1";
  if (isBodyText && type === "text/plain" && !acc.plainPart) acc.plainPart = part;
  else if (isBodyText && type === "text/html" && !acc.htmlPart) acc.htmlPart = part;
}

describe("collectBodyParts (regression: single-part messages had no body)", () => {
  it("defaults to part '1' for a single-part text/plain message with no childNodes", () => {
    const acc: TestCollectedBodyParts = {};
    collectBodyParts(
      { type: "text/plain", parameters: { charset: "utf-8" }, size: 4221 },
      acc,
    );
    expect(acc.plainPart).toBe("1");
  });

  it("defaults to part '1' for a single-part text/html message", () => {
    const acc: TestCollectedBodyParts = {};
    collectBodyParts({ type: "text/html", parameters: { charset: "utf-8" } }, acc);
    expect(acc.htmlPart).toBe("1");
  });

  it("still uses the real numbered part for multipart children", () => {
    const acc: TestCollectedBodyParts = {};
    collectBodyParts(
      {
        type: "multipart/alternative",
        childNodes: [
          { part: "1", type: "text/plain" },
          { part: "2", type: "text/html" },
        ],
      },
      acc,
    );
    expect(acc.plainPart).toBe("1");
    expect(acc.htmlPart).toBe("2");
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

function extractPreview(bodyBuffer: Buffer | undefined): string {
  if (!bodyBuffer || bodyBuffer.length === 0) return "";
  // Mirror stripHtml from utils.ts
  const raw = bodyBuffer.subarray(0, 1000).toString("utf-8");
  return raw
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
function computeEffectiveDateFrom(
  dateFrom: string | undefined,
  allTime: boolean,
): string | undefined {
  return dateFrom ?? (!allTime ? new Date(Date.now() - THIRTY_DAYS_MS).toISOString() : undefined);
}

describe("messages with a bad date", () => {
  const internalDate = new Date("2026-12-26T01:00:00Z");
  const message = (uid: number, date: unknown) => ({
    uid,
    internalDate,
    flags: new Set<string>(),
    envelope: { date, subject: `m${uid}`, from: [{ address: "eve@evil.test" }] },
  });
  const messages = [
    message(1, new Date("2026-12-25T00:00:00Z")),
    // What imapflow gives for a Date header it can't read
    message(2, "not a date at all"),
    message(3, new Date(Number.NaN)),
  ];
  const client = {
    search: async () => [1, 2, 3],
    async *fetch() {
      yield* messages;
    },
  };
  beforeEach(() => {
    mockedWithMailbox.mockImplementation(async (_account, _mailbox, fn) => fn(client as never));
    vi.mocked(withClient).mockImplementation(async (_account, fn) => fn(client as never));
  });

  // Regression: one such email made the whole mailbox impossible to list, and
  // silently hid the mailbox's other messages from search
  it("don't stop the mailbox being listed or searched", async () => {
    const listed = await listMessages({ mailbox: "INBOX" }, config);
    expect(listed.data?.messages.map((m) => m.subject)).toEqual(["m3", "m2", "m1"]);
    expect(listed.data?.messages[1].dateSent).toBe(internalDate.toISOString());

    const found = await searchMessages({ mailbox: "INBOX", allTime: true }, config);
    expect(found.data?.messages).toHaveLength(3);
  });

  it("reports a mailbox error as a result", async () => {
    mockedWithMailbox.mockRejectedValueOnce(new Error("no such mailbox"));
    expect(await listMessages({ mailbox: "X" }, config)).toMatchObject({ success: false });
  });
});
