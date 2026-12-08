import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';

/** D#598 P8d-2 (migration 0885): the sealed Vercel token table. */
describe('vercel_connections schema', () => {
  let admin: Pool;
  let appUser: Pool;

  beforeAll(() => {
    admin = createPool(process.env.DATABASE_URL!);
    appUser = createPool(process.env.DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    await admin.end();
    await appUser.end();
  });

  async function seed(): Promise<{ accountId: string; userId: string }> {
    const accountId = randomUUID();
    const userId = randomUUID();
    await admin.query(`INSERT INTO accounts (id, plan, stripe_customer_id, status) VALUES ($1, 'starter', $2, 'active')`, [accountId, `cus_${accountId}`]);
    await admin.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [userId, `${userId}@example.test`]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'owner')`, [accountId, userId]);
    return { accountId, userId };
  }
  /** Inserts a row for `accountId` while the tenant is `as` (the same account unless a test says otherwise). */
  const insert = (accountId: string, userId: string, extra: { team?: string | null; status?: string; as?: string } = {}) =>
    withTenant(appUser, extra.as ?? accountId, userId, (client) =>
      client.query(
        `INSERT INTO vercel_connections (id, account_id, token_ciphertext, token_nonce, wrapped_dek, kek_version, token_fingerprint, team_id, status, created_by)
         VALUES ($1, $2, '\\x00', '\\x00', '\\x00', 1, 'abcd', $3, $4, $5)`,
        [randomUUID(), accountId, extra.team ?? null, extra.status ?? 'ok', userId],
      ),
    );

  it('holds only bytea for the sealed material and no free-form text beyond the tail, team id and status', async () => {
    const { rows } = await admin.query<{ column_name: string; data_type: string }>(
      `SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'vercel_connections'`,
    );
    const types = new Map(rows.map((r) => [r.column_name, r.data_type]));
    for (const c of ['token_ciphertext', 'token_nonce', 'wrapped_dek', 'refresh_ciphertext', 'refresh_nonce', 'refresh_wrapped_dek']) expect(types.get(c)).toBe('bytea');
    expect(rows.filter((r) => r.data_type === 'text').map((r) => r.column_name).sort()).toEqual(['method', 'status', 'team_id', 'token_fingerprint']);
  });

  it('one row per account; a team id and a status outside the closed shapes are refused', async () => {
    const a = await seed();
    await insert(a.accountId, a.userId, { team: 'team_abc1' });
    await expect(insert(a.accountId, a.userId)).rejects.toMatchObject({ code: '23505' });
    const b = await seed();
    await expect(insert(b.accountId, b.userId, { team: 'not-a-team' })).rejects.toMatchObject({ code: '23514' });
    await expect(insert(b.accountId, b.userId, { status: 'maybe' })).rejects.toMatchObject({ code: '23514' });
  });

  it('row security: another tenant sees, changes and deletes nothing, and no tenant set sees nothing', async () => {
    const a = await seed();
    const b = await seed();
    await insert(a.accountId, a.userId);
    const seen = await withTenant(appUser, b.accountId, b.userId, (c) => c.query('SELECT 1 FROM vercel_connections WHERE account_id = $1', [a.accountId]));
    expect(seen.rowCount).toBe(0);
    const touched = await withTenant(appUser, b.accountId, b.userId, async (c) => {
      const u = await c.query(`UPDATE vercel_connections SET status = 'rejected' WHERE account_id = $1`, [a.accountId]);
      const d = await c.query('DELETE FROM vercel_connections WHERE account_id = $1', [a.accountId]);
      return [u.rowCount, d.rowCount];
    });
    expect(touched).toEqual([0, 0]);
    await expect(insert(a.accountId, b.userId, { as: b.accountId })).rejects.toMatchObject({ code: '42501' });
    expect((await appUser.query('SELECT 1 FROM vercel_connections')).rowCount).toBe(0);
    expect((await admin.query('SELECT 1 FROM vercel_connections WHERE account_id = $1', [a.accountId])).rowCount).toBe(1);
  });

  /** AR-06 (migration 1192): the sign-in columns and the pending-sign-in table. */
  it('method shape: a pasted token has no expiry or refresh token, a sign-in always has an expiry, and the refresh columns are all set or all empty', async () => {
    const a = await seed();
    const row = (set: string, vals: unknown[]) =>
      admin.query(
        `INSERT INTO vercel_connections (id, account_id, token_ciphertext, token_nonce, wrapped_dek, kek_version, token_fingerprint, created_by, ${set})
         VALUES ($1, $2, '\\x00', '\\x00', '\\x00', 1, 'abcd', $3, ${vals.map((_, n) => `$${n + 4}`).join(', ')})`,
        [randomUUID(), a.accountId, a.userId, ...vals],
      );
    await expect(row(`method, expires_at`, ['token', new Date()])).rejects.toMatchObject({ code: '23514' });
    await expect(row(`method`, ['oauth'])).rejects.toMatchObject({ code: '23514' });
    await expect(row(`method, expires_at, refresh_ciphertext`, ['oauth', new Date(), Buffer.from('x')])).rejects.toMatchObject({ code: '23514' });
    await expect(row(`method`, ['basic'])).rejects.toMatchObject({ code: '23514' });
    await row(`method, expires_at, refresh_ciphertext, refresh_nonce, refresh_wrapped_dek`, ['oauth', new Date(), Buffer.from('x'), Buffer.from('y'), Buffer.from('z')]);
  });

  it('vercel_oauth_states: bound to the account and the user, at most 15 minutes, nothing readable by another person or tenant', async () => {
    const a = await seed();
    const b = await seed();
    const ins = (accountId: string, userId: string, as: { accountId: string; userId: string }, minutes = 10) =>
      withTenant(appUser, as.accountId, as.userId, (c) =>
        c.query(
          `INSERT INTO vercel_oauth_states (state_hash, account_id, user_id, verifier_ciphertext, verifier_nonce, verifier_wrapped_dek, kek_version, created_at, expires_at)
           VALUES (decode($1, 'hex'), $2, $3, '\\x00', '\\x00', '\\x00', 1, now(), now() + make_interval(mins => $4))`,
          [randomUUID().replace(/-/g, '').repeat(2), accountId, userId, minutes],
        ),
      );
    await ins(a.accountId, a.userId, a);
    await expect(ins(a.accountId, a.userId, a, 16)).rejects.toMatchObject({ code: '23514' });
    await expect(ins(a.accountId, a.userId, b)).rejects.toMatchObject({ code: '42501' });
    // a plain member of the same account does not see the first member's pending sign-in (an owner or admin does: see the admin_clear test below)
    const other = randomUUID();
    await admin.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [other, `${other}@example.test`]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')`, [a.accountId, other]);
    expect((await withTenant(appUser, a.accountId, other, (c) => c.query('SELECT 1 FROM vercel_oauth_states'))).rowCount).toBe(0);
    expect((await withTenant(appUser, b.accountId, b.userId, (c) => c.query('SELECT 1 FROM vercel_oauth_states'))).rowCount).toBe(0);
    expect((await withTenant(appUser, a.accountId, a.userId, (c) => c.query('SELECT 1 FROM vercel_oauth_states'))).rowCount).toBe(1);
    expect((await appUser.query('SELECT 1 FROM vercel_oauth_states')).rowCount).toBe(0);
  });
  it('vercel_oauth_states: an owner or admin of the account may delete any pending sign-in of the account; a member, a stranger and another account\'s admin may not, and nobody gains read or write reach', async () => {
    const a = await seed();
    const b = await seed();
    const add = async (role: string) => {
      const id = randomUUID();
      await admin.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [id, `${id}@example.test`]);
      await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)`, [a.accountId, id, role]);
      return { accountId: a.accountId, userId: id };
    };
    const adminTwo = await add('admin');
    const plain = await add('member');
    const put = (who: { accountId: string; userId: string }) =>
      withTenant(appUser, who.accountId, who.userId, (c) =>
        c.query(
          `INSERT INTO vercel_oauth_states (state_hash, account_id, user_id, verifier_ciphertext, verifier_nonce, verifier_wrapped_dek, kek_version, created_at, expires_at)
           VALUES (decode($1, 'hex'), $2, $3, '\\x00', '\\x00', '\\x00', 1, now(), now() + interval '10 minutes')`,
          [randomUUID().replace(/-/g, '').repeat(2), who.accountId, who.userId],
        ),
      );
    const count = async (accountId: string) => (await admin.query('SELECT 1 FROM vercel_oauth_states WHERE account_id = $1', [accountId])).rowCount;
    const del = (who: { accountId: string; userId: string }, accountId: string) =>
      withTenant(appUser, who.accountId, who.userId, (c) => c.query('DELETE FROM vercel_oauth_states WHERE account_id = $1', [accountId]));
    await put(a);
    await put(adminTwo);
    await put(b);
    expect((await del(plain, a.accountId)).rowCount).toBe(0); // a plain member deletes nothing of anyone's
    expect((await del(b, a.accountId)).rowCount).toBe(0); // another account's owner neither
    expect(await count(a.accountId)).toBe(2);
    // the admin's reach is this account's rows only, and read plus delete (never insert or update of another person's row)
    expect((await withTenant(appUser, a.accountId, adminTwo.userId, (c) => c.query('SELECT 1 FROM vercel_oauth_states'))).rowCount).toBe(2);
    expect((await withTenant(appUser, a.accountId, plain.userId, (c) => c.query('SELECT 1 FROM vercel_oauth_states'))).rowCount).toBe(0);
    expect((await withTenant(appUser, a.accountId, adminTwo.userId, (c) => c.query('UPDATE vercel_oauth_states SET kek_version = 2 WHERE user_id = $1', [a.userId]))).rowCount).toBe(0);
    expect((await del(adminTwo, a.accountId)).rowCount).toBe(2); // ...but deletes every pending sign-in of the account
    expect(await count(a.accountId)).toBe(0);
    expect(await count(b.accountId)).toBe(1);
  });
});
