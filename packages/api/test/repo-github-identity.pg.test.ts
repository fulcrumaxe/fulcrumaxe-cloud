import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { withTenant } from '@fx/db/src/withTenant.js';
import { writeEngineAudit } from '@fx/db/src/engineAudit.js';
import { readMemberGithubUserId, readPersonalRepoIds, readRepoGithubIdentity, readRepoIdentityView } from '@fx/db/src/repoGithubIdentity.js';
import { readEngineRepos } from '@fx/core/src/engine/panels.js';
import { insertApiToken } from '@fx/core/src/tokens/service.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { insertRunner } from '@fx/db/test/helpers/runnerFixtures.js';
import { generateToken } from '../src/tokens/format.js';
import { hashToken } from '../src/tokens/resolve.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { engineSettingsDeps } from '../src/routes/engine.js';
import { seedAccountWithMember, seedUser } from './helpers/seed.js';

interface Identity {
  accountId: string;
  userId: string;
}
interface Body {
  error?: { code: string };
  [k: string]: unknown;
}

/**
 * D#845 ON-19a: the per-project GitHub identity through the real handler against real Postgres (RLS, the definer function of 1121, audit_write).
 * Fences under test: the role (owner or admin; a member 403), the credential (an API token 403, nothing 401), the repo's account (another account's repo 404),
 * the public-repo refusal (409) and the audit row (exactly one per real change, none for a repeat or a refusal).
 */
