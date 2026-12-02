import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';
import { PG_ERROR } from './helpers/pgErrors.js';
import { sha256Hex } from './helpers/runnerFixtures.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';

const DENIED = { code: PG_ERROR.INSUFFICIENT_PRIVILEGE };

/** PH-4.10ah (migration 1150): app_user's writes on the park tables, project_setups and project_drafts name their columns, and the park tables need an owner or admin outside a runner session. */
describe('column-scoped writes [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let a: SeedRefs;
  let memberA: string;
  let adminA: string;

  const addUser = async (role: string): Promise<string> => {
    const id = randomUUID();
    await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [id, `${id}@example.test`]);
    await admin.query('INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)', [a.accountId, id, role]);
    return id;
  };
  const as = <T>(user: string, fn: (c: PoolClient) => Promise<T>) => withTenant(appPool, a.accountId, user, fn);
  /** A session that carries a runner id: what a runner's own connection looks like to row security. */
  const asRunner = <T>(user: string, fn: (c: PoolClient) => Promise<T>) =>
    withTenant(appPool, a.accountId, user, async (c) => {
      await c.query(`SELECT set_config('app.runner_id', $1, true)`, [randomUUID()]);
      return fn(c);
    });
  const repoFor = async (): Promise<string> => {
    const id = randomUUID();
    await admin.query('INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product) VALUES ($1, $2, $3, $4, $5)', [id, a.accountId, a.installationId, Math.floor(Math.random() * 1e9) + 10, 'team']);
    return id;
  };
  async function server(status = 'parked'): Promise<{ id: string }> {
    const sealed = { ciphertext: randomBytes(40), nonce: randomBytes(12), dek: randomBytes(60) };
    const cred = (await admin.query(`SELECT id FROM machine_provider_credentials WHERE account_id = $1 AND removed_at IS NULL`, [a.accountId])).rows[0]?.id
      ?? (await admin.query(`INSERT INTO machine_provider_credentials (account_id, provider, ciphertext, nonce, wrapped_dek, kek_version, token_hint, created_by) VALUES ($1, 'hetzner_cloud', $3, $4, $5, 1, 'a1b2', $2) RETURNING id`, [a.accountId, a.userId, sealed.ciphertext, sealed.nonce, sealed.dek])).rows[0].id;
    const tok = (await admin.query(`INSERT INTO runner_provisioning_tokens (account_id, created_by, token_sha256, credential_mode, expires_at) VALUES ($1, $2, $3, 'subscription', now() + interval '1800 seconds') RETURNING id`, [a.accountId, a.userId, sha256Hex()])).rows[0].id;
    const id = (await admin.query(`INSERT INTO managed_servers (account_id, kind, credential_id, name, provisioning_token_id, created_by, status, public_ipv4) VALUES ($1, 'hetzner_cloud', $2, 'box', $3, $4, $5, '203.0.113.7') RETURNING id`, [a.accountId, cred, tok, a.userId, status])).rows[0].id;
    return { id };
  }
  const unparkToken = async (): Promise<{ id: string; hash: string }> => {
    const hash = sha256Hex();
    const id = (await admin.query(`INSERT INTO runner_provisioning_tokens (account_id, created_by, token_sha256, credential_mode, purpose, expires_at) VALUES ($1, $2, $3, 'subscription', 'unpark', now() + interval '600 seconds') RETURNING id`, [a.accountId, a.userId, hash])).rows[0].id;
    return { id, hash };
  };
  const START = `INSERT INTO machine_park_jobs (account_id, server_id, direction, step, prior_status, created_by) VALUES ($1, $2, 'unpark', 'creating', 'parked', $3) RETURNING id`;
  const EXPLOIT = `INSERT INTO machine_park_jobs (account_id, server_id, direction, step, prior_status, created_by, unpark_token_id, new_provider_server_id, new_server_ipv4) VALUES ($1, $2, 'unpark', 'creating', 'parked', $3, $4, '1', '203.0.113.9/32')`;

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    a = await seedAccount(admin, randomUUID());
    memberA = await addUser('member');
    adminA = await addUser('admin');
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end()]);
  });

  describe('machine_park_jobs (PH-4.4-F1)', () => {
    it('a member cannot insert a job, with or without the token and the address', async () => {
      const s = await server();
      await expect(as(memberA, (c) => c.query(START, [a.accountId, s.id, memberA]))).rejects.toMatchObject(DENIED);
      const t = await unparkToken();
      await expect(as(memberA, (c) => c.query(EXPLOIT, [a.accountId, s.id, memberA, t.id]))).rejects.toMatchObject(DENIED);
      expect((await admin.query('SELECT 1 FROM machine_park_jobs WHERE server_id = $1', [s.id])).rowCount).toBe(0);
    });
    it('the sweep exploit fails: no row binds a live unpark token to an attacker address, so the token stays unbound', async () => {
      const s = await server();
      const t = await unparkToken();
      await expect(as(memberA, (c) => c.query(EXPLOIT, [a.accountId, s.id, memberA, t.id]))).rejects.toMatchObject(DENIED);
      const bound = (await as(memberA, (c) => c.query('SELECT * FROM runner_provisioning_token_bound_ip($1)', [t.hash]))).rows[0];
      expect(bound?.ip ?? null).toBeNull();
    });
    it('an admin cannot name the token, the address, the sealed link code, an outcome or a finished time at insert (column grant)', async () => {
      const s = await server();
      const t = await unparkToken();
      const cases: Array<[string, unknown]> = [['unpark_token_id', t.id], ['new_provider_server_id', '7'], ['new_server_ipv4', '203.0.113.9/32'], ['outcome', 'parked'], ['finished_at', new Date().toISOString()], ['link_code_nonce', randomBytes(12)], ['snapshot_image_id', '5'], ['attempt', 2]];
      for (const [col, val] of cases) {
        await expect(as(adminA, (c) => c.query(`INSERT INTO machine_park_jobs (account_id, server_id, direction, step, prior_status, created_by, ${col}) VALUES ($1, $2, 'unpark', 'creating', 'parked', $3, $4)`, [a.accountId, s.id, adminA, val])), col).rejects.toMatchObject(DENIED);
      }
    });
    it('the insert trigger refuses a job that does not start at its first step', async () => {
      const s = await server();
      await expect(as(adminA, (c) => c.query(`INSERT INTO machine_park_jobs (account_id, server_id, direction, step, prior_status, created_by) VALUES ($1, $2, 'park', 'parked', 'ready', $3)`, [a.accountId, s.id, adminA])))
        .rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE, message: expect.stringContaining('starts fresh') });
    });
    it('a legitimate start and a step update by an admin or the owner still work; a runner session and a member cannot update', async () => {
      const s = await server();
      const id = (await as(adminA, (c) => c.query(START, [a.accountId, s.id, adminA]))).rows[0].id as string;
      const upd = (c: PoolClient) => c.query(`UPDATE machine_park_jobs SET step = 'booting', step_at = now() WHERE account_id = $1 AND id = $2`, [a.accountId, id]);
      expect((await as(adminA, upd)).rowCount).toBe(1);
      expect((await as(a.userId, upd)).rowCount).toBe(1);
      expect((await as(memberA, upd)).rowCount).toBe(0);
      expect((await asRunner(adminA, upd)).rowCount).toBe(0);
      const s2 = await server();
      await expect(asRunner(adminA, (c) => c.query(START, [a.accountId, s2.id, adminA]))).rejects.toMatchObject(DENIED);
      expect((await admin.query('SELECT step FROM machine_park_jobs WHERE id = $1', [id])).rows[0].step).toBe('booting');
    });
    it('a starter demoted mid-job can still close the job (finished_at set), but cannot touch another person\'s job or move the token', async () => {
      const starter = await addUser('owner');
      const s = await server();
      const id = (await as(starter, (c) => c.query(START, [a.accountId, s.id, starter]))).rows[0].id as string;
      await admin.query(`UPDATE account_members SET role = 'member' WHERE account_id = $1 AND user_id = $2`, [a.accountId, starter]);
      const close = (c: PoolClient) => c.query(`UPDATE machine_park_jobs SET outcome = 'cancelled', finished_at = now() WHERE account_id = $1 AND id = $2`, [a.accountId, id]);
      expect((await asRunner(starter, close)).rowCount).toBe(0);
      expect((await as(memberA, close)).rowCount).toBe(0);
      expect((await as(starter, close)).rowCount).toBe(1);
      expect((await admin.query('SELECT finished_at FROM machine_park_jobs WHERE id = $1', [id])).rows[0].finished_at).not.toBeNull();
      await expect(as(starter, (c) => c.query(`UPDATE machine_park_jobs SET new_server_ipv4 = '203.0.113.9/32' WHERE id = $1`, [id]))).rejects.toMatchObject(DENIED);
      await expect(as(starter, (c) => c.query(`UPDATE machine_park_jobs SET unpark_token_id = $2 WHERE id = $1`, [id, randomUUID()]))).rejects.toMatchObject(DENIED);
    });
    it('a demoted starter can record and prune snapshots only while their own park job is open; once it finishes, both are refused', async () => {
      const starter = await addUser('owner');
      const s = await server();
      const other = await server();
      const parkId = randomUUID();
      const jobId = (await as(starter, (c) => c.query(`INSERT INTO machine_park_jobs (account_id, server_id, direction, step, prior_status, created_by) VALUES ($1, $2, 'park', 'pausing', 'ready', $3) RETURNING id`, [a.accountId, s.id, starter]))).rows[0].id as string;
      const realPark = (await admin.query('SELECT park_id FROM machine_park_jobs WHERE id = $1', [jobId])).rows[0].park_id as string;
      await admin.query(`UPDATE account_members SET role = 'member' WHERE account_id = $1 AND user_id = $2`, [a.accountId, starter]);
      const ins = (srv: string, park: string) => (c: PoolClient) => c.query(`INSERT INTO machine_snapshots (account_id, server_id, park_id, provider_image_id, size_bytes) VALUES ($1, $2, $3, $4, 10)`, [a.accountId, srv, park, String(Math.floor(Math.random() * 1e9) + 1)]);
      expect((await as(starter, ins(s.id, realPark))).rowCount).toBe(1);
      await expect(as(starter, ins(s.id, parkId))).rejects.toMatchObject(DENIED);
      await expect(as(starter, ins(other.id, realPark))).rejects.toMatchObject(DENIED);
      const upd = (c: PoolClient) => c.query(`UPDATE machine_snapshots SET deleted_at = now() WHERE account_id = $1 AND server_id = $2 AND deleted_at IS NULL`, [a.accountId, s.id]);
      expect((await as(starter, upd)).rowCount).toBe(1);
      expect((await as(memberA, upd)).rowCount).toBe(0);
      await admin.query(`UPDATE machine_park_jobs SET outcome = 'parked', finished_at = now() WHERE id = $1`, [jobId]);
      await expect(as(starter, ins(s.id, realPark))).rejects.toMatchObject(DENIED);
      await admin.query(`INSERT INTO machine_snapshots (account_id, server_id, park_id, provider_image_id, size_bytes) VALUES ($1, $2, $3, '987654', 10)`, [a.accountId, s.id, randomUUID()]);
      expect((await as(starter, upd)).rowCount).toBe(0);
    });
    it('an admin cannot move the token or the address by update either', async () => {
      const s = await server();
      const id = (await as(adminA, (c) => c.query(START, [a.accountId, s.id, adminA]))).rows[0].id as string;
      await expect(as(adminA, (c) => c.query(`UPDATE machine_park_jobs SET new_server_ipv4 = '203.0.113.9/32', new_provider_server_id = '1' WHERE id = $1`, [id]))).rejects.toMatchObject(DENIED);
      await expect(as(adminA, (c) => c.query(`UPDATE machine_park_jobs SET unpark_token_id = $2 WHERE id = $1`, [id, randomUUID()]))).rejects.toMatchObject(DENIED);
    });
    it('one token names at most one job', async () => {
      const t = await unparkToken();
      const one = await server();
      const two = await server();
      const job = async (srv: string) => (await admin.query(START, [a.accountId, srv, a.userId])).rows[0].id as string;
      await admin.query('UPDATE machine_park_jobs SET unpark_token_id = $2 WHERE id = $1', [await job(one.id), t.id]);
      const second = await job(two.id);
      await expect(admin.query('UPDATE machine_park_jobs SET unpark_token_id = $2 WHERE id = $1', [second, t.id])).rejects.toMatchObject({ code: PG_ERROR.UNIQUE_VIOLATION });
    });
  });

  describe('machine_snapshots and machine_orphan_snapshots', () => {
    it('machine_snapshots: an admin inserts the five columns and marks one deleted; a member, a runner session and any other column are refused', async () => {
      const s = await server();
      const ins = (extra = '', val: unknown[] = []) => (c: PoolClient) =>
        c.query(`INSERT INTO machine_snapshots (account_id, server_id, park_id, provider_image_id, size_bytes${extra}) VALUES ($1, $2, $3, $4, 10${val.length ? ', $5' : ''})`, [a.accountId, s.id, randomUUID(), String(Math.floor(Math.random() * 1e9) + 1), ...val]);
      await expect(as(memberA, ins())).rejects.toMatchObject(DENIED);
      await expect(asRunner(adminA, ins())).rejects.toMatchObject(DENIED);
      await expect(as(adminA, ins(', deleted_at', [new Date().toISOString()]))).rejects.toMatchObject(DENIED);
      expect((await as(adminA, ins())).rowCount).toBe(1);
      const upd = (c: PoolClient) => c.query(`UPDATE machine_snapshots SET deleted_at = now() WHERE account_id = $1 AND server_id = $2`, [a.accountId, s.id]);
      expect((await as(memberA, upd)).rowCount).toBe(0);
      expect((await as(adminA, upd)).rowCount).toBe(1);
    });
    it('machine_orphan_snapshots: the four columns insert; found_at cannot be set; a runner session is refused', async () => {
      await server();
      const cred = (await admin.query('SELECT id FROM machine_provider_credentials WHERE account_id = $1 LIMIT 1', [a.accountId])).rows[0].id as string;
      const ins = (extra = '', val: unknown[] = []) => (c: PoolClient) =>
        c.query(`INSERT INTO machine_orphan_snapshots (account_id, credential_id, provider_image_id, labels${extra}) VALUES ($1, $2, $3, '{}'::jsonb${val.length ? ', $4' : ''})`, [a.accountId, cred, String(Math.floor(Math.random() * 1e9) + 1), ...val]);
      expect((await as(adminA, ins())).rowCount).toBe(1);
      await expect(as(adminA, ins(', found_at', [new Date().toISOString()]))).rejects.toMatchObject(DENIED);
      await expect(asRunner(adminA, ins())).rejects.toMatchObject(DENIED);
    });
  });

  describe('project_setups (PH-4.4-F3)', () => {
    it('app_user cannot reset the manual-retry counters or the finish counters; the columns the app writes still update', async () => {
      const repo = await repoFor();
      const setup = (await as(adminA, (c) => c.query(`INSERT INTO project_setups (account_id, repo_id, kind, phase, created_by) VALUES ($1, $2, 'existing', 'survey', $3) RETURNING id`, [a.accountId, repo, adminA]))).rows[0].id as string;
      for (const set of ['manual_retry_count = 0', 'manual_retry_at = NULL', 'manual_retry_window_at = NULL', 'finish_tries = 0', 'finish_retries = 0', 'install_pr = 4', 'start_pending = false']) {
        await expect(as(adminA, (c) => c.query(`UPDATE project_setups SET ${set} WHERE id = $1`, [setup])), set).rejects.toMatchObject(DENIED);
      }
      const other = await repoFor();
      await expect(as(adminA, (c) => c.query(`INSERT INTO project_setups (account_id, repo_id, kind, phase, created_by, manual_retry_count) VALUES ($1, $2, 'existing', 'survey', $3, 0)`, [a.accountId, other, adminA]))).rejects.toMatchObject(DENIED);
      expect((await as(adminA, (c) => c.query(`UPDATE project_setups SET phase = 'plan', state = 'ok', sub_step = NULL, failure_code = NULL, failure_at = NULL, updated_at = now() WHERE id = $1`, [setup]))).rowCount).toBe(1);
    });
  });

  describe('project_drafts (PH-4.4-F3)', () => {
    const draft = (repo: string, setup: string | null, source: string, extra = '', val: unknown[] = []) => (c: PoolClient) =>
      c.query(`INSERT INTO project_drafts (account_id, repo_id, setup_id, source, version${extra}) VALUES ($1, $2, $3, $4, 1${val.length ? ', $5' : ''}) RETURNING id, from_public`, [a.accountId, repo, setup, source, ...val]);
    const setupOf = async (repo: string): Promise<string> =>
      (await admin.query(`INSERT INTO project_setups (account_id, repo_id, kind, phase, created_by) VALUES ($1, $2, 'existing', 'survey', $3) RETURNING id`, [a.accountId, repo, a.userId])).rows[0].id as string;

    it('from_public cannot be named at insert or update, by false or by true', async () => {
      const repo = await repoFor();
      await expect(as(adminA, draft(repo, null, 'blank', ', from_public', [false]))).rejects.toMatchObject(DENIED);
      const made = (await as(adminA, draft(repo, null, 'blank'))).rows[0];
      expect(made.from_public).toBe(false);
      await expect(as(adminA, (c) => c.query('UPDATE project_drafts SET from_public = true WHERE id = $1', [made.id]))).rejects.toMatchObject(DENIED);
    });
    it('an insert with no marker ends true for a draft of either side of a twin', async () => {
      const pub = await repoFor();
      const priv = await repoFor();
      await as(a.userId, (c) => c.query('SELECT o_result FROM twin_record($1, $2, $3, $4)', [pub, priv, 555, 'widgets-private']));
      expect((await as(adminA, draft(pub, null, 'blank'))).rows[0].from_public).toBe(true);
      expect((await as(adminA, draft(priv, null, 'blank'))).rows[0].from_public).toBe(true);
    });
    it('a survey draft of a setup whose public survey was consented ends true; the same kind of draft of another setup stays false', async () => {
      const repo = await repoFor();
      const consented = await setupOf(repo);
      await admin.query(`INSERT INTO audit_log (account_id, actor, action, payload) VALUES ($1, 'u', 'project.public_survey_consented', $2::jsonb)`, [a.accountId, JSON.stringify({ setup_id: consented, run_id: randomUUID() })]);
      expect((await as(adminA, draft(repo, consented, 'survey'))).rows[0].from_public).toBe(true);
      const otherRepo = await repoFor();
      expect((await as(adminA, draft(otherRepo, await setupOf(otherRepo), 'survey'))).rows[0].from_public).toBe(false);
    });
    it('setting setup_id later also derives the marker: a survey draft linked to a consented setup ends true, to another stays false', async () => {
      const repo = await repoFor();
      const consented = await setupOf(repo);
      await admin.query(`INSERT INTO audit_log (account_id, actor, action, payload) VALUES ($1, 'u', 'project.public_survey_consented', $2::jsonb)`, [a.accountId, JSON.stringify({ setup_id: consented, run_id: randomUUID() })]);
      const id = (await as(adminA, draft(repo, null, 'survey'))).rows[0].id as string;
      expect((await admin.query('SELECT from_public FROM project_drafts WHERE id = $1', [id])).rows[0].from_public).toBe(false);
      await as(adminA, (c) => c.query('UPDATE project_drafts SET setup_id = $2 WHERE id = $1', [id, consented]));
      expect((await admin.query('SELECT from_public FROM project_drafts WHERE id = $1', [id])).rows[0].from_public).toBe(true);
      const repo2 = await repoFor();
      const plain = await setupOf(repo2);
      const id2 = (await as(adminA, draft(repo2, null, 'survey'))).rows[0].id as string;
      await as(adminA, (c) => c.query('UPDATE project_drafts SET setup_id = $2 WHERE id = $1', [id2, plain]));
      expect((await admin.query('SELECT from_public FROM project_drafts WHERE id = $1', [id2])).rows[0].from_public).toBe(false);
    });
    it('the columns the app writes still update, and status moves as before', async () => {
      const repo = await repoFor();
      const id = (await as(adminA, draft(repo, null, 'blank'))).rows[0].id as string;
      expect((await as(adminA, (c) => c.query(`UPDATE project_drafts SET prd_md = '# x', version = 2 WHERE id = $1`, [id]))).rowCount).toBe(1);
      expect((await as(adminA, (c) => c.query(`UPDATE project_drafts SET status = 'discarded', final_at = clock_timestamp() WHERE id = $1`, [id]))).rowCount).toBe(1);
    });
  });
});
