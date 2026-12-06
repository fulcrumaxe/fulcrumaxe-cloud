import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { PG_ERROR } from './helpers/pgErrors.js';

/** D#454 H6a (migration 1179): the export reads the account's app records through three definer functions; the tables stay closed to app_user. */

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const FUNCTIONS = ['app_export_apps', 'app_export_versions', 'app_export_installs'] as const;

describe('account export app data [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let userPool: Pool;
  let user: PoolClient;
  const acct = { a: randomUUID(), b: randomUUID() };
  const apps = { a: randomUUID(), b: randomUUID() };
  const asAccount = (c: PoolClient, id: string) => c.query(`SELECT set_config('app.account_id', $1, false)`, [id]);

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    userPool = createPool(process.env.DATABASE_URL_APP_USER!);
    user = await userPool.connect();
    for (const k of ['a', 'b'] as const) {
      await admin.query(`INSERT INTO accounts (id, plan) VALUES ($1, 'starter')`, [acct[k]]);
      await admin.query(`INSERT INTO apps (id, account_id, name) VALUES ($1, $2, $3)`, [apps[k], acct[k], `App ${k}`]);
      const ver = randomUUID();
      await admin.query(
        `INSERT INTO app_versions (id, account_id, app_id, version, manifest, bundle_sha256, files, status, decided_at) VALUES ($1, $2, $3, '1.0.0', '{"scopes":[]}', $4, '[{"path":"index.html","sha256":"x","size":1}]', 'approved', now())`,
        [ver, acct[k], apps[k], sha(k)],
      );
      await admin.query(`INSERT INTO app_installs (account_id, app_id, version_id) VALUES ($1, $2, $3)`, [acct[k], apps[k], ver]);
    }
  });
  afterAll(async () => {
    await admin.query(`DELETE FROM app_installs WHERE account_id = ANY($1)`, [[acct.a, acct.b]]);
    await admin.query(`DELETE FROM app_versions WHERE account_id = ANY($1)`, [[acct.a, acct.b]]);
    await admin.query(`DELETE FROM apps WHERE account_id = ANY($1)`, [[acct.a, acct.b]]);
    await admin.query(`DELETE FROM accounts WHERE id = ANY($1)`, [[acct.a, acct.b]]);
    user.release();
    admin.release();
    await userPool.end();
    await adminPool.end();
  });

  it("each function returns the session account's rows and none of another account's", async () => {
    await asAccount(user, acct.a);
    for (const f of FUNCTIONS) {
      const { rows } = await user.query<{ account_id: string }>(`SELECT * FROM ${f}()`);
      expect(rows, f).toHaveLength(1);
      expect(rows[0]!.account_id).toBe(acct.a);
    }
    await asAccount(user, acct.b);
    expect((await user.query<{ id: string }>(`SELECT id FROM app_export_apps()`)).rows).toEqual([{ id: apps.b }]);
  });

  it('an unset account is refused by every function', async () => {
    await user.query(`SELECT set_config('app.account_id', '', false)`);
    for (const f of FUNCTIONS) await expect(user.query(`SELECT * FROM ${f}()`), f).rejects.toMatchObject({ code: '22023' });
  });

  it('app_user still cannot SELECT the tables directly', async () => {
    await asAccount(user, acct.a);
    for (const t of ['apps', 'app_versions', 'app_installs']) {
      await expect(user.query(`SELECT * FROM ${t}`), t).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    }
  });

  it('the functions are definer-owned and pinned, and no role but the owner and app_user may execute them', async () => {
    const { rows } = await admin.query<{ owner: string; prosecdef: boolean; proconfig: string[]; acl: string[] }>(
      `SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proconfig,
              ARRAY(SELECT CASE WHEN e.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(e.grantee) END AS g
                      FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) e WHERE e.privilege_type = 'EXECUTE' ORDER BY 1)::text[] AS acl
         FROM pg_proc p WHERE p.proname = ANY($1)`,
      [[...FUNCTIONS]],
    );
    expect(rows).toHaveLength(3);
    for (const r of rows) expect([r.owner, r.prosecdef, r.proconfig, r.acl]).toEqual(['app_catalog_definer', true, ['search_path=pg_catalog, public, pg_temp'], ['app_catalog_definer', 'app_user']]);
  });
});