describe('ON-19a: GitHub identity setting', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  let seen: Map<string, 'private' | 'public' | 'unknown'>;
  let asked: string[];

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    process.env.FX_SESSION_SECRET = 's'.repeat(32);
  });
  beforeEach(() => {
    seen = new Map();
    asked = [];
    engineSettingsDeps.getVisibility = () => async (_account, repoId) => {
      asked.push(repoId);
      return seen.get(repoId) ?? 'private';
    };
  });
  afterAll(async () => {
    engineSettingsDeps.getVisibility = null;
    delete process.env.FX_SESSION_SECRET;
    admin.release();
    await Promise.all([adminPool.end(), platformOpsPool.end(), appUserPool.end()]);
  });

  async function call(identity: Identity | null, method: string, urlPath: string, body?: unknown, bearer?: string): Promise<Response> {
    const h = new Headers({ 'content-type': 'application/json' });
    if (bearer) h.set('authorization', `Bearer ${bearer}`);
    else if (identity) h.set('cookie', `${SESSION_COOKIE_NAME}=${await signSession(identity)}`);
    const req = new Request(`http://localhost/api/v1${urlPath}`, { method, headers: h, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
    return handleApiRequest(req, appUserPool, platformOpsPool, ROUTES);
  }
  const put = (who: Identity | null, repoId: string, github_identity: string, bearer?: string) => call(who, 'PUT', `/repos/${repoId}/github-identity`, { github_identity }, bearer);
  const json = async (res: Response): Promise<Body> => (await res.json()) as Body;
  async function addMember(accountId: string, role: 'admin' | 'member'): Promise<Identity> {
    const userId = randomUUID();
    await seedUser(admin, userId);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)`, [accountId, userId, role]);
    return { accountId, userId };
  }
  async function seedRepo(accountId: string): Promise<string> {
    const { rows } = await admin.query<{ id: string }>(`INSERT INTO repos (account_id, installation_id, gh_repo_id, product) VALUES ($1, NULL, $2, 'web') RETURNING id`, [accountId, Math.floor(Math.random() * 1e12)]);
    return rows[0]!.id;
  }
  /** A machine that serves the repo and has said which GitHub account is signed in on it (migration 1134's columns, written as the admin role). */
  async function serve(accountId: string, userId: string, repoId: string, report: { state: 'ok' | 'invalid' | null; id?: number; login?: string; place?: boolean }): Promise<string> {
    const runnerId = await insertRunner(admin, accountId, userId, { keepPlan: true });
    await admin.query(`INSERT INTO runner_facts (runner_id, account_id, os, arch, mem_gb_bucket, cpus, sandbox_engine) VALUES ($1, $2, 'linux', 'x64', 16, 8, 'os_sandbox')`, [runnerId, accountId]);
    if (report.state === 'ok') {
      await admin.query(`UPDATE runner_facts SET github_state = 'ok', github_user_id = $2, github_login = $3, github_scopes = ARRAY['repo', 'read:org'], github_reported_at = now() WHERE runner_id = $1`, [runnerId, report.id, report.login ?? 'octo-cat']);
    } else if (report.state === 'invalid') {
      await admin.query(`UPDATE runner_facts SET github_state = 'invalid', github_reported_at = now() WHERE runner_id = $1`, [runnerId]);
    }
    if (report.place !== false) await admin.query(`INSERT INTO project_placements (account_id, repo_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')`, [accountId, repoId, runnerId]);
    await admin.query(`INSERT INTO engine_sessions (id, account_id, runner_id, repo_id, engine_instance_id, engine_version) VALUES ($1, $2, $3, $4, $5, '1.0.0')`, [randomUUID(), accountId, runnerId, repoId, randomUUID()]);
    return runnerId;
  }
  const reportAs = (runnerId: string, id: number | null) =>
    admin.query(
      id === null
        ? `UPDATE runner_facts SET github_state = NULL, github_user_id = NULL, github_login = NULL, github_scopes = NULL, github_reported_at = NULL WHERE runner_id = $1`
        : `UPDATE runner_facts SET github_state = 'ok', github_user_id = $2, github_login = 'octo-cat', github_scopes = ARRAY['repo'], github_reported_at = now() WHERE runner_id = $1`,
      id === null ? [runnerId] : [runnerId, id],
    );
  const consent = async (repoId: string) => (await admin.query<{ uid: string | null; runner: string | null }>(`SELECT consent_github_user_id::text AS uid, consent_runner_id AS runner FROM repo_github_identity WHERE repo_id = $1`, [repoId])).rows[0];
  const setGithubId = (userId: string, id: number | null) => admin.query(`UPDATE users SET github_user_id = $2 WHERE id = $1`, [userId, id]);
  const nextId = () => 1_000_000 + Math.floor(Math.random() * 1e9);
  /** The owner is signed in to GitHub as `ghId`, and the machine that serves the repo says the same. */
  async function fixture() {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const adminUser = await addMember(owner.accountId, 'admin');
    const member = await addMember(owner.accountId, 'member');
    const repoId = await seedRepo(owner.accountId);
    const other = await seedAccountWithMember(admin, { role: 'owner' });
    const ghId = nextId();
    await setGithubId(owner.userId, ghId);
    await serve(owner.accountId, owner.userId, repoId, { state: 'ok', id: ghId });
    return { owner, adminUser, member, repoId, other, ghId };
  }
  const SHOWN = { github_login: 'octo-cat', github_scopes: ['repo', 'read:org'], github_invalid: false, restart_pending: false };
  const NOTHING = { github_login: null, github_scopes: null, github_invalid: false, restart_pending: false };
  const stored = async (repoId: string) => (await admin.query<{ identity: string }>(`SELECT identity FROM repo_github_identity WHERE repo_id = $1`, [repoId])).rows[0]?.identity;
  const audits = async (accountId: string) =>
    (await admin.query<{ actor: string; payload: Record<string, unknown> }>(`SELECT actor, payload FROM audit_log WHERE account_id = $1 AND action = 'project.github_identity_changed' ORDER BY created_at, id`, [accountId])).rows;

  it('reads app by default; an owner and an admin switch to personal and back, one audit row per real change and none for a repeat', async () => {
    const f = await fixture();
    const first = await call(f.member, 'GET', `/repos/${f.repoId}/github-identity`);
    expect(first.status).toBe(200);
    expect(await json(first)).toEqual({ github_identity: 'app', machine: null, ...SHOWN });

    expect((await put(f.owner, f.repoId, 'personal')).status).toBe(200);
    expect(await stored(f.repoId)).toBe('personal');
    expect((await put(f.owner, f.repoId, 'personal')).status).toBe(200);
    expect(await audits(f.owner.accountId)).toHaveLength(1);

    const back = await put(f.adminUser, f.repoId, 'app');
    expect(await json(back)).toEqual({ github_identity: 'app', machine: null, ...SHOWN, restart_pending: true });
    expect(await stored(f.repoId)).toBe('app');
    const rows = await audits(f.owner.accountId);
    expect(rows.map((r) => r.payload)).toEqual([
      { repo_id: f.repoId, github_identity: 'personal' },
      { repo_id: f.repoId, github_identity: 'app' },
    ]);
    expect(rows[1]!.actor).toContain(f.adminUser.userId);
  });

  it('a plain member gets 403 insufficient_role, and nothing is written', async () => {
    const f = await fixture();
    const res = await put(f.member, f.repoId, 'personal');
    expect(res.status).toBe(403);
    expect((await json(res)).error?.code).toBe('insufficient_role');
    expect(asked, 'refused before GitHub is asked anything').toEqual([]);
    expect(await stored(f.repoId)).toBeUndefined();
    expect(await audits(f.owner.accountId)).toHaveLength(0);
  });

  it('an API token (any owner token) gets 403 session_required, and nothing is written; no credential is 401', async () => {
    const f = await fixture();
    const plaintext = generateToken();
    await insertApiToken(appUserPool, { accountId: f.owner.accountId, createdBy: f.owner.userId, tokenHash: hashToken(plaintext), displayHint: 'fxat_...test', scopes: ['read', 'work_items:write'], expiresAt: new Date(Date.now() + 86_400_000) });
    const res = await put(f.owner, f.repoId, 'personal', plaintext);
    expect(res.status).toBe(403);
    expect((await json(res)).error?.code).toBe('session_required');
    expect((await put(null, f.repoId, 'personal')).status).toBe(401);
    expect(await stored(f.repoId)).toBeUndefined();
    expect(await audits(f.owner.accountId)).toHaveLength(0);
    expect((await call(f.owner, 'GET', `/repos/${f.repoId}/github-identity`, undefined, plaintext)).status).toBe(200);
  });

  it('a public repo answers 409 personal_identity_public_repo; so does a repeat on a repo that turned public; going back to app is never refused', async () => {
    const f = await fixture();
    seen.set(f.repoId, 'public');
    const res = await put(f.owner, f.repoId, 'personal');
    expect(res.status).toBe(409);
    expect((await json(res)).error?.code).toBe('personal_identity_public_repo');
    expect(await stored(f.repoId)).toBeUndefined();
    expect(await audits(f.owner.accountId)).toHaveLength(0);

    seen.set(f.repoId, 'private');
    expect((await put(f.owner, f.repoId, 'personal')).status).toBe(200);
    seen.set(f.repoId, 'public');
    expect((await put(f.owner, f.repoId, 'personal')).status).toBe(409);
    expect((await put(f.owner, f.repoId, 'app')).status).toBe(200);
    expect(await stored(f.repoId)).toBe('app');
  });

  it('when GitHub does not say, personal is refused with 409 repo_visibility_unknown (fail closed)', async () => {
    const f = await fixture();
    seen.set(f.repoId, 'unknown');
    const res = await put(f.owner, f.repoId, 'personal');
    expect(res.status).toBe(409);
    expect((await json(res)).error?.code).toBe('repo_visibility_unknown');
    engineSettingsDeps.getVisibility = null;
    expect((await put(f.owner, f.repoId, 'personal')).status).toBe(409);
    expect(await stored(f.repoId)).toBeUndefined();
  });

  it("another account's repo is 404 on both routes, and GitHub is never asked about it", async () => {
    const f = await fixture();
    expect((await put(f.other, f.repoId, 'personal')).status).toBe(404);
    expect((await call(f.other, 'GET', `/repos/${f.repoId}/github-identity`)).status).toBe(404);
    expect((await put(f.other, 'not-a-uuid', 'personal')).status).toBe(404);
    expect(asked).toEqual([]);
    expect(await stored(f.repoId)).toBeUndefined();
  });

  it('a value that is not app or personal is a 422, and an extra key is refused', async () => {
    const f = await fixture();
    expect((await put(f.owner, f.repoId, 'both')).status).toBe(422);
    expect((await call(f.owner, 'PUT', `/repos/${f.repoId}/github-identity`, { github_identity: 'app', token: 'x' })).status).toBe(422);
  });

  it('the definer itself refuses a member, a platform_ops login and another account (a path that skipped the route still could not write)', async () => {
    const f = await fixture();
    const ask = (who: Identity, repo: string) => withTenant(appUserPool, who.accountId, who.userId, (c) => c.query(`SELECT * FROM repo_github_identity_set($1::uuid, 'personal')`, [repo]));
    await expect(ask(f.member, f.repoId)).rejects.toMatchObject({ code: '42501' });
    await expect(ask({ accountId: f.owner.accountId, userId: randomUUID() }, f.repoId)).rejects.toMatchObject({ code: '42501' });
    await expect(ask(f.other, f.repoId)).rejects.toMatchObject({ code: 'P0002' });
    await expect(platformOpsPool.query(`SELECT * FROM repo_github_identity_set($1::uuid, 'personal')`, [f.repoId])).rejects.toMatchObject({ code: '42501' }); // a plain platform_ops login holds no EXECUTE at all
    await expect(withTenant(appUserPool, f.owner.accountId, f.owner.userId, (c) => c.query(`INSERT INTO repo_github_identity (account_id, repo_id, identity) VALUES ($1, $2, 'personal')`, [f.owner.accountId, f.repoId]))).rejects.toBeTruthy();
    await expect(withTenant(appUserPool, f.owner.accountId, f.owner.userId, (c) => c.query(`SELECT * FROM repo_github_identity_set($1::uuid, 'root')`, [f.repoId]))).rejects.toMatchObject({ code: '22023' });
    // A session that names a runner is never a person, even for an owner of the account.
    await expect(
      withTenant(appUserPool, f.owner.accountId, f.owner.userId, async (c) => {
        await c.query(`SELECT set_config('app.runner_id', $1, true)`, [randomUUID()]);
        await c.query(`SELECT * FROM repo_github_identity_set($1::uuid, 'personal')`, [f.repoId]);
      }),
    ).rejects.toMatchObject({ code: '42501' });
    expect(await stored(f.repoId)).toBeUndefined();
  });

  it('1151 (PH-4.4 F4): the consent record is the session user and the placed machine; a spoofed GitHub id or runner argument is refused, a matching one is accepted, and the stored record never takes an argument', async () => {
    const f = await fixture();
    const runner = (await admin.query<{ runner_id: string }>(`SELECT runner_id FROM project_placements WHERE repo_id = $1`, [f.repoId])).rows[0]!.runner_id;
    const ask = (who: Identity, uid: number | null, run: string | null) => withTenant(appUserPool, who.accountId, who.userId, (c) => c.query(`SELECT * FROM repo_github_identity_set($1::uuid, 'personal', $2::bigint, $3::uuid)`, [f.repoId, uid, run]));
    // another member's GitHub id, or another machine, is refused
    await expect(ask(f.owner, f.ghId + 1, runner)).rejects.toMatchObject({ code: '42501' });
    await expect(ask(f.owner, f.ghId, randomUUID())).rejects.toMatchObject({ code: '42501' });
    await expect(ask(f.owner, f.ghId + 1, null)).rejects.toMatchObject({ code: '42501' });
    expect(await stored(f.repoId)).toBeUndefined();
    // an admin who has no GitHub id of their own cannot record the owner's id: the record is stored empty, so the binding check never passes for them
    await expect(ask(f.adminUser, f.ghId, runner)).rejects.toMatchObject({ code: '42501' });
    await ask(f.adminUser, null, null);
    expect(await consent(f.repoId)).toEqual({ uid: null, runner: null });
    // the arguments that match are accepted and the record is the derived one; NULL arguments give the same record
    await ask(f.owner, f.ghId, runner);
    expect(await consent(f.repoId)).toEqual({ uid: String(f.ghId), runner });
    await withTenant(appUserPool, f.owner.accountId, f.owner.userId, (c) => c.query(`SELECT * FROM repo_github_identity_set($1::uuid, 'app')`, [f.repoId]));
    await ask(f.owner, null, null);
    expect(await consent(f.repoId)).toEqual({ uid: String(f.ghId), runner });
    // a removed machine is no machine: the record is empty
    await admin.query(`UPDATE runners SET revoked_at = now() WHERE id = $1`, [runner]);
    await withTenant(appUserPool, f.owner.accountId, f.owner.userId, (c) => c.query(`SELECT * FROM repo_github_identity_set($1::uuid, 'app')`, [f.repoId]));
    await ask(f.owner, null, null);
    expect(await consent(f.repoId)).toEqual({ uid: null, runner: null });
  });

  it('the in-function fences each hold on their own: a platform_ops or agent_run_writer login that can run the function, and an inactive account', async () => {
    const f = await fixture();
    const asLogin = async (suffix: string, extraRole: string) => {
      const name = `fx_t_ident_${suffix}_${randomUUID().slice(0, 8)}`;
      await admin.query(`CREATE ROLE ${name} LOGIN IN ROLE app_user, ${extraRole}`);
      const url = new URL(process.env.API_DATABASE_URL_APP_USER!);
      url.username = name;
      const pool = createPool(url.toString());
      try {
        // A tenant is set, the owner is the person, and the function is executable (app_user): only the login's own membership can refuse.
        return await withTenant(pool, f.owner.accountId, f.owner.userId, (c) => c.query(`SELECT * FROM repo_github_identity_set($1::uuid, 'personal')`, [f.repoId])).then(
          () => null,
          (e: { code?: string; message?: string }) => e,
        );
      } finally {
        await pool.end();
        await admin.query(`DROP OWNED BY ${name}`);
        await admin.query(`DROP ROLE ${name}`);
      }
    };
    for (const [suffix, role] of [['ops', 'platform_ops'], ['writer', 'agent_run_writer']] as const) {
      const e = await asLogin(suffix, role);
      expect(e, role).toMatchObject({ code: '42501', message: expect.stringContaining('refused for a platform or runner session') });
    }
    await admin.query(`UPDATE accounts SET deleted_at = now() WHERE id = $1`, [f.owner.accountId]);
    try {
      await expect(withTenant(appUserPool, f.owner.accountId, f.owner.userId, (c) => c.query(`SELECT * FROM repo_github_identity_set($1::uuid, 'personal')`, [f.repoId]))).rejects.toMatchObject({
        code: '42501',
        message: expect.stringContaining('not an owner or admin of an active account'),
      });
    } finally {
      await admin.query(`UPDATE accounts SET deleted_at = NULL WHERE id = $1`, [f.owner.accountId]);
    }
    expect(await stored(f.repoId)).toBeUndefined();
  });

  it('the admin client with a foreign account id reads no row of the repo, and the second repo of the same account stays app', async () => {
    const f = await fixture();
    const second = await seedRepo(f.owner.accountId);
    await put(f.owner, f.repoId, 'personal');
    expect((await admin.query(`SELECT 1 FROM repo_github_identity WHERE account_id = $1 AND repo_id = $2`, [f.other.accountId, f.repoId])).rowCount).toBe(0);
    const seenByOther = await withTenant(appUserPool, f.other.accountId, f.other.userId, (c) => c.query(`SELECT 1 FROM repo_github_identity WHERE repo_id = $1`, [f.repoId]));
    expect(seenByOther.rowCount).toBe(0);
    expect(await json(await call(f.owner, 'GET', `/repos/${second}/github-identity`))).toEqual({ github_identity: 'app', machine: null, ...NOTHING });
    const list = (await json(await call(f.owner, 'GET', '/repos'))) as unknown as { data: Array<{ id: string; github_identity: string }> };
    expect(Object.fromEntries(list.data.map((r) => [r.id, r.github_identity]))).toEqual({ [f.repoId]: 'personal', [second]: 'app' });
    expect((await json(await call(f.owner, 'GET', `/repos/${f.repoId}`))).github_identity).toBe('personal');
  });

  it('every reader names the account on top of row security: through the RLS-bypassing client a foreign account id sees nothing', async () => {
    const f = await fixture();
    const second = await seedRepo(f.owner.accountId);
    await put(f.owner, f.repoId, 'personal');
    expect(await readRepoIdentityView(admin, f.other.accountId, f.repoId)).toBeNull();
    expect(await readRepoGithubIdentity(admin, f.other.accountId, f.repoId)).toBe('app');
    expect([...(await readPersonalRepoIds(admin, f.other.accountId, [f.repoId, second]))]).toEqual([]);
    expect(await readRepoGithubIdentity(admin, f.owner.accountId, f.repoId)).toBe('personal');
    expect([...(await readPersonalRepoIds(admin, f.owner.accountId, [f.repoId, second]))]).toEqual([f.repoId]);
    expect(await readRepoIdentityView(admin, f.owner.accountId, second)).toEqual({ github_identity: 'app', machine: null, runnerId: null, github: { state: null, userId: null, login: null, scopes: null }, restartPending: false });
  });

  it('a failed audit write rolls the change back, and the machine name is the one the person gave the repo\'s runner', async () => {
    const f = await fixture();
    await expect(
      withTenant(appUserPool, f.owner.accountId, f.owner.userId, async (c) => {
        await c.query(`SELECT * FROM repo_github_identity_set($1::uuid, 'personal')`, [f.repoId]);
        await writeEngineAudit(c, 'project.github_identity_changed', { repo_id: f.repoId, github_identity: 'personal', note: 'x' } as never);
      }),
    ).rejects.toBeTruthy();
    expect(await stored(f.repoId)).toBeUndefined();

    const runnerId = (await admin.query<{ runner_id: string }>(`SELECT runner_id FROM project_placements WHERE repo_id = $1`, [f.repoId])).rows[0]!.runner_id;
    await admin.query(`INSERT INTO runner_settings (runner_id, account_id, name) VALUES ($1, $2, 'Studio laptop')`, [runnerId, f.owner.accountId]);
    expect(await json(await call(f.owner, 'GET', `/repos/${f.repoId}/github-identity`))).toEqual({ github_identity: 'app', machine: 'Studio laptop', ...SHOWN });
  });

  it('the engine repo list carries the identity for the Team chip', async () => {
    const f = await fixture();
    await admin.query(`INSERT INTO engine_bridge_settings (account_id, watch_enabled) VALUES ($1, true) ON CONFLICT (account_id) DO UPDATE SET watch_enabled = true`, [f.owner.accountId]);
    await admin.query(`INSERT INTO engine_bridge_repos (account_id, repo_id) VALUES ($1, $2)`, [f.owner.accountId, f.repoId]);
    const read = () => withTenant(appUserPool, f.owner.accountId, f.owner.userId, (c) => readEngineRepos(c, f.owner.accountId));
    expect((await read())[0]!.github_identity).toBe('app');
    await put(f.owner, f.repoId, 'personal');
    expect((await read())[0]!.github_identity).toBe('personal');
  });
  it('cross-person: a machine signed in as someone else is refused 409 personal_identity_other_person; the same id with a different login is fine; the check names ids, not logins', async () => {
    const f = await fixture();
    // The admin is a different person: no GitHub id of their own.
    const noId = await put(f.adminUser, f.repoId, 'personal');
    expect(noId.status).toBe(409);
    expect((await json(noId)).error?.code).toBe('personal_identity_other_person');
    // The admin signs in with another GitHub account than the machine's: refused.
    await setGithubId(f.adminUser.userId, f.ghId + 1);
    const wrong = await put(f.adminUser, f.repoId, 'personal');
    expect(wrong.status).toBe(409);
    expect((await json(wrong)).error?.code).toBe('personal_identity_other_person');
    expect(await stored(f.repoId)).toBeUndefined();
    expect(await audits(f.owner.accountId)).toHaveLength(0);
    // The owner's account was renamed on GitHub: the stored login differs, the id is the same: accepted.
    await admin.query(`UPDATE users SET github_login = 'renamed-owner' WHERE id = $1`, [f.owner.userId]);
    expect((await put(f.owner, f.repoId, 'personal')).status).toBe(200);
    expect(await stored(f.repoId)).toBe('personal');
  });

  it('a login that matches but an id that does not is refused (the login is display only)', async () => {
    const f = await fixture();
    await setGithubId(f.adminUser.userId, f.ghId + 5);
    await admin.query(`UPDATE users SET github_login = 'octo-cat' WHERE id = $1`, [f.adminUser.userId]);
    const res = await put(f.adminUser, f.repoId, 'personal');
    expect(res.status).toBe(409);
    expect((await json(res)).error?.code).toBe('personal_identity_other_person');
    expect(await stored(f.repoId)).toBeUndefined();
  });

  it('no report, no serving machine, or a person without a GitHub id: 409 personal_identity_other_person; a refused token: 409 github_personal_invalid; going back to app is never checked', async () => {
    const f = await fixture();
    const unreported = await seedRepo(f.owner.accountId);
    await serve(f.owner.accountId, f.owner.userId, unreported, { state: null });
    const none = await seedRepo(f.owner.accountId);
    for (const repo of [unreported, none]) {
      const res = await put(f.owner, repo, 'personal');
      expect(res.status).toBe(409);
      expect((await json(res)).error?.code).toBe('personal_identity_other_person');
    }
    const refused = await seedRepo(f.owner.accountId);
    await serve(f.owner.accountId, f.owner.userId, refused, { state: 'invalid' });
    const bad = await put(f.owner, refused, 'personal');
    expect(bad.status).toBe(409);
    expect((await json(bad)).error?.code).toBe('github_personal_invalid');
    expect(await json(await call(f.owner, 'GET', `/repos/${refused}/github-identity`))).toEqual({ github_identity: 'app', machine: null, github_login: null, github_scopes: null, github_invalid: true, restart_pending: false });
    await setGithubId(f.owner.userId, null);
    expect((await put(f.owner, f.repoId, 'personal')).status).toBe(409);
    expect((await put(f.owner, f.repoId, 'app')).status).toBe(200);
    expect(await stored(f.repoId)).toBe('app');
  });

  it("tenancy: the serving machine is the repo's own, another repo's machine of the same account never counts, and a foreign account's machine and users are invisible", async () => {
    const f = await fixture();
    // A second repo of the same account is served by a machine signed in as the owner; the first repo's machine is signed in as somebody else.
    const second = await seedRepo(f.owner.accountId);
    await serve(f.owner.accountId, f.owner.userId, second, { state: 'ok', id: f.ghId });
    const first = await seedRepo(f.owner.accountId);
    await serve(f.owner.accountId, f.owner.userId, first, { state: 'ok', id: f.ghId + 99 });
    expect((await put(f.owner, first, 'personal')).status).toBe(409);
    expect((await put(f.owner, second, 'personal')).status).toBe(200);
    // Through the RLS-bypassing client with a foreign account id: no machine, no member id.
    expect((await readRepoIdentityView(admin, f.other.accountId, second))).toBeNull();
    expect(await readMemberGithubUserId(admin, f.other.accountId, f.owner.userId)).toBeNull();
    expect(await readMemberGithubUserId(admin, f.owner.accountId, f.owner.userId)).toBe(String(f.ghId));
    // The other account's owner is refused before any identity is looked at: the repo is not theirs.
    expect((await put(f.other, second, 'personal')).status).toBe(404);
  });

  describe('the serving machine is the placement, and the consent is bound to it', () => {
    const refused = async (res: Response) => {
      expect(res.status).toBe(409);
      expect((await json(res)).error?.code).toBe('personal_identity_other_person');
    };
    const placedRunner = async (repoId: string) => (await admin.query<{ runner_id: string }>(`SELECT runner_id FROM project_placements WHERE repo_id = $1`, [repoId])).rows[0]!.runner_id;
    it("a move onto another machine that has not reported yet is refused, even though the newest engine session still names the admin's old machine", async () => {
      const f = await fixture();
      // Member B's machine has not reported yet: the admin (f.owner) moves the repo onto it and switches at once.
      const b = await serve(f.owner.accountId, f.owner.userId, await seedRepo(f.owner.accountId), { state: null, place: false });
      await admin.query(`UPDATE project_placements SET runner_id = $2 WHERE repo_id = $1`, [f.repoId, b]);
      await refused(await put(f.owner, f.repoId, 'personal'));
      // B's machine then reports someone else's id: still refused.
      await reportAs(b, f.ghId + 7);
      await refused(await put(f.owner, f.repoId, 'personal'));
      expect(await stored(f.repoId)).toBeUndefined();
    });
    it("no placement, or a removed placed machine, is refused although an engine session reports the caller's own id", async () => {
      const f = await fixture();
      const unplaced = await seedRepo(f.owner.accountId);
      await serve(f.owner.accountId, f.owner.userId, unplaced, { state: 'ok', id: f.ghId, place: false });
      await refused(await put(f.owner, unplaced, 'personal'));
      await admin.query(`UPDATE runners SET revoked_at = now() WHERE id = $1`, [await placedRunner(f.repoId)]);
      await refused(await put(f.owner, f.repoId, 'personal'));
      expect(await json(await call(f.owner, 'GET', `/repos/${f.repoId}/github-identity`))).toEqual({ github_identity: 'app', machine: null, ...NOTHING });
    });
    it('the switch records the consenting GitHub id and the placed machine; going back to the app clears both', async () => {
      const f = await fixture();
      const runner = await placedRunner(f.repoId);
      expect((await put(f.owner, f.repoId, 'personal')).status).toBe(200);
      expect(await consent(f.repoId)).toEqual({ uid: String(f.ghId), runner });
      expect((await put(f.owner, f.repoId, 'app')).status).toBe(200);
      expect(await consent(f.repoId)).toEqual({ uid: null, runner: null });
      // The shape check: both or neither, and only while personal.
      await expect(admin.query(`UPDATE repo_github_identity SET consent_github_user_id = 5 WHERE repo_id = $1`, [f.repoId])).rejects.toBeTruthy();
      expect((await put(f.owner, f.repoId, 'personal')).status).toBe(200);
      await expect(admin.query(`UPDATE repo_github_identity SET consent_runner_id = NULL WHERE repo_id = $1`, [f.repoId])).rejects.toBeTruthy();
    });
    it("a move that commits while the switch is checking cannot be missed: the switch waits for the move's lock on the placement, then reads the new machine", async () => {
      const f = await fixture();
      const b = await serve(f.owner.accountId, f.owner.userId, await seedRepo(f.owner.accountId), { state: null, place: false });
      const mover = await adminPool.connect();
      try {
        await mover.query('BEGIN');
        await mover.query(`SELECT 1 FROM project_placements WHERE repo_id = $1 FOR UPDATE`, [f.repoId]);
        await mover.query(`UPDATE project_placements SET runner_id = $2 WHERE repo_id = $1`, [f.repoId, b]);
        const switching = put(f.owner, f.repoId, 'personal');
        // The switch is now blocked on the lock the move holds (it asks for a shared lock on the same row).
        let waiting = false;
        for (let i = 0; i < 100 && !waiting; i++) {
          waiting = ((await admin.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%project_placements%FOR SHARE%'`)).rowCount ?? 0) > 0;
          if (!waiting) await new Promise((r) => setTimeout(r, 50));
        }
        expect(waiting).toBe(true);
        await mover.query('COMMIT');
        await refused(await switching);
        expect(await stored(f.repoId)).toBeUndefined();
      } finally {
        await mover.query('ROLLBACK').catch(() => undefined);
        mover.release();
      }
    });
  });
});
