import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';
import { PG_ERROR } from './helpers/pgErrors.js';
import { sha256Hex } from './helpers/runnerFixtures.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';

const sha = (secret: string): string => createHash('sha256').update(secret).digest('hex');
const STAGES = ['01-metadata-drop', '02-user', '03-upgrades', '04-packages', '05-claude', '06-runner', '07-register', '08-service', '09-ssh', '10-verify'];

/** FU-471 (migration 1158): the boot-report columns and the one definer that reads the report hash and writes the step. */
describe('machine boot report [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let opsPool: Pool;

  /** A server row as the admin, with the hash of `secret` (or none). */
  async function server(r: SeedRefs, secret: string | null, status = 'booting'): Promise<string> {
    const sealed = { ciphertext: randomBytes(40), nonce: randomBytes(12), dek: randomBytes(60) };
    const cred = (await admin.query(`SELECT id FROM machine_provider_credentials WHERE account_id = $1 AND removed_at IS NULL`, [r.accountId])).rows[0]?.id
      ?? (await admin.query(`INSERT INTO machine_provider_credentials (account_id, provider, ciphertext, nonce, wrapped_dek, kek_version, token_hint, created_by) VALUES ($1, 'hetzner_cloud', $3, $4, $5, 1, 'a1b2', $2) RETURNING id`, [r.accountId, r.userId, sealed.ciphertext, sealed.nonce, sealed.dek])).rows[0].id;
    const tok = (await admin.query(`INSERT INTO runner_provisioning_tokens (account_id, created_by, token_sha256, credential_mode, expires_at) VALUES ($1, $2, $3, 'subscription', now() + interval '1800 seconds') RETURNING id`, [r.accountId, r.userId, sha256Hex()])).rows[0].id;
    const deleted = status === 'deleted';
    return (await admin.query(
      `INSERT INTO managed_servers (account_id, kind, credential_id, name, provisioning_token_id, created_by, status, boot_report_sha256, deleted_at, deleted_by) VALUES ($1, 'hetzner_cloud', $2, 'box', $3, $4, $5, $6, ${deleted ? 'now()' : 'NULL'}, ${deleted ? '$4' : 'NULL'}) RETURNING id`,
      [r.accountId, cred, tok, r.userId, status, secret === null ? null : sha(secret)],
    )).rows[0].id;
  }
  const report = async (hash: string, stage: string, status: string, cls: string | null = null): Promise<string> =>
    (await appPool.query('SELECT machine_server_boot_report($1, $2, $3, $4) AS r', [hash, stage, status, cls])).rows[0].r as string;
  const step = async (id: string) =>
    (await admin.query(`SELECT boot_stage, boot_stage_status, boot_error_class, boot_stage_at FROM managed_servers WHERE id = $1`, [id])).rows[0] as { boot_stage: string | null; boot_stage_status: string | null; boot_error_class: string | null; boot_stage_at: Date | null };

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    opsPool = createPool(process.env.DATABASE_URL_PLATFORM_OPS!);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end(), opsPool.end()]);
  });

  describe('the report', () => {
    it('writes the step of the row whose hash it was given, and nothing else', async () => {
      const r = await seedAccount(admin, randomUUID());
      const a = randomBytes(16).toString('hex');
      const b = randomBytes(16).toString('hex');
      const idA = await server(r, a);
      const idB = await server(r, b);
      expect(await report(sha(a), '05-claude', 'started')).toBe('ok');
      expect(await step(idA)).toMatchObject({ boot_stage: '05-claude', boot_stage_status: 'started', boot_error_class: null });
      expect((await step(idA)).boot_stage_at).toBeInstanceOf(Date);
      expect(await step(idB)).toEqual({ boot_stage: null, boot_stage_status: null, boot_error_class: null, boot_stage_at: null });
    });

    it('is scoped by hash across accounts: another account\'s server is untouched', async () => {
      const one = await seedAccount(admin, randomUUID());
      const two = await seedAccount(admin, randomUUID());
      const a = randomBytes(16).toString('hex');
      const b = randomBytes(16).toString('hex');
      const idA = await server(one, a);
      const idB = await server(two, b);
      await report(sha(a), '06-runner', 'started');
      expect((await step(idA)).boot_stage).toBe('06-runner');
      expect((await step(idB)).boot_stage).toBeNull();
    });

    it('records a failure with its class, and a later start clears the class', async () => {
      const r = await seedAccount(admin, randomUUID());
      const secret = randomBytes(16).toString('hex');
      const id = await server(r, secret);
      await report(sha(secret), '04-packages', 'failed', 'stage_failed');
      expect(await step(id)).toMatchObject({ boot_stage: '04-packages', boot_stage_status: 'failed', boot_error_class: 'stage_failed' });
      await report(sha(secret), '05-claude', 'started');
      expect(await step(id)).toMatchObject({ boot_stage: '05-claude', boot_stage_status: 'started', boot_error_class: null });
    });

    it('writes every one of the ten stage names', async () => {
      const r = await seedAccount(admin, randomUUID());
      const secret = randomBytes(16).toString('hex');
      const id = await server(r, secret);
      for (const s of STAGES) {
        await report(sha(secret), s, 'started');
        expect((await step(id)).boot_stage).toBe(s);
      }
    });

    it('ignores a row that is deleted, finished or past setup, and answers the same', async () => {
      const r = await seedAccount(admin, randomUUID());
      for (const status of ['ready', 'failed', 'deleting', 'deleted', 'orphaned']) {
        const secret = randomBytes(16).toString('hex');
        const id = await server(r, secret, status);
        expect(await report(sha(secret), '07-register', 'started'), status).toBe('ok');
        expect((await step(id)).boot_stage, status).toBeNull();
      }
      for (const status of ['creating', 'booting', 'installing', 'registering', 'needs_claude_login']) {
        const secret = randomBytes(16).toString('hex');
        const id = await server(r, secret, status);
        await report(sha(secret), '08-service', 'started');
        expect((await step(id)).boot_stage, status).toBe('08-service');
      }
    });

    it('is no oracle: a match, a wrong hash, a finished row and every malformed argument give the same answer and raise nothing', async () => {
      const r = await seedAccount(admin, randomUUID());
      const secret = randomBytes(16).toString('hex');
      const id = await server(r, secret);
      const answers = [
        await report(sha(secret), '02-user', 'started'),
        await report(sha('nobody'), '02-user', 'started'),
        await report('not-a-hash', '02-user', 'started'),
        await report(sha(secret), 'no-such-stage', 'started'),
        await report(sha(secret), '02-user', 'weird'),
        await report(sha(secret), '02-user', 'started', 'Not A Class'),
        await report(sha(secret), '02-user', 'started', 'oops'),
        (await appPool.query('SELECT machine_server_boot_report(NULL, NULL, NULL, NULL) AS r')).rows[0].r as string,
      ];
      expect(new Set(answers)).toEqual(new Set(['ok']));
      // The bad ones wrote nothing: only the first call landed.
      expect(await step(id)).toMatchObject({ boot_stage: '02-user', boot_stage_status: 'started', boot_error_class: null });
    });

    it('a malformed class never reaches the row (no text from the server is stored)', async () => {
      const r = await seedAccount(admin, randomUUID());
      const secret = randomBytes(16).toString('hex');
      const id = await server(r, secret);
      await report(sha(secret), '03-upgrades', 'failed', 'x'.repeat(40));
      await report(sha(secret), '03-upgrades', 'failed', "a'; DROP TABLE x;--");
      expect((await step(id)).boot_stage).toBeNull();
    });

    it('stores only the closed error class: a well-formed word outside the set writes nothing, and the answer is the same', async () => {
      const r = await seedAccount(admin, randomUUID());
      const secret = randomBytes(16).toString('hex');
      const id = await server(r, secret);
      for (const word of ['hello', 'stage_failedx', 'stage_fail', 'other']) expect(await report(sha(secret), '03-upgrades', 'failed', word), word).toBe('ok');
      expect((await step(id)).boot_stage).toBeNull();
      await report(sha(secret), '03-upgrades', 'failed', 'stage_failed');
      expect(await step(id)).toMatchObject({ boot_stage: '03-upgrades', boot_error_class: 'stage_failed' });
      await expect(admin.query(`UPDATE managed_servers SET boot_error_class = 'hello' WHERE id = $1`, [id])).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
    });

    it('scopes by hash inside a tenant session: another server of the same account, also in setup, is untouched', async () => {
      const r = await seedAccount(admin, randomUUID());
      const a = randomBytes(16).toString('hex');
      const b = randomBytes(16).toString('hex');
      const idA = await server(r, a);
      const idB = await server(r, b);
      await withTenant(appPool, r.accountId, r.userId, (c) => c.query('SELECT machine_server_boot_report($1, $2, $3, NULL)', [sha(a), '05-claude', 'started']));
      expect((await step(idA)).boot_stage).toBe('05-claude');
      expect((await step(idB)).boot_stage).toBeNull();
    });

    it('the definer role alone, with no hash setting and no account, can update no row', async () => {
      const r = await seedAccount(admin, randomUUID());
      const id = await server(r, randomBytes(16).toString('hex'));
      const c = await adminPool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SET LOCAL ROLE runner_provisioning_definer');
        const res = await c.query(`UPDATE managed_servers SET boot_stage = '02-user', boot_stage_status = 'started', boot_stage_at = now() WHERE id = $1`, [id]);
        expect(res.rowCount).toBe(0);
        const sel = await c.query(`SELECT id FROM managed_servers WHERE id = $1`, [id]);
        expect(sel.rowCount).toBe(0);
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
      expect((await step(id)).boot_stage).toBeNull();
    });

    it('leaves no matching setting behind in the session', async () => {
      const c = await appPool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT machine_server_boot_report($1, $2, $3, NULL)', [sha('x'), '01-metadata-drop', 'started']);
        const left = (await c.query(`SELECT current_setting('app.boot_report_sha256', true) AS v`)).rows[0].v as string | null;
        await c.query('ROLLBACK');
        expect(left === null || left === '').toBe(true);
      } finally {
        c.release();
      }
    });
  });

  describe('who can read or write what', () => {
    it('no role but the definer can read the hash, and the function is the only writer of the step columns', async () => {
      const { rows } = await admin.query(
        `SELECT DISTINCT grantee FROM information_schema.column_privileges
          WHERE table_name = 'managed_servers' AND column_name = 'boot_report_sha256' AND privilege_type = 'SELECT' AND grantee NOT IN ('postgres') ORDER BY grantee`,
      );
      expect(rows.map((x) => x.grantee)).toEqual(['runner_provisioning_definer']);
      const upd = await admin.query(
        `SELECT DISTINCT grantee, column_name FROM information_schema.column_privileges
          WHERE table_name = 'managed_servers' AND column_name IN ('boot_stage', 'boot_stage_status', 'boot_error_class', 'boot_stage_at') AND privilege_type = 'UPDATE' AND grantee NOT IN ('postgres')`,
      );
      expect([...new Set(upd.rows.map((x) => x.grantee))]).toEqual(['runner_provisioning_definer']);
    });

    it('app_user (and machine_ops) cannot select the hash, by name or with *, but still reads the other columns', async () => {
      const r = await seedAccount(admin, randomUUID());
      const secret = randomBytes(16).toString('hex');
      await server(r, secret);
      const asApp = <T>(fn: (c: PoolClient) => Promise<T>) => withTenant(appPool, r.accountId, r.userId, fn);
      await expect(asApp((c) => c.query('SELECT boot_report_sha256 FROM managed_servers'))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      await expect(asApp((c) => c.query('SELECT * FROM managed_servers'))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      await expect(asApp((c) => c.query(`SELECT id FROM managed_servers WHERE boot_report_sha256 = $1`, [sha(secret)]))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      const ok = await asApp((c) => c.query('SELECT id, status, boot_stage, boot_stage_status, boot_error_class, boot_stage_at, kept_by, idempotency_key, provider_ssh_key_id FROM managed_servers'));
      expect(ok.rowCount).toBeGreaterThan(0);
      const ops = await adminPool.connect();
      try {
        await ops.query('BEGIN');
        await ops.query('SET LOCAL ROLE machine_ops');
        await expect(ops.query('SELECT boot_report_sha256 FROM managed_servers')).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
        await ops.query('ROLLBACK');
      } finally {
        ops.release();
      }
    });

    it('app_user cannot write the step columns, but can insert the hash with a new row', async () => {
      const r = await seedAccount(admin, randomUUID());
      const secret = randomBytes(16).toString('hex');
      const id = await server(r, secret);
      const asApp = <T>(fn: (c: PoolClient) => Promise<T>) => withTenant(appPool, r.accountId, r.userId, fn);
      for (const col of ['boot_stage', 'boot_stage_status', 'boot_error_class', 'boot_stage_at', 'boot_report_sha256']) {
        const v = col === 'boot_stage' ? `'02-user'` : col === 'boot_stage_status' ? `'started'` : col === 'boot_error_class' ? `'x'` : col === 'boot_stage_at' ? 'now()' : `'${'0'.repeat(64)}'`;
        await expect(asApp((c) => c.query(`UPDATE managed_servers SET ${col} = ${v} WHERE id = $1`, [id])), col).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      }
      const cred = (await admin.query(`SELECT id FROM machine_provider_credentials WHERE account_id = $1 AND removed_at IS NULL`, [r.accountId])).rows[0].id;
      const tok = (await admin.query(`INSERT INTO runner_provisioning_tokens (account_id, created_by, token_sha256, credential_mode, expires_at) VALUES ($1, $2, $3, 'subscription', now() + interval '1800 seconds') RETURNING id`, [r.accountId, r.userId, sha256Hex()])).rows[0].id;
      await asApp((c) => c.query(
        `INSERT INTO managed_servers (account_id, kind, credential_id, name, status, provisioning_token_id, created_by, boot_report_sha256) VALUES ($1, 'hetzner_cloud', $2, 'new', 'creating', $3, $4, $5)`,
        [r.accountId, cred, tok, r.userId, sha('fresh')],
      ));
      await expect(asApp((c) => c.query(
        `INSERT INTO managed_servers (account_id, kind, credential_id, name, status, provisioning_token_id, created_by, boot_stage, boot_stage_status, boot_stage_at) VALUES ($1, 'hetzner_cloud', $2, 'new2', 'creating', $3, $4, '02-user', 'started', now())`,
        [r.accountId, cred, tok, r.userId],
      ))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    });

    it('the function is a pinned-path definer owned by the provisioning definer, executable by app_user only', async () => {
      const f = (await admin.query(
        `SELECT p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) AS owner
           FROM pg_proc p WHERE p.proname = 'machine_server_boot_report' AND p.pronamespace = 'public'::regnamespace`,
      )).rows;
      expect(f).toHaveLength(1);
      expect(f[0].prosecdef).toBe(true);
      expect(f[0].proconfig).toEqual(['search_path=pg_catalog, public, pg_temp']);
      expect(f[0].owner).toBe('runner_provisioning_definer');
      // The ACL itself, not role inheritance: the owner and app_user, and no PUBLIC entry (grantee 0).
      const acl = (await admin.query(
        `SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS who FROM pg_proc p, aclexplode(p.proacl) a
          WHERE p.proname = 'machine_server_boot_report' AND p.pronamespace = 'public'::regnamespace ORDER BY 1`,
      )).rows.map((x) => x.who);
      expect(acl).toEqual(['app_user', 'runner_provisioning_definer']);
    });

    it('a platform_ops login is refused', async () => {
      await expect(opsPool.query('SELECT machine_server_boot_report($1, $2, $3, NULL)', [sha('y'), '02-user', 'started'])).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    });
  });

  describe('the columns', () => {
    it('refuse an unknown stage, a bad status, a class on a start, and half a step', async () => {
      const r = await seedAccount(admin, randomUUID());
      const id = await server(r, randomBytes(8).toString('hex'));
      const bad = (set: string) => admin.query(`UPDATE managed_servers SET ${set} WHERE id = $1`, [id]);
      await expect(bad(`boot_stage = '11-nope', boot_stage_status = 'started', boot_stage_at = now()`)).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      await expect(bad(`boot_stage = '02-user', boot_stage_status = 'weird', boot_stage_at = now()`)).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      await expect(bad(`boot_stage = '02-user', boot_stage_status = 'started', boot_stage_at = now(), boot_error_class = 'x'`)).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      await expect(bad(`boot_stage = '02-user'`)).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      await expect(bad(`boot_report_sha256 = 'abc'`)).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
    });
    it('two servers cannot share a hash', async () => {
      const r = await seedAccount(admin, randomUUID());
      const secret = randomBytes(8).toString('hex');
      await server(r, secret);
      await expect(server(r, secret)).rejects.toMatchObject({ code: PG_ERROR.UNIQUE_VIOLATION });
    });
  });
});
