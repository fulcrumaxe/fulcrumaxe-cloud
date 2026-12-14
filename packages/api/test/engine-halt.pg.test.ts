import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { insertApiToken } from '@fx/core/src/tokens/service.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { ENGINE_COMMAND_KINDS, signMachineJob, verifyMachineJob, type MachineJob } from '@fulcrumaxe/runner-protocol';
import { generateToken } from '../src/tokens/format.js';
import { hashToken } from '../src/tokens/resolve.js';
import { handleApiRequest } from '../src/handler.js';
import { runnerWorkKeyFor, setPendingHooks } from '@fx/core/src/pendingWork.js';
import { ROUTES } from '../src/routes/index.js';
import { readEngineRepos } from '@fx/core/src/engine/panels.js';
import { seedAccountWithMember, seedUser } from './helpers/seed.js';
import { insertRunner } from '@fx/db/test/helpers/runnerFixtures.js';
import { withTenant } from '@fx/db/src/withTenant.js';
import { sessionHaltStopper, type RunnerCloudDeps } from '@fx/runner-cloud';
import { engineHaltDeps } from '../src/routes/engine-halt.js';

interface Identity {
  accountId: string;
  userId: string;
}
interface ErrorBody {
  error: { code: string; message: string };
}

/**
 * Engine bridge EB-11a: the halt and clear routes through the real handler against real Postgres (RLS, the definer functions of 1031, audit_write).
 * Only a person clears a halt: an owner or admin on a session. L3: unauthenticated 401, another account 404, a member 403, a token 403.
 */
