import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { sha256Hex } from './helpers/runnerFixtures.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';

const sha = (secret: string): string => createHash('sha256').update(secret).digest('hex');
const OLD_TEN = ['01-metadata-drop', '02-user', '03-upgrades', '04-packages', '05-claude', '06-runner', '07-register', '08-service', '09-ssh', '10-verify'];
const SCALEWAY_ONLY = ['00-host-firewall', '11-microvm'];

/**
 * D#587 S4a (migration 1222): the boot report takes the two stage names only a Scaleway server has. Written against behaviour, not a migration number: a later migration that widens the
 * list again leaves every assertion here true, and one that narrows it fails it.
 */
describe('machine boot report: the Scaleway stages [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;

  async function server(r: SeedRefs, secret: string): Promise<string> {
    const sealed = { ciphertext: randomBytes(40), nonce: randomBytes(12), dek: randomBytes(60) };
    const cred = (await admin.query(`SELECT id FROM machine_provider_credentials WHERE account_id = $1 AND removed_at IS NULL`, [r.accountId])).rows[0]?.id
      ?? (await admin.query(`INSERT INTO machine_provider_credentials (account_id, provider, ciphertext, nonce, wrapped_dek, kek_version, token_hint, created_by) VALUES ($1, 'hetzner_cloud', $3, $4, $5, 1, 'a1b2', $2) RETURNING id`, [r.accountId, r.userId, sealed.ciphertext, sealed.nonce, sealed.dek])).rows[0].id;
    const tok = (await admin.query(`INSERT INTO runner_provisioning_tokens (account_id, created_by, token_sha256, credential_mode, expires_at) VALUES ($1, $2, $3, 'subscription', now() + interval '1800 seconds') RETURNING id`, [r.accountId, r.userId, sha256Hex()])).rows[0].id;
    return (await admin.query(
      `INSERT INTO managed_servers (account_id, kind, credential_id, name, provisioning_token_id, created_by, status, boot_report_sha256) VALUES ($1, 'hetzner_cloud', $2, 'box', $3, $4, 'booting', $5) RETURNING id`,
      [r.accountId, cred, tok, r.userId, sha(secret)],
    )).rows[0].id;
  }
  const report = async (hash: string, stage: string, status: string, cls: string | null = null): Promise<string> =>
    (await appPool.query('SELECT machine_server_boot_report($1, $2, $3, $4) AS r', [hash, stage, status, cls])).rows[0].r as string;
  const step = async (id: string) => (await admin.query(`SELECT boot_stage, boot_stage_status, boot_error_class FROM managed_servers WHERE id = $1`, [id])).rows[0] as { boot_stage: string | null; boot_stage_status: string | null; boot_error_class: string | null };

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end()]);
  });

  it('writes both Scaleway stage names, started and failed (with the fixed class)', async () => {
    const r = await seedAccount(admin, randomUUID());
    const secret = randomBytes(16).toString('hex');
    const id = await server(r, secret);
    for (const s of SCALEWAY_ONLY) {
      expect(await report(sha(secret), s, 'started'), s).toBe('ok');
      expect(await step(id), s).toEqual({ boot_stage: s, boot_stage_status: 'started', boot_error_class: null });
      await report(sha(secret), s, 'failed', 'stage_failed');
      expect(await step(id), s).toEqual({ boot_stage: s, boot_stage_status: 'failed', boot_error_class: 'stage_failed' });
    }
  });

  it('still writes every one of the old ten', async () => {
    const r = await seedAccount(admin, randomUUID());
    const secret = randomBytes(16).toString('hex');
    const id = await server(r, secret);
    for (const s of OLD_TEN) {
      await report(sha(secret), s, 'started');
      expect((await step(id)).boot_stage, s).toBe(s);
    }
  });

  it('refuses a stage it does not know: the same answer, nothing written', async () => {
    const r = await seedAccount(admin, randomUUID());
    const secret = randomBytes(16).toString('hex');
    const id = await server(r, secret);
    await report(sha(secret), '02-user', 'started');
    for (const bad of ['98-nope', '99-garbage', '11-microvm ', '', '00-host-firewall; DROP TABLE x', 'no-such-stage']) {
      expect(await report(sha(secret), bad, 'started'), JSON.stringify(bad)).toBe('ok');
      expect((await step(id)).boot_stage, JSON.stringify(bad)).toBe('02-user');
    }
  });

  it('the column CHECK takes the two new names, and a stranger is refused', async () => {
    const r = await seedAccount(admin, randomUUID());
    const id = await server(r, randomBytes(16).toString('hex'));
    for (const s of SCALEWAY_ONLY) {
      await admin.query(`UPDATE managed_servers SET boot_stage = $2, boot_stage_status = 'started', boot_stage_at = now() WHERE id = $1`, [id, s]);
      expect((await step(id)).boot_stage).toBe(s);
    }
    await expect(admin.query(`UPDATE managed_servers SET boot_stage = '98-nope', boot_stage_status = 'started', boot_stage_at = now() WHERE id = $1`, [id])).rejects.toMatchObject({ code: '23514' });
  });

  it('the restated function keeps its owner, SECURITY DEFINER, pinned search path and EXECUTE for app_user alone', async () => {
    const f = (await admin.query(
      `SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proconfig,
              has_function_privilege('app_user', p.oid, 'EXECUTE') AS app, has_function_privilege('platform_ops', p.oid, 'EXECUTE') AS ops, has_function_privilege('public', p.oid, 'EXECUTE') AS pub
         FROM pg_proc p WHERE p.proname = 'machine_server_boot_report'`)).rows;
    expect(f).toEqual([{ owner: 'runner_provisioning_definer', prosecdef: true, proconfig: ['search_path=pg_catalog, public, pg_temp'], app: true, ops: false, pub: false }]);
  });
});
