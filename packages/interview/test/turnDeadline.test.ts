import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FOLLOW_UP_CALL_TIMEOUT_MS, FOLLOW_UP_FACTS_DEADLINE_MS, FOLLOW_UP_REQUEST_BUDGET_MS, FOLLOW_UP_SETTLE_MARGIN_MS, followUpCallTimeoutMs } from '../src/index.js';

/**
 * A follow-up check runs in the `/api/v1` catch-all, which the platform kills at its `maxDuration`. A call killed before its settle is booked only
 * after the hold's TTL, so everything before the settle (the repository read, the call) plus the time the settle needs must stay under that limit.
 * All the numbers are read from where they live, so none can move alone.
 */
const ROUTE = resolve(import.meta.dirname, '../../../apps/web/app/api/v1/[...path]/route.ts');
const maxDurationMs = (): number => {
  const m = /^export const maxDuration = (\d+);/m.exec(readFileSync(ROUTE, 'utf8'));
  if (!m) throw new Error('the catch-all route no longer exports a literal maxDuration');
  return Number(m[1]) * 1000;
};

describe('the follow-up call deadline fits the function limit', () => {
  it('the request budget is under the catch-all maxDuration, and the call plus the settle margin fits the budget', () => {
    expect(FOLLOW_UP_REQUEST_BUDGET_MS).toBeLessThan(maxDurationMs());
    expect(FOLLOW_UP_CALL_TIMEOUT_MS + FOLLOW_UP_SETTLE_MARGIN_MS).toBeLessThanOrEqual(FOLLOW_UP_REQUEST_BUDGET_MS);
  });
  it('the facts read, the call and the settle margin together are under maxDuration, whatever the facts read spends', () => {
    const t0 = 1_000_000;
    // The facts read ends at its own deadline at the latest; the call then gets the timeout the budget leaves.
    for (const spent of [0, 1_000, FOLLOW_UP_FACTS_DEADLINE_MS, FOLLOW_UP_FACTS_DEADLINE_MS + 500]) {
      const timeout = followUpCallTimeoutMs({ startedAt: t0, now: t0 + spent });
      expect(spent + timeout + FOLLOW_UP_SETTLE_MARGIN_MS, `spent ${spent}`).toBeLessThan(maxDurationMs());
    }
  });
  it('the call timeout shrinks with the time already spent: the facts deadline moving alone cannot push the call past the limit', () => {
    const t0 = 1_000_000;
    const fresh = followUpCallTimeoutMs({ startedAt: t0, now: t0 });
    expect(fresh).toBe(FOLLOW_UP_CALL_TIMEOUT_MS);
    const late = followUpCallTimeoutMs({ startedAt: t0, now: t0 + FOLLOW_UP_REQUEST_BUDGET_MS - FOLLOW_UP_SETTLE_MARGIN_MS - 3_000 });
    expect(late).toBe(3_000);
    expect(followUpCallTimeoutMs({ startedAt: t0, now: t0 + 600_000 })).toBe(1_000);
    expect(followUpCallTimeoutMs({ timeoutMs: 5_000, startedAt: t0, now: t0 })).toBe(5_000);
    expect(followUpCallTimeoutMs({ timeoutMs: 120_000 })).toBe(FOLLOW_UP_CALL_TIMEOUT_MS);
  });
  it('the margin is real time, and the facts read still leaves the call a useful share of the budget', () => {
    expect(FOLLOW_UP_SETTLE_MARGIN_MS).toBeGreaterThanOrEqual(5_000);
    expect(FOLLOW_UP_CALL_TIMEOUT_MS).toBeGreaterThan(0);
    expect(FOLLOW_UP_FACTS_DEADLINE_MS).toBeGreaterThan(0);
    expect(FOLLOW_UP_REQUEST_BUDGET_MS - FOLLOW_UP_FACTS_DEADLINE_MS - FOLLOW_UP_SETTLE_MARGIN_MS).toBeGreaterThanOrEqual(10_000);
  });
});
