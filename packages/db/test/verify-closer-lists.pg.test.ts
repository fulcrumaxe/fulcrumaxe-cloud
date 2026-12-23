import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { seedAccount } from './helpers/seed.js';
import { seedVerifyRow } from './helpers/verifyRows.js';
import { PG_ERROR } from './helpers/pgErrors.js';

/** [pg] D#6 P5, migration 1238: who may run the closing sweep's two lists, and what their owner holds. What they list is pinned by the worker's tests. */
describe('migration 1238: the verify closer lists [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let writerPool: Pool;
  let platformPool: Pool;
  const calls = ['SELECT * FROM verify_row_list_unlisted(50)', 'SELECT * FROM verify_run_list_dead(50, 0)'];

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    writerPool = createPool(process.env.DATABASE_URL_RUN_WRITER!);
    platformPool = createPool(process.env.DATABASE_URL_PLATFORM_OPS!);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end(), writerPool.end(), platformPool.end()]);
  });

  it('the run writer may run them; app_user and platform_ops may not', async () => {
    for (const sql of calls) {
      await expect(writerPool.query(sql)).resolves.toBeDefined();
      await expect(appPool.query(sql)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      await expect(platformPool.query(sql)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    }
  });

  it('lists an unfinished row of a repository that is not switched on, and bounds what may be asked', async () => {
    const who = await seedAccount(admin, randomUUID());
    const rowId = await seedVerifyRow(admin, who);
    // The list is a random batch over a shared database: in one transaction, rolled back, every other unfinished row is out of the way.
    await admin.query('BEGIN');
    try {
      await admin.query('SET LOCAL session_replication_role = replica');
      await admin.query(`UPDATE verify_rows SET status = 'unverified', reason_code = 'run_failed', finished_at = now() WHERE id <> $1 AND status IN ('pending', 'deploying', 'running')`, [rowId]);
      const { rows } = await admin.query<{ row_id: string; why: string }>('SELECT row_id, why FROM verify_row_list_unlisted(50)');
      expect(rows).toEqual([{ row_id: rowId, why: 'switched_off' }]);
    } finally {
      await admin.query('ROLLBACK');
    }
    await expect(writerPool.query('SELECT * FROM verify_row_list_unlisted(51)')).rejects.toMatchObject({ code: '22023' });
    await expect(writerPool.query('SELECT * FROM verify_run_list_dead(1, -1)')).rejects.toMatchObject({ code: '22023' });
  });

  it('their owner cannot log in, holds no table-wide privilege and nothing beyond column reads', async () => {
    const { rows } = await admin.query("SELECT rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'verify_closer_lister'");
    expect(rows).toEqual([{ rolcanlogin: false, rolsuper: false, rolbypassrls: false }]);
    expect((await admin.query("SELECT 1 FROM information_schema.role_table_grants WHERE grantee = 'verify_closer_lister'")).rows).toEqual([]);
    expect((await admin.query("SELECT DISTINCT privilege_type FROM information_schema.column_privileges WHERE grantee = 'verify_closer_lister'")).rows).toEqual([{ privilege_type: 'SELECT' }]);
  });
});
