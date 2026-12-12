import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { sha256Hex } from './helpers/runnerFixtures.js';
import { seedAccount } from './helpers/seed.js';

/** D#587 (migration 1214): the person's answer about the sandbox helper is a nullable boolean on the server row, written with the row and read back. */
describe('managed_servers.bwrap_copy_consent [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
  });

  const privileges = async (priv: string): Promise<string[]> =>
    (await admin.query(`SELECT DISTINCT grantee FROM information_schema.column_privileges WHERE table_name = 'managed_servers' AND column_name = 'bwrap_copy_consent' AND privilege_type = $1 AND grantee NOT IN ('postgres') ORDER BY grantee`, [priv])).rows.map((x) => x.grantee as string);

  it('is a nullable boolean with no default, so a server made before the choice reads as not recorded', async () => {
    const { rows } = await admin.query(`SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'managed_servers' AND column_name = 'bwrap_copy_consent'`);
    expect(rows).toEqual([{ data_type: 'boolean', is_nullable: 'YES', column_default: null }]);
  });

  it('app_user can select and insert it by name, and cannot update it: a changed mind is a new server', async () => {
    expect(await privileges('SELECT')).toContain('app_user');
    expect(await privileges('INSERT')).toContain('app_user');
    expect(await privileges('UPDATE')).not.toContain('app_user');
  });

  it('keeps true, false and null apart', async () => {
    const r = await seedAccount(admin, randomUUID());
    const cred = (await admin.query(`INSERT INTO machine_provider_credentials (account_id, provider, ciphertext, nonce, wrapped_dek, kek_version, token_hint, created_by) VALUES ($1, 'hetzner_cloud', $3, $4, $5, 1, 'a1b2', $2) RETURNING id`, [r.accountId, r.userId, randomBytes(40), randomBytes(12), randomBytes(60)])).rows[0].id as string;
    const out: Array<boolean | null> = [];
    for (const v of [true, false, null]) {
      const tok = (await admin.query(`INSERT INTO runner_provisioning_tokens (account_id, created_by, token_sha256, credential_mode, expires_at) VALUES ($1, $2, $3, 'subscription', now() + interval '1800 seconds') RETURNING id`, [r.accountId, r.userId, sha256Hex()])).rows[0].id as string;
      const id = (await admin.query(`INSERT INTO managed_servers (account_id, kind, credential_id, name, provisioning_token_id, created_by, status, bwrap_copy_consent) VALUES ($1, 'hetzner_cloud', $2, 'box', $3, $4, 'creating', $5) RETURNING id`, [r.accountId, cred, tok, r.userId, v])).rows[0].id as string;
      out.push((await admin.query(`SELECT bwrap_copy_consent FROM managed_servers WHERE id = $1`, [id])).rows[0].bwrap_copy_consent as boolean | null);
    }
    expect(out).toEqual([true, false, null]);
  });
});
