import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { plannedFixture, row as planRow } from '@fx/db/test/helpers/plannedChildren.js';
import { withTenant } from '../src/tenancy/withTenant.js';
import { openVerifyRow, saveVerifySettings } from '../src/verify/rows.js';
import { nextPartPoints } from '../src/verify/parts.js';
import { practiceNeeds } from '../src/verify/practice.js';

/** [pg] D#6: a split item is checked once, on its last-merged part's row, against the whole list. That row's run is the one that gets the practice cards. */
const SPEC = [
  '1. [ui] In Triaged, set an older item to Urgent in its view. Without a reload, its card says Urgent and is first in the column. [changes: item]',
  '2. [ui] Reload the page. The card still says Urgent and is still first. [changes: nothing]',
  '3. [ui] Set it back to Normal and save. The mark is gone, without a reload and after one. [changes: item]',
  '4. [ui] With three Normal cards in Spec ready, press "Move up" on the second. It is first, without a reload and after one. [changes: item]',
  '5. [ui] Press "Move down" on that card. It is second again, without a reload and after one. [changes: item]',
  '6. [ui] "Move up" on the first card of its priority in a column, and "Move down" on the last, are unavailable. [changes: nothing]',
  '7. [ui] Items in any column other than Triaged, Discussing and Spec ready, Done included, have no priority choice and no move buttons. [changes: nothing]',
].join('\n');

describe('a split item gets practice cards for its priority points [pg]', { timeout: 120_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await appPool.end();
  });

  it('part C merges last: its row holds the parent\'s points, points 4 and 5 are in one run, and that run is given cards', async () => {
    const f = await plannedFixture(admin, appPool, { table: ['a', 'b', 'c'].map((k) => planRow(k)) });
    await admin.query(`ALTER TABLE spec_versions DISABLE TRIGGER USER`);
    try {
      await admin.query(`UPDATE spec_versions SET body = $2, body_sha256 = encode(sha256(convert_to($2, 'UTF8')), 'hex') WHERE id = $1`, [f.specV1, SPEC]);
    } finally {
      await admin.query(`ALTER TABLE spec_versions ENABLE TRIGGER USER`);
    }
    await withTenant(appPool, f.t.accountId, f.t.userId, (c) => saveVerifySettings(c, f.t.accountId, f.t.repoId, f.t.userId, { enabled: true, baseUrl: 'https://app.example', eligibility: 'all' }));
    for (const [n, key] of ['a', 'b', 'c'].entries()) {
      await admin.query(`UPDATE work_items SET stage = 'merged' WHERE id = $1`, [f.kids[key]]);
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'merged_by_gate', 'merged', $3, $4, 'k')`, [f.t.accountId, f.kids[key], '1'.repeat(40), 10 + n]);
    }
    const opened = await withTenant(appPool, f.t.accountId, f.t.userId, (c) => openVerifyRow(c, f.t.accountId, { workItemId: f.kids.c!, prNumber: 12, mergeSha: 'c'.repeat(40) }));
    if (!opened.opened) throw new Error(opened.reason);
    const first = nextPartPoints(opened.journeys, []);
    expect(first.map((j) => j.id)).toEqual(expect.arrayContaining(['c4', 'c5']));
    expect(practiceNeeds(first).queue).toBe(true);
  });
});
