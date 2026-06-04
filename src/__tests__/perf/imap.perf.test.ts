/**
 * IMAP performance test suite.
 *
 * Requires a valid config.json with at least one account configured.
 * Run with: npm run test:perf
 *
 * Each operation is run RUNS times and reports min/avg/p95/max latency.
 * Tests fail if the average exceeds the threshold defined per operation.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { loadConfig } from "../../config.js";
import { listAccounts } from "../../imap/accounts.js";
import { listMailboxes, getMailboxSummary } from "../../imap/mailboxes.js";
import {
  listMessages,
  getMessage,
  searchMessages,
} from "../../imap/messages.js";
import { getClient } from "../../imap/client.js";

const RUNS = 3;

// ─── Config ───────────────────────────────────────────────────────────────────

let config = loadConfig(process.env.CONFIG_PATH);

const skip = config.accounts.length === 0;
const maybeDescribe = skip ? describe.skip : describe;

if (skip) {
  console.warn(
    "[perf] No accounts configured in config.json — skipping all performance tests.",
  );
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

interface PerfResult {
  operation: string;
  runs: number;
  min: number;
  avg: number;
  p95: number;
  max: number;
  errors: number;
  threshold: number;
  passed: boolean;
}

const results: PerfResult[] = [];

async function measure<T>(
  operation: string,
  threshold: number,
  fn: () => Promise<T>,
): Promise<{ result: T | null; perf: PerfResult }> {
  const times: number[] = [];
  let errors = 0;
  let lastResult: T | null = null;

  for (let i = 0; i < RUNS; i++) {
    const start = performance.now();
    try {
      lastResult = await fn();
    } catch {
      errors++;
    }
    times.push(Math.round(performance.now() - start));
  }

  times.sort((a, b) => a - b);
  const avg = Math.round(times.reduce((s, t) => s + t, 0) / times.length);
  const p95 = times[Math.floor(times.length * 0.95)] ?? times[times.length - 1];

  const perf: PerfResult = {
    operation,
    runs: RUNS,
    min: times[0],
    avg,
    p95,
    max: times[times.length - 1],
    errors,
    threshold,
    passed: avg <= threshold,
  };

  results.push(perf);
  return { result: lastResult, perf };
}

function ms(n: number) {
  if (!isFinite(n)) return "—";
  return `${n}ms`;
}

// ─── Teardown: print summary table ────────────────────────────────────────────

afterAll(async () => {
  // Close all IMAP clients
  for (const account of config.accounts) {
    try {
      const client = getClient(account);
      if (client.usable) await client.logout();
    } catch {
      // ignore
    }
  }

  if (results.length === 0) return;

  const col = {
    op: Math.max(...results.map((r) => r.operation.length), 9),
    num: 7,
  };

  const hr = "─".repeat(col.op + col.num * 5 + 20);
  const header = [
    "Operation".padEnd(col.op),
    "Min".padStart(col.num),
    "Avg".padStart(col.num),
    "P95".padStart(col.num),
    "Max".padStart(col.num),
    "Limit".padStart(col.num),
    "  Status",
  ].join("  ");

  console.log("\n" + hr);
  console.log("  IMAP Performance Results");
  console.log(hr);
  console.log("  " + header);
  console.log(hr);

  for (const r of results) {
    const row = [
      r.operation.padEnd(col.op),
      ms(r.min).padStart(col.num),
      ms(r.avg).padStart(col.num),
      ms(r.p95).padStart(col.num),
      ms(r.max).padStart(col.num),
      ms(r.threshold).padStart(col.num),
      r.passed ? "  ✓ PASS" : "  ✗ FAIL",
    ].join("  ");
    console.log("  " + row + (r.errors > 0 ? `  (${r.errors} error(s))` : ""));
  }

  console.log(hr + "\n");
});

// ─── Tests ────────────────────────────────────────────────────────────────────

maybeDescribe("IMAP performance", () => {
  let firstMailbox = "INBOX";
  let firstMessageId: string | null = null;

  // ── Accounts ──────────────────────────────────────────────────────────────

  it("list_accounts (no network — reads config)", async () => {
    const { perf } = await measure("list_accounts", 10, () =>
      listAccounts(config),
    );
    console.log(`  list_accounts: avg ${ms(perf.avg)}`);
    expect(perf.passed).toBe(true);
  });

  // ── Mailboxes ─────────────────────────────────────────────────────────────

  it("list_mailboxes (first connect + LIST)", async () => {
    const { result, perf } = await measure("list_mailboxes", 3000, () =>
      listMailboxes(config),
    );
    console.log(`  list_mailboxes: avg ${ms(perf.avg)}, ${result?.data?.length ?? 0} mailboxes`);
    expect(perf.errors).toBe(0);
    expect(perf.passed).toBe(true);

    // Pick a real mailbox for subsequent tests
    if (result?.data?.length) {
      firstMailbox =
        result.data.find((m) => m.name === "INBOX")?.name ??
        result.data[0].name;
    }
  });

  it("get_mailbox_summary (STATUS per mailbox)", async () => {
    const { result, perf } = await measure("get_mailbox_summary", 5000, () =>
      getMailboxSummary(config),
    );
    console.log(`  get_mailbox_summary: avg ${ms(perf.avg)}`);
    expect(perf.errors).toBe(0);
    expect(perf.passed).toBe(true);
  });

  // ── Messages ──────────────────────────────────────────────────────────────

  it("list_messages INBOX (first page)", async () => {
    const { result, perf } = await measure(
      `list_messages [${firstMailbox}]`,
      2000,
      () => listMessages({ mailbox: firstMailbox, limit: 25 }, config),
    );
    const count = result?.data?.messages.length ?? 0;
    console.log(`  list_messages: avg ${ms(perf.avg)}, ${count} messages`);
    expect(perf.errors).toBe(0);
    expect(perf.passed).toBe(true);

    if (result?.data?.messages.length) {
      firstMessageId = result.data.messages[0].id;
    }
  });

  it("list_messages unread only", async () => {
    const { result, perf } = await measure(
      "list_messages [unread]",
      2000,
      () =>
        listMessages({ mailbox: firstMailbox, limit: 25, unreadOnly: true }, config),
    );
    console.log(
      `  list_messages unread: avg ${ms(perf.avg)}, ${result?.data?.messages.length ?? 0} messages`,
    );
    expect(perf.errors).toBe(0);
    expect(perf.passed).toBe(true);
  });

  // ── Search ────────────────────────────────────────────────────────────────
  //
  // TEXT/BODY criteria are not server-indexed on iCloud — speed depends on
  // mailbox count and total message volume. We report times but do not assert
  // a hard threshold; the excludeSearchMailboxes config reduces scope by
  // skipping Junk/Trash/Spam/Archive. FROM/DATE are indexed and fast (< 1s).

  it("search_messages single keyword (cross-mailbox TEXT, no threshold)", async () => {
    const { result, perf } = await measure(
      "search [single word]",
      Infinity,
      () => searchMessages({ query: "the", limit: 25 }, config),
    );
    console.log(
      `  search single keyword: avg ${ms(perf.avg)}, ${result?.data?.messages.length ?? 0} results`,
    );
    expect(perf.errors).toBe(0);
    // No threshold assertion — iCloud TEXT search speed is server-controlled
  });

  it("search_messages multi-word query (cross-mailbox TEXT, no threshold)", async () => {
    const { result, perf } = await measure(
      "search [multi-word]",
      Infinity,
      () => searchMessages({ query: "meeting update", limit: 25 }, config),
    );
    console.log(
      `  search multi-word: avg ${ms(perf.avg)}, ${result?.data?.messages.length ?? 0} results`,
    );
    expect(perf.errors).toBe(0);
    // No threshold assertion — iCloud TEXT search speed is server-controlled
  });

  it("search_messages with from filter", async () => {
    const { result, perf } = await measure(
      "search [from filter]",
      5000,
      () =>
        searchMessages(
          { mailbox: firstMailbox, from: "@", limit: 25 },
          config,
        ),
    );
    console.log(
      `  search from filter: avg ${ms(perf.avg)}, ${result?.data?.messages.length ?? 0} results`,
    );
    expect(perf.errors).toBe(0);
    expect(perf.passed).toBe(true);
  });

  it("search_messages with date range", async () => {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
      .toISOString()
      .split("T")[0];
    const { result, perf } = await measure(
      "search [date range]",
      5000,
      () =>
        searchMessages(
          { mailbox: firstMailbox, dateFrom: thirtyDaysAgo, limit: 25 },
          config,
        ),
    );
    console.log(
      `  search date range: avg ${ms(perf.avg)}, ${result?.data?.messages.length ?? 0} results`,
    );
    expect(perf.errors).toBe(0);
    expect(perf.passed).toBe(true);
  });

  it("search_messages body_query (opt-in body search)", async () => {
    const { result, perf } = await measure(
      "search [body_query]",
      15000,
      () =>
        searchMessages(
          { bodyQuery: "the", mailbox: firstMailbox, limit: 10 },
          config,
        ),
    );
    console.log(
      `  search body_query: avg ${ms(perf.avg)}, ${result?.data?.messages.length ?? 0} results`,
    );
    // Body search is slower — just report errors, don't fail on threshold
    expect(perf.errors).toBe(0);
  });

  // ── Get message ───────────────────────────────────────────────────────────

  it("get_message (full source + parse)", async () => {
    if (!firstMessageId) {
      console.warn("  get_message: skipped — no message ID from list_messages");
      return;
    }
    const { result, perf } = await measure("get_message", 3000, () =>
      getMessage({ messageId: firstMessageId! }, config),
    );
    const bodyLen = result?.data?.body.length ?? 0;
    console.log(
      `  get_message: avg ${ms(perf.avg)}, body ${bodyLen} chars`,
    );
    expect(perf.errors).toBe(0);
    expect(perf.passed).toBe(true);
  });
});
