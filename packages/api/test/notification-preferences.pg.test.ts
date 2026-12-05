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

const ALL_ON = { halt_applied: true, agent_blocked: true, gate_failed: true, command_not_confirmed: true, machine_quiet: true };
const PATH = '/notification-preferences/engine';

/**
 * Engine email preferences through the real handler against real Postgres (row security on engine_notify_prefs, migration 1163). A person reads and writes only their own choices;
 * a member, a token, another account and a stranger are refused; a kind never set reads on.
 */
describe('engine email preference routes', () => {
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

  async function call(identity: Identity | null, method: string, body?: unknown, bearer?: string): Promise<Response> {
    const h = new Headers();
    if (bearer) h.set('authorization', `Bearer ${bearer}`);
    else if (identity) h.set('cookie', `${SESSION_COOKIE_NAME}=${await signSession(identity)}`);
    h.set('content-type', 'application/json');
    const req = new Request(`http://localhost/api/v1${PATH}`, { method, headers: h, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
    return handleApiRequest(req, appUserPool, platformOpsPool, ROUTES);
  }
  async function addMember(accountId: string, role: 'admin' | 'member'): Promise<Identity> {
    const userId = randomUUID();
    await seedUser(admin, userId);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)`, [accountId, userId, role]);
    return { accountId, userId };
  }
  async function fixture() {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const adminUser = await addMember(owner.accountId, 'admin');
    const member = await addMember(owner.accountId, 'member');
    const other = await seedAccountWithMember(admin, { role: 'owner' });
    return { owner, adminUser, member, other };
  }
  const rows = async (accountId: string) => (await admin.query('SELECT user_id, kind, enabled FROM engine_notify_prefs WHERE account_id = $1', [accountId])).rows;

  it('a kind never set reads on; turning one off changes only that kind and only for the caller', async () => {
    const f = await fixture();
    const first = await call(f.owner, 'GET');
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ kinds: ALL_ON });
    const put = await call(f.owner, 'PUT', { gate_failed: false });
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ kinds: { ...ALL_ON, gate_failed: false } });
    expect(await (await call(f.owner, 'GET')).json()).toEqual({ kinds: { ...ALL_ON, gate_failed: false } });
    // The other admin of the same account is untouched, and so is the owner's other kind.
    expect(await (await call(f.adminUser, 'GET')).json()).toEqual({ kinds: ALL_ON });
    expect(await rows(f.owner.accountId)).toEqual([{ user_id: f.owner.userId, kind: 'gate_failed', enabled: false }]);
  });

  it('turning a kind back on updates the same row; an empty body changes nothing', async () => {
    const f = await fixture();
    await call(f.owner, 'PUT', { machine_quiet: false, halt_applied: false });
    expect((await rows(f.owner.accountId)).length).toBe(2);
    const back = await call(f.owner, 'PUT', { machine_quiet: true });
    expect(await back.json()).toEqual({ kinds: { ...ALL_ON, halt_applied: false } });
    expect((await rows(f.owner.accountId)).length).toBe(2);
    expect((await call(f.owner, 'PUT', {})).status).toBe(200);
    expect((await rows(f.owner.accountId)).length).toBe(2);
  });

  it('an unknown kind or a non-boolean is refused and writes nothing', async () => {
    const f = await fixture();
    for (const body of [{ weather: true }, { gate_failed: 'no' }, { gate_failed: null }]) {
      const res = await call(f.owner, 'PUT', body);
      expect([400, 422], JSON.stringify(body)).toContain(res.status);
    }
    expect(await rows(f.owner.accountId)).toEqual([]);
  });

  it('401 with no sign-in, 403 for a member, 403 for a token (session only), and one account never sees another account\'s choices', async () => {
    const f = await fixture();
    expect((await call(null, 'GET')).status).toBe(401);
    expect((await call(f.member, 'GET')).status).toBe(403);
    expect((await call(f.member, 'PUT', { gate_failed: false })).status).toBe(403);
    const plaintext = generateToken();
    await insertApiToken(appUserPool, { accountId: f.owner.accountId, createdBy: f.owner.userId, tokenHash: hashToken(plaintext), displayHint: 'fxat_...test', scopes: ['read'], expiresAt: new Date(Date.now() + 86_400_000) });
    expect((await call(null, 'GET', undefined, plaintext)).status).toBe(403);
    expect((await call(null, 'PUT', { gate_failed: false }, plaintext)).status).toBe(403);
    await call(f.owner, 'PUT', { halt_applied: false });
    expect(await (await call(f.other, 'GET')).json()).toEqual({ kinds: ALL_ON });
    expect(await rows(f.other.accountId)).toEqual([]);
  });

  it('a person cannot write a row for someone else, even directly: the policy keys the row to the session user', async () => {
    const f = await fixture();
    const c = await appUserPool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)`, [f.owner.accountId, f.owner.userId]);
      await expect(c.query(`INSERT INTO engine_notify_prefs (account_id, user_id, kind, enabled) VALUES ($1, $2, 'gate_failed', false)`, [f.owner.accountId, f.adminUser.userId])).rejects.toMatchObject({ code: '42501' });
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });
});
