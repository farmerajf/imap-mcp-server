# Apple Mail MCP Server

MCP server for Apple Mail on macOS via JXA (JavaScript for Automation). Read, search, and compose emails programmatically through the Model Context Protocol.

## Requirements

- macOS with Apple Mail configured
- Node.js 18+
- Automation permissions: System Settings > Privacy & Security > Automation > allow your terminal/app to control Mail

## Setup

```bash
npm install
npm run build
```

Create a `config.json` in the project root and keep it private with `chmod 600 config.json`, since it holds your email password:

```json
{
  "port": 3032,
  "password": "a-long-random-password",
  "publicUrl": "https://imap-mcp.example.com",
  "accounts": [
    {
      "name": "iCloud",
      "host": "imap.mail.me.com",
      "port": 993,
      "user": "you@icloud.com",
      "password": "app-specific-password"
    }
  ]
}
```

## Usage

### Stdio (for Claude Desktop / Claude Code)

```bash
node dist/index.js --stdio
```

Claude Desktop config (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "apple-mail": {
      "command": "node",
      "args": ["/path/to/apple-mail-mcp/dist/index.js", "--stdio"]
    }
  }
}
```

### HTTP (for remote clients)

```bash
npm start
```

Starts an HTTP server with Streamable HTTP transport. Endpoint: `http://localhost:{port}/mcp`, or the same address without `/mcp`. Clients sign in with OAuth, approved with a passkey (recommended) or the `password` from `config.json`. See [Security](#security).

### Signing in with a passkey

With passkeys, nobody can give an app access to your email without a passkey you added, usually one in iCloud Keychain unlocked with Face ID or Touch ID. There is no password to steal or guess.

1. Set `publicUrl` to the server's https address and add `"signIn": "passkey"` to `config.json`. You can delete `password`.
2. Build and start the server (`npm start`).
3. In the server's folder, run `npm run passkeys -- add "Adam's iPhone"`. It prints a link that works once, for 10 minutes.
4. Open the link on the device that will keep the passkey, tap **Create a passkey**, and confirm with Face ID or Touch ID.
5. Reconnect each app. Switching to passkeys signs out every app that signed in with the password.

```bash
npm run passkeys -- list                 # passkeys that can sign in
npm run passkeys -- add "Work laptop"    # another one-time link
npm run passkeys -- remove 3fa9c1e0b2    # apps this passkey approved lose access at once
```

Passkeys belong to the server's host name. If `publicUrl` moves to another host, add new passkeys there.

## Tools

### Reading

| Tool | Description |
|------|-------------|
| `list_accounts` | List all configured mail accounts |
| `list_mailboxes` | List mailboxes for an account or all accounts |
| `get_mailbox_summary` | Unread counts and recent activity overview |
| `list_messages` | List messages in a mailbox with pagination |
| `get_message` | Get full message content, recipients, and attachment metadata |
| `search_messages` | Search across mailboxes by query, sender, subject, date, flags |

### Composing

The compose tools only create drafts. `send_draft` is the only tool that sends email, so you can set your MCP client to ask for approval on that tool alone.

