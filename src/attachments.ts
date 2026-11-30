import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Image attachments (design change-log 三十, m0-results R). Files live under `<data dir>/sessions/<id>/attachments/<sha256>.<ext>`
 * (dir 0700, files 0600). The event log and raw.jsonl only ever hold a reference (id, mime, size, sha256, dimensions), never the bytes.
 * The type is decided by magic bytes, not by what the client declared; SVG and everything outside png / jpeg / webp / gif is refused.
 */
export const IMAGE_EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
export const EXT_MIME: Record<string, string> = Object.fromEntries(Object.entries(IMAGE_EXT).map(([m, e]) => [e, m]));

export const ATTACH_LIMITS = {
  /** images per message */
  maxImages: 5,
  /** one image after the browser compressed it (the UI aims below ~3 MB) */
  maxImageBytes: 8 * 1024 * 1024,
  /** all images of one message together */
  maxMessageBytes: 20 * 1024 * 1024,
  /** longest side in pixels (decompression bomb guard; read from the header, nothing is decoded) */
  maxDimension: 8000,
  /** everything one session keeps in its attachments directory */
  maxSessionBytes: 200 * 1024 * 1024,
};

/** What an event / API response carries about one image. `id` is the file name inside the attachments dir. */
export interface ImageRef { id: string; mime: string; size: number; sha256: string; width: number; height: number }
/** What an adapter gets: a reference plus the absolute path of the stored file. */
export interface AgentImage extends ImageRef { path: string }

export class AttachmentError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export const ATTACHMENT_ID = /^[0-9a-f]{64}\.(png|jpg|webp|gif)$/;
const SESSION_ID = /^[0-9a-f-]{36}$/;

const u16be = (b: Buffer, o: number) => b.readUInt16BE(o);

function jpegSize(b: Buffer): { width: number; height: number } | null {
  let o = 2;
  while (o + 4 <= b.length) {
    if (b[o] !== 0xff) return null;
    while (b[o] === 0xff && o < b.length) o++; // fill bytes
    const m = b[o++];
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) continue; // no length
    if (m === 0xd9 || m === 0xda) return null; // end / scan data before any frame header
    if (o + 2 > b.length) return null;
    const len = u16be(b, o);
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      if (o + 7 > b.length) return null;
      return { height: u16be(b, o + 3), width: u16be(b, o + 5) };
    }
    o += len;
  }
  return null;
}

