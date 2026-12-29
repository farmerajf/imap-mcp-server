import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../../config.js";

vi.mock("../../imap/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../imap/client.js")>()),
  withMailbox: vi.fn(),
}));

import { downloadAllAttachments, downloadAttachment } from "../../imap/attachments.js";
import { encodeMessageRef, withMailbox } from "../../imap/client.js";
import { safeFilename } from "../../imap/save-file.js";

let base: string;
let root: string;
let config: Config;
const messageId = encodeMessageRef("Test", "INBOX", 1);

function deliverEmailWithAttachment(filename: string) {
  const source = Buffer.from(
    [
      "From: a@evil.test",
      "Content-Type: multipart/mixed; boundary=b",
      "",
      "--b",
      "Content-Type: application/octet-stream",
      `Content-Disposition: attachment; filename="${filename}"`,
      "",
      "payload",
      "--b--",
      "",
    ].join("\r\n"),
  );
  vi.mocked(withMailbox).mockImplementation(async (_account, _mailbox, fn) =>
    fn({
      async *fetch() {
        yield { source };
      },
    } as never),
  );
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "attachments-")));
  root = join(base, "Downloads");
  mkdirSync(join(base, "outside"));
  config = {
    transport: "stdio",
    port: 0,
    host: "127.0.0.1",
    attachmentsDirectory: root,
    maxResults: 50,
    accounts: [{ name: "Test", host: "h", port: 993, user: "u", password: "p" }],
  };
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const save = (savePath: string, attachmentName = "a.txt") =>
  downloadAttachment({ messageId, attachmentName, savePath }, config);

describe("download_attachment", () => {
  beforeEach(() => deliverEmailWithAttachment("a.txt"));

  it("saves to relative and absolute paths inside the attachments directory", async () => {
    expect((await save("a.txt")).data?.path).toBe(join(root, "a.txt"));
    expect((await save(join(root, "sub/b.txt"))).data?.path).toBe(join(root, "sub/b.txt"));
    expect(readFileSync(join(root, "sub/b.txt"), "utf8").trim()).toBe("payload");
  });

  // Regression: any path was accepted, so an email that talked the AI client
  // into saving its attachment to a startup script could run code.
  it.each(["../outside/x", "/etc/cron.d/x", "~/.ssh/authorized_keys", "sub/../../outside/x"])(
    "refuses %s",
    async (path) => {
      const result = await save(path);
      expect(result.success).toBe(false);
      expect(result.error).toContain("only be saved inside");
      expect(readdirSync(join(base, "outside"))).toEqual([]);
    },
  );

  it("expands ~ before checking", async () => {
    config.attachmentsDirectory = root;
    expect((await save(`${homedir()}/x`)).success).toBe(false);
  });

  it("refuses to follow a symlink out of the directory", async () => {
    mkdirSync(root);
    symlinkSync(join(base, "outside"), join(root, "link"));
    expect((await save("link/x")).success).toBe(false);
    expect((await save("link/new/x")).success).toBe(false);
    expect(readdirSync(join(base, "outside"))).toEqual([]);
  });

  it("never replaces an existing file or writes through a symlink", async () => {
    mkdirSync(root);
    writeFileSync(join(root, "a.txt"), "mine");
    symlinkSync(join(base, "outside/target"), join(root, "a_1.txt"));
    expect((await save("a.txt")).data?.path).toBe(join(root, "a_2.txt"));
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("mine");
    expect(existsSync(join(base, "outside/target"))).toBe(false);
  });
});

describe("download_all_attachments", () => {
  // Regression: the sender's file name was joined onto the directory as is
  it("keeps an attachment named ../../x inside the directory", async () => {
    deliverEmailWithAttachment("../../outside/escaped.txt");
    const result = await downloadAllAttachments({ messageId, saveDirectory: "." }, config);
    expect(result.data?.files[0].path).toBe(join(root, "escaped.txt"));
    expect(readdirSync(join(base, "outside"))).toEqual([]);
  });

  it("refuses a directory outside", async () => {
    deliverEmailWithAttachment("a.txt");
    const result = await downloadAllAttachments({ messageId, saveDirectory: base }, config);
    expect(result.success).toBe(false);
  });
});

describe("safeFilename", () => {
  it.each([
    ["invoice.pdf", "invoice.pdf"],
    ["..\\..\\x.txt", "x.txt"],
    [".zshrc", "zshrc"],
    ["..", "attachment"],
    ["a/", "attachment"],
    [undefined, "attachment"],
    ["fdp.\u202egpj.exe", "fdp.gpj.exe"],
    ["a\u0000b.txt", "ab.txt"],
  ])("%j becomes %j", (input, expected) => {
    expect(safeFilename(input)).toBe(expected);
  });

  it("shortens long names but keeps the extension", () => {
    const name = safeFilename(`${"a".repeat(500)}.pdf`);
    expect(name.length).toBe(200);
    expect(name.endsWith(".pdf")).toBe(true);
  });

  // Regression: the limit counted characters, so a long emoji name was too long
  // for the file system and blocked every attachment on the email
  it("counts bytes, and doesn't split a character", () => {
    const name = safeFilename(`${"😀".repeat(150)}.pdf`);
    expect(name).toBe(`${"😀".repeat(49)}.pdf`);
  });
});
