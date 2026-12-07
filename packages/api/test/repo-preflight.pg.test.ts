import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { insertApiToken } from '@fx/core/src/tokens/service.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { classicProtection, githubFake, pullRequestRule, type FakeSettings } from '@fx/core/test/repos/fixtures/githubPreflightFake.js';
import { generateToken } from '../src/tokens/format.js';
import { hashToken } from '../src/tokens/resolve.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { repoPreflightDeps, type PreflightHttp } from '../src/routes/repoPreflight.js';
import { seedAccountWithMember, seedUser } from './helpers/seed.js';

interface Identity {
  accountId: string;
  userId: string;
}
interface Check {
  id: string;
  status: string;
  message: string;
  link: string;
}
interface Body {
  error?: { code: string };
  checks?: Check[];
}

/**
 * D#893 G8: `POST /api/v1/repos/{id}/preflight` through the real handler against real Postgres (the tenant-scoped repo read). GitHub is the strict fake from the core tests, put behind the same one-method client the
 * production installation client offers: it holds one repository, answers 404 for any other, and refuses a path outside the three the preflight may read. What it cannot show: that GitHub's real answer to an
 * installation token with Metadata read carries `allow_squash_merge` (the check says `unknown` when it does not); that is for the staging run.
 */
describe('D#893 G8: repo preflight route', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  let opened: { repoId: string; owner: string; name: string }[];
  let settings: FakeSettings;

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    process.env.FX_SESSION_SECRET = 's'.repeat(32);
  });
  beforeEach(() => {
    opened = [];
    settings = {};
    repoPreflightDeps.open = async (target) => {
      opened.push(target);
      const gh = githubFake(settings);
      const http: PreflightHttp = {
        async request(req) {
          expect(req.method).toBe('GET');
          const m = /^\/repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(\/.*)?$/.exec(req.path);
          if (m === null) throw new Error(`the installation client refuses a path outside /repos/<owner>/<name>/: ${req.path}`);
          // The client was opened for one repository; a call for another is refused before a token is used.
          if (m[1] !== target.owner || m[2] !== target.name) throw new Error('path_refused');
          return gh.get({ owner: m[1]!, name: m[2]! }, m[3] ?? '');
        },
      };
      return http;
    };
  });
  afterAll(async () => {
    repoPreflightDeps.open = null;
    delete process.env.FX_SESSION_SECRET;
    admin.release();
    await Promise.all([adminPool.end(), platformOpsPool.end(), appUserPool.end()]);
  });

  async function post(identity: Identity | null, repoId: string, bearer?: string): Promise<Response> {
    const h = new Headers();
    if (bearer) h.set('authorization', `Bearer ${bearer}`);
    else if (identity) h.set('cookie', `${SESSION_COOKIE_NAME}=${await signSession(identity)}`);
    await admin.query("DELETE FROM rate_limit_windows WHERE bucket_key LIKE 'session%'");
    return handleApiRequest(new Request(`http://localhost/api/v1/repos/${repoId}/preflight`, { method: 'POST', headers: h }), appUserPool, platformOpsPool, ROUTES);
  }
  const json = async (res: Response): Promise<Body> => (await res.json()) as Body;
  async function addMember(accountId: string, role: 'admin' | 'member'): Promise<Identity> {
    const userId = randomUUID();
    await seedUser(admin, userId);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)`, [accountId, userId, role]);
    return { accountId, userId };
  }
  async function seedRepo(accountId: string, o: { installed?: boolean; fullName?: string | null } = {}): Promise<string> {
    let installationId: string | null = null;
    if (o.installed !== false) {
      installationId = randomUUID();
      await admin.query(`INSERT INTO installations (id, account_id, gh_installation_id, app_kind) VALUES ($1, $2, $3, 'team')`, [installationId, accountId, 8_000_000 + Math.floor(Math.random() * 1e6)]);
    }
    const [owner, name] = o.fullName === null ? [null, null] : (o.fullName ?? 'acme/site').split('/');
    const { rows } = await admin.query<{ id: string }>(
      `INSERT INTO repos (account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, $3, 'web', $4, $5) RETURNING id`,
      [accountId, installationId, Math.floor(Math.random() * 1e12), owner, name],
    );
    return rows[0]!.id;
  }
  const byId = (b: Body): Record<string, Check> => Object.fromEntries((b.checks ?? []).map((c) => [c.id, c]));

  it('answers the four checks for the account\'s own repo, for a plain member too, and reads only that repo', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const member = await addMember(owner.accountId, 'member');
    const repoId = await seedRepo(owner.accountId);
    const res = await post(member, repoId);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.checks!.map((c) => c.id)).toEqual(['squash_merge', 'discussions', 'branch_rulesets', 'classic_protection']);
    expect(body.checks!.map((c) => c.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect(opened).toEqual([{ repoId, owner: 'acme', name: 'site' }]);
  });

  it('reports what blocks the engine as fix, with the sentence and the link, and the 403 on classic protection as a soft unknown', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const repoId = await seedRepo(owner.accountId);
    settings = { allowSquash: false, hasDiscussions: false, rules: [pullRequestRule(1)], protection: 'admin_only' };
    const res = await post(owner, repoId);
    expect(res.status).toBe(200);
    const c = byId(await json(res));
    expect(c.squash_merge).toMatchObject({ status: 'fix', link: 'https://github.com/acme/site/settings' });
    expect(c.discussions!.status).toBe('fix');
    expect(c.branch_rulesets).toMatchObject({ status: 'fix', link: 'https://github.com/acme/site/settings/rules' });
    expect(c.classic_protection).toMatchObject({ status: 'unknown', link: 'https://github.com/acme/site/settings/branches' });
    expect(c.classic_protection!.message).toContain("couldn't check");
  });

  it('reads classic protection the App is allowed to see, and a 404 as no rule', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const repoId = await seedRepo(owner.accountId);
    settings = { protection: classicProtection({ approvals: 2 }) };
    expect(byId(await json(await post(owner, repoId))).classic_protection!.status).toBe('fix');
    settings = { protection: 'none' };
    expect(byId(await json(await post(owner, repoId))).classic_protection!.status).toBe('ok');
  });

  it('is a re-check: a fix the person made turns the check to ok on the next call', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const repoId = await seedRepo(owner.accountId);
    settings = { allowSquash: false };
    expect(byId(await json(await post(owner, repoId))).squash_merge!.status).toBe('fix');
    settings = { allowSquash: true };
    expect(byId(await json(await post(owner, repoId))).squash_merge!.status).toBe('ok');
  });

  it("another account's repo and a malformed id are 404 and GitHub is never asked", async () => {
    const mine = await seedAccountWithMember(admin, { role: 'owner' });
    const theirs = await seedAccountWithMember(admin, { role: 'owner' });
    const theirRepo = await seedRepo(theirs.accountId);
    for (const id of [theirRepo, 'not-a-uuid', randomUUID()]) {
      const res = await post(mine, id);
      expect(res.status).toBe(404);
    }
    expect(opened).toEqual([]);
  });

  it('a repo the App is not installed on is 409 no_installation, and GitHub is never asked', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const repoId = await seedRepo(owner.accountId, { installed: false });
    const res = await post(owner, repoId);
    expect(res.status).toBe(409);
    expect((await json(res)).error!.code).toBe('no_installation');
    expect(opened).toEqual([]);
  });

  it('a repo whose GitHub name is not known yet is a 503, not a read of a made-up path', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const repoId = await seedRepo(owner.accountId, { fullName: null });
    const res = await post(owner, repoId);
    expect(res.status).toBe(503);
    expect((await json(res)).error!.code).toBe('github_unavailable');
    expect(opened).toEqual([]);
  });

  it('is session only: an API token is 403 session_required and nothing at all is 401', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const repoId = await seedRepo(owner.accountId);
    const plaintext = generateToken();
    await insertApiToken(appUserPool, {
      accountId: owner.accountId,
      createdBy: owner.userId,
      tokenHash: hashToken(plaintext),
      displayHint: 'fxat_...test',
      scopes: ['read'],
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    const viaToken = await post(owner, repoId, plaintext);
    expect(viaToken.status).toBe(403);
    expect((await json(viaToken)).error!.code).toBe('session_required');
    expect((await post(null, repoId)).status).toBe(401);
    expect(opened).toEqual([]);
  });

  describe('when GitHub cannot be asked', () => {
    it('a deployment with no GitHub App is 503 github_app_not_configured', async () => {
      const owner = await seedAccountWithMember(admin, { role: 'owner' });
      const repoId = await seedRepo(owner.accountId);
      const saved = repoPreflightDeps.open;
      repoPreflightDeps.open = null;
      try {
        const res = await post(owner, repoId);
        expect(res.status).toBe(503);
        expect((await json(res)).error!.code).toBe('github_app_not_configured');
      } finally {
        repoPreflightDeps.open = saved;
      }
    });

    it('an installation that is gone, a missing App and a failed client each have one fixed answer, with no text of GitHub\'s', async () => {
      const owner = await seedAccountWithMember(admin, { role: 'owner' });
      const repoId = await seedRepo(owner.accountId);
      const cases: [Error, number, string][] = [
        [Object.assign(new Error('installationHttp: no_installation'), { reason: 'no_installation' }), 409, 'no_installation'],
        [Object.assign(new Error('not_configured (team)'), { name: 'AppCredentialsError' }), 503, 'github_app_not_configured'],
        [new Error('connect ECONNREFUSED 140.82.112.5:443 secret-token'), 503, 'github_unavailable'],
      ];
      for (const [err, status, code] of cases) {
        repoPreflightDeps.open = async () => {
          throw err;
        };
        const res = await post(owner, repoId);
        const text = JSON.stringify(await res.json());
        expect(res.status).toBe(status);
        expect(text).toContain(code);
        expect(text).not.toContain('ECONNREFUSED');
        expect(text).not.toContain('secret-token');
      }
    });

    it('a dropped connection mid-read is 503 github_unavailable, not a half answer', async () => {
      const owner = await seedAccountWithMember(admin, { role: 'owner' });
      const repoId = await seedRepo(owner.accountId);
      repoPreflightDeps.open = async () => ({
        async request() {
          throw new Error('socket hang up');
        },
      });
      const res = await post(owner, repoId);
      expect(res.status).toBe(503);
      expect((await json(res)).error!.code).toBe('github_unavailable');
    });
  });

  it('is limited per account: a loop gets 429 after ten calls in a minute', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const repoId = await seedRepo(owner.accountId);
    await admin.query("DELETE FROM rate_limit_windows WHERE bucket_key LIKE 'session%'");
    const cookie = `${SESSION_COOKIE_NAME}=${await signSession(owner)}`;
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      const res = await handleApiRequest(new Request(`http://localhost/api/v1/repos/${repoId}/preflight`, { method: 'POST', headers: { cookie } }), appUserPool, platformOpsPool, ROUTES);
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);
  });
});
