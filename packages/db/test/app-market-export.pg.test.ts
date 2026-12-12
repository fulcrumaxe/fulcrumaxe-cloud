import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { PG_ERROR } from './helpers/pgErrors.js';

/**
 * D#473 FA-17 (migration 1217) with 1179: the account export reads an account's submissions and app records through definer functions that take no argument; the session's account is the only scope.
 * Two accounts each hold one app, version, install, listing, terms acceptance and submission. The control: A's session reads A's rows through every function. The claim: B's session reads B's rows and
 * never one of A's, through the same functions, and app_user cannot read the tables directly to get around them.
 */

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const SUBMISSION_FNS = ['app_export_publisher_terms', 'app_export_listings', 'app_export_submissions'] as const;
const APP_FNS = ['app_export_apps', 'app_export_versions', 'app_export_installs'] as const;
const TABLES = ['publisher_terms_acceptances', 'app_listings', 'app_submissions', 'apps', 'app_versions', 'app_installs'] as const;

type Side = 'a' | 'b';

describe('account export of submissions and app data: one account never reads another [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let userPool: Pool;
  let user: PoolClient;
  const acct = { a: randomUUID(), b: randomUUID() };
  const person = { a: randomUUID(), b: randomUUID() };
  const app = { a: randomUUID(), b: randomUUID() };
  const ver = { a: randomUUID(), b: randomUUID() };
  const listing = { a: randomUUID(), b: randomUUID() };
  const submission = { a: randomUUID(), b: randomUUID() };
  const asAccount = (id: string) => user.query(`SELECT set_config('app.account_id', $1, false)`, [id]);
  const rowsOf = async (fn: string): Promise<Record<string, unknown>[]> => (await user.query(`SELECT * FROM ${fn}()`)).rows;

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    userPool = createPool(process.env.DATABASE_URL_APP_USER!);
    user = await userPool.connect();
    for (const k of ['a', 'b'] as const) {
      await admin.query(`INSERT INTO accounts (id, plan) VALUES ($1, 'starter')`, [acct[k]]);
      await admin.query(`INSERT INTO apps (id, account_id, name) VALUES ($1, $2, $3)`, [app[k], acct[k], `App ${k}`]);
      await admin.query(
        `INSERT INTO app_versions (id, account_id, app_id, version, manifest, bundle_sha256, files, status, decided_at) VALUES ($1, $2, $3, '1.0.0', '{"scopes":[]}', $4, '[{"path":"index.html","sha256":"x","size":1}]', 'approved', now())`,
        [ver[k], acct[k], app[k], sha(k)],
      );
      await admin.query(`INSERT INTO app_installs (account_id, app_id, version_id) VALUES ($1, $2, $3)`, [acct[k], app[k], ver[k]]);
      await admin.query(`INSERT INTO app_listings (id, account_id, app_id, name, backend_kind) VALUES ($1, $2, $3, $4, 'none')`, [listing[k], acct[k], app[k], `Listing ${k}`]);
      await admin.query(`INSERT INTO publisher_terms_acceptances (account_id, terms_version, accepted_by) VALUES ($1, $2, $3)`, [acct[k], `terms-${k}`, person[k]]);
      await admin.query(
        `INSERT INTO app_submissions (id, account_id, listing_id, version_id, bundle_sha256, terms_version, check_report, submitted_by) VALUES ($1, $2, $3, $4, $5, $6, '{"marker":"report"}'::jsonb, $7)`,
        [submission[k], acct[k], listing[k], ver[k], sha(k), `terms-${k}`, person[k]],
      );
    }
  });
  afterAll(async () => {
    const ids = [acct.a, acct.b];
    await admin.query(`DELETE FROM app_submissions WHERE account_id = ANY($1)`, [ids]);
    await admin.query(`DELETE FROM app_listings WHERE account_id = ANY($1)`, [ids]);
    await admin.query(`DELETE FROM publisher_terms_acceptances WHERE account_id = ANY($1)`, [ids]);
    await admin.query(`DELETE FROM app_installs WHERE account_id = ANY($1)`, [ids]);
    await admin.query(`DELETE FROM app_versions WHERE account_id = ANY($1)`, [ids]);
    await admin.query(`DELETE FROM apps WHERE account_id = ANY($1)`, [ids]);
    await admin.query(`DELETE FROM accounts WHERE id = ANY($1)`, [ids]);
    user.release();
    admin.release();
    await userPool.end();
    await adminPool.end();
  });

  // The ids each function must return for a side, and the ids it must never return for the OTHER side.
  const own = (k: Side): Record<string, string> => ({
    app_export_publisher_terms: `terms-${k}`,
    app_export_listings: listing[k],
    app_export_submissions: submission[k],
    app_export_apps: app[k],
    app_export_versions: ver[k],
    app_export_installs: acct[k],
  });
  const keyOf = (fn: string, r: Record<string, unknown>): unknown => (fn === 'app_export_publisher_terms' ? r.terms_version : fn === 'app_export_installs' ? r.account_id : r.id);

  it('control: A reads A\'s own rows through every function', async () => {
    await asAccount(acct.a);
    for (const fn of [...SUBMISSION_FNS, ...APP_FNS]) {
      const rows = await rowsOf(fn);
      expect(rows, fn).toHaveLength(1);
      expect(rows[0]!.account_id, fn).toBe(acct.a);
      expect(keyOf(fn, rows[0]!), fn).toBe(own('a')[fn]);
    }
  });

  it('B reads only B\'s rows through every function; nothing of A\'s comes back', async () => {
    await asAccount(acct.b);
    for (const fn of [...SUBMISSION_FNS, ...APP_FNS]) {
      const rows = await rowsOf(fn);
      expect(rows, fn).toHaveLength(1);
      expect(rows[0]!.account_id, fn).toBe(acct.b);
      expect(keyOf(fn, rows[0]!), fn).toBe(own('b')[fn]);
      expect(JSON.stringify(rows), fn).not.toContain(acct.a);
      expect(JSON.stringify(rows), fn).not.toContain(own('a')[fn]!);
    }
  });

  it('B cannot name A: the functions take no argument, and a call with A\'s id is refused', async () => {
    await asAccount(acct.b);
    for (const fn of [...SUBMISSION_FNS, ...APP_FNS]) {
      await expect(user.query(`SELECT * FROM ${fn}($1::uuid)`, [acct.a]), fn).rejects.toMatchObject({ code: '42883' });
    }
  });

  it('an unset account is refused by every function, so no session reads everything', async () => {
    await user.query(`SELECT set_config('app.account_id', '', false)`);
    for (const fn of [...SUBMISSION_FNS, ...APP_FNS]) await expect(user.query(`SELECT * FROM ${fn}()`), fn).rejects.toMatchObject({ code: '22023' });
  });

  it('an account with no rows gets an empty list, not another account\'s', async () => {
    const empty = randomUUID();
    await admin.query(`INSERT INTO accounts (id, plan) VALUES ($1, 'starter')`, [empty]);
    try {
      await asAccount(empty);
      for (const fn of [...SUBMISSION_FNS, ...APP_FNS]) expect(await rowsOf(fn), fn).toEqual([]);
    } finally {
      await admin.query(`DELETE FROM accounts WHERE id = $1`, [empty]);
    }
  });

  it('the export columns leave the check report and the bundle digest out of the submission rows', async () => {
    await asAccount(acct.a);
    const [row] = await rowsOf('app_export_submissions');
    expect(Object.keys(row!)).not.toContain('check_report');
    expect(Object.keys(row!)).not.toContain('bundle_sha256');
    expect(JSON.stringify(row)).not.toContain('"marker"');
  });

  it('app_user cannot read the tables directly to get around the functions', async () => {
    await asAccount(acct.b);
    for (const t of TABLES) await expect(user.query(`SELECT * FROM ${t}`), t).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
  });

  it('the new functions are definer-owned and pinned, and only the owner and app_user may execute them', async () => {
    const { rows } = await admin.query<{ owner: string; prosecdef: boolean; proconfig: string[]; acl: string[] }>(
      `SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proconfig,
              ARRAY(SELECT CASE WHEN e.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(e.grantee) END AS g
                      FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) e WHERE e.privilege_type = 'EXECUTE' ORDER BY 1)::text[] AS acl
         FROM pg_proc p WHERE p.proname = ANY($1)`,
      [[...SUBMISSION_FNS]],
    );
    expect(rows).toHaveLength(3);
    for (const r of rows) expect([r.owner, r.prosecdef, r.proconfig, r.acl]).toEqual(['app_market_definer', true, ['search_path=pg_catalog, public, pg_temp'], ['app_market_definer', 'app_user']]);
  });
});
