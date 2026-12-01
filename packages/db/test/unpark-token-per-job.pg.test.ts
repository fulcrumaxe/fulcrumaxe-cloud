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
/** SQLSTATE 53400, configuration_limit_exceeded: what the mint raises while the job holds a live token. */
const LIMIT = '53400';
/** SQLSTATE P0002, no_data_found: what the mint raises for a job that is not an open unpark job of the caller's account. */
const NO_JOB = 'P0002';

/** The text of one `CREATE [OR REPLACE] FUNCTION <name>(` in a migration file: from its CREATE line to the `$$;` that closes it. */
function functionBody(file: string, name: string): string[] {
  const lines = readFileSync(join(MIGRATIONS, file), 'utf8').split('\n');
  const from = lines.findIndex((l) => new RegExp(`^CREATE (OR REPLACE )?FUNCTION ${name}\\(`).test(l));
  expect(from, `${file} defines ${name}`).toBeGreaterThanOrEqual(0);
  const to = lines.findIndex((l, i) => i > from && l === '$$;');
  expect(to, `${file} closes ${name}`).toBeGreaterThan(from);
  return lines.slice(from, to + 1);
}
/** A longest-common-subsequence diff, so a line that repeats (END IF;) is counted where it really was added or removed. */
function diffOf(before: string[], after: string[]): { added: string[]; removed: string[] } {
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

/** FU-373 (migration 1141) and FU-378 (1142): the unpark token is minted for one open job of the caller's account, and a job holds one live token at a time. */
describe('unpark token per job [pg]', () => {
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
  const unparkJob = async (r: SeedRefs): Promise<string> =>
    (await admin.query(`INSERT INTO machine_park_jobs (account_id, server_id, direction, step, prior_status, created_by) VALUES ($1, $2, 'unpark', 'creating', 'parked', $3) RETURNING id`, [r.accountId, await server(r), r.userId])).rows[0].id;
  const mint = async (r: SeedRefs, job: string | null): Promise<string> => (await asOf(r)((c) => c.query('SELECT * FROM runner_provisioning_token_mint_unpark($1::uuid, $2)', [job, sha256Hex()]))).rows[0].token_id as string;
  /** One mint; the mint binds the job itself, so there is no caller-side bind. */
  const mintAndBind = mint;
  const unparkTokens = async (r: SeedRefs) => (await admin.query(`SELECT id FROM runner_provisioning_tokens WHERE account_id = $1 AND purpose = 'unpark'`, [r.accountId])).rows;

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end()]);
  });

  describe('the restate changes only what it says', () => {
    it("1141 keeps every line of 1139's unpark mint but the job parameter and the per-job check", () => {
      const before = functionBody('1139_unpark_token_checks.sql', 'runner_provisioning_token_mint_unpark');
      const after = functionBody('1141_unpark_token_per_job.sql', 'runner_provisioning_token_mint_unpark');
      const d = diffOf(before, after);
      const removed = d.removed.join('\n');
      // the CREATE line, the argument check, and the account-wide cap (comment, lock, count, raise)
      expect(removed).toContain('CREATE OR REPLACE FUNCTION runner_provisioning_token_mint_unpark(p_token_sha256 text)');
      expect(removed).toContain('IF p_token_sha256 IS NULL OR p_token_sha256 !~');
      expect(removed).toContain("t.account_id = acct AND t.purpose = 'unpark'");
      expect(removed).toContain('too many outstanding tokens');
      const added = d.added.join('\n');
      expect(added).toContain('CREATE FUNCTION runner_provisioning_token_mint_unpark(p_job uuid, p_token_sha256 text)');
      expect(added).toContain('v_tok  uuid;');
      expect(added).toContain('IF p_job IS NULL OR p_token_sha256 IS NULL');
      expect(added).toContain('-- FU-373');
      // the job must be an open unpark job of the caller's account ...
      expect(added).toContain("WHERE j.id = p_job AND j.account_id = acct AND j.direction = 'unpark' AND j.finished_at IS NULL;");
      expect(added).toContain("USING ERRCODE = 'no_data_found'");
      // ... and the job's own token must not be live
      expect(added).toContain("t.id = v_tok AND t.account_id = acct AND t.purpose = 'unpark' AND t.used_at IS NULL AND t.revoked_at IS NULL AND t.expires_at > now()");
      expect(added).toContain("USING ERRCODE = 'configuration_limit_exceeded'");
      expect(added).toContain("pg_advisory_xact_lock(hashtextextended('runner_provisioning_token_mint_unpark:' || p_job::text, 0))");
      // nothing else is touched: the caller check, the insert and the audit row are 1139's lines
      const kept = after.join('\n');
      for (const line of before.filter((l) => /^ {2}(INSERT INTO|VALUES|RETURNING|RETURN QUERY)|session_user|account_is_active|jsonb_build_object/.test(l))) expect(kept).toContain(line);
      // the checks sit after the argument check and before the insert
      expect(kept.indexOf('invalid argument')).toBeLessThan(kept.indexOf('-- FU-373'));
      expect(kept.indexOf('the job already holds a live token')).toBeLessThan(kept.indexOf('INSERT INTO public.runner_provisioning_tokens'));
    });
    it('drops the one-argument function and keeps the owner, the pinned search_path and the grants of the new one', async () => {
      expect((await adminPool.query(`SELECT to_regprocedure('public.runner_provisioning_token_mint_unpark(text)') AS old`)).rows[0].old).toBeNull();
      const r = (await adminPool.query(
        `SELECT p.prosecdef, p.proowner::regrole::text AS owner, p.proconfig, has_function_privilege('app_user', p.oid, 'EXECUTE') AS app, has_function_privilege('public', p.oid, 'EXECUTE') AS pub, has_function_privilege('platform_ops', p.oid, 'EXECUTE') AS ops
           FROM pg_proc p WHERE p.oid = 'public.runner_provisioning_token_mint_unpark(uuid,text)'::regprocedure`)).rows[0];
      expect(r).toEqual({ prosecdef: true, owner: 'runner_provisioning_definer', proconfig: ['search_path=pg_catalog, public, pg_temp'], app: true, pub: false, ops: false });
    });
  });

  describe('1142 (FU-378): the mint binds its own token', () => {
    it("1142 keeps every line of 1141's unpark mint but the CREATE line and the binding", () => {
      const before = functionBody('1141_unpark_token_per_job.sql', 'runner_provisioning_token_mint_unpark');
      const after = functionBody('1142_unpark_token_binds_itself.sql', 'runner_provisioning_token_mint_unpark');
      const d = diffOf(before, after);
      expect(d.removed).toEqual(['CREATE FUNCTION runner_provisioning_token_mint_unpark(p_job uuid, p_token_sha256 text)']);
      expect(d.added.filter((l) => !l.trim().startsWith('--'))).toEqual([
        'CREATE OR REPLACE FUNCTION runner_provisioning_token_mint_unpark(p_job uuid, p_token_sha256 text)',
        '  v_n    integer;',
        "  UPDATE public.machine_park_jobs j SET unpark_token_id = v_id WHERE j.id = p_job AND j.account_id = acct AND j.direction = 'unpark' AND j.finished_at IS NULL;",
        '  GET DIAGNOSTICS v_n = ROW_COUNT;',
        '  IF v_n <> 1 THEN',
        "    RAISE EXCEPTION 'runner_provisioning_token_mint_unpark: not an open unpark job of this account' USING ERRCODE = 'no_data_found';",
        '  END IF;',
      ]);
      // the binding is written after the insert and before the audit row, so it is in the lock's scope
      const kept = after.join('\n');
      expect(kept.indexOf('pg_advisory_xact_lock')).toBeLessThan(kept.indexOf('SET unpark_token_id = v_id'));
      expect(kept.indexOf('INSERT INTO public.runner_provisioning_tokens')).toBeLessThan(kept.indexOf('SET unpark_token_id = v_id'));
    });
    it('gives the definer role the one column UPDATE it needs on the job, and nothing else is widened', async () => {
      const cols = await admin.query(
        `SELECT column_name FROM information_schema.column_privileges WHERE table_name = 'machine_park_jobs' AND grantee = 'runner_provisioning_definer' AND privilege_type = 'UPDATE'`);
      expect(cols.rows.map((r) => r.column_name).sort()).toEqual(['new_provider_server_id', 'new_server_ipv4', 'unpark_token_id']);
      const tbl = await admin.query(`SELECT privilege_type FROM information_schema.table_privileges WHERE table_name = 'machine_park_jobs' AND grantee = 'runner_provisioning_definer'`);
      expect(tbl.rows).toEqual([]);
    });
    it('a mint alone, with no bind by the caller, leaves the job bound to the new token and refuses a second', async () => {
      const r = await seedAccount(admin, randomUUID());
      const job = await unparkJob(r);
      const first = await mint(r, job);
      expect((await admin.query('SELECT unpark_token_id FROM machine_park_jobs WHERE id = $1', [job])).rows[0].unpark_token_id).toBe(first);
      await expect(mint(r, job)).rejects.toMatchObject({ code: LIMIT, message: expect.stringContaining('already holds a live token') });
      expect(await unparkTokens(r)).toEqual([{ id: first }]);
    });
    it('app_user cannot clear or change the binding, so a cleared binding and a second mint is not possible', async () => {
      const r = await seedAccount(admin, randomUUID());
      const job = await unparkJob(r);
      const first = await mint(r, job);
      for (const value of [null, randomUUID(), first]) {
        await expect(asOf(r)((c) => c.query('UPDATE machine_park_jobs SET unpark_token_id = $3 WHERE account_id = $1 AND id = $2', [r.accountId, job, value])))
          .rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      }
      expect((await admin.query('SELECT unpark_token_id FROM machine_park_jobs WHERE id = $1', [job])).rows[0].unpark_token_id).toBe(first);
      await expect(mint(r, job)).rejects.toMatchObject({ code: LIMIT });
      expect(await unparkTokens(r)).toEqual([{ id: first }]);
    });
    it('rebinds the job when its earlier token is dead, and touches no other job', async () => {
      const r = await seedAccount(admin, randomUUID());
      const a = await unparkJob(r);
      const b = await unparkJob(r);
      const tokB = await mint(r, b);
      const tokA1 = await mint(r, a);
      await admin.query('UPDATE runner_provisioning_tokens SET revoked_at = now(), revoked_by = $2 WHERE id = $1', [tokA1, r.userId]);
      const tokA2 = await mint(r, a);
      const rows = (await admin.query('SELECT id, unpark_token_id FROM machine_park_jobs WHERE id = ANY($1::uuid[])', [[a, b]])).rows;
      expect(Object.fromEntries(rows.map((x) => [x.id, x.unpark_token_id]))).toEqual({ [a]: tokA2, [b]: tokB });
    });
    it('a job closed between the open check and the bind makes the mint refuse, and leaves no token and no binding', async () => {
      const r = await seedAccount(admin, randomUUID());
      const job = await unparkJob(r);
      // A trigger on the token insert closes the job: that is the gap between the function's check and its bind, which a concurrent session could hit.
      await admin.query(`CREATE FUNCTION fx1406b_close_job() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $f$ BEGIN UPDATE machine_park_jobs SET outcome = 'cancelled', finished_at = now() WHERE account_id = NEW.account_id AND direction = 'unpark' AND finished_at IS NULL; RETURN NEW; END $f$`);
      await admin.query(`CREATE TRIGGER fx1406b_close_job AFTER INSERT ON runner_provisioning_tokens FOR EACH ROW WHEN (NEW.purpose = 'unpark' AND NEW.account_id = '${r.accountId}') EXECUTE FUNCTION fx1406b_close_job()`);
      try {
        await expect(mint(r, job)).rejects.toMatchObject({ code: NO_JOB, message: expect.stringContaining('not an open unpark job') });
      } finally {
        await admin.query('DROP TRIGGER fx1406b_close_job ON runner_provisioning_tokens');
        await admin.query('DROP FUNCTION fx1406b_close_job()');
      }
      expect(await unparkTokens(r)).toEqual([]);
      const row = (await admin.query('SELECT unpark_token_id, outcome FROM machine_park_jobs WHERE id = $1', [job])).rows[0];
      expect(row.unpark_token_id).toBeNull();
      expect(row.outcome).toBeNull();
    });
    it('writes no binding for a job of another account (the mint refuses it first)', async () => {
      const a = await seedAccount(admin, randomUUID());
      const b = await seedAccount(admin, randomUUID());
      const jobB = await unparkJob(b);
      await expect(mint(a, jobB)).rejects.toMatchObject({ code: NO_JOB });
      expect((await admin.query('SELECT unpark_token_id FROM machine_park_jobs WHERE id = $1', [jobB])).rows[0].unpark_token_id).toBeNull();
    });
  });

  describe('one live token per open job', () => {
    it('mints a token for an open job, and refuses a second while the first is bound and live', async () => {
      const r = await seedAccount(admin, randomUUID());
      const job = await unparkJob(r);
      const first = await mintAndBind(r, job);
      await expect(mint(r, job)).rejects.toMatchObject({ code: LIMIT, message: expect.stringContaining('already holds a live token') });
      expect(await unparkTokens(r)).toEqual([{ id: first }]);
    });
    it("is not blocked by another job's token, or by stale tokens of the account", async () => {
      const r = await seedAccount(admin, randomUUID());
      const a = await unparkJob(r);
      const b = await unparkJob(r);
      await mintAndBind(r, a);
      // a token nothing is bound to, as a leftover of an earlier attempt
      await admin.query(`INSERT INTO runner_provisioning_tokens (account_id, created_by, token_sha256, credential_mode, expires_at, purpose) VALUES ($1, $2, $3, 'subscription', now() + interval '600 seconds', 'unpark')`, [r.accountId, r.userId, sha256Hex()]);
      const tokenB = await mintAndBind(r, b);
      expect(tokenB).toBeTruthy();
      // each job is now held by its own: a further mint for either is refused, and neither job's token is the other's
      await expect(mint(r, a)).rejects.toMatchObject({ code: LIMIT });
      await expect(mint(r, b)).rejects.toMatchObject({ code: LIMIT });
      const bound = (await admin.query(`SELECT id, unpark_token_id FROM machine_park_jobs WHERE id = ANY($1::uuid[]) ORDER BY id`, [[a, b]])).rows;
      expect(new Set(bound.map((x) => x.unpark_token_id)).size).toBe(2);
    });
    it('lets a job take a new token once its own is used, revoked or expired', async () => {
      const r = await seedAccount(admin, randomUUID());
      const job = await unparkJob(r);
      let tok = await mintAndBind(r, job);
      const kill: Array<() => Promise<void>> = [
        async () => { await admin.query('UPDATE runner_provisioning_tokens SET used_at = now() WHERE id = $1', [tok]); },
        async () => { await admin.query('UPDATE runner_provisioning_tokens SET revoked_at = now(), revoked_by = $2 WHERE id = $1', [tok, r.userId]); },
        // an expiry is fixed at the mint, so an expired token is planted already expired and bound
        async () => {
          tok = (await admin.query(`INSERT INTO runner_provisioning_tokens (account_id, created_by, token_sha256, credential_mode, created_at, expires_at, purpose) VALUES ($1, $2, $3, 'subscription', now() - interval '2 hours', now() - interval '1 hour', 'unpark') RETURNING id`, [r.accountId, r.userId, sha256Hex()])).rows[0].id as string;
          await admin.query('UPDATE machine_park_jobs SET unpark_token_id = $2 WHERE id = $1', [job, tok]);
        },
      ];
      for (const end of kill) {
        await end();
        const next = await mintAndBind(r, job);
        expect(next).not.toBe(tok);
        tok = next;
      }
    });
    it('is serialised per job: three mints at once for one job make one token', async () => {
      const r = await seedAccount(admin, randomUUID());
      const job = await unparkJob(r);
      const results = await Promise.allSettled([mintAndBind(r, job), mintAndBind(r, job), mintAndBind(r, job)]);
      expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((x) => x.status === 'rejected')).toHaveLength(2);
      expect(await unparkTokens(r)).toHaveLength(1);
    });
  });

  describe('the job must be an open unpark job of the caller', () => {
    it("refuses another account's job, and mints nothing", async () => {
      const a = await seedAccount(admin, randomUUID());
      const b = await seedAccount(admin, randomUUID());
      const jobB = await unparkJob(b);
      await expect(mint(a, jobB)).rejects.toMatchObject({ code: NO_JOB });
      expect(await unparkTokens(a)).toEqual([]);
      expect(await unparkTokens(b)).toEqual([]);
    });
    it('refuses a finished job, a cancelled one and a park job', async () => {
      const r = await seedAccount(admin, randomUUID());
      const done = await unparkJob(r);
      await admin.query(`UPDATE machine_park_jobs SET outcome = 'cancelled', finished_at = now() WHERE id = $1`, [done]);
      await expect(mint(r, done)).rejects.toMatchObject({ code: NO_JOB });
      const serverId = await server(r);
      const park = (await admin.query(`INSERT INTO machine_park_jobs (account_id, server_id, direction, step, prior_status, created_by) VALUES ($1, $2, 'park', 'pausing', 'ready', $3) RETURNING id`, [r.accountId, serverId, r.userId])).rows[0].id as string;
      await expect(mint(r, park)).rejects.toMatchObject({ code: NO_JOB });
      expect(await unparkTokens(r)).toEqual([]);
    });
    it('refuses no job and an unknown job', async () => {
      const r = await seedAccount(admin, randomUUID());
      await expect(mint(r, null)).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
      await expect(mint(r, randomUUID())).rejects.toMatchObject({ code: NO_JOB });
    });
    it('keeps the caller check: a plain member of the account is refused', async () => {
      const r = await seedAccount(admin, randomUUID());
      const job = await unparkJob(r);
      const memberId = randomUUID();
      await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [memberId, `${memberId}@example.test`]);
      await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')`, [r.accountId, memberId]);
      await expect(withTenant(appPool, r.accountId, memberId, (c) => c.query('SELECT * FROM runner_provisioning_token_mint_unpark($1::uuid, $2)', [job, sha256Hex()]))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      expect(await unparkTokens(r)).toEqual([]);
    });
  });
});
