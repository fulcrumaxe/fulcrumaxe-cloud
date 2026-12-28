import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool, withTenant } from '../src/pg.js';
import { withTenant as withTenantUser } from '@fx/db/src/withTenant.js';
import { childEnvelopeRoom, envelopeHeldBackChildren, envelopeWaitingItems } from '../src/childRoom.js';
import { envelopeLockKey } from '../src/envelope.js';
import { addSpec, plannedFixture, row } from '@fx/db/test/helpers/plannedChildren.js';
import { seedAccount } from './helpers/seed.js';

/**
 * [pg] D#483 S5-b2c-1: what is left of a parent's envelope for a planned PR child's first run, decided under the envelope's own lock. The spend is the one sum
 * reserve() uses; every other launched item that has not started a run is spoken for.
 */
describe('childEnvelopeRoom', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;

  beforeAll(async () => {
    adminPool = createPool(process.env.SPEND_DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.SPEND_DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await appUserPool.end();
  });

  async function fixture(amount = 3) {
    const accountId = randomUUID();
    await seedAccount(admin, accountId);
    const userId = randomUUID();
    await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [userId, `${userId}@example.test`]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'owner')`, [accountId, userId]);
    const envelopeId = randomUUID();
    await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'batch', $3, 1, $4)`, [envelopeId, accountId, amount, userId]);
    const item = async (stage = 'triaged', withEnvelope = true) =>
      (await admin.query<{ id: string }>(`INSERT INTO work_items (account_id, kind, provenance, envelope_id, stage) VALUES ($1, 'small', 'internal', $2, $3) RETURNING id`, [accountId, withEnvelope ? envelopeId : null, stage])).rows[0]!.id;
    const parent = await item('spec_ready');
    const child = await item('triaged', false);
    return { accountId, envelopeId, item, parent, child };
  }
  const room = (f: { accountId: string; envelopeId: string; child: string }, firstRunUsd: number) =>
    withTenant(appUserPool, f.accountId, (c) => childEnvelopeRoom(c, { accountId: f.accountId, envelopeId: f.envelopeId, childId: f.child, firstRunUsd }));

  it('an unspent envelope has its whole amount; the price decides whether it fits, to the ten-thousandth', async () => {
    const f = await fixture(3);
    expect(await room(f, 1)).toEqual({ fits: true, remainingUsd: 3, pendingItems: 0 });
    expect(await room(f, 3)).toMatchObject({ fits: true });
    expect(await room(f, 3.0001)).toMatchObject({ fits: false, remainingUsd: 3 });
  });

  it('counts what the envelope\'s items have spent (the ledger), exactly: $0.10 spent leaves room for a $0.20 run in a $0.30 envelope', async () => {
    const f = await fixture(0.3);
    const run = (await admin.query<{ id: string }>(`INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status) VALUES ($1, $2, 'executor', 'local', 'succeeded') RETURNING id`, [f.accountId, f.parent])).rows[0]!.id;
    await admin.query(`INSERT INTO ledger (account_id, kind, source, usd, run_id) VALUES ($1, 'model', 'customer_gateway', 0.1, $2)`, [f.accountId, run]);
    expect(await room(f, 0.2)).toMatchObject({ fits: true, remainingUsd: 0.2 });
    expect(await room(f, 0.2001)).toMatchObject({ fits: false });
  });

  it('every OTHER launched item that has not started a run is spoken for, so a second launch sees the first', async () => {
    const f = await fixture(1.5);
    expect(await room(f, 1)).toMatchObject({ fits: true, pendingItems: 0 });
    const sibling = await f.item('triaged');
    const after = await room(f, 1);
    expect(after).toMatchObject({ fits: false, pendingItems: 1 });
    expect(after.remainingUsd).toBeCloseTo(0.5, 6);
    // An item that started a run is no longer pending: its spend and reservations are in the sum.
    await admin.query(`INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status) VALUES ($1, $2, 'executor', 'local', 'running')`, [f.accountId, sibling]);
    expect(await room(f, 1)).toMatchObject({ fits: true, pendingItems: 0 });
    // A cancelled run does not start an item: a cancelled sibling is pending again.
    const other = await f.item('triaged');
    await admin.query(`INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status) VALUES ($1, $2, 'executor', 'local', 'cancelled')`, [f.accountId, other]);
    expect(await room(f, 1)).toMatchObject({ pendingItems: 1 });
  });

  it('fails closed: no such envelope, a price that is not a positive number', async () => {
    const f = await fixture();
    expect(await withTenant(appUserPool, f.accountId, (c) => childEnvelopeRoom(c, { accountId: f.accountId, envelopeId: randomUUID(), childId: f.child, firstRunUsd: 1 }))).toMatchObject({ fits: false, remainingUsd: 0 });
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 0.00001]) expect(await room(f, bad), String(bad)).toMatchObject({ fits: false });
  });

  it('waits for the envelope\'s lock, the one reserve() takes', async () => {
    const f = await fixture();
    const holder = await adminPool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [envelopeLockKey(f.accountId, f.envelopeId)]);
      let done = false;
      const pending = room(f, 1).then((r) => {
        done = true;
        return r;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(done).toBe(false);
      await holder.query('COMMIT');
      expect(await pending).toMatchObject({ fits: true });
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });
});

