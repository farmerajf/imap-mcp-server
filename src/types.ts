// Mail account
export interface MailAccount {
  name: string;
  email: string;
  aliases: string[];
  enabled: boolean;
  accountType: string;
}

// Mailbox (folder)
export interface Mailbox {
  name: string;
  account: string;
  unreadCount: number;
  messageCount: number;
  fullPath: string;
}

// Message summary (used in list/search results)
export interface MessageSummary {
  id: string;
  messageId: string;
  deepLink: string;
  subject: string;
  sender: string;
  dateSent: string;
  dateReceived: string;
  isRead: boolean;
  isFlagged: boolean;
  hasAttachments: boolean;
  previewText: string;
  mailbox: string;
  account: string;
}

// Full message detail
export interface MessageDetail extends MessageSummary {
  recipients: {
    to: string[];
    cc: string[];
    bcc: string[];
  };
  body: string;
  htmlBody?: string;
  attachments: Attachment[];
  headers?: Record<string, string>;
}

export interface Attachment {
  name: string;
  size: number;
  mimeType: string;
}

// Downloaded attachment result
export interface DownloadedAttachment {
  success: boolean;
  path: string;
  filename: string;
  size: number;
  mimeType: string;
}

export interface DownloadedAttachments {
  success: boolean;
  files: DownloadedAttachment[];
}

// Mailbox summary for overview
export interface MailboxSummary {
  name: string;
  unreadCount: number;
  totalCount: number;
  latestMessageDate: string | null;
}

export interface AccountSummary {
  name: string;
  mailboxes: MailboxSummary[];
}

// Generic result type (named JXAResult for historical reasons — used by both JXA and IMAP layers)
export interface JXAResult<T> {
  success: boolean;
  data?: T;
  error?: string;
}
