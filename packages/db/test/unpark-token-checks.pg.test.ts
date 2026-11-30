import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';
import { PG_ERROR } from './helpers/pgErrors.js';
import { sha256Hex } from './helpers/runnerFixtures.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';

const MIGRATIONS = join(__dirname, '..', 'migrations');
/** SQLSTATE 53400, configuration_limit_exceeded: what both mints raise at their cap. */
const LIMIT = '53400';

/** The text of one `CREATE [OR REPLACE] FUNCTION <name>(` in a migration file: from its CREATE line to the `$$;` that closes it. */
function functionBody(file: string, name: string): string[] {
  const lines = readFileSync(join(MIGRATIONS, file), 'utf8').split('\n');
  const from = lines.findIndex((l) => new RegExp(`^CREATE (OR REPLACE )?FUNCTION ${name}\\(`).test(l));
  expect(from, `${file} defines ${name}`).toBeGreaterThanOrEqual(0);
  const to = lines.findIndex((l, i) => i > from && l === '$$;');
  expect(to, `${file} closes ${name}`).toBeGreaterThan(from);
  return lines.slice(from, to + 1);
}
/** Restates keep every line of the earlier body, in order; the added lines are exactly the ones named, and the one line that changed is the CREATE line. */
function diffOf(before: string[], after: string[]): { added: string[]; removed: string[] } {
  // A longest-common-subsequence diff, so a line that repeats (END IF;) is counted where it really was added or removed.
  const n = before.length;
  const m = after.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) for (let j = m - 1; j >= 0; j -= 1) lcs[i]![j] = before[i] === after[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const added: string[] = [];
  const removed: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && before[i] === after[j]) { i += 1; j += 1; }
    else if (j < m && (i === n || lcs[i]![j + 1]! >= lcs[i + 1]![j]!)) added.push(after[j++]!);
    else removed.push(before[i++]!);
  }
  return { added, removed };
}