function webpSize(b: Buffer): { width: number; height: number } | null {
  if (b.length < 30) return null;
  const kind = b.toString("latin1", 12, 16);
  if (kind === "VP8 ") {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  }
  if (kind === "VP8L") {
    if (b[20] !== 0x2f) return null;
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (kind === "VP8X") return { width: (b[24] | (b[25] << 8) | (b[26] << 16)) + 1, height: (b[27] | (b[28] << 8) | (b[29] << 16)) + 1 };
  return null;
}

/** Magic-byte type + header dimensions. Throws AttachmentError (415 wrong type, 400 unreadable, 413 too many pixels). */
export function sniffImage(b: Buffer): { mime: string; ext: string; width: number; height: number } {
  let mime: string | null = null;
  let dim: { width: number; height: number } | null = null;
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    mime = "image/png";
    if (b.length >= 24 && b.toString("latin1", 12, 16) === "IHDR") dim = { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  } else if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    mime = "image/jpeg"; dim = jpegSize(b);
  } else if (b.length >= 10 && /^GIF8[79]a$/.test(b.toString("latin1", 0, 6))) {
    mime = "image/gif"; dim = { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  } else if (b.length >= 16 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") {
    mime = "image/webp"; dim = webpSize(b);
  }
  if (!mime) throw new AttachmentError(415, "not a supported image: only PNG, JPEG, WebP and GIF are accepted (SVG and other formats are refused)");
  if (!dim || !dim.width || !dim.height) throw new AttachmentError(400, "the image is damaged: its size could not be read");
  const max = ATTACH_LIMITS.maxDimension;
  if (dim.width > max || dim.height > max) throw new AttachmentError(413, `the image is ${dim.width}x${dim.height} pixels; the limit is ${max}x${max}`);
  return { mime, ext: IMAGE_EXT[mime], ...dim };
}

export const attachmentsDir = (dataDir: string, sessionId: string) => {
  if (!SESSION_ID.test(sessionId)) throw new Error("bad session id");
  return path.join(dataDir, "sessions", sessionId, "attachments");
};

export const attachmentPath = (dataDir: string, sessionId: string, id: string) => {
  if (!ATTACHMENT_ID.test(id)) throw new AttachmentError(400, "bad attachment id");
  return path.join(attachmentsDir(dataDir, sessionId), id);
};

function dirBytes(dir: string): number {
  let n = 0;
  try { for (const f of fs.readdirSync(dir)) { try { n += fs.statSync(path.join(dir, f)).size; } catch {} } } catch {}
  return n;
}

/** Validate and store one image. The same bytes always land in the same file (content addressed). */
export function storeImage(dataDir: string, sessionId: string, bytes: Buffer): ImageRef {
  if (!bytes.length) throw new AttachmentError(400, "empty upload");
  if (bytes.length > ATTACH_LIMITS.maxImageBytes) throw new AttachmentError(413, `the image is ${(bytes.length / 1048576).toFixed(1)} MB; the limit is ${ATTACH_LIMITS.maxImageBytes / 1048576} MB per image`);
  const t = sniffImage(bytes);
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const id = `${sha256}.${t.ext}`;
  const dir = attachmentsDir(dataDir, sessionId);
  const file = path.join(dir, id);
  if (!fs.existsSync(file)) {
    if (dirBytes(dir) + bytes.length > ATTACH_LIMITS.maxSessionBytes) throw new AttachmentError(413, `this session already holds ${(dirBytes(dir) / 1048576).toFixed(0)} MB of images; the limit is ${ATTACH_LIMITS.maxSessionBytes / 1048576} MB per session`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, bytes, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  }
  return { id, mime: t.mime, size: bytes.length, sha256, width: t.width, height: t.height };
}

/** Re-read the reference of an already stored image from its file. Null when the file is gone. */
export function readImageRef(dataDir: string, sessionId: string, id: string): AgentImage | null {
  const file = attachmentPath(dataDir, sessionId, id);
  let bytes: Buffer;
  try { bytes = fs.readFileSync(file); } catch { return null; }
  const t = sniffImage(bytes);
  return { id, mime: t.mime, size: bytes.length, sha256: id.slice(0, 64), width: t.width, height: t.height, path: file };
}

/** Resolve the ids of one message. Throws AttachmentError (400 unknown / 413 too many or too big). */
export function resolveImages(dataDir: string, sessionId: string, ids: unknown): AgentImage[] {
  if (ids == null) return [];
  if (!Array.isArray(ids)) throw new AttachmentError(400, "attachments must be a list of attachment ids");
  const uniq = [...new Set(ids.map((x) => String(x)))];
  if (uniq.length > ATTACH_LIMITS.maxImages) throw new AttachmentError(413, `at most ${ATTACH_LIMITS.maxImages} images per message (got ${uniq.length})`);
  const out: AgentImage[] = [];
  let total = 0;
  for (const id of uniq) {
    const r = readImageRef(dataDir, sessionId, id);
    if (!r) throw new AttachmentError(400, `unknown attachment ${id.slice(0, 12)}: upload the image to this session first`);
    total += r.size;
    out.push(r);
  }
  if (total > ATTACH_LIMITS.maxMessageBytes) throw new AttachmentError(413, `the images of one message may total ${ATTACH_LIMITS.maxMessageBytes / 1048576} MB (this one is ${(total / 1048576).toFixed(1)} MB)`);
  return out;
}

/** What goes into the user_msg event: the reference without the path. */
export const toRef = (i: ImageRef): ImageRef => ({ id: i.id, mime: i.mime, size: i.size, sha256: i.sha256, width: i.width, height: i.height });

/** Delete the attachments directory of these sessions (and nothing else). Returns how many directories existed. */
export function removeAttachments(dataDir: string, sessionIds: string[]): number {
  let n = 0;
  for (const id of sessionIds) {
    if (!SESSION_ID.test(id)) continue;
    const dir = attachmentsDir(dataDir, id);
    if (!fs.existsSync(dir)) continue;
    try { fs.rmSync(dir, { recursive: true, force: true }); n++; } catch {}
  }
  return n;
}

/** Strip inline image data from a raw log line (a Codex data: URL, a Claude base64 source) so no image bytes reach raw.jsonl. */
export function scrubRaw(line: string): string {
  if (line.length < 512 || !line.includes("base64,")) return line;
  return line.replace(/base64,[A-Za-z0-9+/=]{256,}/g, (m) => `base64,<${m.length - 7} chars omitted>`);
}
