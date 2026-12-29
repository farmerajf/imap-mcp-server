import { afterAll, describe, it, expect, vi, beforeEach } from "vitest";
import { simpleParser } from "mailparser";
import type { Config } from "../../config.js";

vi.mock("../../imap/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../imap/client.js")>()),
  withClient: vi.fn(),
  withMailbox: vi.fn(),
}));
vi.mock("../../smtp.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../smtp.js")>()),
  sendRaw: vi.fn(),
}));

import { decodeMessageRef, encodeMessageRef, withClient, withMailbox } from "../../imap/client.js";
import { createDraft, forwardMessage, replyToMessage } from "../../imap/compose.js";
import { prepareForSending, sendDraft } from "../../imap/send.js";
import { DeliveryUnknownError, sendRaw } from "../../smtp.js";

const config: Config = {
  transport: "stdio",
  host: "127.0.0.1",
  port: 0,
  maxResults: 50,
  attachmentsDirectory: "/tmp",
  excludeSearchMailboxes: ["Junk"],
  accounts: [
    {
      name: "iCloud",
      host: "imap.example.com",
      port: 993,
      user: "me@example.com",
      password: "x",
      smtp: { host: "smtp.example.com", port: 587 },
    },
    { name: "NoSmtp", host: "imap.example.com", port: 993, user: "no@example.com", password: "x" },
  ],
};

/** In-memory IMAP server: just enough to append, fetch and delete. */
const store = new Map<string, Buffer>();
let nextUid = 1; // never reset, as sent drafts are remembered across calls
const imap = {
  append: vi.fn(),
  fetchOne: vi.fn(),
  messageDelete: vi.fn(),
};
let selected = "";

// The hourly send limit is process-wide, so start each test in a fresh hour
let now = Date.parse("2026-01-01T00:00:00Z");
vi.useFakeTimers({ toFake: ["Date"] });
afterAll(() => vi.useRealTimers());

beforeEach(() => {
  vi.setSystemTime((now += 3 * 60 * 60 * 1000));
  vi.resetAllMocks();
  store.clear();
  imap.append.mockImplementation(async (mailbox: string, raw: Buffer) => {
    const uid = nextUid++;
    store.set(`${mailbox}/${uid}`, raw);
    return { destination: mailbox, uid };
  });
  imap.fetchOne.mockImplementation(async (uid: string) => {
    const source = store.get(`${selected}/${uid}`);
    return source ? { uid: Number(uid), source } : false;
  });
  imap.messageDelete.mockImplementation(async (uid: string) => store.delete(`${selected}/${uid}`));
  const client = {
    ...imap,
    list: async () =>
      ["INBOX", "Archive", "Junk", "Sent Messages", "Drafts"].map((path) => ({ path, flags: new Set() })),
    /** Like a real server, matches part of an address. */
    async search(criteria: { from?: string; to?: string }) {
      const [name, value] = Object.entries(criteria)[0];
      return [...store]
        .filter(([key]) => key.startsWith(`${selected}/`))
        .filter(([, raw]) => new RegExp(`^${name}:.*${value}`, "im").test(raw.toString().split("\r\n\r\n")[0]))
        .map(([key]) => Number(key.split("/")[1]));
    },
    async *fetch(uids: string | number[]) {
      for (const uid of [uids].flat()) {
        const source = store.get(`${selected}/${uid}`);
        if (!source) continue;
        const from = (await simpleParser(source)).from?.value;
        const headers = Buffer.from(source.toString().split("\r\n\r\n")[0] + "\r\n\r\n");
        yield { uid: Number(uid), source, headers, envelope: { from } };
      }
    },
  };
  vi.mocked(withClient).mockImplementation(async (_account, fn) => fn(client as never));
  vi.mocked(withMailbox).mockImplementation(async (_account, mailbox, fn) => {
    selected = mailbox;
    return fn(client as never);
  });
  vi.mocked(sendRaw).mockImplementation(async (_account, envelope) => ({
    accepted: envelope.to,
    rejected: [],
  }));
});

function put(mailbox: string, ...lines: string[]): string {
  const uid = nextUid++;
  store.set(`${mailbox}/${uid}`, Buffer.from(lines.join("\r\n")));
  return encodeMessageRef("iCloud", mailbox, uid);
}

const inMailbox = (mailbox: string) =>
  [...store].filter(([key]) => key.startsWith(`${mailbox}/`)).map(([, raw]) => raw);

