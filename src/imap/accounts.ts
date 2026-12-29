import { ownAddresses, type Config } from "../config.js";
import type { JXAResult, MailAccount } from "../types.js";

export async function listAccounts(
  config: Config,
): Promise<JXAResult<MailAccount[]>> {
  try {
    const accounts: MailAccount[] = config.accounts.map((a) => ({
      name: a.name,
      email: a.user,
      aliases: ownAddresses(a),
      enabled: true,
      accountType: "IMAP",
    }));
    return { success: true, data: accounts };
  } catch (e: unknown) {
    return { success: false, error: String(e) };
  }
}
