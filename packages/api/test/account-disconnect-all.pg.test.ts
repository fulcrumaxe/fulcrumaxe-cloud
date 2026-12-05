import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { insertApiToken } from '@fx/core/src/tokens/service.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { NotFoundError } from '@fx/core/src/tenancy/errors.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { accountDeps } from '../src/routes/account.js';
import { runDisconnectAll } from '../src/account/disconnectAll.js';
import { generateToken, displayHint } from '../src/tokens/format.js';
import { hashToken } from '../src/tokens/resolve.js';
import { seedAccountWithMember } from './helpers/seed.js';

interface Who { accountId: string; userId: string }
interface Body { parts: { part: string; label: string; result: string; message: string; reason: string | null }[]; installations: { name: string; app_kind: string; uninstall_url: string }[] }

/** PH-3.13 H6b: `POST /api/v1/account/disconnect-all` through the real dispatcher against real Postgres. */
describe('PH-3.13 H6b: disconnect all', () => {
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
    accountDeps.getPlatformOpsPool = () => platformOpsPool;
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    delete process.env.FX_SESSION_SECRET;
    admin.release();
    await adminPool.end();
    await appUserPool.end();
    await platformOpsPool.end();
  });

  async function call(who: Who | string, signedInMsAgo = 0): Promise<Response> {
    const h = new Headers();
    if (typeof who === 'string') h.set('authorization', `Bearer ${who}`);
    else h.set('cookie', `${SESSION_COOKIE_NAME}=${await signSession(who, process.env, { now: () => Date.now() - signedInMsAgo })}`);
    return handleApiRequest(new Request('http://localhost/api/v1/account/disconnect-all', { method: 'POST', headers: h }), appUserPool, platformOpsPool, ROUTES);
  }
  const code = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;
  const audits = async (accountId: string, action: string) =>
    (await admin.query(`SELECT actor, payload FROM audit_log WHERE account_id = $1 AND action = $2`, [accountId, action])).rows as { actor: string; payload: Record<string, unknown> }[];
  const count = async (sql: string, accountId: string) => Number((await admin.query<{ n: string }>(sql, [accountId])).rows[0]!.n);
  const modelKeys = (a: string) => count(`SELECT count(*) AS n FROM model_connections WHERE account_id = $1`, a);
  const vercels = (a: string) => count(`SELECT count(*) AS n FROM vercel_connections WHERE account_id = $1`, a);
  const hetzners = (a: string) => count(`SELECT count(*) AS n FROM machine_provider_credentials WHERE account_id = $1 AND removed_at IS NULL`, a);
  const installs = (a: string) => count(`SELECT count(*) AS n FROM installations WHERE account_id = $1`, a);

  async function connectAll(who: Who, tag: string): Promise<string> {
    await admin.query(
      `INSERT INTO model_connections (account_id, provider, key_ciphertext, key_nonce, wrapped_dek, kek_version, key_fingerprint) VALUES ($1, 'anthropic', $2, $3, $4, 1, $5)`,
      [who.accountId, Buffer.from(`CIPHER-${tag}`), Buffer.from('NONCE'), Buffer.from(`WRAPPED-${tag}`), `FINGERPRINT-${tag}`],
    );
    await admin.query(
      `INSERT INTO vercel_connections (id, account_id, token_ciphertext, token_nonce, wrapped_dek, kek_version, token_fingerprint, created_by) VALUES ($1, $2, $3, $4, $5, 1, $6, $7)`,
      [randomUUID(), who.accountId, Buffer.from(`VCIPHER-${tag}`), Buffer.from('NONCE'), Buffer.from('WRAPPED'), `VFP-${tag}`, who.userId],
    );
    return (
      await admin.query<{ id: string }>(
        `INSERT INTO machine_provider_credentials (account_id, provider, ciphertext, nonce, wrapped_dek, kek_version, token_hint, created_by) VALUES ($1, 'hetzner_cloud', $2, $3, $4, 1, 'abcd', $5) RETURNING id`,
        [who.accountId, Buffer.from(`HCIPHER-${tag}`), Buffer.alloc(12), Buffer.from('WRAPPED'), who.userId],
      )
    ).rows[0]!.id;
  }
  /** Records one installation (and a repo of `owner` it reaches, when given); returns GitHub's id for it. */
  async function install(who: Who, kind: 'team' | 'team_readonly' | 'sitekit', owner: string | null): Promise<number> {
    const ghId = 700_000 + Math.floor(Math.random() * 1e6);
    const id = (await admin.query<{ id: string }>(`INSERT INTO installations (account_id, gh_installation_id, app_kind) VALUES ($1, $2, $3) RETURNING id`, [who.accountId, ghId, kind])).rows[0]!.id;
    if (owner !== null) await admin.query(`INSERT INTO repos (account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, $3, 'p', $4, 'r')`, [who.accountId, id, Math.floor(Math.random() * 1e9), owner]);
    return ghId;
  }

  it('removes the model key, the Vercel token and the Hetzner token, says so for each part, lists installations by name, and leaves GitHub and the installation rows alone', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const o = await seedAccountWithMember(admin, { role: 'owner' });
    const other = await seedAccountWithMember(admin, { role: 'owner' });
    await connectAll(o, 'alpha');
    await connectAll(other, 'bravo');
    await admin.query(`UPDATE users SET github_login = 'octocat' WHERE id = $1`, [o.userId]);
    const orgId = await install(o, 'team', 'acme-org');
    const personalId = await install(o, 'sitekit', 'Octocat');
    const readonlyId = await install(o, 'team_readonly', 'acme-org');
    await install(o, 'team', null);

    const res = await call(o);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toMatch(/no-store/);
    const body = (await res.json()) as Body;
    expect(body.parts).toEqual([
      { part: 'model_key', label: 'Model key', result: 'disconnected', message: 'Disconnected.', reason: null },
      { part: 'vercel', label: 'Vercel', result: 'disconnected', message: 'Disconnected.', reason: null },
      { part: 'hetzner', label: 'Hetzner', result: 'disconnected', message: 'Disconnected.', reason: null },
    ]);
    expect([await modelKeys(o.accountId), await vercels(o.accountId), await hetzners(o.accountId)]).toEqual([0, 0, 0]);
    // The Hetzner row keeps its history but holds no sealed value any more.
    const sealed = (await admin.query(`SELECT ciphertext, nonce, wrapped_dek, removed_by FROM machine_provider_credentials WHERE account_id = $1`, [o.accountId])).rows[0];
    expect(sealed).toMatchObject({ ciphertext: null, nonce: null, wrapped_dek: null, removed_by: o.userId });
    // Another account's keys are untouched.
    expect([await modelKeys(other.accountId), await vercels(other.accountId), await hetzners(other.accountId)]).toEqual([1, 1, 1]);

    // Installations: named by owner and App kind; no id on screen data, only in GitHub's own link; nothing removed here or on GitHub.
    // Every kind the account has is listed, the read-only team App included.
    expect(body.installations.map((i) => [i.name, i.app_kind]).sort()).toEqual([
      ['GitHub account (no repositories yet)', 'team'],
      ['Octocat', 'site_kit'],
      ['acme-org', 'team'],
      ['acme-org', 'team_readonly'],
    ]);
    // An organisation's installation is under the organisation's settings; a member's own login is a personal one; with no owner known, the list page.
    const urlOf = (name: string, kind: string) => body.installations.find((i) => i.name === name && i.app_kind === kind)!.uninstall_url;
    expect(urlOf('acme-org', 'team')).toBe(`https://github.com/organizations/acme-org/settings/installations/${orgId}`);
    expect(urlOf('acme-org', 'team_readonly')).toBe(`https://github.com/organizations/acme-org/settings/installations/${readonlyId}`);
    expect(urlOf('Octocat', 'site_kit')).toBe(`https://github.com/settings/installations/${personalId}`);
    expect(urlOf('GitHub account (no repositories yet)', 'team')).toBe('https://github.com/settings/installations');
    expect(JSON.stringify(body.parts.map((p) => p.message))).not.toMatch(/\d{6,}|undefined|null/);
    expect(await installs(o.accountId)).toBe(4);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Audit: one account.disconnect_all row by the actor, each part's result and nothing else; each removal wrote its own row too.
    const rows = await audits(o.accountId, 'account.disconnect_all');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor).toBe(o.userId);
    expect(rows[0]!.payload).toEqual({
      parts: [{ part: 'model_key', result: 'disconnected' }, { part: 'vercel', result: 'disconnected' }, { part: 'hetzner', result: 'disconnected' }],
      installations_listed: 4,
    });
    for (const needle of ['CIPHER', 'FINGERPRINT', 'WRAPPED', 'acme-org', 'octocat']) expect(JSON.stringify(rows[0]!.payload), needle).not.toContain(needle);
    expect(await audits(o.accountId, 'model_connection.remove')).toHaveLength(1);
    expect(await audits(o.accountId, 'vercel_connection.remove')).toHaveLength(1);
    expect(await audits(o.accountId, 'machine_credential.removed')).toHaveLength(1);
    // The open windows are told: one change event per part, so Vercel, Runners and Model key refresh themselves.
    const events = (await admin.query<{ type: string }>(`SELECT type FROM domain_events WHERE account_id = $1 AND type LIKE '%.changed' ORDER BY type`, [o.accountId])).rows.map((r) => r.type);
    expect(events).toEqual(['machine_credential.changed', 'model_connection.changed', 'vercel_connection.changed']);
  });

  it('with nothing connected every part says so, it is still 200, and no installation is invented', async () => {
    const o = await seedAccountWithMember(admin, { role: 'owner' });
    const body = (await (await call(o)).json()) as Body;
    expect(body.parts.map((p) => [p.part, p.result, p.message])).toEqual([
      ['model_key', 'not_connected', 'Nothing was connected.'],
      ['vercel', 'not_connected', 'Nothing was connected.'],
      ['hetzner', 'not_connected', 'Nothing was connected.'],
    ]);
    expect(body.installations).toEqual([]);
    expect((await audits(o.accountId, 'account.disconnect_all'))[0]!.payload).toMatchObject({ parts: [{ result: 'not_connected' }, { result: 'not_connected' }, { result: 'not_connected' }] });
  });

  it('an admin may; a member (insufficient_role), a token (session_required) and an old sign-in (reauth_required) may not, and none of those removes anything or writes a row', async () => {
    const o = await seedAccountWithMember(admin, { role: 'owner' });
    await connectAll(o, 'gate');
    const adminUser = randomUUID();
    await admin.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [adminUser, `${adminUser}@example.test`]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')`, [o.accountId, adminUser]);

    const asMember = await call({ accountId: o.accountId, userId: adminUser });
    expect([asMember.status, await code(asMember)]).toEqual([403, 'insufficient_role']);

    const plaintext = generateToken();
    await insertApiToken(appUserPool, { accountId: o.accountId, createdBy: o.userId, tokenHash: hashToken(plaintext), displayHint: displayHint(plaintext), scopes: ['read'], expiresAt: new Date(Date.now() + 86_400_000) });
    const viaToken = await call(plaintext);
    expect([viaToken.status, await code(viaToken)]).toEqual([403, 'session_required']);

    const stale = await call(o, 16 * 60 * 1000);
    expect([stale.status, await code(stale)]).toEqual([403, 'reauth_required']);

    expect([await modelKeys(o.accountId), await vercels(o.accountId), await hetzners(o.accountId)]).toEqual([1, 1, 1]);
    expect(await audits(o.accountId, 'account.disconnect_all')).toHaveLength(0);

    // Promoted to admin, and signed in just now, the same person can.
    await admin.query(`UPDATE account_members SET role = 'admin' WHERE account_id = $1 AND user_id = $2`, [o.accountId, adminUser]);
    expect((await call({ accountId: o.accountId, userId: adminUser })).status).toBe(200);
    expect(await modelKeys(o.accountId)).toBe(0);
  });

  it('a Hetzner token held for a server that is being deleted stays, says why in our words, and the other two parts still go', async () => {
    const o = await seedAccountWithMember(admin, { role: 'owner' });
    const credentialId = await connectAll(o, 'busy');
    const tokenId = (
      await admin.query<{ id: string }>(
        `INSERT INTO runner_provisioning_tokens (account_id, created_by, token_sha256, credential_mode, expires_at) VALUES ($1, $2, $3, 'subscription', now() + interval '1 day') RETURNING id`,
        [o.accountId, o.userId, 'a'.repeat(64)],
      )
    ).rows[0]!.id;
    await admin.query(`INSERT INTO managed_servers (account_id, kind, credential_id, name, status, provisioning_token_id, created_by) VALUES ($1, 'hetzner_cloud', $2, 'box', 'deleting', $3, $4)`, [o.accountId, credentialId, tokenId, o.userId]);
    const body = (await (await call(o)).json()) as Body;
    expect(body.parts.map((p) => [p.part, p.result])).toEqual([['model_key', 'disconnected'], ['vercel', 'disconnected'], ['hetzner', 'failed']]);
    expect(body.parts[2]!.message).toBe('A server is being deleted with this token. Wait for it to finish, then try again.');
    expect(body.parts[2]!.reason).toBe('credential_in_use');
    expect(body.parts.slice(0, 2).map((p) => p.reason)).toEqual([null, null]);
    // A token that is kept is not announced as changed.
    expect((await admin.query(`SELECT 1 FROM domain_events WHERE account_id = $1 AND type = 'machine_credential.changed'`, [o.accountId])).rows).toHaveLength(0);
    expect([await modelKeys(o.accountId), await vercels(o.accountId), await hetzners(o.accountId)]).toEqual([0, 0, 1]);
    expect((await audits(o.accountId, 'account.disconnect_all'))[0]!.payload).toMatchObject({ parts: [{ result: 'disconnected' }, { result: 'disconnected' }, { result: 'failed' }] });
  });

  it('a part that throws does not stop the next one, and its error text never reaches the person', async () => {
    const ran: string[] = [];
    const out = await runDisconnectAll([
      { id: 'model_key', label: 'Model key', remove: async () => { ran.push('model_key'); throw new Error('SECRET-UPSTREAM sk-ant-123'); } },
      { id: 'vercel', label: 'Vercel', remove: async () => { ran.push('vercel'); throw new NotFoundError('no connection'); } },
      { id: 'hetzner', label: 'Hetzner', remove: async () => { ran.push('hetzner'); } },
    ]);
    expect(ran).toEqual(['model_key', 'vercel', 'hetzner']);
    expect(out.map((o) => [o.part, o.result, o.message])).toEqual([
      ['model_key', 'failed', "Couldn't disconnect Model key, try again."],
      ['vercel', 'not_connected', 'Nothing was connected.'],
      ['hetzner', 'disconnected', 'Disconnected.'],
    ]);
    expect(JSON.stringify(out)).not.toMatch(/SECRET|sk-ant/);
  });

  it('allows 3 an hour per account: the fourth is 429 with Retry-After and removes nothing', async () => {
    const o = await seedAccountWithMember(admin, { role: 'owner' });
    for (let i = 0; i < 3; i++) expect((await call(o)).status).toBe(200);
    await connectAll(o, 'late');
    const fourth = await call(o);
    expect([fourth.status, await code(fourth)]).toEqual([429, 'rate_limited']);
    expect(Number(fourth.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await modelKeys(o.accountId)).toBe(1);
    expect(await audits(o.accountId, 'account.disconnect_all')).toHaveLength(3);
  });

  it('a second request for the same account while the first is still running is 429, and only one runs and is audited', async () => {
    const o = await seedAccountWithMember(admin, { role: 'owner' });
    await connectAll(o, 'race');
    // Hold the model key's row, so the first request stays inside its removal until this transaction ends.
    await admin.query('BEGIN');
    await admin.query(`SELECT 1 FROM model_connections WHERE account_id = $1 FOR UPDATE`, [o.accountId]);
    let first: Promise<Response>;
    try {
      first = call(o);
      await new Promise((r) => setTimeout(r, 400));
      const second = await call(o);
      expect([second.status, await code(second)]).toEqual([429, 'rate_limited']);
    } finally {
      await admin.query('COMMIT');
    }
    expect((await first).status).toBe(200);
    expect(await audits(o.accountId, 'account.disconnect_all')).toHaveLength(1);
    expect(await audits(o.accountId, 'model_connection.remove')).toHaveLength(1);
    // Once the first has finished, the guard is released.
    expect((await call(o)).status).toBe(200);
  });

  it('the account.disconnect_all action is the one the audit function accepts for this route (and an unlisted one is not)', async () => {
    const o = await seedAccountWithMember(admin, { role: 'owner' });
    await platformOpsPool.query(`SELECT audit_write_account_action($1, $2, 'account.disconnect_all', '{}'::jsonb)`, [o.accountId, o.userId]);
    await expect(platformOpsPool.query(`SELECT audit_write_account_action($1, $2, 'account.disconnect_everything', '{}'::jsonb)`, [o.accountId, o.userId])).rejects.toMatchObject({ code: '22023' });
  });
});
