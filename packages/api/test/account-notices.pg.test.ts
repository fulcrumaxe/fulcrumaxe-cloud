import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { insertApiToken } from '@fx/core/src/tokens/service.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { generateToken } from '../src/tokens/format.js';
import { hashToken } from '../src/tokens/resolve.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { seedAccountWithMember, seedUser } from './helpers/seed.js';

interface Identity {
  accountId: string;
  userId: string;
}

/**
 * The Inbox's account-notice routes through the real handler against real Postgres (row security on account_notices, migrations 1062 and 1169). Each owner or admin reads and dismisses
 * only their own rows; a notice of another person or another account is invisible to both calls and answers 404 the same way a missing one does.
 */
describe('account notice routes', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    process.env.FX_SESSION_SECRET = 's'.repeat(32);
  });
  afterAll(async () => {
    delete process.env.FX_SESSION_SECRET;
    admin.release();
    await Promise.all([adminPool.end(), platformOpsPool.end(), appUserPool.end()]);
  });

  async function call(identity: Identity | null, method: string, path: string, bearer?: string): Promise<Response> {
    const h = new Headers();
    if (bearer) h.set('authorization', `Bearer ${bearer}`);
    else if (identity) h.set('cookie', `${SESSION_COOKIE_NAME}=${await signSession(identity)}`);
    h.set('content-type', 'application/json');
    const req = new Request(`http://localhost/api/v1${path}`, { method, headers: h, body: undefined });
    return handleApiRequest(req, appUserPool, platformOpsPool, ROUTES);
  }
  async function addMember(accountId: string, role: 'admin' | 'member'): Promise<Identity> {
    const userId = randomUUID();
    await seedUser(admin, userId);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)`, [accountId, userId, role]);
    return { accountId, userId };
  }
  async function post(who: Identity, kind: string, createdAt: string, ref: string | null = null): Promise<string> {
    const { rows } = await admin.query<{ id: string }>(`INSERT INTO account_notices (account_id, user_id, kind, ref, created_at) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [who.accountId, who.userId, kind, ref, createdAt]);
    return rows[0]!.id;
  }
  async function fixture() {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const adminUser = await addMember(owner.accountId, 'admin');
    const member = await addMember(owner.accountId, 'member');
    const other = await seedAccountWithMember(admin, { role: 'owner' });
    return { owner, adminUser, member, other };
  }
  const ids = async (res: Response) => ((await res.json()) as { notices: { id: string }[] }).notices.map((n) => n.id);

  it('lists the caller\'s own notices newest first, with kind, ref and time and no text', async () => {
    const f = await fixture();
    const ref = randomUUID();
    const old = await post(f.owner, 'billing.engines_over_paid', '2026-12-01T10:00:00Z');
    const mid = await post(f.owner, 'machine.linked', '2026-12-03T10:00:00Z', ref);
    const fresh = await post(f.owner, 'billing.tax_location_needed', '2026-12-05T10:00:00Z');
    const res = await call(f.owner, 'GET', '/account/notices');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { notices: Record<string, unknown>[] };
    expect(body.notices.map((n) => n.id)).toEqual([fresh, mid, old]);
    expect(body.notices[1]).toEqual({ id: mid, kind: 'machine.linked', ref, created_at: '2026-12-03T10:00:00.000Z' });
    expect(Object.keys(body.notices[0]!).sort()).toEqual(['created_at', 'id', 'kind', 'ref']);
  });

  it('account scoping: another person of the same account and another account see none of these, and cannot dismiss them', async () => {
    const f = await fixture();
    const mine = await post(f.owner, 'billing.engines_over_paid', '2026-12-04T10:00:00Z');
    const theirs = await post(f.adminUser, 'billing.engines_over_paid', '2026-12-04T10:00:00Z');
    const elsewhere = await post(f.other, 'billing.engines_over_paid', '2026-12-04T10:00:00Z');
    expect(await ids(await call(f.owner, 'GET', '/account/notices'))).toEqual([mine]);
    expect(await ids(await call(f.adminUser, 'GET', '/account/notices'))).toEqual([theirs]);
    expect(await ids(await call(f.other, 'GET', '/account/notices'))).toEqual([elsewhere]);
    // A foreign notice answers 404, like one that does not exist, and stays showing for its owner.
    for (const id of [theirs, elsewhere, randomUUID()]) {
      const res = await call(f.owner, 'POST', `/account/notices/${id}/dismiss`);
      expect(res.status, id).toBe(404);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('not_found');
    }
    const { rows } = await admin.query('SELECT id FROM account_notices WHERE dismissed_at IS NOT NULL AND id = ANY($1::uuid[])', [[theirs, elsewhere]]);
    expect(rows).toEqual([]);
    expect((await call(f.owner, 'POST', '/account/notices/not-a-uuid/dismiss')).status).toBe(404);
  });

  it('dismiss takes the notice off the list, keeps the row, and a second dismissal answers the same and keeps the first time', async () => {
    const f = await fixture();
    const a = await post(f.owner, 'billing.engines_over_paid', '2026-12-04T10:00:00Z');
    const b = await post(f.owner, 'billing.tax_location_needed', '2026-12-05T10:00:00Z');
    const res = await call(f.owner, 'POST', `/account/notices/${b}/dismiss`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: b, dismissed: true });
    expect(await ids(await call(f.owner, 'GET', '/account/notices'))).toEqual([a]);
    const first = (await admin.query<{ dismissed_at: Date }>('SELECT dismissed_at FROM account_notices WHERE id = $1', [b])).rows[0]!.dismissed_at;
    expect(first).toBeInstanceOf(Date);
    const again = await call(f.owner, 'POST', `/account/notices/${b}/dismiss`);
    expect(again.status).toBe(200);
    expect((await admin.query<{ dismissed_at: Date }>('SELECT dismissed_at FROM account_notices WHERE id = $1', [b])).rows[0]!.dismissed_at).toEqual(first);
    expect((await admin.query('SELECT 1 FROM account_notices WHERE id = $1', [b])).rowCount).toBe(1);
    // Dismissing one person's copy leaves another person's copy of the same kind showing.
    const sibling = await post(f.adminUser, 'billing.tax_location_needed', '2026-12-05T10:00:00Z');
    expect(await ids(await call(f.adminUser, 'GET', '/account/notices'))).toEqual([sibling]);
  });

  it('401 with no sign-in, 403 for a member and for a token (session only)', async () => {
    const f = await fixture();
    const id = await post(f.owner, 'billing.engines_over_paid', '2026-12-04T10:00:00Z');
    expect((await call(null, 'GET', '/account/notices')).status).toBe(401);
    expect((await call(null, 'POST', `/account/notices/${id}/dismiss`)).status).toBe(401);
    expect((await call(f.member, 'GET', '/account/notices')).status).toBe(403);
    expect((await call(f.member, 'POST', `/account/notices/${id}/dismiss`)).status).toBe(403);
    const plaintext = generateToken();
    await insertApiToken(appUserPool, { accountId: f.owner.accountId, createdBy: f.owner.userId, tokenHash: hashToken(plaintext), displayHint: 'fxat_...test', scopes: ['read'], expiresAt: new Date(Date.now() + 86_400_000) });
    expect((await call(null, 'GET', '/account/notices', plaintext)).status).toBe(403);
    expect((await call(null, 'POST', `/account/notices/${id}/dismiss`, plaintext)).status).toBe(403);
    expect((await admin.query('SELECT 1 FROM account_notices WHERE id = $1 AND dismissed_at IS NULL', [id])).rowCount).toBe(1);
  });

  it('a person who is no longer an owner or admin reads and dismisses nothing', async () => {
    const f = await fixture();
    const id = await post(f.adminUser, 'billing.engines_over_paid', '2026-12-04T10:00:00Z');
    await admin.query(`UPDATE account_members SET role = 'member' WHERE account_id = $1 AND user_id = $2`, [f.adminUser.accountId, f.adminUser.userId]);
    expect((await call(f.adminUser, 'GET', '/account/notices')).status).toBe(403);
    const c = await appUserPool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)`, [f.adminUser.accountId, f.adminUser.userId]);
      expect((await c.query('UPDATE account_notices SET dismissed_at = now() WHERE id = $1', [id])).rowCount).toBe(0);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it('app_user can change dismissed_at and nothing else on a notice (no other column, no delete, no insert)', async () => {
    const f = await fixture();
    const id = await post(f.owner, 'billing.engines_over_paid', '2026-12-04T10:00:00Z');
    const c = await appUserPool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)`, [f.owner.accountId, f.owner.userId]);
      // A dismissed row: clearing it is refused, writing the same time back (a repeat dismiss) is not.
      expect((await c.query('UPDATE account_notices SET dismissed_at = now() WHERE id = $1', [id])).rowCount).toBe(1);
      expect((await c.query('UPDATE account_notices SET dismissed_at = COALESCE(dismissed_at, now()) WHERE id = $1', [id])).rowCount).toBe(1);
      for (const sql of [
        `UPDATE account_notices SET dismissed_at = NULL WHERE id = '${id}'`,
        `UPDATE account_notices SET kind = 'billing.other' WHERE id = '${id}'`,
        `UPDATE account_notices SET user_id = '${f.adminUser.userId}' WHERE id = '${id}'`,
        `UPDATE account_notices SET ref = '${randomUUID()}' WHERE id = '${id}'`,
        `DELETE FROM account_notices WHERE id = '${id}'`,
        `INSERT INTO account_notices (account_id, user_id, kind) VALUES ('${f.owner.accountId}', '${f.owner.userId}', 'billing.fake')`,
      ]) {
        await c.query('SAVEPOINT s');
        await expect(c.query(sql), sql).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK TO SAVEPOINT s');
      }
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });
});
