# IMAP MCP Server

MCP server for any IMAP email account. Read, search, compose and send email through the Model Context Protocol.

## Requirements

- Node.js 20+
- An IMAP account. iCloud needs an app-specific password

## Setup

```bash
npm install
npm run build
```

Create a `config.json` in the project root and keep it private with `chmod 600 config.json`, since it holds your email password:

```json
{
  "port": 3032,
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
    "imap-mail": {
      "command": "node",
      "args": ["/path/to/imap-mcp-server/dist/index.js", "--stdio"]
    }
  }
}
```

### HTTP (for remote clients)

```bash
npm start
```

Starts an HTTP server with Streamable HTTP transport. Endpoint: `http://localhost:{port}/mcp`, or the same address without `/mcp`. Clients sign in with OAuth, approved with a passkey. See [Security](#security).

### Signing in with a passkey

Nobody can give an app access to your email without a passkey you added, usually one in iCloud Keychain unlocked with Face ID or Touch ID. The server has no password of its own to steal or guess.

1. Set `publicUrl` in `config.json` to the server's https address.
2. Build and start the server (`npm start`).
3. In the server's folder, run `npm run passkeys -- add "Adam's iPhone"`. It prints a link that works once, for 10 minutes.
4. Open the link on the device that will keep the passkey, tap **Create a passkey**, and confirm with Face ID or Touch ID.
5. Connect each app.

```bash
npm run passkeys -- list                 # passkeys that can sign in
npm run passkeys -- add "Work laptop"    # another one-time link
npm run passkeys -- remove 3fa9c1e0b2    # apps this passkey approved lose access at once
```

If you lose every passkey, run `add` again on the server's computer. That is the only way back in, so nobody can do it remotely.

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

### Sending address

Replies come from the address the email was received on, including aliases, with nothing to configure. New drafts and forwards come from the account's `user`. Every compose tool also takes a `from` address, and returns the one it used.

IMAP can't list an account's aliases, so a chosen address is accepted once the account has sent mail from it or received mail on it. Your mail provider makes the final check when the draft is sent.

If a message doesn't show which address it was received on, for example when it reached an alias you have never sent from through a group email, the reply comes from `user`. Pass `from` to change it.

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
| `host` | string | `127.0.0.1` | Address to listen on. The default only accepts connections from this computer, such as a tunnel or reverse proxy |
| `publicUrl` | string | — | The server's public https address. Required for HTTP. Requests for any other host name are refused, except localhost |
| `allowedRedirectUris` | string[] | `[]` | Extra OAuth callback URLs to accept, matched exactly. Claude, ChatGPT and apps on localhost are built in |
| `attachmentsDirectory` | string | `~/Downloads` | The only directory attachments can be saved to |
| `excludeSearchMailboxes` | string[] | `["Junk", "Deleted Messages", "Trash", "Spam"]` | Mailboxes to skip in search |

Transport is selected by CLI flag: `--stdio` for stdio, otherwise HTTP.

## Security

In HTTP mode this server gives whoever holds a token full access to your email.

- **Sign-in**: OAuth with PKCE. Codes are only sent to allowed callback URLs, and the sign-in page shows where access is going.
- **Passkeys**: the sign-in page asks for a passkey, with Face ID, Touch ID or a PIN required. There is no password sign-in. Each challenge works once, for 5 minutes, only in the browser that asked for it and only on `publicUrl`. Passkeys are verified with [SimpleWebAuthn](https://simplewebauthn.dev), pinned to an exact version. A passkey can only be added with a one-time link from `npm run passkeys -- add`, which needs a shell on the server's computer. Ten failed checks block an address for 15 minutes. `passkeys.json` holds public keys only, and only hashes of unused links.
- **Tokens**: access tokens last an hour. Refresh tokens rotate, and a copied one that is used ends the sign-in. Each app has to sign in again after 30 days without use, and after 90 days in any case. Only hashes are stored, in `tokens.json`. Each grant records the passkey that approved it.
- **Revoking access**: `npm run passkeys -- remove <id>` stops every app that passkey approved, straight away, without a restart. Apps can also end their own access at `/oauth/revoke`.
- **What a passkey doesn't cover**: the server still signs in to your mail provider with the app-specific password in `config.json`, and apps you approved keep their tokens until you revoke them. Anyone with a shell on the server's computer can read both.
- **Network**: the server speaks plain HTTP and listens on `127.0.0.1`. Put a tunnel or reverse proxy that provides HTTPS in front of it.
- **Mail servers**: connections must be encrypted. With `"secure": false`, STARTTLS is required unless the host is this computer.
- **Attachments**: saved only inside `attachmentsDirectory`, never over an existing file. On macOS they are marked as downloaded, so the system checks them when they are opened.
- **Malicious emails**: an email can contain text written to trick an AI client. The server tells clients to treat email as untrusted, but cannot guarantee they do. Keep your client's approval prompts on for tools that delete or send.

## Architecture

All mail access uses IMAP directly, with one connection kept open per account. Messages are sent over SMTP. See `CLAUDE.md` for the source layout.
