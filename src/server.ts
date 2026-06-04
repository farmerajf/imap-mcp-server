import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { listAccounts } from "./imap/accounts.js";
import { listMailboxes, getMailboxSummary } from "./imap/mailboxes.js";
import {
  listMessages,
  getMessage,
  searchMessages,
  moveMessage,
  markMessage,
  deleteMessage,
} from "./imap/messages.js";
import { createDraft, replyToMessage, forwardMessage } from "./imap/compose.js";
import { downloadAttachment, downloadAllAttachments } from "./imap/attachments.js";
import type { Config } from "./config.js";

function errorResponse(message: string) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ error: message }) }],
    isError: true as const,
  };
}

function successResponse(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

export function createServer(config: Config): McpServer {
  const server = new McpServer({ name: "apple-mail", version: "2.0.0" });

  // list_accounts
  server.tool(
    "list_accounts",
    "List all configured mail accounts",
    {},
    async () => {
      const result = await listAccounts(config);
      if (!result.success) return errorResponse(result.error!);
      return successResponse({ accounts: result.data });
    },
  );

  // list_mailboxes
  server.tool(
    "list_mailboxes",
    "List mailboxes (folders) for an account or all accounts",
    { account_name: z.string().optional().describe("Filter to a specific account") },
    async ({ account_name }) => {
      const result = await listMailboxes(config, account_name);
      if (!result.success) return errorResponse(result.error!);
      return successResponse({ mailboxes: result.data });
    },
  );

  // get_mailbox_summary
  server.tool(
    "get_mailbox_summary",
    "Quick overview of unread counts and message totals across all mailboxes",
    {},
    async () => {
      const result = await getMailboxSummary(config);
      if (!result.success) return errorResponse(result.error!);
      return successResponse({ accounts: result.data });
    },
  );

  // list_messages
  server.tool(
    "list_messages",
    "List messages in a mailbox with pagination",
    {
      mailbox: z.string().describe('Mailbox name e.g. "INBOX"'),
      account: z.string().optional().describe("Account name (from list_accounts)"),
      limit: z.number().min(1).max(100).optional().describe("Number of messages (default 25, max 100)"),
      offset: z.number().min(0).optional().describe("Pagination offset (default 0)"),
      unread_only: z.boolean().optional().describe("Only return unread messages"),
    },
    async ({ mailbox, account, limit, offset, unread_only }) => {
      const result = await listMessages(
        { mailbox, account, limit: limit ?? 25, offset: offset ?? 0, unreadOnly: unread_only },
        config,
      );
      if (!result.success) return errorResponse(result.error!);
      return successResponse(result.data);
    },
  );

  // get_message
  server.tool(
    "get_message",
    "Get full message content including body, recipients, and attachment metadata. Pass the id from list_messages or search_messages.",
    {
      message_id: z.string().describe("Opaque message ID from list_messages or search_messages"),
    },
    async ({ message_id }) => {
      const result = await getMessage({ messageId: message_id }, config);
      if (!result.success) return errorResponse(result.error!);
      return successResponse(result.data);
    },
  );

  // search_messages
  server.tool(
    "search_messages",
    "Search messages using server-side IMAP filters. All filters are ANDed. The `query` field uses OR semantics — a message matches if it contains ANY of the space-separated words (good for multi-topic/sender discovery). For precise field matching use `subject`, `from`, or `to` instead.",
    {
      query: z.string().optional().describe("Full-text OR search — message matches if it contains any of the words. Use subject/from/to for exact field matching."),
      account: z.string().optional().describe("Limit to a specific account"),
      mailbox: z.string().optional().describe("Limit to a specific mailbox"),
      from: z.string().optional().describe("Filter by sender address or name"),
      to: z.string().optional().describe("Filter by recipient address"),
      from_me: z.boolean().optional().describe("Only show messages sent from your own addresses"),
      subject: z.string().optional().describe("Filter by subject (substring match)"),
      body_query: z.string().optional().describe("Search body text specifically"),
      date_from: z.string().optional().describe("Messages on or after this date (ISO format)"),
      date_to: z.string().optional().describe("Messages before this date (ISO format)"),
      is_unread: z.boolean().optional().describe("Filter by read status"),
      is_flagged: z.boolean().optional().describe("Filter by flag status"),
      limit: z.number().min(1).max(100).optional().describe("Max results (default 25, max 100)"),
    },
    async (params) => {
      const result = await searchMessages(
        {
          query: params.query,
          account: params.account,
          mailbox: params.mailbox,
          from: params.from,
          to: params.to,
          fromMe: params.from_me,
          subject: params.subject,
          bodyQuery: params.body_query,
          dateFrom: params.date_from,
          dateTo: params.date_to,
          isUnread: params.is_unread,
          isFlagged: params.is_flagged,
          limit: params.limit ?? 25,
        },
        config,
      );
      if (!result.success) return errorResponse(result.error!);
      return successResponse(result.data);
    },
  );

  // create_draft
  server.tool(
    "create_draft",
    "Create a new draft email saved to the Drafts mailbox. Open Mail.app to review and send.",
    {
      to: z.array(z.string()).describe("Recipient email addresses"),
      subject: z.string().describe("Email subject"),
      body: z.string().describe("Email body text"),
      cc: z.array(z.string()).optional().describe("CC recipients"),
      bcc: z.array(z.string()).optional().describe("BCC recipients"),
      from_account: z.string().optional().describe("Account to send from (defaults to first account)"),
      is_html: z.boolean().optional().describe("Whether body is HTML"),
    },
    async (params) => {
      const result = await createDraft(
        {
          to: params.to,
          subject: params.subject,
          body: params.body,
          cc: params.cc,
          bcc: params.bcc,
          fromAccount: params.from_account,
          isHtml: params.is_html,
        },
        config,
      );
      if (!result.success) return errorResponse(result.error!);
      return successResponse(result.data);
    },
  );

  // reply_to_message
  server.tool(
    "reply_to_message",
    "Create a reply draft with correct threading headers. Saved to Drafts — open Mail.app to review and send.",
    {
      message_id: z.string().describe("Opaque message ID from list_messages or search_messages"),
      body: z.string().describe("Reply body text"),
      reply_all: z.boolean().optional().describe("Reply to all recipients"),
      is_html: z.boolean().optional().describe("Whether body is HTML"),
    },
    async (params) => {
      const result = await replyToMessage(
        { messageId: params.message_id, body: params.body, replyAll: params.reply_all, isHtml: params.is_html },
        config,
      );
      if (!result.success) return errorResponse(result.error!);
      return successResponse(result.data);
    },
  );

  // forward_message
  server.tool(
    "forward_message",
    "Create a forward draft. Saved to Drafts — open Mail.app to review and send.",
    {
      message_id: z.string().describe("Opaque message ID from list_messages or search_messages"),
      to: z.array(z.string()).describe("Forward recipient addresses"),
      body: z.string().optional().describe("Text to prepend above the forwarded message"),
      is_html: z.boolean().optional().describe("Whether body is HTML"),
    },
    async (params) => {
      const result = await forwardMessage(
        { messageId: params.message_id, to: params.to, body: params.body, isHtml: params.is_html },
        config,
      );
      if (!result.success) return errorResponse(result.error!);
      return successResponse(result.data);
    },
  );

  // move_message
  server.tool(
    "move_message",
    "Move a message to a different mailbox",
    {
      message_id: z.string().describe("Opaque message ID from list_messages or search_messages"),
      target_mailbox: z.string().describe("Destination mailbox name"),
    },
    async (params) => {
      const result = await moveMessage(
        { messageId: params.message_id, targetMailbox: params.target_mailbox },
        config,
      );
      if (!result.success) return errorResponse(result.error!);
      return successResponse(result.data);
    },
  );

  // mark_message
  server.tool(
    "mark_message",
    "Change message read/flagged status. Supports bulk operations.",
    {
      message_id: z.union([z.string(), z.array(z.string())]).describe("Opaque message ID(s) — supports bulk"),
      is_read: z.boolean().optional().describe("Set read (true) or unread (false)"),
      is_flagged: z.boolean().optional().describe("Set (true) or clear (false) flag"),
    },
    async (params) => {
      const result = await markMessage(
        { messageId: params.message_id, isRead: params.is_read, isFlagged: params.is_flagged },
        config,
      );
      if (!result.success) return errorResponse(result.error!);
      return successResponse(result.data);
    },
  );

  // delete_message
  server.tool(
    "delete_message",
    "Move message(s) to trash or permanently delete. Supports bulk operations.",
    {
      message_id: z.union([z.string(), z.array(z.string())]).describe("Opaque message ID(s) — supports bulk"),
      permanent: z.boolean().optional().describe("Permanently delete instead of moving to trash"),
    },
    async (params) => {
      const result = await deleteMessage(
        { messageId: params.message_id, permanent: params.permanent },
        config,
      );
      if (!result.success) return errorResponse(result.error!);
      return successResponse(result.data);
    },
  );

  // download_attachment
  server.tool(
    "download_attachment",
    "Download a specific attachment from a message to a file path",
    {
      message_id: z.string().describe("Opaque message ID from list_messages or search_messages"),
      attachment_name: z.string().describe("Filename of the attachment to download"),
      save_path: z.string().describe("Full destination file path"),
    },
    async ({ message_id, attachment_name, save_path }) => {
      const result = await downloadAttachment(
        { messageId: message_id, attachmentName: attachment_name, savePath: save_path },
        config,
      );
      if (!result.success) return errorResponse(result.error!);
      return successResponse(result.data);
    },
  );

  // download_all_attachments
  server.tool(
    "download_all_attachments",
    "Download all attachments from a message to a directory",
    {
      message_id: z.string().describe("Opaque message ID from list_messages or search_messages"),
      save_directory: z.string().describe("Destination directory (created if it does not exist)"),
    },
    async ({ message_id, save_directory }) => {
      const result = await downloadAllAttachments(
        { messageId: message_id, saveDirectory: save_directory },
        config,
      );
      if (!result.success) return errorResponse(result.error!);
      return successResponse(result.data);
    },
  );

  return server;
}
