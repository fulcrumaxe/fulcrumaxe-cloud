import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';

const SHA = '0'.repeat(39) + 'a';

/** D#845 TR-8d (migration 1190): the cross-tenant list of twins whose parity was not checked for a while, the sweep's backstop for a dropped push notification. */
describe('twin_parity_list_stale [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let writerPool: Pool;
  let a: SeedRefs;
  let b: SeedRefs;

  const repoFor = async (acct: SeedRefs, name: string): Promise<string> => {
    const id = randomUUID();
    await admin.query('INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, $3, $4, $5, $6, $7)', [id, acct.accountId, acct.installationId, Math.floor(Math.random() * 1e9) + 10, 'team', 'Acme', name]);
    return id;
  };
  /** A twin through the real create definer; `check` is a row of twin_parity_checks (SQL written in this file). */
  const twinFor = async (acct: SeedRefs, o: { state?: string; check?: string } = {}): Promise<string> => {
    const tag = randomUUID().slice(0, 8);
    const pub = await repoFor(acct, `pub-${tag}`);
    const priv = await repoFor(acct, `priv-${tag}`);
    const r = await withTenant(appPool, acct.accountId, acct.userId, async (c) => (await c.query<{ o_id: string }>('SELECT o_id FROM twin_record($1, $2, 555, $3)', [pub, priv, `priv-${tag}`])).rows[0]!);
    await admin.query('UPDATE repo_twins SET state = $2, published_private_sha = $3, synced_public_sha = $3 WHERE id = $1', [r.o_id, o.state ?? 'ready', SHA]);
    if (o.check !== undefined) await admin.query(`INSERT INTO twin_parity_checks (twin_id, account_id, last_result, due_at, work_lease_until, checked_at) VALUES ($1, $2, ${o.check})`, [r.o_id, acct.accountId]);
    return r.o_id;
  };
  const stale = async (age = 3600): Promise<string[]> => (await writerPool.query<{ twin_id: string }>('SELECT twin_id FROM twin_parity_list_stale(200, $1)', [age])).rows.map((r) => r.twin_id);

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    writerPool = createPool(process.env.DATABASE_URL_RUN_WRITER!);
    a = await seedAccount(admin, randomUUID());
    b = await seedAccount(admin, randomUUID());
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await appPool.end();
    await writerPool.end();
  });

  it('lists a ready or conflicting twin never checked or last checked longer ago than the age, across accounts, naming the account and the twin and nothing else', async () => {
    const never = await twinFor(a);
    const old = await twinFor(b, { check: "'in_parity', NULL, NULL, now() - interval '5 hours'" });
    const conflict = await twinFor(a, { state: 'conflict', check: "'in_parity', NULL, NULL, now() - interval '5 hours'" });
    const rows = (await writerPool.query<Record<string, unknown>>('SELECT * FROM twin_parity_list_stale(200, 3600)')).rows;
    expect(Object.keys(rows[0]!).sort()).toEqual(['account_id', 'twin_id']);
    const ids = rows.map((r) => r.twin_id);
    expect(ids).toEqual(expect.arrayContaining([never, old, conflict]));
    expect(rows.find((r) => r.twin_id === old)!.account_id).toBe(b.accountId);
  });

  it('leaves out a twin checked recently, one with a due mark or a lease (it is already in hand), and one that is seeding', async () => {
    const fresh = await twinFor(a, { check: "'in_parity', NULL, NULL, now()" });
    const due = await twinFor(a, { check: "NULL, now() + interval '1 minute', NULL, now() - interval '9 hours'" });
    const leased = await twinFor(a, { check: "'sync_pending', NULL, now() + interval '3 minutes', now() - interval '9 hours'" });
    const seeding = await twinFor(a, { state: 'seeding' });
    const ids = await stale();
    for (const id of [fresh, due, leased, seeding]) expect(ids, id).not.toContain(id);
    // a longer age leaves out the five-hour-old ones too
    const old = await twinFor(a, { check: "'in_parity', NULL, NULL, now() - interval '5 hours'" });
    expect(await stale(3600)).toContain(old);
    expect(await stale(86400)).not.toContain(old);
  });

  it('refuses a bad limit or age, and no app session, no platform_ops login and no PUBLIC grant can call it', async () => {
    await expect(writerPool.query('SELECT * FROM twin_parity_list_stale(0, 3600)')).rejects.toThrow(/bad argument/);
    await expect(writerPool.query('SELECT * FROM twin_parity_list_stale(10, 59)')).rejects.toThrow(/bad argument/);
    await expect(withTenant(appPool, a.accountId, a.userId, (c) => c.query('SELECT * FROM twin_parity_list_stale(10, 3600)'))).rejects.toThrow(/permission denied/);
    await expect(withTenant(appPool, a.accountId, (c) => c.query('SELECT * FROM twin_parity_list_stale(10, 3600)'))).rejects.toThrow(/permission denied/);
    const grants = await admin.query<{ grantee: string }>(`SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END AS grantee FROM pg_proc p, aclexplode(p.proacl) x WHERE p.oid = 'twin_parity_list_stale(integer,integer)'::regprocedure AND x.grantee <> p.proowner`);
    expect(grants.rows.map((r) => r.grantee)).toEqual(['agent_run_writer']);
  });
});