async function newDraft(extra: Partial<Parameters<typeof createDraft>[0]> = {}) {
  const result = await createDraft(
    { to: ["Bob <bob@example.com>"], subject: "Hi", body: "Hello", ...extra },
    config,
  );
  return result.data!;
}

const send = (draft: { draftId?: string; recipients: string[] }) =>
  sendDraft({ draftId: draft.draftId!, recipients: draft.recipients }, config);

describe("creating drafts", () => {
  it("returns a draft ID and bare recipient addresses, and does not send", async () => {
    const draft = await newDraft({ cc: ["c@example.com"], bcc: ["d@example.com"] });
    expect(decodeMessageRef(draft.draftId!)).toMatchObject({ account: "iCloud", mailbox: "Drafts" });
    expect(draft.recipients).toEqual(["bob@example.com", "c@example.com", "d@example.com"]);
    expect(sendRaw).not.toHaveBeenCalled();
  });

  it("omits the draft ID when the server doesn't report a UID", async () => {
    imap.append.mockResolvedValueOnce({ destination: "Drafts" });
    const draft = await newDraft();
    expect(draft.success).toBe(true);
    expect(draft).not.toHaveProperty("draftId");
  });

  it("forwards to the given recipients with the original text", async () => {
    const id = put("INBOX", "From: a@example.com", "Subject: Plan", "", "original text");
    const result = await forwardMessage({ messageId: id, to: ["z@example.com"], body: "FYI" }, config);
    expect(result.data!.recipients).toEqual(["z@example.com"]);
    const mail = await simpleParser(inMailbox("Drafts")[0]);
    expect(mail.subject).toBe("Fwd: Plan");
    expect(mail.text).toContain("original text");
  });
});

describe("replyToMessage", () => {
  const original = [
    "From: Alice <alice@example.com>",
    "To: ME@example.com, bob@example.com",
    "Cc: carol@example.com, Alice@example.com",
    "Message-ID: <orig@example.com>",
    "References: <first@example.com>",
    "Subject: Lunch",
  ];

  it("replies only to the sender by default, with threading headers", async () => {
    const id = put("INBOX", ...original, "", "Hungry?");
    const result = await replyToMessage({ messageId: id, body: "Yes" }, config);
    expect(result.data!.recipients).toEqual(["alice@example.com"]);
    const mail = await simpleParser(inMailbox("Drafts")[0]);
    expect(mail.subject).toBe("Re: Lunch");
    expect(mail.inReplyTo).toBe("<orig@example.com>");
    expect(mail.references).toEqual(["<first@example.com>", "<orig@example.com>"]);
  });

  it("honours Reply-To", async () => {
    const id = put("INBOX", "Reply-To: list@example.com", ...original, "", "Hungry?");
    const result = await replyToMessage({ messageId: id, body: "Yes" }, config);
    expect(result.data!.recipients).toEqual(["list@example.com"]);
  });

  it("reply_all keeps CC recipients and leaves out the user and duplicates", async () => {
    const id = put("INBOX", ...original, "", "Hungry?");
    await replyToMessage({ messageId: id, body: "Yes", replyAll: true }, config);
    const raw = inMailbox("Drafts")[0].toString();
    expect(raw).toMatch(/^To: alice@example.com, bob@example.com$/m);
    expect(raw).toMatch(/^Cc: carol@example.com$/m);
  });
});

