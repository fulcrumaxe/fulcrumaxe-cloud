import { describe, expect, it } from 'vitest';
import { isEvidencedPass, type JourneyResult } from '../src/verify/rows.js';

// Bug 177 (D#587): a claimed reload counts only when the runner's driver recorded one for the journey; with no record (an older runner) the claim stands as before.
const base: JourneyResult = { id: 'c1', result: 'pass', steps: [{ did: 'renamed the run', dom_fact: 'New name' }], console_errors: 0, undo_checked: true, reloaded: true };
const j = (over: Partial<JourneyResult>): JourneyResult => ({ ...base, ...over });

describe('isEvidencedPass and the observed reloads', () => {
  const table: Array<[string, Partial<JourneyResult>, unknown, boolean]> = [
    ['claimed, 0 seen, persisted by writes', { writes_seen: 1, reloads_seen: 0 }, undefined, false],
    ['claimed, 0 seen, persisted by text', { reloads_seen: 0 }, 'persisted', false],
    ['claimed, 0 seen, no classification', { reloads_seen: 0 }, undefined, false],
    ['claimed, 1 seen', { writes_seen: 1, reloads_seen: 1 }, undefined, true],
    ['claimed, 2 seen', { writes_seen: 2, reloads_seen: 2 }, 'persisted', true],
    ['not claimed, 1 seen', { writes_seen: 1, reloaded: false, reloads_seen: 1 }, undefined, false],
    ['claimed, not observed (older runner), persisted', {}, 'persisted', true],
    ['claimed, 0 seen and 0 writes, persisted: the count of 0 waives nothing', { writes_seen: 0, reloads_seen: 0 }, 'persisted', false],
    ['claimed, 0 seen and 0 writes, view_only: nothing to reload', { writes_seen: 0, reloads_seen: 0 }, 'view_only', true],
    ['claimed, 0 seen, view_only text', { reloads_seen: 0 }, 'view_only', true],
  ];
  it.each(table)('%s', (_n, over, persistence, want) => expect(isEvidencedPass(j(over), persistence)).toBe(want));

  it('reads a count that is not a whole number of 0 or more as not observed', () => {
    for (const bad of [-1, 1.5, Number.NaN, '0' as unknown as number]) expect(isEvidencedPass(j({ reloads_seen: bad }), 'persisted')).toBe(true);
  });
});
