import { randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { withFakeProviderState } from '../src/fakeProviderState.js';
import { DEFAULT_MIGRATIONS_DIR, runMigrations } from '../src/migrate.js';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';
import { PG_ERROR } from './helpers/pgErrors.js';
import { sha256Hex } from './helpers/runnerFixtures.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';
import { throwawayDbs, type ThrowawayDbs } from './helpers/throwaway-db.js';

const MIGRATION = '1221_machine_provider_scaleway.sql';
const SCW = 'scaleway_elastic_metal';
const sealed = { ciphertext: randomBytes(40), nonce: randomBytes(12), dek: randomBytes(60) };

const insertCredential = (c: Pick<PoolClient, 'query'>, r: SeedRefs, provider: string, scope: string | null) =>
  c.query(
    `INSERT INTO machine_provider_credentials (account_id, provider, ciphertext, nonce, wrapped_dek, kek_version, token_hint, created_by, provider_scope) VALUES ($1, $2, $3, $4, $5, 1, 'ab12', $6, $7) RETURNING id`,
    [r.accountId, provider, sealed.ciphertext, sealed.nonce, sealed.dek, r.userId, scope],
  );
const insertToken = async (c: Pick<PoolClient, 'query'>, r: SeedRefs): Promise<string> =>
  (await c.query(`INSERT INTO runner_provisioning_tokens (account_id, created_by, token_sha256, credential_mode, expires_at) VALUES ($1, $2, $3, 'subscription', now() + interval '1 hour') RETURNING id`, [r.accountId, r.userId, sha256Hex()])).rows[0].id;
const insertServer = (c: Pick<PoolClient, 'query'>, r: SeedRefs, cred: string, tok: string, kind: string, cols: Record<string, string> = {}) => {
  const names = Object.keys(cols);
  return c.query(
    `INSERT INTO managed_servers (account_id, kind, credential_id, name, provisioning_token_id, created_by${names.map((n) => `, ${n}`).join('')}) VALUES ($1, $2, $3, 'box', $4, $5${names.map((_, i) => `, $${i + 6}`).join('')}) RETURNING id`,
    [r.accountId, kind, cred, tok, r.userId, ...names.map((n) => cols[n])],
  );
};

/** D#587 Scaleway S1 (migration 1221): the machine tables accept a second provider and keep checking each row against its own provider's shape. */
describe('machine tables, second provider (1221) [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let opsPool: Pool;
  let a: SeedRefs;
  let hetznerCred: string;
  let scwCred: string;
  const scope = randomUUID();
  const SID = randomUUID();
  const OFFER = randomUUID();

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    opsPool = createPool(process.env.DATABASE_URL_PLATFORM_OPS!);
    a = await seedAccount(admin, randomUUID());
    hetznerCred = (await insertCredential(admin, a, 'hetzner_cloud', null)).rows[0].id;
    scwCred = (await insertCredential(admin, a, SCW, scope)).rows[0].id;
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, appPool, opsPool]) await p.end();
  });

  describe('credentials', () => {
    it('a Scaleway credential is accepted with its project id, and the person\'s session reads the project id back', async () => {
      const rows = await withTenant(appPool, a.accountId, a.userId, (c) => c.query(`SELECT provider, provider_scope FROM machine_provider_credentials WHERE id = $1`, [scwCred]));
      expect(rows.rows).toEqual([{ provider: SCW, provider_scope: scope }]);
    });
    it('a provider that is neither is refused', async () => {
      for (const p of ['aws', 'hetzner', 'scaleway', 'SCALEWAY_ELASTIC_METAL', '']) {
        await expect(insertCredential(admin, a, p, null), p).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      }    });
    it('Scaleway needs a project id and Hetzner must not carry one; the id must be a UUID', async () => {
      await expect(insertCredential(admin, a, SCW, null)).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION, constraint: 'machine_credentials_scope_per_provider' });
      await expect(insertCredential(admin, a, 'hetzner_cloud', scope)).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION, constraint: 'machine_credentials_scope_per_provider' });
      await expect(insertCredential(admin, a, SCW, 'proj-1')).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION, constraint: 'machine_credentials_scope_check' });
    });
    it('an account still holds one active credential per provider: a second of either is a unique violation, one of each is fine', async () => {
      await expect(insertCredential(admin, a, SCW, randomUUID())).rejects.toMatchObject({ code: PG_ERROR.UNIQUE_VIOLATION, constraint: 'machine_credentials_one_active' });
      await expect(insertCredential(admin, a, 'hetzner_cloud', null)).rejects.toMatchObject({ code: PG_ERROR.UNIQUE_VIOLATION, constraint: 'machine_credentials_one_active' });
    });
    it('the project id cannot be changed afterwards (no UPDATE grant on it)', async () => {
      await expect(withTenant(appPool, a.accountId, a.userId, (c) => c.query(`UPDATE machine_provider_credentials SET provider_scope = $2 WHERE id = $1`, [scwCred, randomUUID()]))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    });
  });

  describe('servers', () => {
    it('a Scaleway-shaped row inserts: UUID server id, upper-case offer name, UUID offer id and ssh key, fr-par-2, a net price with a setup fee', async () => {
      const tok = await insertToken(admin, a);
      const r = await insertServer(admin, a, scwCred, tok, SCW, { provider_server_id: SID, server_type: 'EM-A115X-SSD', location: 'fr-par-2', provider_offer_id: OFFER, provider_ssh_key_id: randomUUID(), price_setup_fee: '1.5', price_basis: 'net' });
      const row = (await admin.query(`SELECT kind, provider_server_id, server_type, location, price_setup_fee::text AS fee, price_basis FROM managed_servers WHERE id = $1`, [r.rows[0].id])).rows[0];
      expect(row).toEqual({ kind: SCW, provider_server_id: SID, server_type: 'EM-A115X-SSD', location: 'fr-par-2', fee: '1.5000', price_basis: 'net' });
    });
    it('a kind that is neither is refused', async () => {
      for (const k of ['scaleway', 'rented', 'SCALEWAY_ELASTIC_METAL']) {
        await expect(insertServer(admin, a, hetznerCred, await insertToken(admin, a), k), k).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION, constraint: 'managed_servers_kind_check' });
      }
    });
    it('each provider keeps its own id shape: a Scaleway row refuses a numeric id, and a Hetzner row refuses a UUID', async () => {
      await expect(insertServer(admin, a, scwCred, await insertToken(admin, a), SCW, { provider_server_id: '123456' })).rejects.toMatchObject({ constraint: 'managed_servers_provider_server_id_check' });
      await expect(insertServer(admin, a, hetznerCred, await insertToken(admin, a), 'hetzner_cloud', { provider_server_id: SID })).rejects.toMatchObject({ constraint: 'managed_servers_provider_server_id_check' });
      await expect(insertServer(admin, a, scwCred, await insertToken(admin, a), SCW, { provider_ssh_key_id: '42' })).rejects.toMatchObject({ constraint: 'managed_servers_ssh_key_check' });
      await expect(insertServer(admin, a, hetznerCred, await insertToken(admin, a), 'hetzner_cloud', { provider_ssh_key_id: SID })).rejects.toMatchObject({ constraint: 'managed_servers_ssh_key_check' });
    });
    it('garbage ids are refused for both providers (upper-case or padded UUIDs, a trailing newline, an empty string, SQL text)', async () => {
      for (const bad of [SID.toUpperCase(), ` ${SID}`, `${SID}\n`, '', "'; DROP TABLE managed_servers; --", SID.slice(1), `${SID}0`]) {
        await expect(insertServer(admin, a, scwCred, await insertToken(admin, a), SCW, { provider_server_id: bad }), JSON.stringify(bad)).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      }
      for (const bad of ['', '12a', '123456789012345678901', '-1']) {
        await expect(insertServer(admin, a, hetznerCred, await insertToken(admin, a), 'hetzner_cloud', { provider_server_id: bad }), bad).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      }
    });
    it('each provider keeps its own server type shape: a Hetzner row refuses an upper-case name, a Scaleway row takes one up to 48 characters and refuses 49', async () => {
      await expect(insertServer(admin, a, hetznerCred, await insertToken(admin, a), 'hetzner_cloud', { server_type: 'EM-A115X-SSD' })).rejects.toMatchObject({ constraint: 'managed_servers_server_type_check' });
      await insertServer(admin, a, hetznerCred, await insertToken(admin, a), 'hetzner_cloud', { server_type: 'cx22' });
      await insertServer(admin, a, scwCred, await insertToken(admin, a), SCW, { server_type: `E${'M'.repeat(47)}` });
      await expect(insertServer(admin, a, scwCred, await insertToken(admin, a), SCW, { server_type: `E${'M'.repeat(48)}` })).rejects.toMatchObject({ constraint: 'managed_servers_server_type_check' });
      for (const bad of ['-EM', ' EM', 'EM A1', 'EM/A1', '']) {
        await expect(insertServer(admin, a, scwCred, await insertToken(admin, a), SCW, { server_type: bad }), bad).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      }
    });
    it('the offer id belongs to Scaleway rows only and must be a UUID; the price basis is gross or net; the setup fee is not negative', async () => {
      await expect(insertServer(admin, a, hetznerCred, await insertToken(admin, a), 'hetzner_cloud', { provider_offer_id: OFFER })).rejects.toMatchObject({ constraint: 'managed_servers_offer_id_check' });
      await expect(insertServer(admin, a, scwCred, await insertToken(admin, a), SCW, { provider_offer_id: 'offer-1' })).rejects.toMatchObject({ constraint: 'managed_servers_offer_id_check' });
      await expect(insertServer(admin, a, scwCred, await insertToken(admin, a), SCW, { price_basis: 'vat' })).rejects.toMatchObject({ constraint: 'managed_servers_price_basis_check' });
      await expect(insertServer(admin, a, scwCred, await insertToken(admin, a), SCW, { price_setup_fee: '-1' })).rejects.toMatchObject({ constraint: 'managed_servers_setup_fee_check' });
    });
    it('the new columns are fixed at create: the person\'s session cannot update the prices, the offer id or the price basis', async () => {
      const id = (await insertServer(admin, a, scwCred, await insertToken(admin, a), SCW, { provider_server_id: randomUUID() })).rows[0].id;
      for (const set of ['price_setup_fee = 9', "price_basis = 'net'", `provider_offer_id = '${OFFER}'`]) {
        await expect(withTenant(appPool, a.accountId, a.userId, (c) => c.query(`UPDATE managed_servers SET ${set} WHERE id = $1`, [id])), set).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      }
    });
    it('one provider server id is still one row per credential', async () => {
      await expect(insertServer(admin, a, scwCred, await insertToken(admin, a), SCW, { provider_server_id: SID })).rejects.toMatchObject({ code: PG_ERROR.UNIQUE_VIOLATION });
    });
  });

  describe('fake provider state', () => {
    it('takes a scaleway document next to the hetzner one, and refuses any other provider', async () => {
      await withFakeProviderState(opsPool, 'scaleway', () => ({ n: 0 }), (s) => { s.n = 3; });
      expect(await withFakeProviderState(opsPool, 'scaleway', () => ({ n: 0 }), (s) => s.n)).toBe(3);
      await expect(opsPool.query(`INSERT INTO fake_provider_state (provider, state) VALUES ('aws', '{}')`)).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      await opsPool.query(`DELETE FROM fake_provider_state WHERE provider = 'scaleway'`).catch(() => undefined); // fx-swallow-ok: platform_ops cannot delete; the row is a fake's own and is cleared with the database
    });
  });

  describe('sweep list', () => {
    it('machine_sweep_credentials() still lists Hetzner credentials only: the sweep opens each with a Hetzner client', async () => {
      const rows = (await opsPool.query(`SELECT credential_id FROM machine_sweep_credentials() WHERE account_id = $1`, [a.accountId])).rows;
      expect(rows).toEqual([{ credential_id: hetznerCred }]);
    });
  });
});

