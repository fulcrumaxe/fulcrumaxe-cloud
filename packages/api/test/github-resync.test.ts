import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { insertApiToken } from '@fx/core/src/tokens/service.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { generateToken } from '../src/tokens/format.js';
import { hashToken } from '../src/tokens/resolve.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { githubRouteDeps } from '../src/routes/github.js';
import { nextGhInstallationId } from '@fx/db/test/helpers/seed.js';
import { seedAccountWithMember } from './helpers/seed.js';

interface Identity {
  accountId: string;
  userId: string;
}

/** FU-387: POST /api/v1/github/resync, through the real handler against real Postgres. The sync itself is injected (its own pg tests live in packages/github). */
describe('FU-387: resync an account\'s GitHub repos', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  let called: string[];
  let reply: (id: string) => unknown;
  const realPool = githubRouteDeps.getPlatformOpsPool;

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
    await adminPool.end();
    await platformOpsPool.end();
    await appUserPool.end();
  });

  beforeEach(() => {
    called = [];
    reply = () => ({ status: 'synced', inserted: 0, updated: 0, repointed: 0, detached: 0, skippedInvalid: 0 });
    githubRouteDeps.getPlatformOpsPool = () => platformOpsPool;
    githubRouteDeps.syncInstallation = async (id) => {
      called.push(id);
      return reply(id);
    };
  });

  afterEach(() => {
    githubRouteDeps.syncInstallation = null;
    githubRouteDeps.getPlatformOpsPool = realPool;
  });

  async function post(identity: Identity, bearer?: string): Promise<Response> {
    const headers = new Headers();
    if (bearer) headers.set('authorization', `Bearer ${bearer}`);
    else headers.set('cookie', `${SESSION_COOKIE_NAME}=${await signSession(identity)}`);
    const req = new Request('http://localhost/api/v1/github/resync', { method: 'POST', headers });
    await admin.query("DELETE FROM rate_limit_windows WHERE bucket_key LIKE 'session%'");
    return handleApiRequest(req, appUserPool, platformOpsPool, ROUTES);
  }

  async function addMember(accountId: string, role: 'admin' | 'member'): Promise<Identity> {
    const userId = randomUUID();
    await admin.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [userId, `${userId}@example.test`]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)`, [accountId, userId, role]);
    return { accountId, userId };
  }

  async function install(accountId: string, kind: 'team' | 'team_readonly' | 'sitekit' = 'team'): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO installations (id, account_id, gh_installation_id, app_kind) VALUES ($1, $2, $3, $4)`, [id, accountId, nextGhInstallationId(), kind]);
    return id;
  }

  it('a member is 403 and a token is 403 session_required; nothing is synced', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    await install(owner.accountId);
    const member = await addMember(owner.accountId, 'member');
    const res = await post(member);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('insufficient_role');

    const plaintext = generateToken();
    await insertApiToken(appUserPool, {
      accountId: owner.accountId,
      createdBy: owner.userId,
      tokenHash: hashToken(plaintext),
      displayHint: 'fxat_...test',
      scopes: ['read'],
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    const tokenRes = await post(owner, plaintext);
    expect(tokenRes.status).toBe(403);
    expect(called).toEqual([]);
  });

  it('an admin resyncs only the account\'s own team installations; another account\'s and a sitekit one are never touched', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const admin2 = await addMember(owner.accountId, 'admin');
    const mine = [await install(owner.accountId, 'team'), await install(owner.accountId, 'team_readonly')];
    await install(owner.accountId, 'sitekit');
    const foreign = await seedAccountWithMember(admin, { role: 'owner' });
    const theirs = await install(foreign.accountId);
    reply = (id) => (id === mine[0] ? { status: 'synced', inserted: 2, updated: 1, repointed: 1, detached: 0 } : { status: 'synced', inserted: 0, updated: 0, repointed: 0, detached: 3 });

    const res = await post(admin2);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(await res.json()).toEqual({ installations: 2, added: 3, removed: 3, failed: 0, truncated: false });
    expect([...called].sort()).toEqual([...mine].sort());
    expect(called).not.toContain(theirs);
  });

  it('is idempotent: a second call with nothing new reports zero and syncs the same installations', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const id = await install(owner.accountId);
    expect(await (await post(owner)).json()).toEqual({ installations: 1, added: 0, removed: 0, failed: 0, truncated: false });
    expect(await (await post(owner)).json()).toEqual({ installations: 1, added: 0, removed: 0, failed: 0, truncated: false });
    expect(called).toEqual([id, id]);
  });

  it('an account with more installations than the cap refreshes the first 10 by id and says it was truncated', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const ids: string[] = [];
    for (let i = 0; i < 11; i++) ids.push(await install(owner.accountId, 'team'));
    const res = await post(owner);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ installations: 10, added: 0, removed: 0, failed: 0, truncated: true });
    expect(called).toHaveLength(10);
    const firstTen = [...ids].sort().slice(0, 10);
    expect([...called].sort()).toEqual(firstTen);
    expect(called).not.toContain([...ids].sort()[10]);
  });

  it('an account with no installation answers zeros and calls nothing', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    expect(await (await post(owner)).json()).toEqual({ installations: 0, added: 0, removed: 0, failed: 0, truncated: false });
    expect(called).toEqual([]);
  });

  it('a failing installation is counted in failed, carries no GitHub text, and the others still run', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const ids = [await install(owner.accountId, 'team'), await install(owner.accountId, 'team_readonly')];
    reply = (id) => {
      if (id === [...ids].sort()[0]) throw new Error('syncInstallationRepos: list_failed (502) ghs_secret');
      return { status: 'synced', inserted: 1, updated: 0, repointed: 0, detached: 0 };
    };
    const res = await post(owner);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('ghs_');
    expect(JSON.parse(text)).toEqual({ installations: 2, added: 1, removed: 0, failed: 1, truncated: false });
    expect(called).toHaveLength(2);
  });

  it('a deployment with no repo sync answers 503 github_app_not_configured', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    githubRouteDeps.syncInstallation = null;
    const res = await post(owner);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('github_app_not_configured');
  });

  it('is held to the session limit: the fourth call inside a minute is 429', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const cookie = `${SESSION_COOKIE_NAME}=${await signSession(owner)}`;
    await admin.query("DELETE FROM rate_limit_windows WHERE bucket_key LIKE 'session%'");
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const req = new Request('http://localhost/api/v1/github/resync', { method: 'POST', headers: { cookie } });
      statuses.push((await handleApiRequest(req, appUserPool, platformOpsPool, ROUTES)).status);
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
  });
});
