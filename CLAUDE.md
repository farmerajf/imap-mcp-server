# IMAP MCP Server

MCP server providing programmatic access to any IMAP email account.

## Build & Run

```bash
npm install
npm run build    # tsc → dist/
npm start        # tsc, then node --watch dist/index.js — auto-restarts whenever
                 # dist/ changes (e.g. from a separate `npm run build`), so a
                 # supervisor (launchd/Service Manager) only needs to launch it
                 # once and never has to notice/restart it itself
npm run dev      # tsc --watch (compile-on-save only, no restart — use with
                 # `npm start` running separately for full auto-restart)
```

## Transport modes

Configured via `config.json` (or `CONFIG_PATH` env var) or CLI args (`--stdio`).

- **stdio** (default): For Claude Desktop and local use
- **http**: HTTP server with Streamable HTTP transport for remote access (Claude Web, iOS, etc.)

HTTP mode requires `port` and an https `publicUrl`. It listens on `host` (default `127.0.0.1`, behind a tunnel or reverse proxy that provides HTTPS). Clients authenticate with OAuth (authorization code + PKCE, approved on a passkey sign-in page) and call `POST /mcp` with a bearer token.

## Architecture

- **Entry point**: `src/index.ts` — transport selection and startup
- **HTTP app**: `src/http.ts` — Express app: security headers, host and origin checks, `/mcp` routes (also served at `/`), error handling
- **OAuth**: `src/oauth.ts` — sign-in flow and token check; `src/tokens.ts` — hashed token storage; `src/login-limiter.ts` — per-address attempt limits; `src/pages.ts` — shared sign-in page bits
- **Passkeys**: `src/passkey-auth.ts` — WebAuthn sign-in and enrollment routes (SimpleWebAuthn); `src/passkeys.ts` — `passkeys.json`, re-read on every use so CLI changes apply at once, and changed only under `passkeys.json.lock`; `src/passkeys-cli.ts` — `npm run passkeys -- add|list|remove`
- **Config**: `src/config.ts` — loads config.json, validates per transport mode
- **Server**: `src/server.ts` — registers all MCP tools with Zod schemas
- **IMAP layer**: `src/imap/` — direct IMAP via imapflow, no Mail.app required
  - `client.ts` — connection management, opaque message ID encoding
  - `accounts.ts` — account listing from config
  - `mailboxes.ts` — mailbox listing and summary (concurrent STATUS)
  - `messages.ts` — list, get, search, move, mark, delete
  - `compose.ts` — create_draft, reply_to_message, forward_message (APPEND to Drafts)
  - `sender.ts` — which address a draft comes from, and whether it belongs to the account
  - `send.ts` — send_draft (validates the draft, delivers it, files the sent copy)
  - `attachments.ts` — download attachments
  - `save-file.ts` — confines saved files to `attachmentsDirectory`
  - `parse.ts` — `parseMessage`, the only place that should call mailparser
- **SMTP layer**: `src/smtp.ts` — delivers a raw message via nodemailer, TLS required
- **Types**: `src/types.ts`
- **Utils**: `src/utils.ts` — deep link builder, text helpers, query utilities

## Key patterns

- One persistent ImapFlow client per account (lazy connect, kept alive)
- Message IDs are opaque base64url-encoded refs (`account + mailbox + uid`) so callers never need to pass account/mailbox separately to move/mark/delete/reply/forward
- All compose tools create drafts only (IMAP APPEND). `send_draft` is the only tool that sends, so clients can require approval for it alone
- Replies come from the address the original was received on, and any other sender must pass `canSendFrom`. Aliases are worked out from the mail itself, never from a configured list
- `send_draft` only accepts messages in the drafts mailbox, and the caller must repeat the draft's recipients
- Sending is capped by `maxSendsPerHour` (default 20, all accounts, in memory), counted before delivery
- Once SMTP has accepted a message, later failures are reported as warnings, never errors, so callers don't retry and send twice
- Search uses server-side IMAP criteria (FROM/DATE/FLAG are indexed and fast; TEXT is full-scan)
- Email content is hostile input: parse raw messages with `parseMessage`, not `simpleParser`; use linear-time HTML handling (no regexes that can backtrack); pass sender-chosen names through `safeFilename`; never let one malformed message throw while listing others
- Only `isAllowedRedirectUri` addresses may receive an OAuth code. Loosening it lets a phishing link steal mailbox access
- Passkeys are the only way to sign in. Never add a password back, and only a CLI-issued one-time link may add a passkey. WebAuthn checks stay in SimpleWebAuthn: require user verification, `none` attestation only, the `publicUrl` origin and RP ID, single-use challenges tied to the browser by a signed cookie, and compare-and-set on the counter. Unfinished sign-ins must not take up memory, or strangers can push out a real one
- Every grant records the credential ID of the passkey that approved it, and `TokenStore` refuses it once that passkey is gone. MCP sessions belong to the grant that opened them
- Dependencies are pinned to exact versions, and `.npmrc` turns off install scripts
- Default search range: last 30 days (pass `all_time: true` to override)

## Configuration

`config.json` at project root (or path via `CONFIG_PATH` env var):

```json
{
  "port": 3032,
  "host": "127.0.0.1",
  "publicUrl": "https://imap-mcp.example.com",
  "allowedRedirectUris": [],
  "attachmentsDirectory": "~/Downloads",
  "excludeSearchMailboxes": ["Junk", "Deleted Messages", "Trash", "Spam", "Archive"],
  "accounts": [
    {
      "name": "iCloud",
      "host": "imap.mail.me.com",
      "port": 993,
      "secure": true,
      "user": "you@icloud.com",
      "password": "app-specific-password",
      "draftsMailbox": "Drafts",
      "sentMailbox": "Sent Messages",
      "trashMailbox": "Deleted Messages",
      "smtp": { "host": "smtp.mail.me.com", "port": 587 }
    }
  ]
}
```

`smtp` is optional, and sending is disabled for accounts without it. It uses the account's `user` and `password` unless `smtp.user` or `smtp.password` is set. Port 465 uses TLS from the start; any other port must support STARTTLS. Set `saveToSent: false` if the provider files sent mail itself (e.g. Gmail).

iCloud requires an app-specific password from appleid.apple.com → Sign-In & Security → App-Specific Passwords.

## Testing

Every change must be accompanied by tests. Before implementing any feature or fix, ensure existing behaviour is covered to prevent regression.

```bash
npm test           # run all tests
npm run test:watch # watch mode
npm run coverage   # coverage report
npm run test:perf  # integration perf tests (requires config.json with real credentials)
```

- Unit tests live in `src/__tests__/` mirroring the source tree
- Mock the IMAP client with `vi.mock` to test modules without a live server
- Pure helper functions (utils, config, search logic) must have full unit test coverage
- New tools and bug fixes must each include at least one test proving the behaviour

## Project tracking

Work tickets are tracked in the Obsidian base: [Apple Mail MCP server.base](obsidian://open?vault=Personal&file=Projects%2FApple%20Mail%20MCP%20server%2FApple%20Mail%20MCP%20server.base)
