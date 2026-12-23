import { describe, expect, it } from 'vitest';
import { isEvidencedPass, type JourneyResult } from '../src/verify/rows.js';

// A persisted journey needs a reload; so does a view-only one that was seen to write (bug 175, D#587). A count of 0 never waives it: a save started later from a timer can be counted elsewhere or lost.
const base: JourneyResult = { id: 'c13', result: 'pass', steps: [{ did: 'set From and To', dom_fact: 'No runs match these filters.' }], console_errors: 0, undo_checked: true, reloaded: false };
const withWrites = (n: number | undefined, over: Partial<JourneyResult> = {}): JourneyResult => ({ ...base, ...(n === undefined ? {} : { writes_seen: n }), ...over });

describe('isEvidencedPass with the observed writes', () => {
  // writes: 0, >0, unknown  x  persistence: view_only, persisted, none  x  reloaded: false, true
  const table: Array<[string, number | undefined, unknown, boolean, boolean]> = [
    // observed 0: proves nothing, so the text still decides
    ['0 writes, text persisted, no reload', 0, 'persisted', false, false],
    ['0 writes, no classification, no reload', 0, undefined, false, false],
    ['0 writes, text view_only, no reload', 0, 'view_only', false, true],
    ['0 writes, reloaded', 0, 'persisted', true, true],
    // observed more than 0: a reload is needed whatever the text said
    ['1 write, text view_only, no reload', 1, 'view_only', false, false],
    ['1 write, text persisted, no reload', 1, 'persisted', false, false],
    ['1 write, no classification, no reload', 1, undefined, false, false],
    ['3 writes, reloaded', 3, 'view_only', true, true],
    ['1 write, reloaded, text persisted', 1, 'persisted', true, true],
    // not observed: the text decides
    ['unknown, text view_only, no reload', undefined, 'view_only', false, true],
    ['unknown, text persisted, no reload', undefined, 'persisted', false, false],
    ['unknown, no classification, no reload', undefined, undefined, false, false],
    ['unknown, text persisted, reloaded', undefined, 'persisted', true, true],
  ];
  it.each(table)('%s', (_n, writes, persistence, reloaded, want) => expect(isEvidencedPass(withWrites(writes, { reloaded }), persistence)).toBe(want));

  it('still needs a pass, the undo check and a stated action with a fact or a number, whatever the count', () => {
    for (const w of [0, 1, undefined]) {
      const ok = withWrites(w, { reloaded: true });
      expect(isEvidencedPass(ok, 'persisted')).toBe(true);
      expect(isEvidencedPass({ ...ok, result: 'blocked' }, 'persisted')).toBe(false);
      expect(isEvidencedPass({ ...ok, undo_checked: false }, 'persisted')).toBe(false);
      expect(isEvidencedPass({ ...ok, steps: [{ did: 'looked', dom_fact: '' }] }, 'persisted')).toBe(false);
      expect(isEvidencedPass({ ...ok, steps: [{ did: '', dom_fact: 'x' }] }, 'persisted')).toBe(false);
      expect(isEvidencedPass({ ...ok, steps: [{ did: 'read it', dom_fact: '', number: 3 }] }, 'persisted')).toBe(true);
    }
  });

  it('reads a count that is not a whole number of 0 or more as not observed', () => {
    for (const bad of [-1, 1.5, Number.NaN, '0' as unknown as number]) {
      expect(isEvidencedPass({ ...base, writes_seen: bad }, 'persisted')).toBe(false);
      expect(isEvidencedPass({ ...base, writes_seen: bad }, 'view_only')).toBe(true);
    }
  });

  it('the live shape: the date-window journey needs a reload when it reads as persisted, whatever the count, and none when it is view only and wrote nothing', () => {
    const c13 = { ...base, steps: [{ did: 'set From and To, pressed Show more', dom_fact: 'Runs in window' }] };
    expect(isEvidencedPass({ ...c13, writes_seen: 0 }, 'persisted')).toBe(false);
    expect(isEvidencedPass({ ...c13, writes_seen: 0, reloaded: true }, 'persisted')).toBe(true);
    expect(isEvidencedPass({ ...c13, writes_seen: 0 }, 'view_only')).toBe(true);
    expect(isEvidencedPass({ ...c13, writes_seen: 1 }, 'persisted')).toBe(false);
    expect(isEvidencedPass({ ...c13, writes_seen: 1, reloaded: true }, 'persisted')).toBe(true);
  });
});
