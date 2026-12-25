import { describe, it, expect } from "vitest";
import { encodeMessageRef, decodeMessageRef } from "../../imap/client.js";

describe("encodeMessageRef / decodeMessageRef", () => {
  it("round-trips account, mailbox, and uid", () => {
    const encoded = encodeMessageRef("iCloud", "INBOX", 42);
    const decoded = decodeMessageRef(encoded);
    expect(decoded).toEqual({ account: "iCloud", mailbox: "INBOX", uid: 42 });
  });

  it("handles mailbox names with special characters", () => {
    const encoded = encodeMessageRef("Work", "Sent Messages", 999);
    const decoded = decodeMessageRef(encoded);
    expect(decoded).toEqual({ account: "Work", mailbox: "Sent Messages", uid: 999 });
  });

  it("returns null for invalid input", () => {
    expect(decodeMessageRef("not-valid-base64url!!!")).toBeNull();
    expect(decodeMessageRef("")).toBeNull();
    expect(decodeMessageRef("e30")).toBeNull(); // {} — missing fields
  });

  it.each([
    { a: "x", m: "INBOX", u: 0 },
    { a: "x", m: "INBOX", u: -1 },
    { a: "x", m: "INBOX", u: 1.5 },
    { a: "x", m: "INBOX", u: "1:*" },
    { a: "x", m: { toString: "INBOX" }, u: 1 },
  ])("returns null for a forged ID %j", (value) => {
    expect(decodeMessageRef(Buffer.from(JSON.stringify(value)).toString("base64url"))).toBeNull();
  });

  it("produces different IDs for different uids in the same mailbox", () => {
    const a = encodeMessageRef("iCloud", "INBOX", 1);
    const b = encodeMessageRef("iCloud", "INBOX", 2);
    expect(a).not.toBe(b);
  });

  it("produces different IDs for the same uid in different mailboxes", () => {
    const a = encodeMessageRef("iCloud", "INBOX", 1);
    const b = encodeMessageRef("iCloud", "Sent Messages", 1);
    expect(a).not.toBe(b);
  });
});
