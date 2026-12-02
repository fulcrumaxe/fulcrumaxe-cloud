import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';
import { PG_ERROR } from './helpers/pgErrors.js';

/** PH-4.10p (migration 1149): the four billing money-move actions join audit_write_account_action's allowlist; nothing else about it moves. */
describe('migration 1149: billing money-move audit actions', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let platformOpsPool: Pool;
  let a: SeedRefs;

  const NEW = ['billing.engine_quantity_requested', 'billing.plan_item_requested', 'billing.checkout_session_created', 'billing.portal_opened'];
  const OLD = ['account.paused', 'account.resumed', 'account.budgets_changed', 'account.share_public_figures_changed', 'work_item.priority_changed'];

  const call = (action: string | null, payload: unknown = {}, userId: string = a.userId) =>
    platformOpsPool.query(`SELECT audit_write_account_action($1, $2, $3, $4::jsonb) AS id`, [a.accountId, userId, action, JSON.stringify(payload)]);

  async function count(action: string): Promise<number> {
    const { rows } = await admin.query(`SELECT count(*)::int AS n FROM audit_log WHERE account_id = $1 AND action = $2`, [a.accountId, action]);
    return rows[0].n;
  }

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    platformOpsPool = createPool(process.env.DATABASE_URL_PLATFORM_OPS!);
    a = await seedAccount(admin, randomUUID());
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await platformOpsPool.end();
  });

  it.each(NEW)('%s writes one row with the actor stamped', async (action) => {
    const before = await count(action);
    await call(action, { actor: 'someone-else', n: 1 });
    expect(await count(action)).toBe(before + 1);
    const { rows } = await admin.query(`SELECT actor, payload FROM audit_log WHERE account_id = $1 AND action = $2 ORDER BY created_at DESC LIMIT 1`, [a.accountId, action]);
    expect(rows[0].actor).toBe(a.userId);
    expect(rows[0].payload).toEqual({ actor: a.userId, n: 1 });
  });

  it.each(OLD)('the existing action %s still writes', async (action) => {
    const before = await count(action);
    await call(action);
    expect(await count(action)).toBe(before + 1);
  });

  it('an unlisted action, including near-misses, still raises 22023 and writes nothing', async () => {
    for (const action of ['billing.portal_open', 'billing.refund', 'billing.', 'billing.checkout_session_created ', null, '']) {
      await expect(call(action)).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
    }
    expect(await count('billing.refund')).toBe(0);
  });

  it('a member-role user is still refused a new action with 42501', async () => {
    const userId = randomUUID();
    await admin.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [userId, `${userId}@example.test`]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')`, [a.accountId, userId]);
    await expect(call('billing.engine_quantity_requested', {}, userId)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
  });

  it('the definer keeps its owner, search path and EXECUTE list after the replace', async () => {
    const { rows } = await admin.query(
      `SELECT pg_get_userbyid(proowner) AS owner, proconfig, prosecdef,
              has_function_privilege('app_user', oid, 'EXECUTE') AS app_can,
              has_function_privilege('platform_ops', oid, 'EXECUTE') AS ops_can
         FROM pg_proc WHERE proname = 'audit_write_account_action'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].owner).toBe('platform_ops');
    expect(rows[0].prosecdef).toBe(false);
    expect(rows[0].proconfig).toEqual(['search_path=pg_catalog, public, pg_temp']);
    expect(rows[0].app_can).toBe(false);
    expect(rows[0].ops_can).toBe(true);
  });
});