describe('envelopeWaitingItems', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;

  beforeAll(async () => {
    adminPool = createPool(process.env.SPEND_DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.SPEND_DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await appUserPool.end();
  });

  async function fixture(amount = 3) {
    const accountId = randomUUID();
    await seedAccount(admin, accountId);
    const userId = randomUUID();
    await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [userId, `${userId}@example.test`]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'owner')`, [accountId, userId]);
    const envelopeId = randomUUID();
    await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'batch', $3, 1, $4)`, [envelopeId, accountId, amount, userId]);
    const item = async (stage = 'triaged') =>
      (await admin.query<{ id: string }>(`INSERT INTO work_items (account_id, kind, provenance, envelope_id, stage) VALUES ($1, 'small', 'internal', $2, $3) RETURNING id`, [accountId, envelopeId, stage])).rows[0]!.id;
    const excludeItemId = await item('spec_ready');
    return { accountId, envelopeId, item, excludeItemId };
  }
  const waiting = (f: { accountId: string; envelopeId: string; excludeItemId: string }) =>
    withTenant(appUserPool, f.accountId, (c) => envelopeWaitingItems(c, { accountId: f.accountId, envelopeId: f.envelopeId, excludeItemId: f.excludeItemId }));

  it('counts the same items childEnvelopeRoom counts as pendingItems, the one item excluded', async () => {
    const f = await fixture();
    expect(await waiting(f)).toBe(0);
    await f.item('triaged');
    await f.item('triaged');
    expect(await waiting(f)).toBe(2);
    const room = await withTenant(appUserPool, f.accountId, (c) => childEnvelopeRoom(c, { accountId: f.accountId, envelopeId: f.envelopeId, childId: f.excludeItemId, firstRunUsd: 1 }));
    expect(room.pendingItems).toBe(2);
  });

  it('takes no lock of its own: a holder of the envelope lock does not block it', async () => {
    const f = await fixture();
    await f.item('triaged');
    const holder = await adminPool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [envelopeLockKey(f.accountId, f.envelopeId)]);
      await expect(waiting(f)).resolves.toBe(1);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });
});

