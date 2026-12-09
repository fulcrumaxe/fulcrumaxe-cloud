import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { PG_ERROR } from './helpers/pgErrors.js';
import { insertRunner } from './helpers/runnerFixtures.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';

/** D#587 bug 16 (migration 1195): the definer that tells the system start issuer whether a runner's latest hello lists a capability. Real Postgres, row security forced, the real platform_ops login. */
describe('machine_runner_lists [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let opsPool: Pool;
  let a: SeedRefs;
  let b: SeedRefs;
  const ask = async (account: string, runner: string, capability = 'engine_session_v1') =>
    (await opsPool.query<{ protocol: number; listed: boolean }>('SELECT * FROM machine_runner_lists($1::uuid, $2::uuid, $3)', [account, runner, capability])).rows;

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    opsPool = createPool(process.env.DATABASE_URL_PLATFORM_OPS!);
    a = await seedAccount(admin, randomUUID());
    b = await seedAccount(admin, randomUUID());
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end(), opsPool.end()]);
  });

  it('says whether the latest hello lists the capability, with the stored protocol, and only for the runner of that account', async () => {
    const runner = await insertRunner(admin, a.accountId, a.userId);
    // no hello yet: protocol 0, nothing listed
    expect(await ask(a.accountId, runner)).toEqual([{ protocol: 0, listed: false }]);
    await admin.query('UPDATE runners SET protocol_version = 22 WHERE id = $1', [runner]);
    await admin.query("INSERT INTO runner_capabilities (runner_id, account_id, capabilities) VALUES ($1, $2, ARRAY['project_setup_v1'])", [runner, a.accountId]);
    expect(await ask(a.accountId, runner)).toEqual([{ protocol: 22, listed: false }]);
    await admin.query("UPDATE runner_capabilities SET capabilities = ARRAY['project_setup_v1', 'engine_session_v1'] WHERE runner_id = $1", [runner]);
    expect(await ask(a.accountId, runner)).toEqual([{ protocol: 22, listed: true }]);
    expect(await ask(a.accountId, runner, 'survey_v1')).toEqual([{ protocol: 22, listed: false }]);
    // another account's id names no runner, and an unknown runner names none
    expect(await ask(b.accountId, runner)).toEqual([]);
    expect(await ask(a.accountId, randomUUID())).toEqual([]);
  });

  it('is platform_ops only, refuses a missing argument, and has no other reach: not for app_user or the superuser, owned by engine_start_definer, not executable by PUBLIC', async () => {
    const runner = await insertRunner(admin, a.accountId, a.userId);
    for (const pool of [appPool, adminPool]) {
      await expect(pool.query('SELECT * FROM machine_runner_lists($1::uuid, $2::uuid, $3)', [a.accountId, runner, 'engine_session_v1'])).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    }
    await expect(opsPool.query("SELECT * FROM machine_runner_lists(NULL, $1::uuid, 'engine_session_v1')", [runner])).rejects.toMatchObject({ code: '22023' });
    await expect(opsPool.query('SELECT * FROM machine_runner_lists($1::uuid, $2::uuid, NULL)', [a.accountId, runner])).rejects.toMatchObject({ code: '22023' });
    await expect(opsPool.query('SELECT * FROM machine_runner_lists($1::uuid, $2::uuid, $3)', [a.accountId, runner, 'x'.repeat(65)])).rejects.toMatchObject({ code: '22023' });
    // platform_ops itself still holds nothing on the table: the definer is the only way in
    await expect(opsPool.query('SELECT 1 FROM runner_capabilities')).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    const grants = (await admin.query(`SELECT has_function_privilege('app_user', p.oid, 'EXECUTE') AS app, has_function_privilege('public', p.oid, 'EXECUTE') AS pub, pg_get_userbyid(p.proowner) AS owner FROM pg_proc p WHERE p.proname = 'machine_runner_lists'`)).rows[0];
    expect(grants).toEqual({ app: false, pub: false, owner: 'engine_start_definer' });
  });
});