describe('EB-11a: engine halt routes', () => {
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

  async function call(identity: Identity | null, method: string, urlPath: string, body?: unknown, bearer?: string, headers: Record<string, string> = {}): Promise<Response> {
    const h = new Headers(headers);
    if (bearer) h.set('authorization', `Bearer ${bearer}`);
    else if (identity) h.set('cookie', `${SESSION_COOKIE_NAME}=${await signSession(identity)}`);
    h.set('content-type', 'application/json');
    const req = new Request(`http://localhost/api/v1${urlPath}`, { method, headers: h, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
    return handleApiRequest(req, appUserPool, platformOpsPool, ROUTES);
  }
  /** A session that signed in `ageMs` ago (its `sessionStart`), as a refresh of an old sign-in would still carry. */
  async function callAged(identity: Identity, ageMs: number, method: string, urlPath: string): Promise<Response> {
    const cookie = await signSession(identity, process.env, { now: () => Date.now() - ageMs });
    const req = new Request(`http://localhost/api/v1${urlPath}`, { method, headers: { cookie: `${SESSION_COOKIE_NAME}=${cookie}`, 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' });
    return handleApiRequest(req, appUserPool, platformOpsPool, ROUTES);
  }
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
  async function tokenFor(who: Identity, scopes: ('read' | 'work_items:write')[] = ['read']): Promise<string> {
    const plaintext = generateToken();
    await insertApiToken(appUserPool, { accountId: who.accountId, createdBy: who.userId, tokenHash: hashToken(plaintext), displayHint: 'fxat_...test', scopes, expiresAt: new Date(Date.now() + 86_400_000) });
    return plaintext;
  }
  async function fixture() {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const adminUser = await addMember(owner.accountId, 'admin');
    const member = await addMember(owner.accountId, 'member');
    const repoId = await seedRepo(owner.accountId);
    const other = await seedAccountWithMember(admin, { role: 'owner' });
    return { owner, adminUser, member, repoId, other };
  }
  const audits = async (accountId: string) =>
    (await admin.query<{ action: string; actor: string; payload: Record<string, unknown> }>(`SELECT action, actor, payload FROM audit_log WHERE account_id = $1 AND action LIKE 'engine_halt.%' ORDER BY created_at, id`, [accountId])).rows;
  const marker = async (repoId: string) =>
    (await admin.query<{ halted: boolean; halt_epoch: number }>(`SELECT halted_at IS NOT NULL AS halted, halt_epoch FROM engine_repo_controls WHERE repo_id = $1`, [repoId])).rows[0];
  const errOf = async (res: Response): Promise<ErrorBody> => (await res.json()) as ErrorBody;

  it('halt: an owner halts; the reply, the marker and one engine_halt.set audit row agree; a repeat is 200 with no epoch change and no second audit row', async () => {
    const f = await fixture();
    const res = await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ halt_epoch: 1, halted: true, applied: false });
    expect(await marker(f.repoId)).toEqual({ halted: true, halt_epoch: 1 });
    const rows = await audits(f.owner.accountId);
    expect(rows.map((r) => r.action)).toEqual(['engine_halt.set']);
    expect(rows[0]!.payload).toEqual({ repo_id: f.repoId, halt_epoch: 1 });

    const again = await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ halt_epoch: 1, halted: true, applied: false });
    expect(await marker(f.repoId)).toEqual({ halted: true, halt_epoch: 1 });
    expect(await audits(f.owner.accountId)).toHaveLength(1);
  });

  it('clear: an admin clears; the epoch stays; one engine_halt.cleared row; a clear when not halted is 200 and writes nothing; the next halt is epoch 2', async () => {
    const f = await fixture();
    await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`);
    const res = await call(f.adminUser, 'POST', `/engine/repos/${f.repoId}/halt/clear`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ halt_epoch: 1, halted: false });
    expect(await marker(f.repoId)).toEqual({ halted: false, halt_epoch: 1 });
    expect((await audits(f.owner.accountId)).map((r) => r.action)).toEqual(['engine_halt.set', 'engine_halt.cleared']);
    expect((await audits(f.owner.accountId))[1]!.actor).toContain(f.adminUser.userId);

    const idle = await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt/clear`);
    expect(idle.status).toBe(200);
    expect(await idle.json()).toEqual({ halt_epoch: 1, halted: false });
    expect(await audits(f.owner.accountId)).toHaveLength(2);

    const second = await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`);
    expect(await second.json()).toEqual({ halt_epoch: 2, halted: true, applied: false });
  });

  it('a halt and a clear that change something each wake the account\'s runner; a repeat halt and a clear when not halted do not', async () => {
    const sets: string[] = [];
    setPendingHooks({ store: { get: async () => null, set: async (key) => { sets.push(key); }, delete: async () => {} } });
    try {
      const f = await fixture();
      const wake = runnerWorkKeyFor(f.owner.accountId);
      const woken = async (): Promise<number> => {
        await new Promise((r) => setTimeout(r, 150)); // the wake is fired after the commit and not awaited
        return sets.filter((k) => k === wake).length;
      };
      expect((await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`)).status).toBe(200);
      expect(await woken()).toBe(1);
      expect((await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`)).status).toBe(200);
      expect(await woken(), 'a repeat halt changes nothing').toBe(1);
      expect((await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt/clear`)).status).toBe(200);
      expect(await woken()).toBe(2);
      expect((await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt/clear`)).status).toBe(200);
      expect(await woken(), 'a clear when not halted changes nothing').toBe(2);
      // A refused call (a plain member) wakes nothing.
      expect((await call(f.member, 'POST', `/engine/repos/${f.repoId}/halt`)).status).toBe(403);
      expect(await woken()).toBe(2);
    } finally {
      setPendingHooks(null);
    }
  });

  const both = (repoId: string): [string, string][] => [
    ['POST', `/engine/repos/${repoId}/halt`],
    ['POST', `/engine/repos/${repoId}/halt/clear`],
  ];

  it('L3: no credential is 401 on both routes', async () => {
    const f = await fixture();
    for (const [method, url] of both(f.repoId)) {
      const res = await call(null, method, url);
      expect(res.status, url).toBe(401);
    }
    expect(await marker(f.repoId)).toBeUndefined();
  });

  it('clear needs a recent sign-in: a session older than 10 minutes gets 403 reauth_required and the halt, its marker and the audit trail are untouched', async () => {
    const f = await fixture();
    await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`);
    for (const who of [f.owner, f.adminUser]) {
      const res = await callAged(who, 10 * 60_000 + 5_000, 'POST', `/engine/repos/${f.repoId}/halt/clear`);
      expect(res.status).toBe(403);
      expect((await errOf(res)).error.code).toBe('reauth_required');
    }
    expect(await marker(f.repoId)).toEqual({ halted: true, halt_epoch: 1 });
    expect((await audits(f.owner.accountId)).map((r) => r.action)).toEqual(['engine_halt.set']);
  });

  it('clear with a fresh sign-in passes (9 minutes old is inside the window), and the same old session can still halt: only the clear needs the recent sign-in', async () => {
    const f = await fixture();
    const old = await callAged(f.owner, 3_600_000, 'POST', `/engine/repos/${f.repoId}/halt`);
    expect(old.status).toBe(200);
    const res = await callAged(f.adminUser, 9 * 60_000, 'POST', `/engine/repos/${f.repoId}/halt/clear`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ halt_epoch: 1, halted: false });
    expect(await marker(f.repoId)).toEqual({ halted: false, halt_epoch: 1 });
  });

  it('the role and account checks come first and are unchanged: an old session of a member is 403 insufficient_role, of another account 404, a token still session_required', async () => {
    const f = await fixture();
    await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`);
    const member = await callAged(f.member, 3_600_000, 'POST', `/engine/repos/${f.repoId}/halt/clear`);
    expect(member.status).toBe(403);
    expect((await errOf(member)).error.code).toBe('insufficient_role');
    const other = await call(f.other, 'POST', `/engine/repos/${f.repoId}/halt/clear`);
    expect(other.status).toBe(404);
    const res = await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt/clear`, {}, await tokenFor(f.owner));
    expect((await errOf(res)).error.code).toBe('session_required');
    expect(await marker(f.repoId)).toEqual({ halted: true, halt_epoch: 1 });
  });

  it('L3: a plain member gets 403 on both routes, and nothing is written', async () => {
    const f = await fixture();
    await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`);
    for (const [method, url] of both(f.repoId)) {
      const res = await call(f.member, method, url);
      expect(res.status, url).toBe(403);
      expect((await errOf(res)).error.code).toBe('insufficient_role');
    }
    expect(await marker(f.repoId)).toEqual({ halted: true, halt_epoch: 1 });
    expect(await audits(f.owner.accountId)).toHaveLength(1);
  });

  it('only a person clears: an API token (any scope, even the owner\'s own) gets 403 session_required on both routes and the halt stands', async () => {
    const f = await fixture();
    await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`);
    for (const scopes of [['read'], ['read', 'work_items:write']] as ('read' | 'work_items:write')[][]) {
      const token = await tokenFor(f.owner, scopes);
      for (const [method, url] of both(f.repoId)) {
        const res = await call(f.owner, method, url, {}, token);
        expect(res.status, `${url} ${scopes}`).toBe(403);
        expect((await errOf(res)).error.code).toBe('session_required');
      }
    }
    expect(await marker(f.repoId)).toEqual({ halted: true, halt_epoch: 1 });
    expect((await audits(f.owner.accountId)).map((r) => r.action)).toEqual(['engine_halt.set']);
  });

  it('only a person clears: a runner or engine credential is not a way in (no bearer of that kind authenticates here), and no command kind names a halt', async () => {
    const f = await fixture();
    await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`);
    const runnerShaped = { signature: 'sig1=:AAAA:', 'signature-input': 'sig1=("@method");keyid="runner"', authorization: 'Runner AAAA' };
    for (const [method, url] of both(f.repoId)) {
      const res = await call(null, method, url, {}, undefined, runnerShaped);
      expect(res.status, url).toBe(401);
      const fakeToken = await call(null, method, url, {}, 'fxrt_' + 'a'.repeat(40));
      expect(fakeToken.status, url).toBe(401);
    }
    // The command channel (EB-8a) can carry only these kinds; none of them is, or can be added to, a halt or clear.
    expect([...ENGINE_COMMAND_KINDS].filter((k) => /halt|clear|kill/.test(k))).toEqual([]);
    expect(await marker(f.repoId)).toEqual({ halted: true, halt_epoch: 1 });
  });

  it('L3: another account\'s owner gets 404 on both routes for this repo, and creates no marker; a repo id that is not a uuid is 404 too', async () => {
    const f = await fixture();
    for (const [method, url] of both(f.repoId)) {
      const res = await call(f.other, method, url);
      expect(res.status, url).toBe(404);
    }
    for (const [method, url] of both('not-a-uuid')) expect((await call(f.owner, method, url)).status, url).toBe(404);
    for (const [method, url] of both(randomUUID())) expect((await call(f.owner, method, url)).status, url).toBe(404);
    expect(await marker(f.repoId)).toBeUndefined();
    expect(await audits(f.owner.accountId)).toEqual([]);
    expect(await audits(f.other.accountId)).toEqual([]);
  });

  it('a body with a field is refused (422) and changes nothing', async () => {
    const f = await fixture();
    const res = await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`, { halt_epoch: 9 });
    expect(res.status).toBe(422);
    expect(await marker(f.repoId)).toBeUndefined();
  });

  it('a halted repo refuses a decide-shaped insert at the database, and a clear lifts it (the route and the 1031 trigger agree)', async () => {
    const f = await fixture();
    const probe = 'eh_route_probe';
    await admin.query(`CREATE TABLE IF NOT EXISTS ${probe} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL, repo_id uuid NOT NULL)`);
    await admin.query(`DROP TRIGGER IF EXISTS ${probe}_halt ON ${probe}`);
    await admin.query(`CREATE TRIGGER ${probe}_halt BEFORE INSERT ON ${probe} FOR EACH ROW EXECUTE FUNCTION engine_decisions_refuse_halted()`);
    try {
      const insert = () => admin.query(`INSERT INTO ${probe} (account_id, repo_id) VALUES ($1, $2)`, [f.owner.accountId, f.repoId]);
      await expect(insert()).resolves.toBeDefined();
      await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`);
      await expect(insert()).rejects.toMatchObject({ code: 'HX409', message: 'engine_halted' });
      await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt/clear`);
      await expect(insert()).resolves.toBeDefined();
    } finally {
      await admin.query(`DROP TABLE IF EXISTS ${probe}`);
    }
  });

  describe('the repo list reads the halt (halted, halt_pending, halted_at, halt_epoch)', () => {
    /** Ticks the repo for the bridge and gives it a runner with a bridge session, so a `halt_applied` event has somewhere to land. */
    async function bridged(f: Awaited<ReturnType<typeof fixture>>, repoId = f.repoId, accountId = f.owner.accountId, userId = f.owner.userId) {
      await admin.query(`UPDATE repos SET execution_mode = 'runner_local', gh_owner = 'acme', gh_name = $2 WHERE id = $1`, [repoId, `w${repoId.slice(0, 8)}`]);
      await admin.query(`INSERT INTO engine_bridge_settings (account_id, watch_enabled) VALUES ($1, true) ON CONFLICT DO NOTHING`, [accountId]);
      await admin.query(`INSERT INTO engine_bridge_repos (account_id, repo_id) VALUES ($1, $2)`, [accountId, repoId]);
      const runnerId = randomUUID();
      await admin.query(`INSERT INTO runners (id, account_id, registered_by, public_key_jwk, jkt, credential_mode) VALUES ($1, $2, $3, '{"kty":"OKP","crv":"Ed25519","x":"AAAA"}', $4, 'subscription')`, [runnerId, accountId, userId, randomUUID().replace(/-/g, '').padEnd(43, 'k')]);
      const sessionId = randomUUID();
      await admin.query(
        `INSERT INTO engine_sessions (id, account_id, runner_id, repo_id, engine_instance_id, engine_version, session_kind, first_event_at, last_event_at, last_heard_at)
         VALUES ($1, $2, $3, $4, $5, '1.0.0', 'bridge', now(), now(), now())`,
        [sessionId, accountId, runnerId, repoId, randomUUID()],
      );
      return sessionId;
    }
    let seq = 0;
    const applied = (accountId: string, sessionId: string, epoch: number) =>
      admin.query(`INSERT INTO engine_events (session_id, seq, account_id, ts, kind, body) VALUES ($1, $2, $3, now(), 'halt_applied', $4::jsonb)`, [sessionId, ++seq, accountId, JSON.stringify({ halt_epoch: epoch, method: 'scope', survivors: 0 })]);
    const row = async (who: Identity, repoId: string) => {
      const res = await call(who, 'GET', '/engine/repos');
      expect(res.status).toBe(200);
      const body = (await res.json()) as { items: Array<Record<string, unknown>> };
      return body.items.find((i) => i.repo_id === repoId);
    };

    it('a repo never halted reads not halted, epoch 0, with no time', async () => {
      const f = await fixture();
      await bridged(f);
      expect(await row(f.owner, f.repoId)).toMatchObject({ halted: false, halt_pending: false, halted_at: null, halt_epoch: 0 });
    });

    it('a halted repo reads halted with its time and epoch; a halt sent before halt_applied is pending, and applied at its epoch it is not', async () => {
      const f = await fixture();
      const sessionId = await bridged(f);
      expect((await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`)).status).toBe(200);
      const pending = await row(f.member, f.repoId);
      expect(pending).toMatchObject({ halted: true, halt_pending: true, halt_epoch: 1 });
      expect(Date.now() - Date.parse(String(pending!.halted_at))).toBeLessThan(60_000);
      await applied(f.owner.accountId, sessionId, 1);
      expect(await row(f.member, f.repoId)).toMatchObject({ halted: true, halt_pending: false, halt_epoch: 1 });
    });

    it('an applied report of an older epoch does not cover a later halt: it is pending again', async () => {
      const f = await fixture();
      const sessionId = await bridged(f);
      await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`);
      await applied(f.owner.accountId, sessionId, 1);
      await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt/clear`);
      await call(f.adminUser, 'POST', `/engine/repos/${f.repoId}/halt`);
      expect(await row(f.owner, f.repoId)).toMatchObject({ halted: true, halt_pending: true, halt_epoch: 2 });
    });

    it('a cleared halt reads not halted and not pending; the epoch stays; the time is gone', async () => {
      const f = await fixture();
      await bridged(f);
      await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`);
      await call(f.adminUser, 'POST', `/engine/repos/${f.repoId}/halt/clear`);
      expect(await row(f.owner, f.repoId)).toMatchObject({ halted: false, halt_pending: false, halted_at: null, halt_epoch: 1 });
    });

    it('another account\'s halt is never visible: its repo is not listed, and a halt and an applied report of its own change nothing here', async () => {
      const f = await fixture();
      await bridged(f);
      const otherRepo = await seedRepo(f.other.accountId);
      const theirs = await bridged(f, otherRepo, f.other.accountId, f.other.userId);
      await call(f.other, 'POST', `/engine/repos/${otherRepo}/halt`);
      await applied(f.other.accountId, theirs, 1);
      expect(await row(f.owner, otherRepo)).toBeUndefined();
      expect(await row(f.owner, f.repoId)).toMatchObject({ halted: false, halt_pending: false, halt_epoch: 0 });
      expect(await row(f.other, otherRepo)).toMatchObject({ halted: true, halt_pending: false, halt_epoch: 1 });
      // A halt of this account reads as pending even though the other account's runner reported an epoch.
      await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`);
      expect(await row(f.owner, f.repoId)).toMatchObject({ halted: true, halt_pending: true });
    });

    it('a plain member can read the halt', async () => {
      const f = await fixture();
      await bridged(f);
      await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`);
      expect(await row(f.member, f.repoId)).toMatchObject({ halted: true, halt_pending: true, halt_epoch: 1 });
    });

    it('two halted repos of one account: a halt_applied report for repo A does not confirm repo B', async () => {
      const f = await fixture();
      const sessionA = await bridged(f);
      const repoB = await seedRepo(f.owner.accountId);
      await bridged(f, repoB);
      await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`);
      await call(f.owner, 'POST', `/engine/repos/${repoB}/halt`);
      await applied(f.owner.accountId, sessionA, 1);
      expect(await row(f.owner, f.repoId)).toMatchObject({ halted: true, halt_pending: false });
      expect(await row(f.owner, repoB)).toMatchObject({ halted: true, halt_pending: true });
    });

    it('a second repo of the same account that was never halted stays not halted, epoch 0, while the first is halted', async () => {
      const f = await fixture();
      await bridged(f);
      const repoB = await seedRepo(f.owner.accountId);
      await bridged(f, repoB);
      await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`);
      expect(await row(f.owner, f.repoId)).toMatchObject({ halted: true, halt_epoch: 1 });
      expect(await row(f.owner, repoB)).toMatchObject({ halted: false, halt_pending: false, halted_at: null, halt_epoch: 0 });
      const items = await readEngineRepos(admin);
      expect(items.filter((i) => i.repo_id === repoB)).toHaveLength(1);
      expect(items.find((i) => i.repo_id === repoB)).toMatchObject({ halted: false, halt_epoch: 0 });
    });

    const nameUser = (userId: string, name: string) => admin.query(`UPDATE users SET name = $2 WHERE id = $1`, [userId, name]);
    const by = async (who: Identity, repoId: string) => (await row(who, repoId))?.halted_by;

    it('a halt shows who set it as {id, display_name}; the body cannot choose it; a clear and a not-halted repo show null', async () => {
      const f = await fixture();
      await bridged(f);
      await nameUser(f.owner.userId, 'Olive Owner');
      await nameUser(f.adminUser.userId, 'Adam Admin');
      expect(await by(f.member, f.repoId)).toBeNull();
      // A body that names someone is refused outright, and nothing is halted.
      expect((await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`, { halted_by: f.adminUser.userId })).status).toBe(422);
      expect(await by(f.member, f.repoId)).toBeNull();
      expect((await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`)).status).toBe(200);
      expect(await by(f.member, f.repoId)).toEqual({ id: f.owner.userId, display_name: 'Olive Owner' });
      await call(f.adminUser, 'POST', `/engine/repos/${f.repoId}/halt/clear`);
      expect(await by(f.member, f.repoId)).toBeNull();
      await call(f.adminUser, 'POST', `/engine/repos/${f.repoId}/halt`);
      expect(await by(f.member, f.repoId)).toEqual({ id: f.adminUser.userId, display_name: 'Adam Admin' });
    });

    it('a second repo of the same account shows its own person, and a never-halted one shows none', async () => {
      const f = await fixture();
      await bridged(f);
      const repoB = await seedRepo(f.owner.accountId);
      await bridged(f, repoB);
      const repoC = await seedRepo(f.owner.accountId);
      await bridged(f, repoC);
      await nameUser(f.owner.userId, 'Olive Owner');
      await nameUser(f.adminUser.userId, 'Adam Admin');
      await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`);
      await call(f.adminUser, 'POST', `/engine/repos/${repoB}/halt`);
      expect(await by(f.member, f.repoId)).toEqual({ id: f.owner.userId, display_name: 'Olive Owner' });
      expect(await by(f.member, repoB)).toEqual({ id: f.adminUser.userId, display_name: 'Adam Admin' });
      expect(await by(f.member, repoC)).toBeNull();
      const items = await readEngineRepos(admin);
      expect(items.filter((i) => [f.repoId, repoB, repoC].includes(i.repo_id))).toHaveLength(3);
    });

    it('a user of a foreign account is never shown, even if the column holds one (read with row security out of the way)', async () => {
      const f = await fixture();
      await bridged(f);
      await nameUser(f.other.userId, 'Mallory Foreign');
      await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`);
      // The only way to plant a foreign id is the RLS-bypassing admin client.
      await admin.query(`UPDATE engine_repo_controls SET halted_by = $2 WHERE repo_id = $1`, [f.repoId, f.other.userId]);
      const rls = (await admin.query<{ bypass: boolean }>(`SELECT rolbypassrls OR rolsuper AS bypass FROM pg_roles WHERE rolname = current_user`)).rows[0]!.bypass;
      expect(rls).toBe(true);
      const mine = (await readEngineRepos(admin)).find((i) => i.repo_id === f.repoId);
      expect(mine).toMatchObject({ halted: true, halted_by: null });
      expect(JSON.stringify(await readEngineRepos(admin))).not.toContain('Mallory Foreign');
      // The foreign person's own account, halted by them, shows them there and only there.
      const otherRepo = await seedRepo(f.other.accountId);
      await bridged(f, otherRepo, f.other.accountId, f.other.userId);
      await call(f.other, 'POST', `/engine/repos/${otherRepo}/halt`);
      const all = await readEngineRepos(admin);
      expect(all.find((i) => i.repo_id === otherRepo)?.halted_by).toEqual({ id: f.other.userId, display_name: 'Mallory Foreign' });
      expect(all.find((i) => i.repo_id === f.repoId)?.halted_by).toBeNull();
    });

    it('with row security out of the way, another account\'s halted repo and applied report do not change this account\'s repo, and each repo reads its own', async () => {
      const f = await fixture();
      await bridged(f);
      const otherRepo = await seedRepo(f.other.accountId);
      const theirs = await bridged(f, otherRepo, f.other.accountId, f.other.userId);
      await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`);
      await call(f.other, 'POST', `/engine/repos/${otherRepo}/halt`);
      await applied(f.other.accountId, theirs, 1);
      const rls = (await admin.query<{ bypass: boolean }>(`SELECT rolbypassrls OR rolsuper AS bypass FROM pg_roles WHERE rolname = current_user`)).rows[0]!.bypass;
      expect(rls).toBe(true);
      const items = await readEngineRepos(admin);
      expect(items.find((i) => i.repo_id === f.repoId)).toMatchObject({ halted: true, halt_pending: true, halt_epoch: 1 });
      expect(items.find((i) => i.repo_id === otherRepo)).toMatchObject({ halted: true, halt_pending: false, halt_epoch: 1 });
    });
  });

  /**
   * D#587 bug 102: the halt of an engine session, through the real route, the real stopper of @fx/runner-cloud (real Ed25519 signature, the real definers) and the real repo list. The halt issues the session a stop
   * with the reason `halt` in its own transaction; the list counts the halt applied once that stop is done; a stopper that fails never undoes the halt.
   */
  describe('D#587 bug 102: a halt stops an engine session', () => {
    const jobKeys = generateKeyPairSync('ed25519');
    const keyring = { 'job-key-1': jobKeys.publicKey };
    const deps = (): RunnerCloudDeps => ({
      appUserPool, origin: 'https://runner.example.test', failRunnerLeases: null, surfaceOn: async () => true,
      engineCommandSigner: async () => ({ keyId: 'job-key-1', signMachineJob: (job: MachineJob) => signMachineJob(job, 'job-key-1', jobKeys.privateKey) }) as never,
    }) as unknown as RunnerCloudDeps;
    /** A repo placed on a machine that ran a session of it (a done start), as the start issuer and the runner's reply leave it. */
    async function placedSession(accountId: string, userId: string, repoId: string): Promise<{ runnerId: string; ghRepoId: number }> {
      await admin.query(`UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1`, [repoId]);
      const ghRepoId = Number((await admin.query<{ gh_repo_id: string }>('SELECT gh_repo_id FROM repos WHERE id = $1', [repoId])).rows[0]!.gh_repo_id);
      const runnerId = await insertRunner(admin, accountId, userId);
      await admin.query(`INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')`, [repoId, accountId, runnerId]);
      const id = randomUUID();
      const issued = new Date(Date.now() - 3_600_000);
      const job = signMachineJob({ v: 1, job_id: id, runner_id: runnerId, repo_gh_id: ghRepoId, requires_engine: 'any', issued_at: issued.toISOString(), expires_at: new Date(issued.getTime() + 25 * 60_000).toISOString(), kind: 'engine_session_start', args: { at_sha: 'e'.repeat(40), resume: false, operate_epoch: 1 } } as MachineJob, 'job-key-1', jobKeys.privateKey);
      await admin.query(
        `INSERT INTO machine_jobs (id, account_id, runner_id, repo_id, kind, job, state, issued_at, expires_at, delivered_at, ended_at, last_step, start_mode) VALUES ($1, $2, $3, $4, 'engine_session_start', $5::jsonb, 'done', $6, $7, $6, $8, 'done', 'created')`,
        [id, accountId, runnerId, repoId, JSON.stringify(job), issued, new Date(issued.getTime() + 25 * 60_000), new Date(issued.getTime() + 60_000)],
      );
      return { runnerId, ghRepoId };
    }
    const stops = async (repoId: string) =>
      (await admin.query<{ id: string; state: string; stop_reason: string | null; job: { job: MachineJob; key_id: string } }>(`SELECT id, state, stop_reason, job FROM machine_jobs WHERE repo_id = $1 AND kind = 'engine_session_stop' ORDER BY issued_at, id`, [repoId])).rows;
    const pending = async (who: Identity, repoId: string) => (await withTenant(appUserPool, who.accountId, who.userId, (c) => readEngineRepos(c, who.accountId))).find((i) => i.repo_id === repoId)?.halt_pending;
    const bridgeRow = (accountId: string, repoId: string) => admin.query('INSERT INTO engine_bridge_repos (account_id, repo_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [accountId, repoId]);
    afterEach(() => { delete engineHaltDeps.sessionHaltStop; });

    it('the halt issues one signed stop with the reason halt, in its own transaction; the list shows it pending until the stop is done; a repeat halt issues no second stop; a clear issues nothing', async () => {
      const f = await fixture();
      await bridgeRow(f.owner.accountId, f.repoId);
      const { runnerId, ghRepoId } = await placedSession(f.owner.accountId, f.owner.userId, f.repoId);
      engineHaltDeps.sessionHaltStop = () => sessionHaltStopper(deps());
      const res = await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ halt_epoch: 1, halted: true, applied: false });
      const rows = await stops(f.repoId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ state: 'issued', stop_reason: 'halt' });
      expect(verifyMachineJob(rows[0]!.job, keyring, runnerId)).toMatchObject({ kind: 'engine_session_stop', repo_gh_id: ghRepoId, args: { reason: 'halt' } });
      expect(await pending(f.owner, f.repoId)).toBe(true);

      expect((await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`)).status).toBe(200);
      expect(await stops(f.repoId)).toHaveLength(1);

      await admin.query(`UPDATE machine_jobs SET state = 'done', delivered_at = now(), last_progress_at = now(), last_seq = 1, last_step = 'session_stop', ended_at = now() WHERE id = $1`, [rows[0]!.id]);
      expect(await pending(f.owner, f.repoId)).toBe(false);
      expect(await pending(f.member, f.repoId)).toBe(false);

      expect((await callAged(f.adminUser, 60_000, 'POST', `/engine/repos/${f.repoId}/halt/clear`)).status).toBe(200);
      expect(await stops(f.repoId)).toHaveLength(1);
    });

    it('a repeat halt while the halt is not applied retries a stop that failed (one new stop, the runner woken); once a stop is done after the halt, a repeat issues nothing', async () => {
      const f = await fixture();
      await bridgeRow(f.owner.accountId, f.repoId);
      await placedSession(f.owner.accountId, f.owner.userId, f.repoId);
      engineHaltDeps.sessionHaltStop = () => sessionHaltStopper(deps());
      expect((await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`)).status).toBe(200);
      const first = await stops(f.repoId);
      expect(first).toHaveLength(1);
      // The machine could not stop it: the halt is still pending.
      await admin.query(`UPDATE machine_jobs SET state = 'failed', delivered_at = now(), last_progress_at = now(), last_seq = 1, last_step = 'admission', failure_code = 'vm_teardown_incomplete', ended_at = now() WHERE id = $1`, [first[0]!.id]);
      expect(await pending(f.owner, f.repoId)).toBe(true);
      expect((await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`)).status).toBe(200);
      const second = await stops(f.repoId);
      expect(second).toHaveLength(2);
      expect(second[1]).toMatchObject({ state: 'issued', stop_reason: 'halt' });
      expect((await audits(f.owner.accountId)).map((a) => a.action)).toEqual(['engine_halt.set']);
      // That one is done: applied, and a third press issues nothing.
      await admin.query(`UPDATE machine_jobs SET state = 'done', delivered_at = now(), last_progress_at = now(), last_seq = 1, last_step = 'session_stop', ended_at = now() WHERE id = $1`, [second[1]!.id]);
      expect(await pending(f.owner, f.repoId)).toBe(false);
      expect((await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`)).status).toBe(200);
      expect(await stops(f.repoId)).toHaveLength(2);
    });

    it('a repo with no session on its machine (a machine host, or never started) gets no stop: the halt reaches it through the pull, as before', async () => {
      const f = await fixture();
      await bridgeRow(f.owner.accountId, f.repoId);
      const runnerId = await insertRunner(admin, f.owner.accountId, f.owner.userId);
      await admin.query(`INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')`, [f.repoId, f.owner.accountId, runnerId]);
      engineHaltDeps.sessionHaltStop = () => sessionHaltStopper(deps());
      expect((await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`)).status).toBe(200);
      expect(await stops(f.repoId)).toEqual([]);
      expect(await marker(f.repoId)).toEqual({ halted: true, halt_epoch: 1 });
    });

    it('a stopper that fails, or a signer lookup that fails, never undoes the halt: the marker and its audit row commit, and the failed stop leaves no row', async () => {
      const f = await fixture();
      await bridgeRow(f.owner.accountId, f.repoId);
      await placedSession(f.owner.accountId, f.owner.userId, f.repoId);
      engineHaltDeps.sessionHaltStop = async () => async (client) => {
        await client.query(`INSERT INTO engine_bridge_settings (account_id, watch_enabled, operate_enabled) VALUES ($1, true, true) ON CONFLICT (account_id) DO NOTHING`, [f.owner.accountId]).catch(() => undefined);
        throw new Error('signing failed');
      };
      const res = await call(f.owner, 'POST', `/engine/repos/${f.repoId}/halt`);
      expect(res.status).toBe(200);
      expect(await marker(f.repoId)).toEqual({ halted: true, halt_epoch: 1 });
      expect((await audits(f.owner.accountId)).map((r) => r.action)).toEqual(['engine_halt.set']);
      expect(await stops(f.repoId)).toEqual([]);

      const g = await fixture();
      engineHaltDeps.sessionHaltStop = () => Promise.reject(new Error('worker unavailable'));
      expect((await call(g.owner, 'POST', `/engine/repos/${g.repoId}/halt`)).status).toBe(200);
      expect(await marker(g.repoId)).toEqual({ halted: true, halt_epoch: 1 });
    });
  });
});