describe("sender address", () => {
  const reply = (id: string, extra = {}) => replyToMessage({ messageId: id, body: "Yes", ...extra }, config);
  const draft = (extra = {}) =>
    createDraft({ to: ["z@example.com"], subject: "x", body: "x", ...extra }, config);
  const sentFrom = (address: string) => put("Sent Messages", `From: ${address}`, "To: x@example.com", "", "x");

  it.each([
    ["an alias never sent from", ["To: Family <FAMILY@example.org>"], "family@example.org"],
    ["the main address", ["To: me@example.com"], "me@example.com"],
    ["the main address in Cc", ["To: bob@example.com", "Cc: me@example.com"], "me@example.com"],
    ["an alias among others", ["To: bob@example.com", "Cc: used@example.org"], "used@example.org"],
    ["an alias listed before the main address", ["To: used@example.org, me@example.com"], "used@example.org"],
    ["others only", ["To: bob@example.com, carol@example.com"], "me@example.com"],
    ["a mailing list", ["To: list@example.com", "List-Post: <mailto:list@example.com>"], "me@example.com"],
    ["the sender, with the user in BCC", ["To: a@example.com"], "me@example.com"],
    ["a Sign in with Apple address", ["To: abc@privaterelay.appleid.com"], "me@example.com"],
    ["nobody", [], "me@example.com"],
    ["a list, with a delivery header", ["Delivered-To: shop@example.org", "To: list@example.com", "List-Post: x"], "shop@example.org"],
    ["several, with a delivery header", ["Original-recipient: rfc822;shop@example.org", "To: bob@example.com, shop@example.org"], "shop@example.org"],
    ["others, with conflicting delivery headers", ["Delivered-To: boss@example.com", "Delivered-To: x@example.org", "To: b@example.com, c@example.com"], "me@example.com"],
    ["an alias, with the main address as delivery header", ["Delivered-To: me@example.com", "To: family@example.org"], "family@example.org"],
  ])("replies from the address the original was received on: %s", async (_name, headers, expected) => {
    sentFrom("used@example.org");
    const id = put("INBOX", "From: a@example.com", ...headers, "", "?");
    expect((await reply(id)).data!.from).toBe(expected);
    expect((await simpleParser(inMailbox("Drafts")[0])).from!.value[0].address).toBe(expected);
  });

  it("follows up on the user's own message from the address it was sent from", async () => {
    const lines = ["From: shop@example.org", "To: bob@example.com", "", "Hi"];
    expect((await reply(put("Sent Messages", ...lines))).data!.from).toBe("shop@example.org");
    expect((await reply(put("Archive", ...lines))).data!.from).toBe("shop@example.org");
  });

  it("reply_all leaves out the user's addresses", async () => {
    sentFrom("used@example.org");
    const id = put("INBOX", "From: a@example.com", "Delivered-To: family@example.org", "To: family@example.org, bob@example.com", "Cc: me@example.com, Used@example.org", "", "?");
    expect((await reply(id, { replyAll: true })).data!.recipients).toEqual(["a@example.com", "bob@example.com"]);
  });

  it("accepts an address the account has sent from", async () => {
    sentFrom("used@example.org");
    const from = "used@example.org";
    const id = put("INBOX", "From: a@example.com", "To: me@example.com", "", "?");
    expect((await reply(id, { from })).data!.from).toBe(from);
    expect((await forwardMessage({ messageId: id, to: ["z@example.com"], from }, config)).data!.from).toBe(from);
    expect((await draft({ from })).data!.from).toBe(from);
  });

  it("accepts an address the account has received mail on", async () => {
    put("Archive", "From: a@example.com", "To: family@example.org", "", "?");
    put("INBOX", "From: a@example.com", "Delivered-To: shop@example.org", "To: shop@example.org, bob@example.com", "", "?");
    expect((await draft({ from: "family@example.org" })).data!.from).toBe("family@example.org");
    expect((await draft({ from: "shop@example.org" })).data!.from).toBe("shop@example.org");
  });

  it("refuses other people's addresses, and saves nothing", async () => {
    put("INBOX", "From: a@example.com", "To: me@example.com, boss@example.com", "", "group email");
    put("Archive", "From: me@example.com", "To: boss@example.com", "", "the user's own mail");
    put("Junk", "From: a@example.com", "To: boss@example.com", "", "spam");
    sentFrom("bigboss@example.com");
    const id = put("INBOX", "From: a@example.com", "To: me@example.com", "", "?");
    for (const from of ["boss@example.com", "a@example.com", "", "me@example.com\r\nBcc: x@example.com"]) {
      const results = [
        await reply(id, { from }),
        await forwardMessage({ messageId: id, to: ["z@example.com"], from }, config),
        await draft({ from }),
      ];
      for (const result of results) expect(result.error).toContain("Cannot send from");
    }
    expect(inMailbox("Drafts")).toEqual([]);
  });

  it("creates a draft in the account that owns the from address", async () => {
    const from = "no@example.com";
    expect(decodeMessageRef((await draft({ from })).data!.draftId!)!.account).toBe("NoSmtp");
    expect((await draft({ from, fromAccount: "iCloud" })).error).toContain("Cannot send from");
  });

  it("sends an alias reply with the alias as header and envelope sender", async () => {
    const id = put("INBOX", "From: a@example.com", "To: family@example.org", "", "?");
    expect((await send((await reply(id)).data!)).success).toBe(true);
    const [, envelope, raw] = vi.mocked(sendRaw).mock.calls[0];
    expect(envelope.from).toBe("family@example.org");
    expect(raw.toString()).toMatch(/^From: family@example.org\r$/m);
    expect(inMailbox("Sent Messages")).toEqual([raw]);
  });
});

