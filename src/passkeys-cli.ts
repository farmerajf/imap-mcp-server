#!/usr/bin/env node
// Manage the passkeys that can sign in to this server. Run it on the computer
// the server runs on, in the same folder: npm run passkeys -- <command>
//
// It has no sign-in of its own. Anyone who can run commands as this user can
// already read config.json, which holds the mail password itself.

import { loadConfig, isPasskeyOrigin } from "./config.js";
import { ENROLLMENT_TTL_MS, PASSKEYS_FILE, PasskeyStore } from "./passkeys.js";

const USAGE = `Usage: npm run passkeys -- <command>

  add [name]     Print a one-time link that adds a passkey. It works once,
                 for ${ENROLLMENT_TTL_MS / 60000} minutes. Open it yourself, on the device that will keep the passkey.
  list           Show the passkeys that can sign in.
  remove <id>    Remove a passkey. Apps it signed in lose access straight away.
                 The id can be the first 8 or more characters shown by list.`;

function cleanName(raw: string | undefined): string {
  const name = (raw ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 60);
  return name || `Passkey added ${new Date().toISOString().slice(0, 10)}`;
}

export function runPasskeysCommand(args: string[], store: PasskeyStore, publicUrl: string | undefined): { out: string; code: number } {
  const [command, ...rest] = args;
  if (command === "add") {
    if (!publicUrl || !isPasskeyOrigin(publicUrl)) {
      return { out: "Set publicUrl in config.json to this server's https address first.", code: 1 };
    }
    const name = cleanName(rest.join(" "));
    const { token, expires } = store.createEnrollment(name);
    const link = `${new URL(publicUrl).origin}/oauth/passkey/enroll#${token}`;
    return {
      out: [
        `Open this link to add the passkey "${name}". It works once, until ${new Date(expires).toLocaleTimeString()}:`,
        "",
        `  ${link}`,
        "",
        "Anyone with the link can add a passkey until then, so don't send it to anyone.",
      ].join("\n"),
      code: 0,
    };
  }
  if (command === "list") {
    const passkeys = store.list();
    if (passkeys.length === 0) return { out: "No passkeys yet. Add one with: npm run passkeys -- add", code: 0 };
    const lines = passkeys.map((p) => {
      const used = p.lastUsedAt ? `last used ${new Date(p.lastUsedAt).toLocaleString()}` : "never used";
      return `${p.id.slice(0, 12)}  ${p.name}  (added ${new Date(p.createdAt).toLocaleDateString()}, ${used})`;
    });
    return { out: lines.join("\n"), code: 0 };
  }
  if (command === "remove") {
    const prefix = rest[0] ?? "";
    if (prefix.length < 8) return { out: "Give at least the first 8 characters of the id, from: npm run passkeys -- list", code: 1 };
    const matches = store.list().filter((p) => p.id.startsWith(prefix));
    if (matches.length !== 1) {
      return { out: matches.length ? "More than one passkey matches. Give more of the id." : "No passkey has that id.", code: 1 };
    }
    store.remove(matches[0].id);
    return { out: `Removed "${matches[0].name}". Apps it signed in have lost access.`, code: 0 };
  }
  return { out: USAGE, code: command === undefined || command === "help" ? 0 : 1 };
}

// Run only when executed directly, not when imported by tests
if (process.argv[1] && /passkeys-cli\.(js|ts)$/.test(process.argv[1])) {
  try {
    const config = loadConfig(process.env.CONFIG_PATH);
    const result = runPasskeysCommand(process.argv.slice(2), new PasskeyStore(PASSKEYS_FILE), config.publicUrl);
    console.log(result.out);
    process.exitCode = result.code;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
