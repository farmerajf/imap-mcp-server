import { describe, it, expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../server.js";

describe("send_draft tool", () => {
  it("is marked as destructive and requires a draft ID and recipients", async () => {
    const server = createServer({ transport: "stdio", host: "127.0.0.1", port: 0, password: "", maxResults: 50, attachmentsDirectory: "/tmp", accounts: [] });
    const client = new Client({ name: "test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);

    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "send_draft")!;
    expect(tool.annotations).toMatchObject({ destructiveHint: true, openWorldHint: true, readOnlyHint: false });
    expect(tool.inputSchema.required).toEqual(["draft_id", "recipients"]);
    await client.close();
  });
});
