import { simpleParser } from "mailparser";
import { writeFile, mkdir } from "fs/promises";
import { join, basename, dirname, extname } from "path";
import type { Config } from "../config.js";
import { findAccount } from "../config.js";
import type { JXAResult, DownloadedAttachment, DownloadedAttachments } from "../types.js";
import { withMailbox, decodeMessageRef } from "./client.js";

async function fetchParsed(
  config: Config,
  messageId: string,
): Promise<{ parsed: Awaited<ReturnType<typeof simpleParser>>; account: ReturnType<typeof findAccount> }> {
  const ref = decodeMessageRef(messageId);
  if (!ref) throw new Error(`Invalid message ID: ${messageId}`);

  const account = findAccount(config, ref.account);
  let sourceBuffer: Buffer | null = null;

  await withMailbox(account, ref.mailbox, async (client) => {
    for await (const msg of client.fetch(
      String(ref.uid),
      { uid: true, source: true },
      { uid: true },
    )) {
      sourceBuffer = msg.source as Buffer | null;
    }
  });

  if (!sourceBuffer) throw new Error("Message not found");
  const parsed = await simpleParser(sourceBuffer);
  return { parsed, account };
}

function resolveCollision(path: string): string {
  const dir = dirname(path);
  const ext = extname(path);
  const base = basename(path, ext);
  return join(dir, `${base}_${Date.now()}${ext}`);
}

export async function downloadAttachment(
  params: {
    messageId: string;
    attachmentName: string;
    savePath: string;
  },
  config: Config,
): Promise<JXAResult<DownloadedAttachment>> {
  try {
    const { parsed } = await fetchParsed(config, params.messageId);

    const target = (parsed.attachments ?? []).find(
      (a) =>
        (a.filename ?? "").toLowerCase() === params.attachmentName.toLowerCase() ||
        (a.contentDisposition === "attachment" && !a.filename && params.attachmentName === "attachment"),
    );

    if (!target) {
      return { success: false, error: `Attachment not found: ${params.attachmentName}` };
    }

    await mkdir(dirname(params.savePath), { recursive: true });

    let finalPath = params.savePath;
    try {
      await writeFile(finalPath, target.content, { flag: "wx" });
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        finalPath = resolveCollision(params.savePath);
        await writeFile(finalPath, target.content);
      } else {
        throw err;
      }
    }

    return {
      success: true,
      data: {
        success: true,
        path: finalPath,
        filename: target.filename ?? params.attachmentName,
        size: target.size ?? target.content.length,
        mimeType: target.contentType ?? "application/octet-stream",
      },
    };
  } catch (e: unknown) {
    return { success: false, error: String(e) };
  }
}

export async function downloadAllAttachments(
  params: { messageId: string; saveDirectory: string },
  config: Config,
): Promise<JXAResult<DownloadedAttachments>> {
  try {
    const { parsed } = await fetchParsed(config, params.messageId);

    const attachments = (parsed.attachments ?? []).filter(
      (a) => a.contentDisposition === "attachment" || a.filename,
    );

    if (attachments.length === 0) {
      return { success: false, error: "No attachments found on this message" };
    }

    await mkdir(params.saveDirectory, { recursive: true });

    const files: DownloadedAttachment[] = [];
    for (const att of attachments) {
      const filename = att.filename ?? `attachment_${Date.now()}`;
      let savePath = join(params.saveDirectory, filename);

      try {
        await writeFile(savePath, att.content, { flag: "wx" });
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") {
          savePath = resolveCollision(savePath);
          await writeFile(savePath, att.content);
        } else {
          throw err;
        }
      }

      files.push({
        success: true,
        path: savePath,
        filename,
        size: att.size ?? att.content.length,
        mimeType: att.contentType ?? "application/octet-stream",
      });
    }

    return { success: true, data: { success: true, files } };
  } catch (e: unknown) {
    return { success: false, error: String(e) };
  }
}
