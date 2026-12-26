import { execFile } from "node:child_process";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

// File systems allow 255 bytes. This leaves room for a number added to the name.
const MAX_NAME_BYTES = 200;

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Real path of the closest part of `path` that exists, with symlinks resolved. */
async function realExistingAncestor(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (e: unknown) {
    const parent = dirname(path);
    if ((e as NodeJS.ErrnoException).code !== "ENOENT" || parent === path) throw e;
    return realExistingAncestor(parent);
  }
}

/** Attachment names are chosen by the sender, so reduce them to a harmless file name. */
export function safeFilename(name: string | undefined): string {
  const cleaned = (name ?? "")
    .split(/[/\\]/)
    .pop()!
    // Control characters, and the bidi overrides used to disguise an extension
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069:]/g, "")
    .replace(/^[.\s]+/, "")
    .trim();
  if (!cleaned) return "attachment";
  const ext = truncateBytes(extname(cleaned), 40);
  return truncateBytes(basename(cleaned, extname(cleaned)), MAX_NAME_BYTES - Buffer.byteLength(ext)) + ext;
}

/** Shorten to a number of UTF-8 bytes without splitting a character. */
function truncateBytes(text: string, max: number): string {
  let bytes = 0;
  let out = "";
  for (const char of text) {
    bytes += Buffer.byteLength(char);
    if (bytes > max) break;
    out += char;
  }
  return out;
}

/**
 * Mark a file as downloaded, as browsers and Mail do, so macOS checks it for
 * malware when it is opened. Files written by Node don't get this by themselves.
 */
async function quarantine(path: string): Promise<void> {
  if (process.platform !== "darwin") return;
  const value = `0083;${Math.floor(Date.now() / 1000).toString(16)};IMAP MCP;`;
  await new Promise<void>((resolve) => {
    execFile("/usr/bin/xattr", ["-w", "com.apple.quarantine", value, path], (err) => {
      if (err) console.error("[attachments] Could not mark a file as downloaded:", err.message);
      resolve();
    });
  });
}

/**
 * Create `directory` and return its real path, refusing anything outside
 * `root`. Emails can contain instructions aimed at the AI client, so a save
 * path is never trusted: writing to a startup script or an SSH key file would
 * otherwise turn an email into control of this computer.
 */
export async function openSaveDirectory(root: string, directory: string): Promise<string> {
  const target = resolve(root, directory.replace(/^~(?=\/|$)/, homedir()));
  const refuse = () => new Error(`Attachments can only be saved inside ${root}`);
  if (!isInside(root, target)) throw refuse();

  await mkdir(root, { recursive: true });
  const realRoot = await realpath(root);
  // Checked before creating anything, in case a symlink leads elsewhere
  if (!isInside(realRoot, await realExistingAncestor(target))) throw refuse();
  await mkdir(target, { recursive: true });
  const realTarget = await realpath(target);
  if (!isInside(realRoot, realTarget)) throw refuse();
  return realTarget;
}

/** Write a new file, picking another name rather than replacing an existing one. */
export async function saveNewFile(
  directory: string,
  filename: string,
  content: Buffer,
): Promise<string> {
  const ext = extname(filename);
  const base = basename(filename, ext);
  for (let attempt = 0; ; attempt++) {
    const path = join(directory, attempt === 0 ? filename : `${base}_${attempt}${ext}`);
    try {
      // "wx" fails if the path exists, and doesn't follow a symlink placed there
      await writeFile(path, content, { flag: "wx", mode: 0o600 });
      await quarantine(path);
      return path;
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 1000) throw e;
    }
  }
}
