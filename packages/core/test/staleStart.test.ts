import { describe, expect, it } from 'vitest';
import { START_STALE_CODE, START_STALE_MS, isStaleStart } from '../src/runActions/staleStart.js';

const now = new Date('2026-12-15T12:00:00Z');
const aged = (ms: number) => new Date(now.getTime() - ms);
const row = (over: Partial<{ kind: string; state: string; createdAt: Date }> = {}) => ({ kind: 'advance_work_item', state: 'accepted', createdAt: aged(START_STALE_MS + 1), ...over });

describe('isStaleStart (bug 136: a start no run followed is not "started")', () => {
  it('an old open start with no live run is stale (accepted, and claimed)', () => {
    expect(isStaleStart(row(), 0, now)).toBe(true);
    expect(isStaleStart(row({ state: 'claimed' }), 0, now)).toBe(true);
  });
  it('a young start is not (a run is still on its way)', () => {
    expect(isStaleStart(row({ createdAt: aged(START_STALE_MS - 1000) }), 0, now)).toBe(false);
  });
  it('a live run of the item keeps it a start', () => {
    expect(isStaleStart(row(), 1, now)).toBe(false);
  });
  it('a settled request is not touched, and neither is a kind that is not a start', () => {
    for (const state of ['done', 'refused', 'failed']) expect(isStaleStart(row({ state }), 0, now)).toBe(false);
    expect(isStaleStart(row({ kind: 'cancel_run' }), 0, now)).toBe(false);
  });
  it('the closed code is the one the Pipeline app has a sentence for', () => {
    expect(START_STALE_CODE).toBe('start_stale');
  });
});
