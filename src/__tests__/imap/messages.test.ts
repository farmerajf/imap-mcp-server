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
