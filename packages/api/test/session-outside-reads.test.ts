import { describe, expect, it } from 'vitest';
import { ROUTES } from '../src/routes/index.js';
import { effectivePrincipals } from '../src/registry.js';
import { SESSION_LIMITS, sessionLimitFor } from '../src/ratelimit/session.js';

/**
 * PH-4.9 F1 (CWE-770): a registry GET gets no session limit unless it names one, so every GET that reads GitHub on each call must name one.
 * This is the inventory: add a route here when it is a GET that reaches an outside service, and the test refuses it without a limit.
 * No database and no network.
 */
const GITHUB_CALLING_GETS: ReadonlyArray<{ path: string; limit: (typeof SESSION_LIMITS)[keyof typeof SESSION_LIMITS] }> = [
  { path: '/api/v1/twins/{id}/issues', limit: SESSION_LIMITS.twinIssuesRead },
  { path: '/api/v1/work-items/{id}/receipts', limit: SESSION_LIMITS.workItemReceiptsRead },
];

describe('PH-4.9 F1: registry GETs that call GitHub carry a session limit', () => {
  for (const { path, limit } of GITHUB_CALLING_GETS) {
    const entries = ROUTES.filter((r) => r.path === path && r.method === 'GET');
    it(`GET ${path} names its limit`, () => {
      expect(entries.length).toBe(1);
      expect(entries[0]!.sessionLimit).toBe(limit);
      expect(sessionLimitFor(entries[0]!)).toBe(limit);
    });
  }

  it('the new limits are per user as well as per account, and stay inside the installation budget', () => {
    for (const limit of [SESSION_LIMITS.twinIssuesRead, SESSION_LIMITS.workItemReceiptsRead, SESSION_LIMITS.setupInstallSummaryRead, SESSION_LIMITS.setupHostWrite]) {
      expect(limit.user?.length ?? 0).toBeGreaterThan(0);
      const hourly = limit.account.find((w) => w.seconds === 3600);
      expect(hourly).toBeDefined();
      expect(hourly!.limit).toBeLessThanOrEqual(600);
    }
  });

  it('every session-capable write route has a limit (its own or the default write limit)', () => {
    for (const r of ROUTES) {
      if (r.method === 'GET') continue;
      if (!effectivePrincipals(r).includes('session')) continue;
      expect(sessionLimitFor(r), `${r.method} ${r.path}`).toBeDefined();
    }
  });
});