/** The same migration on a database that already holds Hetzner rows: nothing about them changes. */
describe('migration 1221 on a database with Hetzner rows [pg]', () => {
  let adminPool: Pool;
  let dbs: ThrowawayDbs;
  let dir: string | undefined;

  beforeAll(() => {
    adminPool = createPool(process.env.DATABASE_URL!);
    dbs = throwawayDbs(adminPool);
  });
  afterEach(async () => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    await dbs.dropAll();
  });
  afterAll(async () => {
    await adminPool.end();
  });

  it('leaves a Hetzner credential and server byte for byte as they were, gives the new columns their defaults, and applies once', async () => {
    const name = await dbs.create('fx_1221_upgrade');
    const url = new URL(process.env.DATABASE_URL!);
    url.pathname = `/${name}`;
    const pool = createPool(url.toString());
    try {
      const all = readdirSync(DEFAULT_MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
      expect(all).toContain(MIGRATION);
      dir = mkdtempSync(path.join(tmpdir(), 'fx-db-1221-upgrade-'));
      const pre = all.filter((f) => f < MIGRATION);
      for (const f of pre) copyFileSync(path.join(DEFAULT_MIGRATIONS_DIR, f), path.join(dir, f));
      expect((await runMigrations(pool, dir)).applied).toEqual(pre);

      const c = await pool.connect();
      let before: unknown;
      const q = `SELECT s.kind, s.provider_server_id, s.provider_firewall_id, s.server_type, s.location, s.price_hourly_gross::text AS h, s.price_monthly_gross::text AS m, s.ipv4_monthly_gross::text AS i, s.currency, s.status, s.name, c.provider, c.token_hint FROM managed_servers s JOIN machine_provider_credentials c ON c.id = s.credential_id`;
      try {
        const r = await seedAccount(c, randomUUID());
        const credId = (await c.query(`INSERT INTO machine_provider_credentials (account_id, provider, ciphertext, nonce, wrapped_dek, kek_version, token_hint, created_by) VALUES ($1, 'hetzner_cloud', $2, $3, $4, 1, 'ab12', $5) RETURNING id`, [r.accountId, sealed.ciphertext, sealed.nonce, sealed.dek, r.userId])).rows[0].id;
        await c.query(
          `INSERT INTO managed_servers (account_id, kind, credential_id, name, provisioning_token_id, created_by, provider_server_id, provider_firewall_id, server_type, location, price_hourly_gross, price_monthly_gross, ipv4_monthly_gross, status)
           VALUES ($1, 'hetzner_cloud', $2, 'box', $3, $4, '987654321', '555', 'cx22', 'fsn1', 0.0065, 3.79, 0.5, 'ready')`,
          [r.accountId, credId, await insertToken(c, r), r.userId],
        );
        before = (await c.query(q)).rows;
        expect(before).toHaveLength(1);
      } finally {
        c.release();
      }

      // Only 1221 is applied on top, whatever files were added after it: the folder holds the files below it plus 1221 itself.
      copyFileSync(path.join(DEFAULT_MIGRATIONS_DIR, MIGRATION), path.join(dir, MIGRATION));
      expect((await runMigrations(pool, dir)).applied).toEqual([MIGRATION]);
      expect((await runMigrations(pool, dir)).applied).toEqual([]);
      expect((await pool.query(q)).rows).toEqual(before);
      const extra = (await pool.query(`SELECT s.provider_offer_id, s.price_setup_fee::text AS fee, s.price_basis, c.provider_scope FROM managed_servers s JOIN machine_provider_credentials c ON c.id = s.credential_id`)).rows;
      expect(extra).toEqual([{ provider_offer_id: null, fee: '0.0000', price_basis: 'gross', provider_scope: null }]);
    } finally {
      await pool.end();
    }
  });
});
