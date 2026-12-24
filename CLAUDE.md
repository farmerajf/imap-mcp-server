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

HTTP mode requires `port` and `apiKey` in config.json. Auth uses API key in the URL path: `POST /:apiKey/mcp`. Optional `basePath` for reverse proxy support (e.g. Tailscale Funnel). Optional `allowedOrigins` to restrict to specific browser origins (e.g. `["https://claude.ai"]`).

## Architecture

- **Entry point**: `src/index.ts` — transport selection (stdio vs HTTP/Express)
- **Config**: `src/config.ts` — loads config.json, validates per transport mode
- **Server**: `src/server.ts` — registers all MCP tools with Zod schemas
- **IMAP layer**: `src/imap/` — direct IMAP via imapflow, no Mail.app required
  - `client.ts` — connection management, opaque message ID encoding
  - `accounts.ts` — account listing from config
  - `mailboxes.ts` — mailbox listing and summary (concurrent STATUS)
  - `messages.ts` — list, get, search, move, mark, delete
  - `compose.ts` — create_draft, reply_to_message, forward_message (APPEND to Drafts)
  - `send.ts` — send_draft (validates the draft, delivers it, files the sent copy)
  - `attachments.ts` — download attachments
- **SMTP layer**: `src/smtp.ts` — delivers a raw message via nodemailer, TLS required
- **Types**: `src/types.ts`
- **Utils**: `src/utils.ts` — deep link builder, text helpers, query utilities

## Key patterns

- One persistent ImapFlow client per account (lazy connect, kept alive)
- Message IDs are opaque base64url-encoded refs (`account + mailbox + uid`) so callers never need to pass account/mailbox separately to move/mark/delete/reply/forward
- All compose tools create drafts only (IMAP APPEND). `send_draft` is the only tool that sends, so clients can require approval for it alone
- `send_draft` only accepts messages in the drafts mailbox, and the caller must repeat the draft's recipients
- Sending is capped by `maxSendsPerHour` (default 20, all accounts, in memory), counted before delivery
- Once SMTP has accepted a message, later failures are reported as warnings, never errors, so callers don't retry and send twice
- Search uses server-side IMAP criteria (FROM/DATE/FLAG are indexed and fast; TEXT is full-scan)
- Default search range: last 30 days (pass `all_time: true` to override)

## Configuration

`config.json` at project root (or path via `CONFIG_PATH` env var):

```json
{
  "transport": "stdio",
  "port": 3032,
  "apiKey": "your-secret-key",
  "basePath": "/imap-mcp",
  "allowedOrigins": ["https://claude.ai"],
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
- Mock `executeJXA` / IMAP client with `vi.mock` to test modules without a live server
- Pure helper functions (utils, config, search logic) must have full unit test coverage
- New tools and bug fixes must each include at least one test proving the behaviour

## Project tracking

Work tickets are tracked in the Obsidian base: [Apple Mail MCP server.base](obsidian://open?vault=Personal&file=Projects%2FApple%20Mail%20MCP%20server%2FApple%20Mail%20MCP%20server.base)
