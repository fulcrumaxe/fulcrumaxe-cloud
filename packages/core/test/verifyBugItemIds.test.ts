import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { bugItemTitle, fileBugItem } from '../src/verify/bugItem.js';

/** D#6 P5: a bug item may become a public issue, so nothing a page showed or a tester wrote can reach it: ids and the pull request's number only. */
describe('bug items hold ids only', () => {
  it('refuses anything but a journey id before it reads or writes', async () => {
    const client = { query: () => Promise.reject(new Error('queried')) } as never;
    await expect(fileBugItem(client, 'account', 'row', ['the page showed: <secret>'])).rejects.toThrow(/by their ids/);
  });

  it('is titled from ids and the number', () => {
    expect(bugItemTitle(57, ['c1', 'c2'])).toBe('Verify failed after PR #57: c1, c2');
  });

  it('never reads what a journey found', () => {
    const source = readFileSync(new URL('../src/verify/bugItem.ts', import.meta.url), 'utf8');
    for (const statement of source.match(/SELECT [^`']+/g) ?? []) expect(statement).not.toMatch(/\b(result|journeys)\b/);
    expect(source).not.toMatch(/dom_fact|\.steps\b/);
  });
});
