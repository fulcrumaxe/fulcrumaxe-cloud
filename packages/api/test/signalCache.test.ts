import { describe, expect, it } from 'vitest';
import { CACHED_FILE_MAX_BYTES, CACHED_README_MAX_BYTES, clampForCache, createSignalReadCache } from '../src/github/signalCache.js';

describe('signal read cache (PH-4.7-F3)', () => {
  it('stores a large manifest file clamped to 64 KiB and a README to 4 KiB, on a character boundary, and leaves small values alone', () => {
    const big = 'é'.repeat(600_000); // about 1.2 MB, the size GitHub serves inline
    const file = clampForCache({ kind: 'file' }, big) as string;
    expect(Buffer.byteLength(file)).toBeLessThanOrEqual(CACHED_FILE_MAX_BYTES);
    expect(file).not.toContain('�');
    const readme = clampForCache({ kind: 'readme' }, big) as string;
    expect(Buffer.byteLength(readme)).toBeLessThanOrEqual(CACHED_README_MAX_BYTES);
    expect(clampForCache({ kind: 'file' }, '{"a":1}')).toBe('{"a":1}');
    expect(clampForCache({ kind: 'languages' }, null)).toBeNull();
    const cache = createSignalReadCache();
    cache.set('k', file);
    expect(cache.bytes).toBeLessThan(CACHED_FILE_MAX_BYTES + 200);
  });

  it('enforces the total byte budget with least-recently-used eviction', () => {
    const cache = createSignalReadCache({ maxBytes: 1000 });
    const v = 'x'.repeat(300); // 364 with overhead: two fit, three do not
    cache.set('a', v);
    cache.set('b', v);
    expect(cache.get('a')).toBeDefined(); // a is now the most recently used
    cache.set('c', v);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBeDefined();
    expect(cache.get('c')).toBeDefined();
    expect(cache.bytes).toBeLessThanOrEqual(1000);
    cache.set('huge', 'y'.repeat(5000));
    expect(cache.get('huge')).toBeUndefined();
    expect(cache.bytes).toBeLessThanOrEqual(1000);
  });

  it('expires entries after the TTL and sweeps expired ones on every set', () => {
    let t = 0;
    const cache = createSignalReadCache({ ttlMs: 60_000, now: () => t });
    cache.set('a', 'one');
    cache.set('b', 'two');
    t = 59_999;
    expect(cache.get('a')).toBeDefined();
    t = 60_001;
    cache.set('c', 'three');
    expect(cache.size).toBe(1);
    expect(cache.get('a')).toBeUndefined();
  });
});
