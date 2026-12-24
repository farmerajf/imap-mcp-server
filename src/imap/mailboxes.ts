import type { Config } from "../config.js";
import type { JXAResult, Mailbox, AccountSummary, MailboxSummary } from "../types.js";
import { findAccount, type ImapAccountConfig } from "../config.js";
import { withClient } from "./client.js";

async function getMailboxesForAccount(
  account: ImapAccountConfig,
): Promise<Mailbox[]> {
  return withClient(account, async (client) => {
    const list = await client.list();
    return list
      .filter((mb) => !mb.flags.has("\\Noselect"))
      .map((mb) => ({
        name: mb.path,
        account: account.name,
        unreadCount: 0,
        messageCount: 0,
        fullPath: `${account.name}/${mb.path}`,
      }));
  });
}

export async function listMailboxes(
  config: Config,
  accountName?: string,
): Promise<JXAResult<Mailbox[]>> {
  try {
    const accounts = accountName
      ? [findAccount(config, accountName)]
      : config.accounts;

    const results: Mailbox[] = [];
    for (const account of accounts) {
      const mbs = await getMailboxesForAccount(account);
      results.push(...mbs);
    }
    return { success: true, data: results };
  } catch (e: unknown) {
    return { success: false, error: String(e) };
  }
}

export async function getMailboxSummary(
  config: Config,
): Promise<JXAResult<AccountSummary[]>> {
  try {
    const summaries: AccountSummary[] = [];

    for (const account of config.accounts) {
      const mbSummaries = await withClient(account, async (client) => {
        const list = await client.list();
        const selectable = list.filter((mb) => !mb.flags.has("\\Noselect"));

        // Run STATUS concurrently — iCloud supports it and it cuts summary
        // time from O(n × latency) to roughly O(latency) for n mailboxes.
        const settled = await Promise.allSettled(
          selectable.map(async (mb) => {
            const status = await client.status(mb.path, {
              messages: true,
              unseen: true,
            });
            if (!status) throw new Error(`No status for ${mb.path}`);
            return {
              name: mb.path,
              unreadCount: status.unseen ?? 0,
              totalCount: status.messages ?? 0,
              latestMessageDate: null,
            } as MailboxSummary;
          }),
        );

        return settled
          .filter((r): r is PromiseFulfilledResult<MailboxSummary> => r.status === "fulfilled")
          .map((r) => r.value);
      });

      summaries.push({ name: account.name, mailboxes: mbSummaries });
    }

    return { success: true, data: summaries };
  } catch (e: unknown) {
    return { success: false, error: String(e) };
  }
}
