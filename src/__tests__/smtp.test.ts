import { afterEach, describe, it, expect, vi } from "vitest";
import { createServer, type Server } from "node:net";
import type { AddressInfo } from "node:net";
import * as nodemailer from "nodemailer";
import type { ImapAccountConfig } from "../config.js";

vi.mock("nodemailer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("nodemailer")>();
  return { ...actual, createTransport: vi.fn(actual.createTransport) };
});

import { DeliveryUnknownError, sendRaw } from "../smtp.js";

const createTransport = vi.mocked(nodemailer.createTransport);

const account = (smtp?: ImapAccountConfig["smtp"]): ImapAccountConfig => ({
  name: "A",
  host: "imap.example.com",
  port: 993,
  user: "me@example.com",
  password: "imap-pass",
  smtp,
});
const envelope = { from: "me@example.com", to: ["b@example.com"] };
const raw = Buffer.from("Subject: x\r\n\r\nhi");

function fakeTransport(overrides: { verify?: () => unknown; sendMail?: () => unknown } = {}) {
  const transport = {
    verify: vi.fn(async () => overrides.verify?.()),
    sendMail: vi.fn(async () => overrides.sendMail?.() ?? { accepted: ["b@example.com"], rejected: [] }),
    close: vi.fn(),
  };
  createTransport.mockReturnValueOnce(transport as never);
  return transport;
}

let server: Server | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
  createTransport.mockClear();
});

describe("sendRaw", () => {
  it("throws when smtp is not configured", async () => {
    await expect(sendRaw(account(), envelope, raw)).rejects.toThrow("Sending is not enabled");
  });

  it("requires STARTTLS on port 587 and defaults to the IMAP login", async () => {
    const transport = fakeTransport();
    await sendRaw(account({ host: "smtp.example.com", port: 587 }), envelope, raw);
    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        secure: false,
        requireTLS: true,
        auth: { user: "me@example.com", pass: "imap-pass" },
      }),
    );
    expect(transport.sendMail).toHaveBeenCalledWith({ envelope, raw });
    expect(transport.close).toHaveBeenCalled();
  });

  it("uses implicit TLS on port 465 and separate credentials when given", async () => {
    fakeTransport();
    await sendRaw(account({ host: "h", port: 465, user: "u", password: "p" }), envelope, raw);
    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({ secure: true, auth: { user: "u", pass: "p" } }),
    );
  });

  it("treats login failures and server refusals as definitely not sent", async () => {
    const smtp = { host: "h", port: 465 };
    const login = fakeTransport({ verify: () => { throw new Error("bad login"); } });
    await expect(sendRaw(account(smtp), envelope, raw)).rejects.not.toBeInstanceOf(DeliveryUnknownError);
    expect(login.sendMail).not.toHaveBeenCalled();

    fakeTransport({ sendMail: () => { throw Object.assign(new Error("no"), { responseCode: 550 }); } });
    await expect(sendRaw(account(smtp), envelope, raw)).rejects.not.toBeInstanceOf(DeliveryUnknownError);
  });

  it("flags a dropped connection during sending as unknown delivery", async () => {
    fakeTransport({ sendMail: () => { throw new Error("socket closed"); } });
    await expect(sendRaw(account({ host: "h", port: 465 }), envelope, raw)).rejects.toBeInstanceOf(
      DeliveryUnknownError,
    );
  });

  it("never sends credentials to a real server that doesn't offer STARTTLS", async () => {
    const received: string[] = [];
    server = createServer((socket) => {
      socket.on("error", () => {});
      socket.write("220 test ESMTP\r\n");
      socket.on("data", (chunk) => {
        const line = chunk.toString();
        received.push(line);
        socket.write(line.startsWith("EHLO") ? "250-test\r\n250 AUTH PLAIN LOGIN\r\n" : "502 no\r\n");
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    await expect(sendRaw(account({ host: "127.0.0.1", port }), envelope, raw)).rejects.toThrow();
    expect(received.join("")).not.toMatch(/AUTH|MAIL FROM/);
  });
});
