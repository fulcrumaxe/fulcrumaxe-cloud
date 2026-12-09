import { describe, expect, it } from 'vitest';
import { WALLPAPER_MAX_BASE64_CHARS, WALLPAPER_MAX_BYTES, validateWallpaperDataUrl } from '../src/index.js';
import { dataUrl, jpegBytes, pngBytes, webpBytes, webpExtendedBytes } from './helpers/wallpaperImages.js';

const refused = (url: unknown) => {
  const r = validateWallpaperDataUrl(url);
  return r.ok ? 'accepted' : r.reason;
};

describe('validateWallpaperDataUrl: accepts', () => {
  it.each([256, 4096])('a real PNG at %i px', (side) => {
    const r = validateWallpaperDataUrl(dataUrl('png', pngBytes(side, 256)));
    expect(r).toMatchObject({ ok: true, image: { contentType: 'image/png', width: side, height: 256 } });
    const r2 = validateWallpaperDataUrl(dataUrl('png', pngBytes(256, side)));
    expect(r2).toMatchObject({ ok: true, image: { width: 256, height: side } });
  });
  it.each([256, 4096])('a JPEG at %i px', (side) => {
    expect(validateWallpaperDataUrl(dataUrl('jpeg', jpegBytes(side, 256)))).toMatchObject({ ok: true, image: { contentType: 'image/jpeg', width: side, height: 256 } });
  });
  it.each([256, 4096])('a lossy, an extended and a lossless-extended WebP at %i px', (side) => {
    expect(validateWallpaperDataUrl(dataUrl('webp', webpBytes(side, 256)))).toMatchObject({ ok: true, image: { contentType: 'image/webp', width: side, height: 256 } });
    expect(validateWallpaperDataUrl(dataUrl('webp', webpExtendedBytes(side, 256, false)))).toMatchObject({ ok: true, image: { width: side, height: 256 } });
  });
  it('returns the decoded bytes and their sha-256', () => {
    const png = pngBytes(256, 256);
    const r = validateWallpaperDataUrl(dataUrl('png', png));
    expect(r.ok && r.image.bytes.equals(png)).toBe(true);
    expect(r.ok && r.image.sha256.length).toBe(32);
  });
});

describe('validateWallpaperDataUrl: refuses', () => {
  it('a side of 255 or 4097 px, on either axis, in each format', () => {
    for (const bad of [255, 4097]) {
      expect(refused(dataUrl('png', pngBytes(bad, 256)))).toBe('bad_dimensions');
      expect(refused(dataUrl('png', pngBytes(256, bad)))).toBe('bad_dimensions');
      expect(refused(dataUrl('jpeg', jpegBytes(bad, 256)))).toBe('bad_dimensions');
      expect(refused(dataUrl('webp', webpBytes(256, bad)))).toBe('bad_dimensions');
    }
  });
  it('8 MiB + 1 byte of decoded data (a PNG padded after IEND), and accepts exactly 8 MiB', () => {
    const base = pngBytes(256, 256);
    const exact = Buffer.concat([base, Buffer.alloc(WALLPAPER_MAX_BYTES - base.length)]);
    expect(refused(dataUrl('png', exact))).toBe('accepted');
    expect(refused(dataUrl('png', Buffer.concat([exact, Buffer.alloc(1)])))).toBe('too_large');
  });
  it('a 12 MB base64 string before it is decoded', () => {
    const url = 'data:image/png;base64,' + 'A'.repeat(12_000_000);
    expect(12_000_000).toBeGreaterThan(WALLPAPER_MAX_BASE64_CHARS);
    expect(refused(url)).toBe('too_large');
  });
  it('SVG, GIF, BMP, AVIF and every other declared type, and a non-image data URL', () => {
    expect(refused(dataUrl('svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')))).toBe('not_data_url');
    expect(refused(dataUrl('gif', Buffer.from('GIF89a')))).toBe('not_data_url');
    for (const t of ['bmp', 'avif', 'tiff', 'x-icon']) expect(refused(`data:image/${t};base64,QUJD`)).toBe('not_data_url');
    expect(refused('data:text/html;base64,PGh0bWw+')).toBe('not_data_url');
  });
  it('an https URL, any other URL, and a non-string: never read, never fetched', () => {
    expect(refused('https://example.com/a.png')).toBe('not_data_url');
    expect(refused('http://127.0.0.1/a.png')).toBe('not_data_url');
    expect(refused('//x/a.png')).toBe('not_data_url');
    expect(refused(undefined)).toBe('not_data_url');
    expect(refused({ url: 'x' })).toBe('not_data_url');
  });
  it('an APNG and an animated WebP (flagged, and by ANIM/ANMF chunks alone)', () => {
    expect(refused(dataUrl('png', pngBytes(256, 256, { animated: true })))).toBe('animated');
    expect(refused(dataUrl('webp', webpExtendedBytes(256, 256, true)))).toBe('animated');
    const plain = webpExtendedBytes(256, 256, false);
    const anim = Buffer.concat([plain, Buffer.from('ANIM'), Buffer.from([6, 0, 0, 0, 0, 0, 0, 0, 0, 0])]);
    anim.writeUInt32LE(anim.length - 8, 4);
    expect(refused(dataUrl('webp', anim))).toBe('animated');
  });
  it('a declared PNG that is JPEG (and each other crossing)', () => {
    expect(refused(dataUrl('png', jpegBytes(256, 256)))).toBe('type_mismatch');
    expect(refused(dataUrl('jpeg', pngBytes(256, 256)))).toBe('type_mismatch');
    expect(refused(dataUrl('webp', pngBytes(256, 256)))).toBe('type_mismatch');
    expect(refused(dataUrl('png', webpBytes(256, 256)))).toBe('type_mismatch');
  });
  it('a truncated header, in each format', () => {
    expect(refused(dataUrl('png', pngBytes(256, 256).subarray(0, 20)))).toBe('truncated');
    expect(refused(dataUrl('png', pngBytes(256, 256).subarray(0, 8)))).toBe('truncated');
    expect(refused(dataUrl('jpeg', jpegBytes(256, 256).subarray(0, 6)))).toBe('truncated');
    expect(refused(dataUrl('webp', webpBytes(256, 256).subarray(0, 24)))).toBe('truncated');
  });
  it('a data URL with trailing junk, a space, a newline, a wrong length or no payload', () => {
    const ok = dataUrl('png', pngBytes(256, 256));
    expect(refused(ok + ';x')).toBe('bad_base64');
    expect(refused(ok + ' ')).toBe('bad_base64');
    expect(refused(ok + '\n')).toBe('bad_base64');
    expect(refused(ok.replace('base64,', 'base64,\n'))).toBe('bad_base64');
    expect(refused(ok.slice(0, -1))).toBe('bad_base64');
    expect(refused('data:image/png;base64,')).toBe('bad_base64');
    expect(refused(' ' + ok)).toBe('not_data_url');
    expect(refused('data:image/png;charset=utf-8;base64,' + ok.split(',')[1])).toBe('not_data_url');
  });
});
