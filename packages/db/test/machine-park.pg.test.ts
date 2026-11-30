import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';
import { PG_ERROR } from './helpers/pgErrors.js';
import { insertRunner, sha256Hex } from './helpers/runnerFixtures.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';

/** MC-6a1 (migration 1133): the park job and snapshot tables, their row security and column grants, the widened status check and the retention bound. */
describe('machine park tables [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let a: SeedRefs;
  let b: SeedRefs;
  let serverA: string;
  let serverB: string;
  const asA = <T>(fn: (c: PoolClient) => Promise<T>) => withTenant(appPool, a.accountId, a.userId, fn);
  const asB = <T>(fn: (c: PoolClient) => Promise<T>) => withTenant(appPool, b.accountId, b.userId, fn);

  async function server(r: SeedRefs): Promise<string> {
    const sealed = { ciphertext: randomBytes(40), nonce: randomBytes(12), dek: randomBytes(60) };
    const cred = (await admin.query(`INSERT INTO machine_provider_credentials (account_id, provider, ciphertext, nonce, wrapped_dek, kek_version, token_hint, created_by) VALUES ($1, 'hetzner_cloud', $3, $4, $5, 1, 'a1b2', $2) RETURNING id`, [r.accountId, r.userId, sealed.ciphertext, sealed.nonce, sealed.dek])).rows[0].id;
    const tok = (await admin.query(`INSERT INTO runner_provisioning_tokens (account_id, created_by, token_sha256, credential_mode, expires_at) VALUES ($1, $2, $3, 'subscription', now() + interval '1 hour') RETURNING id`, [r.accountId, r.userId, sha256Hex()])).rows[0].id;
    return (await admin.query(`INSERT INTO managed_servers (account_id, kind, credential_id, name, provisioning_token_id, created_by, status) VALUES ($1, 'hetzner_cloud', $2, 'box', $3, $4, 'ready') RETURNING id`, [r.accountId, cred, tok, r.userId])).rows[0].id;
  }
  const job = (r: SeedRefs, serverId: string, extra = '') => admin.query(`INSERT INTO machine_park_jobs (account_id, server_id, direction, step, prior_status, created_by ${extra ? ', ' + extra.split('=')[0] : ''}) VALUES ($1, $2, 'park', 'pausing', 'ready', $3 ${extra ? ', ' + extra.split('=')[1] : ''}) RETURNING id`, [r.accountId, serverId, r.userId]);

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    a = await seedAccount(admin, randomUUID());
    b = await seedAccount(admin, randomUUID());
    serverA = await server(a);
    serverB = await server(b);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end()]);
  });

  it('accepts the four new statuses for the owner of the row and still refuses an unknown one', async () => {
    for (const status of ['parking', 'park_failed', 'parked', 'starting', 'ready']) {
      await asA((c) => c.query(`UPDATE managed_servers SET status = $3, status_at = now() WHERE account_id = $1 AND id = $2`, [a.accountId, serverA, status]));
      expect((await admin.query('SELECT status FROM managed_servers WHERE id = $1', [serverA])).rows[0].status).toBe(status);
    }
    await expect(asA((c) => c.query(`UPDATE managed_servers SET status = 'frozen' WHERE account_id = $1 AND id = $2`, [a.accountId, serverA]))).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
  });

  it('keeps at most one unfinished job per server, and a finished one does not block the next', async () => {
    const first = (await job(a, serverA)).rows[0].id;
    await expect(job(a, serverA)).rejects.toMatchObject({ code: PG_ERROR.UNIQUE_VIOLATION });
    await asA((c) => c.query(`UPDATE machine_park_jobs SET outcome = 'cancelled', finished_at = now() WHERE account_id = $1 AND id = $2`, [a.accountId, first]));
    await job(a, serverA);
    await admin.query('DELETE FROM machine_park_jobs WHERE server_id = $1', [serverA]);
  });

  it('holds the job rows to their pairs: a failure names step and code together, a snapshot its id and size, an end its outcome and time', async () => {
    const id = (await job(a, serverA)).rows[0].id;
    const upd = (set: string) => asA((c) => c.query(`UPDATE machine_park_jobs SET ${set} WHERE account_id = $1 AND id = $2`, [a.accountId, id]));
    for (const bad of ["failed_step = 'verifying'", "failure_code = 'snapshot_empty'", "snapshot_image_id = '12'", "snapshot_size_bytes = 5", "outcome = 'parked'", "finished_at = now()", "failed_step = 'parked', failure_code = 'x'", "step = 'unparking'", "failure_code = 'Bad Code', failed_step = 'verifying'", "snapshot_image_id = 'abc', snapshot_size_bytes = 1"]) {
      await expect(upd(bad), bad).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
    }
    await upd("failed_step = 'verifying', failure_code = 'snapshot_empty', snapshot_image_id = '12', snapshot_size_bytes = 5");
    await admin.query('DELETE FROM machine_park_jobs WHERE server_id = $1', [serverA]);
  });

  it('shows each account only its own jobs and snapshots, and refuses a job or snapshot for another account\'s server', async () => {
    await job(a, serverA);
    await admin.query(`INSERT INTO machine_snapshots (account_id, server_id, park_id, provider_image_id, size_bytes) VALUES ($1, $2, $3, '501', 1000)`, [a.accountId, serverA, randomUUID()]);
    for (const t of ['machine_park_jobs', 'machine_snapshots']) {
      expect((await asA((c) => c.query(`SELECT 1 FROM ${t}`))).rowCount, t).toBe(1);
      expect((await asB((c) => c.query(`SELECT 1 FROM ${t}`))).rowCount, t).toBe(0);
    }
    await expect(asB((c) => c.query(`INSERT INTO machine_park_jobs (account_id, server_id, direction, step, prior_status, created_by) VALUES ($1, $2, 'park', 'pausing', 'ready', $3)`, [b.accountId, serverA, b.userId]))).rejects.toMatchObject({ code: PG_ERROR.FOREIGN_KEY_VIOLATION });
    await expect(asB((c) => c.query(`INSERT INTO machine_park_jobs (account_id, server_id, direction, step, prior_status, created_by) VALUES ($1, $2, 'park', 'pausing', 'ready', $3)`, [a.accountId, serverA, b.userId]))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    expect((await asB((c) => c.query(`UPDATE machine_park_jobs SET step = 'parked' WHERE server_id = $1`, [serverA]))).rowCount).toBe(0);
    expect((await asB((c) => c.query(`UPDATE machine_snapshots SET deleted_at = now() WHERE server_id = $1`, [serverA]))).rowCount).toBe(0);
    await expect(asB((c) => c.query(`DELETE FROM machine_park_jobs`))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
  });

  it('lets the app change a job\'s progress and nothing that says whose it is; a snapshot row only ever gets its delete mark', async () => {
    for (const set of ["account_id = $3", "server_id = $3", "direction = 'unpark'", "park_id = $3", "created_by = $3", "prior_status = 'needs_claude_login'", "created_at = now()"]) {
      await expect(asA((c) => c.query(`UPDATE machine_park_jobs SET ${set} WHERE account_id = $1 AND server_id = $2`, [a.accountId, serverA, ...(set.includes('$3') ? [randomUUID()] : [])])), set).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    }
    for (const set of ["provider_image_id = '9'", "size_bytes = 1", "park_id = $3", "server_id = $3"]) {
      await expect(asA((c) => c.query(`UPDATE machine_snapshots SET ${set} WHERE account_id = $1 AND server_id = $2`, [a.accountId, serverA, ...(set.includes('$3') ? [randomUUID()] : [])])), set).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    }
    await expect(asA((c) => c.query(`DELETE FROM machine_snapshots WHERE account_id = $1`, [a.accountId]))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    expect((await asA((c) => c.query(`UPDATE machine_snapshots SET deleted_at = now() WHERE account_id = $1`, [a.accountId]))).rowCount).toBe(1);
  });

  it('bounds the retention to 1 to 3 and defaults it to 1; an image id and a park id belong to one snapshot row each', async () => {
    expect((await admin.query('SELECT snapshots_to_keep FROM managed_servers WHERE id = $1', [serverB])).rows[0].snapshots_to_keep).toBe(1);
    for (const n of [0, 4, -1]) await expect(admin.query('UPDATE managed_servers SET snapshots_to_keep = $2 WHERE id = $1', [serverB, n]), String(n)).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
    for (const n of [1, 2, 3]) await admin.query('UPDATE managed_servers SET snapshots_to_keep = $2 WHERE id = $1', [serverB, n]);
    await expect(admin.query(`INSERT INTO machine_snapshots (account_id, server_id, park_id, provider_image_id, size_bytes) VALUES ($1, $2, $3, '501', 1000)`, [a.accountId, serverA, randomUUID()])).rejects.toMatchObject({ code: PG_ERROR.UNIQUE_VIOLATION });
    await expect(admin.query(`INSERT INTO machine_snapshots (account_id, server_id, park_id, provider_image_id, size_bytes) VALUES ($1, $2, $3, '502', 0)`, [a.accountId, serverA, randomUUID()])).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
  });

  it('refuses an engine start for a machine whose server is parking, park_failed, parked or starting, and nothing else (the guard on the job insert)', async () => {
    const runner = await insertRunner(admin, b.accountId, b.userId);
    await admin.query('UPDATE managed_servers SET runner_id = $2 WHERE id = $1', [serverB, runner]);
    const start = (kind: string) => {
      const id = randomUUID();
      const issued = new Date();
      const expires = new Date(issued.getTime() + 600_000);
      const doc = { job: { job_id: id, kind, runner_id: runner, issued_at: issued.toISOString(), expires_at: expires.toISOString() } };
      return admin.query('INSERT INTO machine_jobs (id, account_id, runner_id, repo_id, setup_id, kind, job, issued_at, expires_at) VALUES ($1, $2, $3, $4, NULL, $5, $6::jsonb, $7, $8)', [id, b.accountId, runner, b.repoId, kind, JSON.stringify(doc), issued, expires]);
    };
    for (const status of ['parking', 'park_failed', 'parked', 'starting']) {
      await admin.query('UPDATE managed_servers SET status = $2 WHERE id = $1', [serverB, status]);
      await expect(start('engine_session_start'), status).rejects.toMatchObject({ code: '55000', message: expect.stringContaining('machine_park_start_guard') });
      await start('engine_session_stop');
    }
    await admin.query(`UPDATE managed_servers SET status = 'ready' WHERE id = $1`, [serverB]);
    await start('engine_session_start');
    await admin.query('DELETE FROM machine_jobs WHERE account_id = $1', [b.accountId]);
  });

  it('removes a server\'s jobs and snapshots with the server row', async () => {
    await admin.query('DELETE FROM managed_servers WHERE id = $1', [serverA]);
    expect((await admin.query('SELECT 1 FROM machine_park_jobs WHERE server_id = $1', [serverA])).rowCount).toBe(0);
    expect((await admin.query('SELECT 1 FROM machine_snapshots WHERE server_id = $1', [serverA])).rowCount).toBe(0);
  });
});
