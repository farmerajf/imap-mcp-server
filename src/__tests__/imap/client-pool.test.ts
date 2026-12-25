import { describe, it, expect, vi, beforeEach } from "vitest";

const instances: FakeFlow[] = [];

class FakeFlow {
  usable = false;
  closed = false;
  connects = 0;
  private release!: () => void;
  constructor(readonly options: { doSTARTTLS?: boolean } = {}) {
    instances.push(this);
  }
  on() {}
  connect() {
    this.connects++;
    return new Promise<void>((resolve) => {
      this.release = () => {
        this.usable = true;
        resolve();
      };
    });
  }
  finishConnect() {
    this.release();
  }
  close() {
    this.closed = true;
    this.usable = false;
  }
}

vi.mock("imapflow", () => ({ ImapFlow: FakeFlow }));

const { withClient, closeClient, getClient } = await import("../../imap/client.js");

const account = { name: "Test", host: "h", port: 993, user: "u", password: "p" } as never;

describe("IMAP client cache", () => {
  beforeEach(() => {
    closeClient(account);
    instances.length = 0;
  });

  it("shares one connection between concurrent callers", async () => {
    const a = withClient(account, async (c) => c);
    const b = withClient(account, async (c) => c);
    expect(instances).toHaveLength(1);
    instances[0].finishConnect();
    const [ca, cb] = await Promise.all([a, b]);
    expect(ca).toBe(cb);
    expect(instances[0].connects).toBe(1);
  });

  it("closes a dead client when replacing it", async () => {
    const first = withClient(account, async (c) => c);
    instances[0].finishConnect();
    await first;
    instances[0].usable = false; // e.g. socket timed out

    const second = withClient(account, async (c) => c);
    expect(instances).toHaveLength(2);
    expect(instances[0].closed).toBe(true);
    instances[1].finishConnect();
    expect(await second).toBe(instances[1]);
  });
});

describe("transport security", () => {
  const optionsFor = (extra: object) => {
    const other = { name: `tls-${JSON.stringify(extra)}`, host: "mail.test", port: 143, user: "u", password: "p", ...extra };
    getClient(other as never);
    return instances.at(-1)!.options;
  };

  it("requires STARTTLS when the connection doesn't start encrypted", () => {
    expect(optionsFor({ secure: false }).doSTARTTLS).toBe(true);
  });

  it("leaves TLS connections and local bridges alone", () => {
    expect(optionsFor({}).doSTARTTLS).toBeUndefined();
    expect(optionsFor({ secure: false, host: "127.0.0.1" }).doSTARTTLS).toBeUndefined();
  });
});
