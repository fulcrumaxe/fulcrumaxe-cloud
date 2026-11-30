import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';
import { PG_ERROR } from './helpers/pgErrors.js';
import { insertRunner, sha256Hex } from './helpers/runnerFixtures.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';

/** MC-6a2 (migration 1135): the orphan snapshot table and the definer that says whether a machine's server is stopped. */
describe('machine orphan snapshots and machine_server_stopped [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let opsPool: Pool;
  let a: SeedRefs;
  let b: SeedRefs;
  let credA: string;
  let credB: string;
  const asA = <T>(fn: (c: PoolClient) => Promise<T>) => withTenant(appPool, a.accountId, a.userId, fn);
  const asB = <T>(fn: (c: PoolClient) => Promise<T>) => withTenant(appPool, b.accountId, b.userId, fn);

  async function cred(r: SeedRefs): Promise<string> {
    return (await admin.query(`INSERT INTO machine_provider_credentials (account_id, provider, ciphertext, nonce, wrapped_dek, kek_version, token_hint, created_by) VALUES ($1, 'hetzner_cloud', $3, $4, $5, 1, 'a1b2', $2) RETURNING id`, [r.accountId, r.userId, randomBytes(40), randomBytes(12), randomBytes(60)])).rows[0].id;
  }
  const orphan = (c: PoolClient, r: SeedRefs, credential: string, image: string) =>
    c.query(`INSERT INTO machine_orphan_snapshots (account_id, credential_id, provider_image_id, labels) VALUES ($1, $2, $3, '{"fx-server-id":"x"}')`, [r.accountId, credential, image]);

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    opsPool = createPool(process.env.DATABASE_URL_PLATFORM_OPS!);
    a = await seedAccount(admin, randomUUID());
    b = await seedAccount(admin, randomUUID());
    credA = await cred(a);
    credB = await cred(b);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end(), opsPool.end()]);
  });

  it('shows each account only its own orphan snapshots and refuses a row for another account or another account\'s credential', async () => {
    await asA((c) => orphan(c, a, credA, '801'));
    expect((await asA((c) => c.query('SELECT 1 FROM machine_orphan_snapshots'))).rowCount).toBe(1);
    expect((await asB((c) => c.query('SELECT 1 FROM machine_orphan_snapshots'))).rowCount).toBe(0);
    await expect(asB((c) => orphan(c, a, credA, '802'))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    await expect(asB((c) => orphan(c, b, credA, '802'))).rejects.toMatchObject({ code: PG_ERROR.FOREIGN_KEY_VIOLATION });
    expect((await asB((c) => c.query(`DELETE FROM machine_orphan_snapshots WHERE provider_image_id = '801'`))).rowCount).toBe(0);
    expect((await asA((c) => c.query('SELECT 1 FROM machine_orphan_snapshots'))).rowCount).toBe(1);
  });

  it('holds one row per account and image, a numeric image id, an object of labels, and gives the app no update', async () => {
    await expect(asA((c) => orphan(c, a, credA, '801'))).rejects.toMatchObject({ code: PG_ERROR.UNIQUE_VIOLATION });
    await asB((c) => orphan(c, b, credB, '801'));
    await expect(asA((c) => orphan(c, a, credA, 'abc'))).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
    await expect(asA((c) => c.query(`INSERT INTO machine_orphan_snapshots (account_id, credential_id, provider_image_id, labels) VALUES ($1, $2, '803', '[]')`, [a.accountId, credA]))).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
    await expect(asA((c) => c.query(`UPDATE machine_orphan_snapshots SET provider_image_id = '9' WHERE account_id = $1`, [a.accountId]))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    expect((await asA((c) => c.query(`DELETE FROM machine_orphan_snapshots WHERE provider_image_id = '801'`))).rowCount).toBe(1);
  });

  it('answers machine_server_stopped to platform_ops alone, true for the four stopped statuses of this account\'s runner and false otherwise', async () => {
    const runner = await insertRunner(admin, a.accountId, a.userId);
    const tok = (await admin.query(`INSERT INTO runner_provisioning_tokens (account_id, created_by, token_sha256, credential_mode, expires_at) VALUES ($1, $2, $3, 'subscription', now() + interval '1 hour') RETURNING id`, [a.accountId, a.userId, sha256Hex()])).rows[0].id;
    const server = (await admin.query(`INSERT INTO managed_servers (account_id, kind, credential_id, name, provisioning_token_id, created_by, runner_id, status) VALUES ($1, 'hetzner_cloud', $2, 'box', $3, $4, $5, 'ready') RETURNING id`, [a.accountId, credA, tok, a.userId, runner])).rows[0].id;
    const ask = async (account: string, run: string): Promise<boolean> => (await opsPool.query('SELECT machine_server_stopped($1::uuid, $2::uuid) AS s', [account, run])).rows[0].s;
    expect(await ask(a.accountId, runner)).toBe(false);
    for (const status of ['parking', 'park_failed', 'parked', 'starting']) {
      await admin.query('UPDATE managed_servers SET status = $2 WHERE id = $1', [server, status]);
      expect(await ask(a.accountId, runner), status).toBe(true);
      expect(await ask(b.accountId, runner), `${status} for a foreign account`).toBe(false);
    }
    for (const status of ['deleting', 'failed', 'ready']) {
      await admin.query('UPDATE managed_servers SET status = $2 WHERE id = $1', [server, status]);
      expect(await ask(a.accountId, runner), status).toBe(false);
    }
    for (const pool of [appPool, adminPool]) {
      await expect(pool.query('SELECT machine_server_stopped($1::uuid, $2::uuid)', [a.accountId, runner])).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    }
    await expect(opsPool.query('SELECT machine_server_stopped(NULL, $1::uuid)', [runner])).rejects.toMatchObject({ code: '22023' });
    const grants = (await admin.query(`SELECT has_function_privilege('app_user', p.oid, 'EXECUTE') AS app, has_function_privilege('public', p.oid, 'EXECUTE') AS pub, pg_get_userbyid(p.proowner) AS owner FROM pg_proc p WHERE p.proname = 'machine_server_stopped'`)).rows[0];
    expect(grants).toEqual({ app: false, pub: false, owner: 'engine_start_definer' });
  });
});
