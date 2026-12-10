import { deflateSync } from 'node:zlib';

/**
 * Test images for the wallpaper validator. The PNG is a real, decodable file (8-bit grayscale, one flat colour, zlib-compressed). The JPEG and WebP files carry a complete,
 * valid header of the format (the validator reads headers only and never decodes), with a short stand-in for the entropy-coded data: they are NOT decodable pictures.
 */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (b: Buffer): number => {
  let c = 0xffffffff;
  for (const x of b) c = CRC_TABLE[(c ^ x) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type: string, data: Buffer): Buffer => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
};
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function pngBytes(width: number, height: number, opts: { animated?: boolean } = {}): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  const row = Buffer.alloc(1 + width, 0x80);
  const raw = Buffer.alloc(row.length * height);
  for (let y = 0; y < height; y++) row.copy(raw, y * row.length);
  const parts = [SIG, chunk('IHDR', ihdr)];
  if (opts.animated) parts.push(chunk('acTL', Buffer.from([0, 0, 0, 2, 0, 0, 0, 0])));
  parts.push(chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

export function jpegBytes(width: number, height: number): Buffer {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x01, 0x01, 0x11, 0x00]);
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x7f, 0xff, 0xd9]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, sos]);
}

const riff = (chunks: Buffer[]): Buffer => {
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...chunks]);
  const head = Buffer.alloc(8);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
};
const webpChunk = (type: string, data: Buffer): Buffer => {
  const h = Buffer.alloc(8);
  h.write(type, 0, 'latin1');
  h.writeUInt32LE(data.length, 4);
  return Buffer.concat([h, data, data.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0)]);
};

/** Lossy (`VP8 `) WebP header. */
export function webpBytes(width: number, height: number): Buffer {
  const d = Buffer.alloc(20);
  d.writeUIntLE(0x010000, 0, 3); // frame tag: key frame
  d.set([0x9d, 0x01, 0x2a], 3);
  d.writeUInt16LE(width, 6);
  d.writeUInt16LE(height, 8);
  return riff([webpChunk('VP8 ', d)]);
}
/** Extended (`VP8X`) WebP, optionally flagged animated and carrying ANIM and ANMF chunks. */
export function webpExtendedBytes(width: number, height: number, animated: boolean): Buffer {
  const x = Buffer.alloc(10);
  x[0] = animated ? 0x02 : 0;
  x.writeUIntLE(width - 1, 4, 3);
  x.writeUIntLE(height - 1, 7, 3);
  const chunks = [webpChunk('VP8X', x)];
  if (animated) chunks.push(webpChunk('ANIM', Buffer.alloc(6)), webpChunk('ANMF', Buffer.alloc(16)));
  else chunks.push(webpChunk('VP8L', Buffer.from([0x2f, ...((width - 1) | ((height - 1) << 14)).toString(16).padStart(8, '0').match(/../g)!.reverse().map((h) => parseInt(h, 16))])));
  return riff(chunks);
}
export const dataUrl = (type: 'png' | 'jpeg' | 'webp' | 'gif' | 'svg+xml', bytes: Buffer): string => `data:image/${type};base64,${bytes.toString('base64')}`;