describe("prepareForSending", () => {
  const date = new Date("2026-01-02T03:04:05Z");

  it("removes BCC including folded lines, and Mail.app draft headers", () => {
    const source = [
      "Bcc: hidden1@example.com,",
      "\thidden2@example.com",
      "X-Uniform-Type-Identifier: com.apple.mail-draft",
      "Subject: Hi",
      "Date: Thu, 01 Jan 1970 00:00:00 +0000",
      "",
      "Bcc: this line is body text",
    ].join("\n");
    expect(prepareForSending(Buffer.from(source), date).toString()).toBe(
      "Date: Fri, 02 Jan 2026 03:04:05 +0000\r\nSubject: Hi\r\n\r\nBcc: this line is body text",
    );
  });

  it("preserves 8-bit content and blank lines in the body", () => {
    const out = prepareForSending(Buffer.from("Subject: x\r\n\r\ncafé 你好\r\n\r\nend"), date);
    expect(out.toString("utf8")).toContain("\r\n\r\ncafé 你好\r\n\r\nend");
  });
});

describe("sendDraft", () => {
  it("delivers to every recipient, hides BCC, files a copy and removes the draft", async () => {
    const draft = await newDraft({ cc: ["c@example.com"], bcc: ["secret@example.com"] });
    const result = await send(draft);

    expect(result).toMatchObject({ success: true, data: { message: "Email sent", subject: "Hi" } });
    expect(result.data).not.toHaveProperty("warnings");
    const [, envelope, raw] = vi.mocked(sendRaw).mock.calls[0];
    expect(envelope).toEqual({
      from: "me@example.com",
      to: ["bob@example.com", "c@example.com", "secret@example.com"],
    });
    expect(raw.toString()).not.toContain("secret@example.com");
    expect(inMailbox("Sent Messages")).toEqual([raw]);
    expect(inMailbox("Drafts")).toEqual([]);
  });

  it("sends a reply", async () => {
    const id = put("INBOX", "From: a@example.com", "Message-ID: <o@example.com>", "", "?");
    const reply = await replyToMessage({ messageId: id, body: "Yes" }, config);
    expect((await send(reply.data!)).success).toBe(true);
    expect(vi.mocked(sendRaw).mock.calls[0][2].toString()).toContain("In-Reply-To: <o@example.com>");
  });

  it("matches recipients regardless of order and case", async () => {
    const draft = await newDraft({ cc: ["c@example.com"] });
    const result = await send({ ...draft, recipients: ["C@example.com", "BOB@example.com"] });
    expect(result.success).toBe(true);
  });

  it("refuses when the recipients don't match, and can be retried", async () => {
    const draft = await newDraft({ bcc: ["d@example.com"] });
    const result = await send({ ...draft, recipients: ["bob@example.com"] });
    expect(result.error).toContain("do not match");
    expect(result.error).toContain("d@example.com");
    expect(sendRaw).not.toHaveBeenCalled();
    expect((await send(draft)).success).toBe(true);
  });

  it("refuses messages outside the drafts mailbox", async () => {
    const id = put("INBOX", "From: a@example.com", "To: b@example.com", "", "x");
    const result = await send({ draftId: id, recipients: ["b@example.com"] });
    expect(result.error).toContain("Not a draft");
    expect(sendRaw).not.toHaveBeenCalled();
  });

  it("refuses when the account has no smtp settings", async () => {
    const draft = await newDraft({ fromAccount: "NoSmtp" });
    expect((await send(draft)).error).toContain("Sending is not enabled");
    expect(sendRaw).not.toHaveBeenCalled();
  });

  it("refuses more than 50 recipients", async () => {
    const to = Array.from({ length: 51 }, (_, i) => `u${i}@example.com`);
    expect((await send(await newDraft({ to }))).error).toContain("over the limit");
    expect(sendRaw).not.toHaveBeenCalled();
  });

  it("refuses invalid addresses", async () => {
    const id = put("Drafts", "From: me@example.com", 'To: "a b"@example.com', "", "x");
    const result = await send({ draftId: id, recipients: ["a b@example.com"] });
    expect(result.error).toContain("invalid address");
    expect(sendRaw).not.toHaveBeenCalled();
  });

  it("reports invalid IDs and missing drafts", async () => {
    expect((await send({ draftId: "bad", recipients: ["b@example.com"] })).error).toContain("Invalid draft ID");
    const gone = encodeMessageRef("iCloud", "Drafts", 99_999);
    expect((await send({ draftId: gone, recipients: ["b@example.com"] })).error).toContain("Draft not found");
  });

  it("keeps the draft and allows a retry when the server refuses the message", async () => {
    const draft = await newDraft();
    vi.mocked(sendRaw).mockRejectedValueOnce(new Error("550 nope"));
    expect((await send(draft)).error).toBe("Not sent: 550 nope");
    expect(inMailbox("Drafts")).toHaveLength(1);
    expect((await send(draft)).success).toBe(true);
  });

  it("does not claim the email was unsent when delivery is unknown", async () => {
    const draft = await newDraft();
    vi.mocked(sendRaw).mockRejectedValueOnce(new DeliveryUnknownError("timeout"));
    const result = await send(draft);
    expect(result.success).toBe(false);
    expect(result.error).toContain("may or may not");
    expect(inMailbox("Drafts")).toHaveLength(1);
  });

  it("only sends once when called twice at the same time", async () => {
    const draft = await newDraft();
    const results = await Promise.all([send(draft), send(draft)]);
    expect(results.filter((r) => r.success)).toHaveLength(1);
    expect(sendRaw).toHaveBeenCalledTimes(1);
  });

  it("reports success with a warning when the sent copy fails, and won't send again", async () => {
    const draft = await newDraft();
    imap.append.mockRejectedValueOnce(new Error("no such mailbox"));
    const result = await send(draft);
    expect(result.success).toBe(true);
    expect(result.data!.warnings![0]).toContain("Could not save a copy");
    expect(inMailbox("Drafts")).toHaveLength(1);

    expect((await send(draft)).error).toContain("already been sent");
    expect(sendRaw).toHaveBeenCalledTimes(1);
  });

  it("reports success with a warning when the draft can't be removed", async () => {
    const draft = await newDraft();
    imap.messageDelete.mockRejectedValueOnce(new Error("boom"));
    const result = await send(draft);
    expect(result.data!.warnings![0]).toContain("Could not remove the draft");
  });

  it("warns about recipients the server refused", async () => {
    const draft = await newDraft({ cc: ["bad@example.com"] });
    vi.mocked(sendRaw).mockResolvedValueOnce({
      accepted: ["bob@example.com"],
      rejected: ["bad@example.com"],
    });
    const result = await send(draft);
    expect(result.data!.warnings![0]).toContain("bad@example.com");
  });

  it("skips the sent copy when saveToSent is false", async () => {
    const [icloud, ...rest] = config.accounts;
    const noCopy = {
      ...config,
      accounts: [{ ...icloud, smtp: { ...icloud.smtp!, saveToSent: false } }, ...rest],
    };
    const draft = await newDraft();
    await sendDraft({ draftId: draft.draftId!, recipients: draft.recipients }, noCopy);
    expect(inMailbox("Sent Messages")).toEqual([]);
    expect(inMailbox("Drafts")).toEqual([]);
  });

  it("stops at the hourly limit across accounts, then allows more as the hour rolls on", async () => {
    const second = { ...config.accounts[0], name: "Second" };
    const limited = { ...config, maxSendsPerHour: 2, accounts: [config.accounts[0], second] };
    const sendFrom = async (fromAccount: string) => {
      const draft = (await createDraft({ to: ["b@example.com"], subject: "s", body: "b", fromAccount }, limited)).data!;
      return sendDraft({ draftId: draft.draftId!, recipients: draft.recipients }, limited);
    };

    vi.mocked(sendRaw).mockRejectedValueOnce(new DeliveryUnknownError("timeout"));
    expect((await sendFrom("iCloud")).success).toBe(false); // failed attempts count
    vi.setSystemTime(now + 30 * 60 * 1000);
    expect((await sendFrom("Second")).success).toBe(true);
    expect((await sendFrom("iCloud")).error).toContain("limit of 2 emails an hour");
    expect(sendRaw).toHaveBeenCalledTimes(2);

    vi.setSystemTime(now + 61 * 60 * 1000);
    expect((await sendFrom("iCloud")).success).toBe(true);
    expect((await sendFrom("iCloud")).success).toBe(false);
  });

  it("limits to 20 an hour by default", async () => {
    for (let i = 0; i < 20; i++) expect((await send(await newDraft())).success).toBe(true);
    expect((await send(await newDraft())).error).toContain("limit of 20");
  });
});