| Tool | Description |
|------|-------------|
| `create_draft` | Create a new email draft |
| `reply_to_message` | Create a reply draft |
| `forward_message` | Create a forward draft (without the original's attachments) |
| `send_draft` | Send a draft immediately |

Sending is off until you add an `smtp` block to an account in `config.json`. It reuses the account's IMAP login unless you set `user` or `password` in the block. For iCloud:

```json
"smtp": { "host": "smtp.mail.me.com", "port": 587 }
```

At most 20 emails can be sent in any hour, across all accounts. Set `maxSendsPerHour` at the top level of `config.json` to change this.

### Sending from an alias

List the account's other addresses in its `aliases`. IMAP can't look them up, and your provider must already allow the account to send from them. An address that only receives mail through a catch-all may not be able to send.

```json
"aliases": ["hello@example.com", "family@example.com"]
```

Replies come from the address the original was sent to when it is the account's `user` or one of its `aliases`, and otherwise from `user`. The compose tools also take a `from` address, which must be one of these. `list_accounts` shows them, and searches for your own mail include them.

### Managing

| Tool | Description |
|------|-------------|
| `move_message` | Move a message to a different mailbox |
| `mark_message` | Set read/unread, flagged, or color flag (supports bulk) |
| `delete_message` | Move to trash or permanently delete (supports bulk) |

## Config Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `port` | number | — | HTTP server port |
| `signIn` | `"passkey"` or `"password"` | `"password"` | How sign-ins are approved. `"passkey"` turns password sign-in off and needs `publicUrl` to be an https address |
| `password` | string | — | Password for signing in over HTTP, when `signIn` is `"password"`. Use at least 16 random characters. Changing it signs out every client |
| `host` | string | `127.0.0.1` | Address to listen on. The default only accepts connections from this computer, such as a tunnel or reverse proxy |
| `publicUrl` | string | from the request | The server's public URL |
| `allowedRedirectUris` | string[] | `[]` | Extra OAuth callback URLs to accept, matched exactly. Claude, ChatGPT and apps on localhost are built in |
| `attachmentsDirectory` | string | `~/Downloads` | The only directory attachments can be saved to |
| `excludeSearchMailboxes` | string[] | `["Junk", "Deleted Messages", "Trash", "Spam"]` | Mailboxes to skip in search |

Transport is selected by CLI flag: `--stdio` for stdio, otherwise HTTP.

## Security

In HTTP mode this server gives whoever holds a token full access to your email.

- **Sign-in**: OAuth with PKCE. Codes are only sent to allowed callback URLs, and the sign-in page shows where access is going.
- **Passkeys** (`"signIn": "passkey"`): the sign-in page asks for a passkey, with Face ID, Touch ID or a PIN required, and never accepts a password. Each challenge works once, for 5 minutes, only in the browser that asked for it and only on `publicUrl`. Passkeys are verified with [SimpleWebAuthn](https://simplewebauthn.dev), pinned to an exact version. A passkey can only be added with a one-time link from `npm run passkeys -- add`, which needs a shell on the server's computer. Ten failed checks block an address for 15 minutes. `passkeys.json` holds public keys only, and only hashes of unused links.
- **Passwords** (`"signIn": "password"`): five wrong passwords block an address for 15 minutes, and 50 in an hour block all new sign-ins. Clients that are already signed in are not affected.
- **Tokens**: access tokens last an hour. Refresh tokens rotate and expire after 180 days without use. Only hashes are stored, in `tokens.json`. With passkeys, each grant records the passkey that approved it.
- **Revoking access**: with passkeys, `npm run passkeys -- remove <id>` stops every app that passkey approved, straight away, without a restart. With a password, change `password` in `config.json` and restart; every client has to sign in again.
- **What a passkey doesn't cover**: the server still signs in to your mail provider with the app-specific password in `config.json`, and apps you approved keep their tokens until you revoke them. Anyone with a shell on the server's computer can read both.
- **Network**: the server speaks plain HTTP and listens on `127.0.0.1`. Put a tunnel or reverse proxy that provides HTTPS in front of it.
- **Mail servers**: connections must be encrypted. With `"secure": false`, STARTTLS is required unless the host is this computer.
- **Attachments**: saved only inside `attachmentsDirectory`, never over an existing file.
- **Malicious emails**: an email can contain text written to trick an AI client. The server tells clients to treat email as untrusted, but cannot guarantee they do. Keep your client's approval prompts on for tools that delete or send.

## Architecture

All Apple Mail interaction happens through JXA scripts executed via `osascript`. Key performance patterns:

- **Batch property access** (`mb.messages.subject()`) for listing and searching — fetches all values in a single IPC call
- **`whose({id:...})`** for single-message lookup — narrows the reference so subsequent property access is fast, even in mailboxes with 20k+ messages
- **Unicode sanitization** strips U+2028/2029 (line/paragraph separators), U+FFFC, and control characters that break JSON transport
