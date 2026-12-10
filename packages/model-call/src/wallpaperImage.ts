import { createHash } from 'node:crypto';

/**
 * The one check a model-made image passes before it is stored or served. Pure: bytes in, a verdict out. Nothing is decoded or re-encoded here (no image library is in the repo,
 * so the server has no decoder to attack): the declared type is checked against the magic bytes, and the size is read from the header of the format.
 * Only a strictly anchored `data:image/(png|jpeg|webp);base64,` URL is read. Any other URL (an https one included) is refused and never fetched.
 */
export const WALLPAPER_MAX_BYTES = 8 * 1024 * 1024;
export const WALLPAPER_MIN_SIDE = 256;
export const WALLPAPER_MAX_SIDE = 4096;
/** 4 base64 characters per 3 bytes, rounded up for the padding: the longest string that can still decode to the byte cap. Longer is refused before any decode. */
export const WALLPAPER_MAX_BASE64_CHARS = 11_200_000;

export type WallpaperContentType = 'image/png' | 'image/jpeg' | 'image/webp';
export interface WallpaperImage {
  contentType: WallpaperContentType;
  bytes: Buffer;
  width: number;
  height: number;
  sha256: Buffer;
}
export type WallpaperImageRefusal = 'not_data_url' | 'too_large' | 'bad_base64' | 'type_mismatch' | 'truncated' | 'bad_dimensions' | 'animated';
export type WallpaperImageResult = { ok: true; image: WallpaperImage } | { ok: false; reason: WallpaperImageRefusal };

const PREFIXES: ReadonlyArray<[string, WallpaperContentType]> = [
  ['data:image/png;base64,', 'image/png'],
  ['data:image/jpeg;base64,', 'image/jpeg'],
  ['data:image/webp;base64,', 'image/webp'],
];
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

type Size = { width: number; height: number } | 'truncated' | 'animated' | 'mismatch';

function pngSize(b: Buffer): Size {
  if (b.length < 8 || !b.subarray(0, 8).equals(PNG_SIG)) return 'mismatch';
  let off = 8;
  let size: { width: number; height: number } | null = null;
  // Walk the chunks up to the first IDAT: IHDR must come first, and an acTL before the image data marks an animated PNG.
  while (off + 8 <= b.length) {
    const len = b.readUInt32BE(off);
    const type = b.toString('latin1', off + 4, off + 8);
    if (size === null) {
      if (type !== 'IHDR' || len !== 13 || off + 8 + 13 > b.length) return off + 8 + 13 > b.length ? 'truncated' : 'mismatch';
      size = { width: b.readUInt32BE(off + 8), height: b.readUInt32BE(off + 12) };
    } else if (type === 'acTL') return 'animated';
    else if (type === 'IDAT') return size;
    off += 12 + len;
  }
  return 'truncated';
}

function jpegSize(b: Buffer): Size {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return 'mismatch';
  let off = 2;
  while (off + 4 <= b.length) {
    if (b[off] !== 0xff) return 'mismatch';
    const marker = b[off + 1]!;
    if (marker === 0xff) {
      off += 1; // fill byte
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return 'truncated'; // end of image or start of scan with no frame header
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      off += 2; // markers with no length
      continue;
    }
    const len = b.readUInt16BE(off + 2);
    if (len < 2) return 'mismatch';
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (off + 9 > b.length || len < 8) return 'truncated';
      return { height: b.readUInt16BE(off + 5), width: b.readUInt16BE(off + 7) };
    }
    off += 2 + len;
  }
  return 'truncated';
}

function webpSize(b: Buffer): Size {
  if (b.length < 12 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WEBP') return 'mismatch';
  if (b.readUInt32LE(4) + 8 > b.length) return 'truncated';
  // Any animation chunk, wherever it sits, refuses the file.
  let size: { width: number; height: number } | null = null;
  let off = 12;
  while (off + 8 <= b.length) {
    const type = b.toString('latin1', off, off + 4);
    const len = b.readUInt32LE(off + 4);
    const d = off + 8;
    if (type === 'ANIM' || type === 'ANMF') return 'animated';
    if (size === null) {
      if (type === 'VP8X') {
        if (d + 10 > b.length) return 'truncated';
        if ((b[d]! & 0x02) !== 0) return 'animated';
        size = { width: 1 + b.readUIntLE(d + 4, 3), height: 1 + b.readUIntLE(d + 7, 3) };
      } else if (type === 'VP8 ') {
        if (d + 10 > b.length) return 'truncated';
        if (b[d + 3] !== 0x9d || b[d + 4] !== 0x01 || b[d + 5] !== 0x2a) return 'mismatch';
        return { width: b.readUInt16LE(d + 6) & 0x3fff, height: b.readUInt16LE(d + 8) & 0x3fff };
      } else if (type === 'VP8L') {
        if (d + 5 > b.length) return 'truncated';
        if (b[d] !== 0x2f) return 'mismatch';
        const bits = b.readUInt32LE(d + 1);
        return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
      } else return 'mismatch';
    }
    off = d + len + (len & 1);
  }
  return size ?? 'truncated';
}

/** Validates the `url` a gateway reply carried as an image. Never throws; a refusal names a reason code, never any of the content. */
export function validateWallpaperDataUrl(url: unknown): WallpaperImageResult {
  if (typeof url !== 'string') return { ok: false, reason: 'not_data_url' };
  const hit = PREFIXES.find(([p]) => url.startsWith(p));
  if (!hit) return { ok: false, reason: 'not_data_url' };
  const [prefix, declared] = hit;
  const body = url.slice(prefix.length);
  // Before any decode, and before the character check scans a huge string.
  if (body.length > WALLPAPER_MAX_BASE64_CHARS) return { ok: false, reason: 'too_large' };
  if (body.length === 0 || body.length % 4 !== 0 || !BASE64.test(body)) return { ok: false, reason: 'bad_base64' };
  const bytes = Buffer.from(body, 'base64');
  if (bytes.length > WALLPAPER_MAX_BYTES) return { ok: false, reason: 'too_large' };
  const size = declared === 'image/png' ? pngSize(bytes) : declared === 'image/jpeg' ? jpegSize(bytes) : webpSize(bytes);
  if (size === 'mismatch') return { ok: false, reason: 'type_mismatch' };
  if (size === 'truncated') return { ok: false, reason: 'truncated' };
  if (size === 'animated') return { ok: false, reason: 'animated' };
  for (const side of [size.width, size.height]) if (side < WALLPAPER_MIN_SIDE || side > WALLPAPER_MAX_SIDE) return { ok: false, reason: 'bad_dimensions' };
  return { ok: true, image: { contentType: declared, bytes, width: size.width, height: size.height, sha256: createHash('sha256').update(bytes).digest() } };
}
