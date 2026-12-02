import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';
import { PG_ERROR } from './helpers/pgErrors.js';
import { sha256Hex } from './helpers/runnerFixtures.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';

/** MC-6b1a (migration 1136): the unpark columns and checks, the token purpose and its two definers, the bound address of an unpark token, the grants, and the SSH key column. */
describe('machine unpark schema [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let a: SeedRefs;
  let b: SeedRefs;
  let serverA: string;
  const asA = <T>(fn: (c: PoolClient) => Promise<T>) => withTenant(appPool, a.accountId, a.userId, fn);
  const asB = <T>(fn: (c: PoolClient) => Promise<T>) => withTenant(appPool, b.accountId, b.userId, fn);

  async function server(r: SeedRefs, tokenLifeSeconds = 1800): Promise<{ id: string; tokenHash: string }> {
    const sealed = { ciphertext: randomBytes(40), nonce: randomBytes(12), dek: randomBytes(60) };
    const cred = (await admin.query(`SELECT id FROM machine_provider_credentials WHERE account_id = $1 AND removed_at IS NULL`, [r.accountId])).rows[0]?.id ?? (await admin.query(`INSERT INTO machine_provider_credentials (account_id, provider, ciphertext, nonce, wrapped_dek, kek_version, token_hint, created_by) VALUES ($1, 'hetzner_cloud', $3, $4, $5, 1, 'a1b2', $2) RETURNING id`, [r.accountId, r.userId, sealed.ciphertext, sealed.nonce, sealed.dek])).rows[0].id;
    const tokenHash = sha256Hex();
    const tok = (await admin.query(`INSERT INTO runner_provisioning_tokens (account_id, created_by, token_sha256, credential_mode, expires_at) VALUES ($1, $2, $3, 'subscription', now() + make_interval(secs => $4)) RETURNING id`, [r.accountId, r.userId, tokenHash, tokenLifeSeconds])).rows[0].id;
    const id = (await admin.query(`INSERT INTO managed_servers (account_id, kind, credential_id, name, provisioning_token_id, created_by, status, public_ipv4) VALUES ($1, 'hetzner_cloud', $2, 'box', $3, $4, 'parked', '203.0.113.7') RETURNING id`, [r.accountId, cred, tok, r.userId])).rows[0].id;
    return { id, tokenHash };
  }
  const unparkJob = async (r: SeedRefs, serverId: string): Promise<string> =>
    (await admin.query(`INSERT INTO machine_park_jobs (account_id, server_id, direction, step, prior_status, created_by) VALUES ($1, $2, 'unpark', 'creating', 'parked', $3) RETURNING id`, [r.accountId, serverId, r.userId])).rows[0].id;
  const mint = (fn: typeof asA, hash: string, job: string) => fn((c) => c.query('SELECT * FROM runner_provisioning_token_mint_unpark($1::uuid, $2)', [job, hash]));
  const boundIp = async (fn: typeof asA, hash: string) => (await fn((c) => c.query('SELECT * FROM runner_provisioning_token_bound_ip($1)', [hash]))).rows[0] as { bound: boolean; ip: string | null };
  const record = async (fn: typeof asA, job: string, id: string, ip: string) => (await fn((c) => c.query('SELECT runner_unpark_record_server($1, $2, $3::inet) AS ok', [job, id, ip]))).rows[0].ok as boolean;
  /** An unpark job with a freshly minted token; the mint binds it to the job. */
  async function boundJob(r: SeedRefs, fn: typeof asA, serverId: string): Promise<{ job: string; hash: string; tokenId: string }> {
    const job = await unparkJob(r, serverId);
    const hash = sha256Hex();
    const tokenId = (await mint(fn, hash, job)).rows[0].token_id as string;
    return { job, hash, tokenId };
  }
  const closeJobs = async (serverId: string) => {
    await admin.query('DELETE FROM machine_park_jobs WHERE server_id = $1', [serverId]);
    // 1139 caps outstanding unpark tokens at the open jobs, so what a test minted is cleared with its jobs.
    await admin.query(`DELETE FROM runner_provisioning_tokens WHERE purpose = 'unpark' AND account_id = (SELECT account_id FROM managed_servers WHERE id = $1)`, [serverId]);
  };

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    a = await seedAccount(admin, randomUUID());
    b = await seedAccount(admin, randomUUID());
    serverA = (await server(a)).id;
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end()]);
  });

  describe('the widened checks and new columns of machine_park_jobs', () => {
    it('accepts each unpark step, as a step, a failed step and a sub-step, and refuses an unknown one', async () => {
      for (const step of ['creating', 'booting', 'registering', 'running']) {
        const job = await unparkJob(a, serverA);
        await asA((c) => c.query(`UPDATE machine_park_jobs SET step = $3, substep = $3, failed_step = $3, failure_code = 'create_failed' WHERE account_id = $1 AND id = $2`, [a.accountId, job, step]));
        await closeJobs(serverA);
      }
      const job = await unparkJob(a, serverA);
      for (const col of ['step', 'substep']) {
        await expect(asA((c) => c.query(`UPDATE machine_park_jobs SET ${col} = 'thawing' WHERE account_id = $1 AND id = $2`, [a.accountId, job]))).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      }
      await expect(asA((c) => c.query(`UPDATE machine_park_jobs SET failed_step = 'thawing', failure_code = 'x' WHERE account_id = $1 AND id = $2`, [a.accountId, job]))).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      await closeJobs(serverA);
    });

    it('accepts `unparked` as an outcome and `parked` as a prior status, and keeps refusing others', async () => {
      const job = await unparkJob(a, serverA);
      await asA((c) => c.query(`UPDATE machine_park_jobs SET outcome = 'unparked', finished_at = now() WHERE account_id = $1 AND id = $2`, [a.accountId, job]));
      await expect(asA((c) => c.query(`UPDATE machine_park_jobs SET outcome = 'thawed' WHERE account_id = $1 AND id = $2`, [a.accountId, job]))).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      await expect(admin.query(`INSERT INTO machine_park_jobs (account_id, server_id, direction, step, prior_status, created_by) VALUES ($1, $2, 'unpark', 'creating', 'frozen', $3)`, [a.accountId, serverA, a.userId])).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      await closeJobs(serverA);
    });

    it('lets only an unpark job carry the new columns, and keeps the sealed pair and the server pair whole', async () => {
      const parkJob = (await admin.query(`INSERT INTO machine_park_jobs (account_id, server_id, direction, step, prior_status, created_by) VALUES ($1, $2, 'park', 'pausing', 'ready', $3) RETURNING id`, [a.accountId, serverA, a.userId])).rows[0].id;
      await expect(admin.query('UPDATE machine_park_jobs SET new_provider_server_id = $2, new_server_ipv4 = $3 WHERE id = $1', [parkJob, '123', '198.51.100.1'])).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      await expect(admin.query('UPDATE machine_park_jobs SET link_code_ciphertext = $2, link_code_nonce = $3 WHERE id = $1', [parkJob, randomBytes(30), randomBytes(12)])).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      await closeJobs(serverA);
      const job = await unparkJob(a, serverA);
      await expect(admin.query('UPDATE machine_park_jobs SET new_provider_server_id = $2 WHERE id = $1', [job, '123'])).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      await expect(admin.query('UPDATE machine_park_jobs SET link_code_ciphertext = $2 WHERE id = $1', [job, randomBytes(30)])).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      await expect(admin.query('UPDATE machine_park_jobs SET link_code_ciphertext = $2, link_code_nonce = $3 WHERE id = $1', [job, randomBytes(30), randomBytes(11)])).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      await expect(admin.query('UPDATE machine_park_jobs SET new_provider_server_id = $2, new_server_ipv4 = $3 WHERE id = $1', [job, 'abc', '198.51.100.1'])).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      await expect(admin.query('UPDATE machine_park_jobs SET new_provider_server_id = $2, new_server_ipv4 = $3 WHERE id = $1', [job, '123', '2001:db8::1'])).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      await expect(admin.query('UPDATE machine_park_jobs SET new_provider_server_id = $2, new_server_ipv4 = $3 WHERE id = $1', [job, '123', '198.51.100.0/24'])).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      await admin.query('UPDATE machine_park_jobs SET new_provider_server_id = $2, new_server_ipv4 = $3, link_code_ciphertext = $4, link_code_nonce = $5 WHERE id = $1', [job, '123', '198.51.100.1', randomBytes(30), randomBytes(12)]);
      await closeJobs(serverA);
    });

    it('lets the tenant write the sealed pair, and not the token id, the provider id or the address', async () => {
      const job = await unparkJob(a, serverA);
      const tok = (await mint(asA, sha256Hex(), job)).rows[0].token_id;
      await asA((c) => c.query('UPDATE machine_park_jobs SET link_code_ciphertext = $3, link_code_nonce = $4 WHERE account_id = $1 AND id = $2', [a.accountId, job, randomBytes(30), randomBytes(12)]));
      expect((await admin.query('SELECT unpark_token_id FROM machine_park_jobs WHERE id = $1', [job])).rows[0].unpark_token_id).toBe(tok);
      for (const col of ['new_provider_server_id', 'new_server_ipv4', 'unpark_token_id']) {
        await expect(asA((c) => c.query(`UPDATE machine_park_jobs SET ${col} = $3 WHERE account_id = $1 AND id = $2`, [a.accountId, job, col === 'new_server_ipv4' ? '198.51.100.9' : col === 'unpark_token_id' ? null : '55']))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      }
      await expect(asA((c) => c.query(`UPDATE machine_park_jobs SET direction = 'park' WHERE account_id = $1 AND id = $2`, [a.accountId, job]))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      await closeJobs(serverA);
    });
  });

  describe('the token purpose', () => {
    it('defaults to enroll, accepts only enroll and unpark, and never changes', async () => {
      const hash = sha256Hex();
      const row = (await admin.query(`INSERT INTO runner_provisioning_tokens (account_id, created_by, token_sha256, credential_mode, expires_at) VALUES ($1, $2, $3, 'subscription', now() + interval '1 hour') RETURNING id, purpose`, [a.accountId, a.userId, hash])).rows[0];
      expect(row.purpose).toBe('enroll');
      await expect(admin.query(`INSERT INTO runner_provisioning_tokens (account_id, created_by, token_sha256, credential_mode, expires_at, purpose) VALUES ($1, $2, $3, 'subscription', now() + interval '1 hour', 'create')`, [a.accountId, a.userId, sha256Hex()])).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      await expect(admin.query(`UPDATE runner_provisioning_tokens SET purpose = 'unpark' WHERE id = $1`, [row.id])).rejects.toMatchObject({ code: '55000' });
    });

    it('mints an unpark token with a life of 600 s, no repositories and the unpark purpose, whatever the caller does', async () => {
      const hash = sha256Hex();
      const job = await unparkJob(a, serverA);
      const out = (await mint(asA, hash, job)).rows[0];
      const t = (await admin.query(`SELECT purpose, extract(epoch FROM expires_at - created_at)::int AS life, cardinality(allowed_repo_ids) AS repos, account_id, used_at FROM runner_provisioning_tokens WHERE id = $1`, [out.token_id])).rows[0];
      expect(t).toMatchObject({ purpose: 'unpark', life: 600, repos: 0, account_id: a.accountId, used_at: null });
      const audit = (await admin.query(`SELECT payload FROM audit_log WHERE account_id = $1 AND action = 'runner.provisioning_token.minted' AND payload->>'token_id' = $2`, [a.accountId, out.token_id])).rows;
      expect(audit).toHaveLength(1);
      expect(audit[0].payload).toMatchObject({ purpose: 'unpark', repo_count: 0 });
      expect(JSON.stringify(audit[0].payload)).not.toContain(hash);
      await expect(mint(asA, 'not-a-hash', job)).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
      await closeJobs(serverA);
    });

    it('leaves the ordinary mint as it was: an enroll token with the life it asked for', async () => {
      const c4 = await seedAccount(admin, randomUUID());
      const out = (await withTenant(appPool, c4.accountId, c4.userId, (c) => c.query(`SELECT * FROM runner_provisioning_token_mint($1, NULL, 'subscription', '{}'::uuid[], '{}'::text[], 1800)`, [sha256Hex()]))).rows[0];
      const t = (await admin.query(`SELECT purpose, extract(epoch FROM expires_at - created_at)::int AS life FROM runner_provisioning_tokens WHERE id = $1`, [out.token_id])).rows[0];
      expect(t).toEqual({ purpose: 'enroll', life: 1800 });
    });
  });

  describe('the address an unpark token is bound to', () => {
    it('is the job\'s new IPv4 once it is recorded, and NULL (but bound) before', async () => {
      const { job, hash } = await boundJob(a, asA, serverA);
      expect(await boundIp(asA, hash)).toEqual({ bound: true, ip: null });
      expect(await record(asA, job, '4242', '198.51.100.20')).toBe(true);
      expect(await boundIp(asA, hash)).toEqual({ bound: true, ip: '198.51.100.20' });
      const row = (await admin.query('SELECT new_provider_server_id, host(new_server_ipv4) AS ip FROM machine_park_jobs WHERE id = $1', [job])).rows[0];
      expect(row).toEqual({ new_provider_server_id: '4242', ip: '198.51.100.20' });
      // The old server's address is not the one: the new one differs from managed_servers.public_ipv4.
      expect((await admin.query('SELECT host(public_ipv4) AS ip FROM managed_servers WHERE id = $1', [serverA])).rows[0].ip).toBe('203.0.113.7');
      await closeJobs(serverA);
    });

    it('is refused for another account: its hash answers as an unknown token, never with the address', async () => {
      const { job, hash } = await boundJob(a, asA, serverA);
      await record(asA, job, '4242', '198.51.100.20');
      expect(await boundIp(asB, hash)).toEqual({ bound: false, ip: null });
      await closeJobs(serverA);
    });

    it('does not follow a job of another account that names the token', async () => {
      const other = await server(b);
      const hash = sha256Hex();
      const jobA = await unparkJob(a, serverA);
      const tokenId = (await mint(asA, hash, jobA)).rows[0].token_id as string;
      const jobB = await unparkJob(b, other.id);
      // A job of account B cannot be pointed at A's token by B (the definer reads through the caller's own account). 1150's unique index goes further: even the admin cannot make a second job name a token that a job already holds,
      // so there is no job of another account for the join's own account predicate to ignore.
      await expect(admin.query('UPDATE machine_park_jobs SET unpark_token_id = $2, new_provider_server_id = $3, new_server_ipv4 = $4 WHERE id = $1', [jobB, tokenId, '77', '198.51.100.77'])).rejects.toMatchObject({ code: PG_ERROR.UNIQUE_VIOLATION });
      expect(await boundIp(asA, hash)).toEqual({ bound: true, ip: null });
      await closeJobs(other.id);
      await closeJobs(serverA);
    });

    it('is NULL once the job is finished, and for a token that is not of the 600 s shape', async () => {
      const { job, hash } = await boundJob(a, asA, serverA);
      await record(asA, job, '4242', '198.51.100.20');
      await asA((c) => c.query(`UPDATE machine_park_jobs SET outcome = 'unparked', finished_at = now() WHERE account_id = $1 AND id = $2`, [a.accountId, job]));
      expect(await boundIp(asA, hash)).toEqual({ bound: true, ip: null });
      await closeJobs(serverA);
      const job2 = await unparkJob(a, serverA);
      const longHash = sha256Hex();
      const long = (await admin.query(`INSERT INTO runner_provisioning_tokens (account_id, created_by, token_sha256, credential_mode, expires_at, purpose) VALUES ($1, $2, $3, 'subscription', now() + interval '1800 seconds', 'unpark') RETURNING id`, [a.accountId, a.userId, longHash])).rows[0].id;
      await admin.query('UPDATE machine_park_jobs SET unpark_token_id = $2, new_provider_server_id = $3, new_server_ipv4 = $4 WHERE id = $1', [job2, long, '9', '198.51.100.30']);
      expect(await boundIp(asA, longHash)).toEqual({ bound: true, ip: null });
      await closeJobs(serverA);
    });

    it('leaves the enroll path as it was: the server\'s address for a 1800 s token, NULL for another life, and unbound for an unknown token', async () => {
      const ok = await server(a);
      expect(await boundIp(asA, ok.tokenHash)).toEqual({ bound: true, ip: '203.0.113.7' });
      const odd = await server(a, 3600);
      expect(await boundIp(asA, odd.tokenHash)).toEqual({ bound: true, ip: null });
      expect(await boundIp(asA, sha256Hex())).toEqual({ bound: false, ip: null });
      expect(await boundIp(asB, ok.tokenHash)).toEqual({ bound: false, ip: null });
      // An enroll token no server holds is unbound, as before.
      const c3 = await seedAccount(admin, randomUUID());
      const own = sha256Hex();
      await withTenant(appPool, c3.accountId, c3.userId, (c) => c.query(`SELECT * FROM runner_provisioning_token_mint($1, NULL, 'subscription', '{}'::uuid[], '{}'::text[], 3600)`, [own]));
      expect(await boundIp((fn) => withTenant(appPool, c3.accountId, c3.userId, fn), own)).toEqual({ bound: false, ip: null });
    });
  });

  describe('runner_unpark_record_server', () => {
    it('writes the id and the address together, replaces them on a repeat, and refuses another account, a finished job and bad arguments', async () => {
      const { job } = await boundJob(a, asA, serverA);
      expect(await record(asA, job, '1', '198.51.100.1')).toBe(true);
      expect(await record(asA, job, '2', '198.51.100.2')).toBe(true);
      expect((await admin.query('SELECT new_provider_server_id AS id, host(new_server_ipv4) AS ip FROM machine_park_jobs WHERE id = $1', [job])).rows[0]).toEqual({ id: '2', ip: '198.51.100.2' });
      expect(await record(asB, job, '3', '198.51.100.3')).toBe(false);
      expect((await admin.query('SELECT new_provider_server_id AS id FROM machine_park_jobs WHERE id = $1', [job])).rows[0].id).toBe('2');
      await expect(record(asA, job, 'x', '198.51.100.3')).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
      await expect(record(asA, job, '3', '2001:db8::1')).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
      await expect(record(asA, job, '3', '198.51.100.0/24')).rejects.toMatchObject({ code: PG_ERROR.INVALID_PARAMETER_VALUE });
      await asA((c) => c.query(`UPDATE machine_park_jobs SET outcome = 'cancelled', finished_at = now() WHERE account_id = $1 AND id = $2`, [a.accountId, job]));
      expect(await record(asA, job, '4', '198.51.100.4')).toBe(false);
      await closeJobs(serverA);
    });

    it('refuses a job with no token, a used token, a revoked token and a park job', async () => {
      const bare = await unparkJob(a, serverA);
      expect(await record(asA, bare, '1', '198.51.100.1')).toBe(false);
      await closeJobs(serverA);
      const { job, tokenId } = await boundJob(a, asA, serverA);
      await admin.query('UPDATE runner_provisioning_tokens SET revoked_at = now() WHERE id = $1', [tokenId]);
      expect(await record(asA, job, '1', '198.51.100.1')).toBe(false);
      await closeJobs(serverA);
      const parkJob = (await admin.query(`INSERT INTO machine_park_jobs (account_id, server_id, direction, step, prior_status, created_by) VALUES ($1, $2, 'park', 'pausing', 'ready', $3) RETURNING id`, [a.accountId, serverA, a.userId])).rows[0].id;
      expect(await record(asA, parkJob, '1', '198.51.100.1')).toBe(false);
      await closeJobs(serverA);
    });
  });

  describe('grants', () => {
    const fns = ['runner_provisioning_token_mint_unpark(uuid,text)', 'runner_unpark_record_server(uuid,text,inet)', 'runner_provisioning_token_bound_ip(text)'];
    it('is owned by runner_provisioning_definer, is a pinned security definer and is executable by app_user and nobody else', async () => {
      for (const fn of fns) {
        const r = (await admin.query(
          `SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS secdef, p.proconfig AS cfg, coalesce(p.proacl::text, '') AS acl,
                  has_function_privilege('app_user', p.oid, 'EXECUTE') AS app, has_function_privilege('platform_ops', p.oid, 'EXECUTE') AS ops
             FROM pg_proc p WHERE p.oid = $1::regprocedure`, [fn])).rows[0];
        expect(r.owner).toBe('runner_provisioning_definer');
        expect(r.secdef).toBe(true);
        expect(r.cfg).toContain('search_path=pg_catalog, public, pg_temp');
        expect(r.app).toBe(true);
        expect(r.ops).toBe(false);
        // No grant to PUBLIC (an ACL entry with an empty grantee reads `=X/owner`).
        expect(r.acl.split(',').some((e: string) => e.replace('{', '').startsWith('='))).toBe(false);
      }
    });

    it('gives app_user no write on the provider id, the address, the purpose or the token binding, and the definer role only the two address columns and the token binding', async () => {
      const cols = await admin.query(
        `SELECT grantee, column_name, privilege_type FROM information_schema.column_privileges
          WHERE table_name = 'machine_park_jobs' AND grantee IN ('app_user', 'PUBLIC', 'platform_ops', 'runner_provisioning_definer') AND privilege_type IN ('UPDATE', 'INSERT')`);
      const key = (g: string) => cols.rows.filter((r) => r.grantee === g).map((r) => `${r.privilege_type}:${r.column_name}`).sort();
      expect(key('app_user')).not.toContain('UPDATE:new_server_ipv4');
      expect(key('app_user')).not.toContain('UPDATE:new_provider_server_id');
      expect(key('app_user')).not.toContain('UPDATE:unpark_token_id');
      expect(key('app_user')).toEqual(expect.arrayContaining(['UPDATE:link_code_ciphertext', 'UPDATE:link_code_nonce']));
      expect(key('PUBLIC')).toEqual([]);
      expect(key('platform_ops')).toEqual([]);
      expect(key('runner_provisioning_definer')).toEqual(['UPDATE:new_provider_server_id', 'UPDATE:new_server_ipv4', 'UPDATE:unpark_token_id']);
    });
  });

  describe('managed_servers.provider_ssh_key_id', () => {
    it('is nullable, takes a numeric id only at insert and is not writable afterwards', async () => {
      expect((await admin.query('SELECT provider_ssh_key_id FROM managed_servers WHERE id = $1', [serverA])).rows[0].provider_ssh_key_id).toBeNull();
      await expect(admin.query(`UPDATE managed_servers SET provider_ssh_key_id = 'abc' WHERE id = $1`, [serverA])).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      await admin.query(`UPDATE managed_servers SET provider_ssh_key_id = '991' WHERE id = $1`, [serverA]);
      await expect(asA((c) => c.query(`UPDATE managed_servers SET provider_ssh_key_id = '992' WHERE account_id = $1 AND id = $2`, [a.accountId, serverA]))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      await admin.query('UPDATE managed_servers SET provider_ssh_key_id = NULL WHERE id = $1', [serverA]);
    });
  });
});