describe('envelopeHeldBackChildren', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let receiptPool: Pool;
  // `follow_up_child_create` (migration 0962) refuses the sweep's own path (no person in the session) to a login that is not a member of
  // `receipt_writer_invoker` -- a plain app_user session gets `not permitted`. One dedicated login for this file's own fixture, mirroring
  // packages/core/test/followUpLaunch.pg.test.ts's `receiptPool`.
  const RECEIPT_LOGIN = 'fx_spend_held_back_children_test';

  beforeAll(async () => {
    adminPool = createPool(process.env.SPEND_DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.SPEND_DATABASE_URL_APP_USER!);
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${RECEIPT_LOGIN}') THEN CREATE ROLE ${RECEIPT_LOGIN} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; END IF; END $$`);
    await admin.query(`GRANT app_user, receipt_writer_invoker TO ${RECEIPT_LOGIN}`);
    const receiptUrl = new URL(process.env.SPEND_DATABASE_URL_APP_USER!);
    receiptUrl.username = RECEIPT_LOGIN;
    receiptUrl.password = '';
    receiptPool = createPool(receiptUrl.toString());
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await appUserPool.end();
    await receiptPool.end();
  });

  const heldBack = (accountId: string, envelopeId: string) => withTenant(appUserPool, accountId, (c) => envelopeHeldBackChildren(c, { accountId, envelopeId }));

  /** A follow-up child of `parentId`, made the real way (`follow_up_child_create`, 0961/0962): a `work_item_follow_ups` row, then the definer's
   * child. With no person in the session (the `receiptPool` login, not `appUserPool`) it takes the sweep's path, which only needs the parent's
   * own approval (`plannedFixture` already wrote one) -- and, unlike a person's "Make it an item", writes no `follow_up.made_item` audit row, so
   * `follow_up_child_blocker`'s own default (the dial's) never answers `needs_person_approval` for it. */
  async function followUpChild(accountId: string, parentId: string): Promise<string> {
    const titleKey = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
    const followUpId = (await admin.query<{ id: string }>(
      `INSERT INTO work_item_follow_ups (account_id, work_item_id, source_role, title, why, title_key, disposition) VALUES ($1, $2, 'code-reviewer', 'Add a retry', 'why', $3, 'child') RETURNING id`,
      [accountId, parentId, titleKey],
    )).rows[0]!.id;
    const made = await withTenant(receiptPool, accountId, (c) => c.query<{ o_child_id: string }>('SELECT * FROM follow_up_child_create($1)', [followUpId]));
    return made.rows[0]!.o_child_id;
  }

  it('counts planned PR children that are not yet admitted (no envelope_id of their own) and nothing but money holds back', async () => {
    const f = await plannedFixture(admin, appUserPool, { table: [row('a'), row('b')] });
    expect(await heldBack(f.t.accountId, f.envelope!)).toBe(2);
    // Pinned the way a successful launch (work_item_set_child_envelope) leaves a child: admitted, so no longer held back -- envelopeWaitingItems counts it instead.
    await admin.query('UPDATE work_items SET envelope_id = $2 WHERE id = $1', [f.kids.a, f.envelope]);
    expect(await heldBack(f.t.accountId, f.envelope!)).toBe(1);
  });

  it('counts held-back children of every split parent that shares one batch envelope, not just the parent asked about', async () => {
    const f = await plannedFixture(admin, appUserPool, { table: [row('a'), row('b')] });
    // A second split parent, approved on its own, its envelope set to the SAME shared envelope f.envelope -- approveProposalBatch's own shape
    // (packages/core/src/plan/approve.ts): one planEnvelope call attaches one envelope to several proposals in the same transaction.
    const second = (await admin.query<{ id: string }>(
      `INSERT INTO work_items (account_id, repo_id, kind, provenance, title) VALUES ($1, $2, 'feature', 'internal', 'The second parent feature') RETURNING id`,
      [f.t.accountId, f.t.repoId],
    )).rows[0]!.id;
    await addSpec(admin, f.t, second, 1, [row('c'), row('d')]);
    await withTenantUser(appUserPool, f.t.accountId, f.t.userId, (c) => c.query('SELECT work_item_set_envelope($1, $2)', [second, f.envelope]));
    await withTenantUser(appUserPool, f.t.accountId, f.t.userId, (c) => c.query(`SELECT * FROM work_item_approval_record($1, 'work_item_approve')`, [second]));
    const secondKids = (await admin.query<{ id: string }>('SELECT id FROM work_items WHERE parent_id = $1 AND planned_pr_key IS NOT NULL', [second])).rows;
    expect(secondKids).toHaveLength(2);
    // f.parent's own two children plus second's own two children: all four share f.envelope and none is admitted yet.
    expect(await heldBack(f.t.accountId, f.envelope!)).toBe(4);
    // Asking about either parent's envelope answers the same shared count, not just that parent's own children.
    await admin.query('UPDATE work_items SET envelope_id = $2 WHERE id = $1', [f.kids.a, f.envelope]);
    expect(await heldBack(f.t.accountId, f.envelope!)).toBe(3);
  });

  it('counts a held-back follow-up child alongside a held-back planned PR child, each judged by its own launch rule -- the planned rule alone always blocks a follow-up (its planned_pr_spec_version_id is never the approved version)', async () => {
    const f = await plannedFixture(admin, appUserPool, { table: [row('a'), row('b')] });
    // Admit 'b' so only 'a' (a planned PR child) is held back; a follow-up child, held back the same way, should still be counted beside it.
    await admin.query('UPDATE work_items SET envelope_id = $2 WHERE id = $1', [f.kids.b, f.envelope]);
    await followUpChild(f.t.accountId, f.parent);
    // While a planned part is open the follow-up waits for it, not for money, so only 'a' counts.
    expect(await heldBack(f.t.accountId, f.envelope!)).toBe(1);
    await admin.query(`UPDATE work_items SET stage = 'merged' WHERE parent_id = $1 AND follow_up_id IS NULL`, [f.parent]);
    expect(await heldBack(f.t.accountId, f.envelope!)).toBe(1); // now the follow-up alone
  });

  it('a follow-up that arrives while one part is in changes_requested and another in review takes nothing from the limit', async () => {
    const f = await plannedFixture(admin, appUserPool, { table: [row('a'), row('b')] });
    await admin.query(`UPDATE work_items SET envelope_id = $2, stage = 'changes_requested' WHERE id = $1`, [f.kids.a, f.envelope]);
    await admin.query(`UPDATE work_items SET envelope_id = $2, stage = 'pr_opened' WHERE id = $1`, [f.kids.b, f.envelope]);
    await followUpChild(f.t.accountId, f.parent);
    expect(await heldBack(f.t.accountId, f.envelope!)).toBe(0);
  });

  it('a child waiting on a sibling to merge is not counted: money is not what holds it back', async () => {
    const f = await plannedFixture(admin, appUserPool, { table: [row('a'), row('b', 'Title of b', ['a'])] });
    expect(await heldBack(f.t.accountId, f.envelope!)).toBe(1);
  });

  it('takes no lock of its own: a holder of the envelope lock does not block it', async () => {
    // A split parent needs at least 2 planned PRs for planned_pr_children_create to make any (n < 2 makes none): 'b' is pinned so only 'a' is held back.
    const f = await plannedFixture(admin, appUserPool, { table: [row('a'), row('b')] });
    await admin.query('UPDATE work_items SET envelope_id = $2 WHERE id = $1', [f.kids.b, f.envelope]);
    const holder = await adminPool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [envelopeLockKey(f.t.accountId, f.envelope!)]);
      await expect(heldBack(f.t.accountId, f.envelope!)).resolves.toBe(1);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });
});
