import { expect, it } from "vitest";
import { parseMessage } from "../../imap/parse.js";

const mail = (type: string, body: string) =>
  Buffer.from(`From: a@b.test\r\nContent-Type: ${type}\r\n\r\n${body}`);

it("keeps plain text and converts HTML-only mail", async () => {
  expect((await parseMessage(mail("text/plain", "hello"))).text?.trim()).toBe("hello");
  expect((await parseMessage(mail("text/html", "<p>one</p><p>two</p>"))).text).toBe("one\ntwo");
});

it("handles hostile HTML quickly", async () => {
  const started = performance.now();
  await parseMessage(mail("text/html", "<div>".repeat(100_000)));
  await parseMessage(mail("text/html", "<".repeat(500_000)));
  expect(performance.now() - started).toBeLessThan(3000);
});