/** FU-363 (migration 1139): the unpark token cap, the enroll count that leaves unpark tokens out, and the caller check in record_server. */
describe('unpark token checks [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  const asOf = (r: SeedRefs) => <T>(fn: (c: PoolClient) => Promise<T>) => withTenant(appPool, r.accountId, r.userId, fn);

  async function server(r: SeedRefs): Promise<string> {
    const sealed = { ciphertext: randomBytes(40), nonce: randomBytes(12), dek: randomBytes(60) };
    const cred = (await admin.query(`SELECT id FROM machine_provider_credentials WHERE account_id = $1 AND removed_at IS NULL`, [r.accountId])).rows[0]?.id ?? (await admin.query(`INSERT INTO machine_provider_credentials (account_id, provider, ciphertext, nonce, wrapped_dek, kek_version, token_hint, created_by) VALUES ($1, 'hetzner_cloud', $3, $4, $5, 1, 'a1b2', $2) RETURNING id`, [r.accountId, r.userId, sealed.ciphertext, sealed.nonce, sealed.dek])).rows[0].id;
    const tok = (await admin.query(`INSERT INTO runner_provisioning_tokens (account_id, created_by, token_sha256, credential_mode, expires_at) VALUES ($1, $2, $3, 'subscription', now() + interval '1800 seconds') RETURNING id`, [r.accountId, r.userId, sha256Hex()])).rows[0].id;
    return (await admin.query(`INSERT INTO managed_servers (account_id, kind, credential_id, name, provisioning_token_id, created_by, status, public_ipv4) VALUES ($1, 'hetzner_cloud', $2, 'box', $3, $4, 'parked', '203.0.113.7') RETURNING id`, [r.accountId, cred, tok, r.userId])).rows[0].id;
  }
  const unparkJob = async (r: SeedRefs, serverId: string): Promise<string> =>
    (await admin.query(`INSERT INTO machine_park_jobs (account_id, server_id, direction, step, prior_status, created_by) VALUES ($1, $2, 'unpark', 'creating', 'parked', $3) RETURNING id`, [r.accountId, serverId, r.userId])).rows[0].id;
  const mintUnpark = async (r: SeedRefs): Promise<string> => (await asOf(r)((c) => c.query('SELECT * FROM runner_provisioning_token_mint_unpark($1)', [sha256Hex()]))).rows[0].token_id as string;
  const mintEnroll = (r: SeedRefs) => asOf(r)((c) => c.query(`SELECT * FROM runner_provisioning_token_mint($1, NULL, 'subscription', '{}'::uuid[], '{}'::text[], 1800)`, [sha256Hex()]));
  const record = async (r: SeedRefs, job: string, id = '4242', ip = '198.51.100.20') => (await asOf(r)((c) => c.query('SELECT runner_unpark_record_server($1, $2, $3::inet) AS ok', [job, id, ip]))).rows[0].ok as boolean;
  const bind = (r: SeedRefs, job: string, tokenId: string) => asOf(r)((c) => c.query('UPDATE machine_park_jobs SET unpark_token_id = $3 WHERE account_id = $1 AND id = $2', [r.accountId, job, tokenId]));
  const jobRow = async (id: string) => (await admin.query(`SELECT new_provider_server_id, host(new_server_ipv4) AS ip FROM machine_park_jobs WHERE id = $1`, [id])).rows[0] as { new_provider_server_id: string | null; ip: string | null };
  /** A fresh account with a parked server and the given number of open unpark jobs. */
  async function rig(jobs: number): Promise<{ r: SeedRefs; jobs: string[] }> {
    const r = await seedAccount(admin, randomUUID());
    const ids: string[] = [];
    for (let i = 0; i < jobs; i += 1) {
      const s = await server(r);
      ids.push(await unparkJob(r, s));
    }
    return { r, jobs: ids };
  }
  /** Mints one outstanding unpark token as the admin (past the cap), as the state a job's token is in. */
  const plantToken = async (r: SeedRefs, o: { used?: boolean; revoked?: boolean; expired?: boolean } = {}): Promise<string> => {
    const born = o.expired ? "now() - interval '2 hours'" : 'now()';
    const dies = o.expired ? "now() - interval '1 hour'" : "now() + interval '600 seconds'";
    const id = (await admin.query(`INSERT INTO runner_provisioning_tokens (account_id, created_by, token_sha256, credential_mode, created_at, expires_at, purpose) VALUES ($1, $2, $3, 'subscription', ${born}, ${dies}, 'unpark') RETURNING id`, [r.accountId, r.userId, sha256Hex()])).rows[0].id as string;
    if (o.used) await admin.query('UPDATE runner_provisioning_tokens SET used_at = now() WHERE id = $1', [id]);
    if (o.revoked) await admin.query('UPDATE runner_provisioning_tokens SET revoked_at = now(), revoked_by = $2 WHERE id = $1', [id, r.userId]);
    return id;
  };

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end()]);
  });

  describe('the restates change only what they say', () => {
    it('1139 keeps every line of 0786\'s mint but the enroll filter and the comment that explains it', () => {
      const before = functionBody('0786_runner_provisioning_tokens.sql', 'runner_provisioning_token_mint');
      const after = functionBody('1139_unpark_token_checks.sql', 'runner_provisioning_token_mint');
      const d = diffOf(before, after);
      expect(d.removed).toHaveLength(3);
      expect(d.removed[0]!.startsWith('CREATE FUNCTION runner_provisioning_token_mint(')).toBe(true);
      expect(d.removed[2]).toContain('t.account_id = acct AND t.used_at IS NULL');
      expect(d.added).toHaveLength(3);
      expect(d.added[0]!.startsWith('CREATE OR REPLACE FUNCTION runner_provisioning_token_mint(')).toBe(true);
      expect(d.added[1]).toContain('An unpark token');
      expect(d.added[2]).toContain("t.purpose = 'enroll' AND t.used_at IS NULL AND t.revoked_at IS NULL AND t.expires_at > now()");
    });
    it('1139 keeps every line of 1136\'s unpark mint but the cap', () => {
      const before = functionBody('1136_machine_unpark_schema.sql', 'runner_provisioning_token_mint_unpark');
      const after = functionBody('1139_unpark_token_checks.sql', 'runner_provisioning_token_mint_unpark');
      const d = diffOf(before, after);
      expect(d.removed).toEqual(['CREATE FUNCTION runner_provisioning_token_mint_unpark(p_token_sha256 text)']);
      expect(d.added).toHaveLength(8);
      expect(d.added[0]).toBe('CREATE OR REPLACE FUNCTION runner_provisioning_token_mint_unpark(p_token_sha256 text)');
      const cap = d.added.slice(1).join('\n');
      expect(cap).toContain('-- FU-363 (b)');
      expect(cap).toContain("pg_advisory_xact_lock(hashtextextended('runner_provisioning_token_mint_unpark:' || acct::text, 0))");
      expect(cap).toContain("t.purpose = 'unpark' AND t.used_at IS NULL AND t.revoked_at IS NULL AND t.expires_at > now())");
      expect(cap).toContain("j.direction = 'unpark' AND j.finished_at IS NULL");
      expect(cap).toContain("USING ERRCODE = 'configuration_limit_exceeded'");
      // the cap sits after the argument check and before the insert
      const text = after.join('\n');
      expect(text.indexOf('invalid argument')).toBeLessThan(text.indexOf('-- FU-363 (b)'));
      expect(text.indexOf('-- FU-363 (b)')).toBeLessThan(text.indexOf('INSERT INTO public.runner_provisioning_tokens'));
    });
    it('1139 keeps every line of 1136\'s record_server but the caller check', () => {
      const before = functionBody('1136_machine_unpark_schema.sql', 'runner_unpark_record_server');
      const after = functionBody('1139_unpark_token_checks.sql', 'runner_unpark_record_server');
      const d = diffOf(before, after);
      expect(d.removed).toHaveLength(3);
      expect(d.removed[0]!.startsWith('CREATE FUNCTION runner_unpark_record_server(')).toBe(true);
      const added = d.added.join('\n');
      expect(added).toContain('-- FU-363 (c)');
      expect(added).toContain("v_role NOT IN ('owner', 'admin')");
      expect(added).toContain('NOT account_is_active(acct)');
      expect(added).toContain("USING ERRCODE = 'insufficient_privilege'");
      expect(d.added).toHaveLength(10);
      // the check comes before the update
      const text = after.join('\n');
      expect(text.indexOf('-- FU-363 (c)')).toBeLessThan(text.indexOf('UPDATE public.machine_park_jobs'));
    });
    it('keeps the owner, the pinned search_path and the grants of the three definers', async () => {
      for (const sig of ['runner_provisioning_token_mint(text,text,text,uuid[],text[],integer)', 'runner_provisioning_token_mint_unpark(text)', 'runner_unpark_record_server(uuid,text,inet)']) {
        const r = (await adminPool.query(
          `SELECT p.prosecdef, p.proowner::regrole::text AS owner, p.proconfig, has_function_privilege('app_user', p.oid, 'EXECUTE') AS app, has_function_privilege('public', p.oid, 'EXECUTE') AS pub, has_function_privilege('platform_ops', p.oid, 'EXECUTE') AS ops
             FROM pg_proc p WHERE p.oid = 'public.${sig}'::regprocedure`)).rows[0];
        expect(r, sig).toEqual({ prosecdef: true, owner: 'runner_provisioning_definer', proconfig: ['search_path=pg_catalog, public, pg_temp'], app: true, pub: false, ops: false });
      }
    });
  });

  describe('FU-363 (a): record_server after the token is used', () => {
    it('writes nothing once the job\'s token has been redeemed, and keeps the values it had', async () => {
      const { r, jobs } = await rig(1);
      const job = jobs[0]!;
      const tokenId = await mintUnpark(r);
      await bind(r, job, tokenId);
      expect(await record(r, job, '4242', '198.51.100.20')).toBe(true);
      await admin.query('UPDATE runner_provisioning_tokens SET used_at = now() WHERE id = $1', [tokenId]);
      expect(await record(r, job, '9999', '198.51.100.99')).toBe(false);
      expect(await jobRow(job)).toEqual({ new_provider_server_id: '4242', ip: '198.51.100.20' });
    });
    it('writes nothing for a revoked token either', async () => {
      const { r, jobs } = await rig(1);
      const tokenId = await mintUnpark(r);
      await bind(r, jobs[0]!, tokenId);
      await admin.query('UPDATE runner_provisioning_tokens SET revoked_at = now(), revoked_by = $2 WHERE id = $1', [tokenId, r.userId]);
      expect(await record(r, jobs[0]!)).toBe(false);
      expect(await jobRow(jobs[0]!)).toEqual({ new_provider_server_id: null, ip: null });
    });
  });

  describe('FU-363 (b): one outstanding unpark token per open job', () => {
    it('mints one token for one open job and refuses the second, whatever the caller', async () => {
      const { r } = await rig(1);
      await mintUnpark(r);
      await expect(mintUnpark(r)).rejects.toMatchObject({ code: LIMIT, message: expect.stringContaining('too many outstanding tokens') });
      expect((await admin.query(`SELECT count(*)::int AS n FROM runner_provisioning_tokens WHERE account_id = $1 AND purpose = 'unpark'`, [r.accountId])).rows[0].n).toBe(1);
    });
    it('refuses a mint when the account has no open unpark job at all', async () => {
      const { r } = await rig(0);
      await expect(mintUnpark(r)).rejects.toMatchObject({ code: LIMIT });
    });
    it('allows as many outstanding tokens as there are open jobs, and not one more', async () => {
      const { r } = await rig(3);
      for (let i = 0; i < 3; i += 1) await mintUnpark(r);
      await expect(mintUnpark(r)).rejects.toMatchObject({ code: LIMIT });
    });
    it('counts a token only while it could still be redeemed: a used, revoked or expired one makes room, a finished job takes it away', async () => {
      const { r, jobs } = await rig(1);
      for (const o of [{ used: true }, { revoked: true }, { expired: true }]) {
        await plantToken(r, o);
        await mintUnpark(r);
        await admin.query(`UPDATE runner_provisioning_tokens SET revoked_at = now(), revoked_by = $2 WHERE account_id = $1 AND purpose = 'unpark' AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()`, [r.accountId, r.userId]);
      }
      await admin.query(`UPDATE machine_park_jobs SET outcome = 'cancelled', finished_at = now() WHERE id = $1`, [jobs[0]]);
      await expect(mintUnpark(r)).rejects.toMatchObject({ code: LIMIT });
    });
    it('counts only the caller\'s own account: another account\'s open job gives no room', async () => {
      const a = await rig(0);
      await rig(2);
      await expect(mintUnpark(a.r)).rejects.toMatchObject({ code: LIMIT });
    });
    it('is serialised per account: two mints at once for one open job make one token', async () => {
      const { r } = await rig(1);
      const results = await Promise.allSettled([mintUnpark(r), mintUnpark(r), mintUnpark(r)]);
      expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((x) => x.status === 'rejected')).toHaveLength(2);
    });
  });

  describe('FU-363 (c): the caller check inside record_server', () => {
    async function bound(): Promise<{ r: SeedRefs; job: string }> {
      const { r, jobs } = await rig(1);
      await bind(r, jobs[0]!, await mintUnpark(r));
      return { r, job: jobs[0]! };
    }
    it('refuses a plain member of the account, and writes nothing', async () => {
      const { r, job } = await bound();
      const memberId = randomUUID();
      await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [memberId, `${memberId}@example.test`]);
      await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')`, [r.accountId, memberId]);
      await expect(withTenant(appPool, r.accountId, memberId, (c) => c.query('SELECT runner_unpark_record_server($1, $2, $3::inet)', [job, '4242', '198.51.100.20']))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      expect(await jobRow(job)).toEqual({ new_provider_server_id: null, ip: null });
    });
    it('refuses a user who is not a member of the account at all', async () => {
      const { r, job } = await bound();
      const stranger = await seedAccount(admin, randomUUID());
      await expect(withTenant(appPool, r.accountId, stranger.userId, (c) => c.query('SELECT runner_unpark_record_server($1, $2, $3::inet)', [job, '4242', '198.51.100.20']))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      expect(await jobRow(job)).toEqual({ new_provider_server_id: null, ip: null });
    });
    it('refuses once the account is no longer active', async () => {
      const { r, job } = await bound();
      await admin.query('UPDATE accounts SET deleted_at = now() WHERE id = $1', [r.accountId]);
      try {
        await expect(record(r, job)).rejects.toBeTruthy();
      } finally {
        await admin.query('UPDATE accounts SET deleted_at = NULL WHERE id = $1', [r.accountId]);
      }
      expect(await jobRow(job)).toEqual({ new_provider_server_id: null, ip: null });
    });
    it('still takes an owner and an admin', async () => {
      const { r, job } = await bound();
      expect(await record(r, job)).toBe(true);
      const adminId = randomUUID();
      await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [adminId, `${adminId}@example.test`]);
      await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'admin')`, [r.accountId, adminId]);
      expect((await withTenant(appPool, r.accountId, adminId, (c) => c.query('SELECT runner_unpark_record_server($1, $2, $3::inet) AS ok', [job, '5151', '198.51.100.51']))).rows[0].ok).toBe(true);
      expect(await jobRow(job)).toEqual({ new_provider_server_id: '5151', ip: '198.51.100.51' });
    });
  });

  describe('FU-363 (d): unpark tokens are not enroll tokens', () => {
    it('five outstanding unpark tokens leave the person\'s five enroll tokens untouched', async () => {
      const { r } = await rig(0);
      for (let i = 0; i < 5; i += 1) await plantToken(r);
      for (let i = 0; i < 5; i += 1) await mintEnroll(r);
      await expect(mintEnroll(r)).rejects.toMatchObject({ code: LIMIT, message: expect.stringContaining('too many outstanding tokens') });
    });
    it('and an enroll token never uses up the unpark cap', async () => {
      const { r } = await rig(1);
      for (let i = 0; i < 4; i += 1) await mintEnroll(r); // the server's own enroll token is the fifth
      await expect(mintEnroll(r)).rejects.toMatchObject({ code: LIMIT });
      await mintUnpark(r);
    });
  });
});
