import { describe, expect, it, vi } from 'vitest';

// stalled.ts and activity.ts import each other in a circle, and the stalled list's words are read while it loads: a sentence that lives in a file of the
// circle is not there yet in one of the two load orders (the web build stops with "Cannot access ... before initialization").
describe('the stalled list, whichever side of the circle loads first', () => {
  it.each([
    ['stalled.js first', ['stalled', 'activity']],
    ['activity.js first', ['activity', 'stalled']],
  ])('has every sentence: %s', async (_name, order) => {
    vi.resetModules();
    const loaded: Record<string, unknown>[] = [];
    for (const file of order) loaded.push(await import(`../../src/work-items/${file}.ts`));
    const words = (loaded[order.indexOf('stalled')] as { STOP_WORDS: Record<string, string> }).STOP_WORDS;
    expect(Object.entries(words).filter(([, sentence]) => typeof sentence !== 'string')).toEqual([]);
  });
});
