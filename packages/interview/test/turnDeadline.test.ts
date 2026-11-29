import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FOLLOW_UP_CALL_TIMEOUT_MS, FOLLOW_UP_SETTLE_MARGIN_MS } from '../src/index.js';

/**
 * A follow-up check runs in the `/api/v1` catch-all, which the platform kills at its `maxDuration`. A call killed before its settle is booked only
 * after the hold's TTL, so the call's deadline plus the time the settle needs must stay under that limit. Both numbers are read from where they live,
 * so neither can move alone.
 */
const ROUTE = resolve(import.meta.dirname, '../../../apps/web/app/api/v1/[...path]/route.ts');
const maxDurationMs = (): number => {
  const m = /^export const maxDuration = (\d+);/m.exec(readFileSync(ROUTE, 'utf8'));
  if (!m) throw new Error('the catch-all route no longer exports a literal maxDuration');
  return Number(m[1]) * 1000;
};

describe('the follow-up call deadline fits the function limit', () => {
  it('the call timeout plus the settle margin is under the catch-all maxDuration', () => {
    expect(FOLLOW_UP_CALL_TIMEOUT_MS + FOLLOW_UP_SETTLE_MARGIN_MS).toBeLessThan(maxDurationMs());
  });
  it('the margin is real time, not zero', () => {
    expect(FOLLOW_UP_SETTLE_MARGIN_MS).toBeGreaterThanOrEqual(5_000);
    expect(FOLLOW_UP_CALL_TIMEOUT_MS).toBeGreaterThan(0);
  });
});
