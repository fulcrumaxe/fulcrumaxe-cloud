import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { withTenant } from '@fx/db/src/withTenant.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { seedAccount, type SeedRefs } from '@fx/db/test/helpers/seed.js';
import { readMachineCapacity, readRepoMachines } from '@fx/runner-cloud';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any; // a decoded response body: its shape is what each test asserts

/**
 * The repo list says two separate things: `liveness` is the ENGINE's (when it last reported) and `machine` is the MACHINE's (the runner-presence rule the Machines list uses).
 * Every state of the pair is pinned here, with the Machines read as the oracle for "online".
 */
describe('[pg] the repo list: the machine\'s liveness apart from the engine\'s', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  let A: SeedRefs;
  let B: SeedRefs;
  let repo2: string;
  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);

  async function runner(account: SeedRefs, seenAgoS: number | null): Promise<string> {
    const id = randomUUID();
    await q(
      `INSERT INTO runners (id, account_id, registered_by, public_key_jwk, jkt, credential_mode, last_seen_at) VALUES ($1, $2, $3, '{"kty":"OKP","crv":"Ed25519","x":"AAAA"}', $4, 'subscription', CASE WHEN $5::float8 IS NULL THEN NULL ELSE now() - make_interval(secs => $5::float8) END)`,
      [id, account.accountId, account.userId, randomBytes(32).toString('base64url'), seenAgoS],
    );
    return id;
  }
  const engine = (account: SeedRefs, runnerId: string, repoId: string, heardAgoS: number) =>
    q(
      `INSERT INTO engine_sessions (account_id, runner_id, repo_id, engine_instance_id, engine_version, first_event_at, last_event_at, last_heard_at, last_heartbeat_at, session_kind)
       VALUES ($1, $2, $3, $4, '1.0.0', now() - interval '2 hours', now() - make_interval(secs => $5), now() - make_interval(secs => $5), now() - make_interval(secs => $5), 'engine')`,
      [account.accountId, runnerId, repoId, randomUUID(), heardAgoS],
    );
  const owner = (a: SeedRefs) => ({ accountId: a.accountId, userId: a.userId });
  async function list(a: SeedRefs) {
    const headers = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession(owner(a))}`, accept: 'application/json' });
    const res = await handleApiRequest(new Request('http://localhost/api/v1/engine/repos', { method: 'GET', headers }), appUserPool, platformOpsPool, ROUTES);
    expect(res.status).toBe(200);
    return ((await res.json()) as Json).items as Json[];
  }
  const byRepo = (items: Json[], id: string) => items.find((i) => i.repo_id === id);

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    process.env.FX_SESSION_SECRET = 's'.repeat(32);
    process.env.FX_CURSOR_KEY_V1 = randomBytes(32).toString('base64');
    A = await seedAccount(admin, randomUUID());
    B = await seedAccount(admin, randomUUID());
    repo2 = (await q(`INSERT INTO repos (account_id, installation_id, gh_repo_id, product, gh_owner, gh_name, execution_mode) VALUES ($1, NULL, 9203, 'web', 'acme', 'second', 'runner_local') RETURNING id`, [A.accountId])).rows[0].id;
    for (const [acct, repoId, ghId] of [[A, A.repoId, 9201], [A, repo2, 9203], [B, B.repoId, 9202]] as const) {
      if (repoId !== repo2) await q(`UPDATE repos SET execution_mode = 'runner_local', gh_repo_id = $2 WHERE id = $1`, [repoId, ghId]);
      await q(`INSERT INTO engine_bridge_repos (account_id, repo_id) VALUES ($1, $2)`, [acct.accountId, repoId]);
    }
    for (const acct of [A, B]) await q(`INSERT INTO engine_bridge_settings (account_id, watch_enabled) VALUES ($1, true)`, [acct.accountId]);
  });
  afterAll(async () => {
    delete process.env.FX_SESSION_SECRET;
    delete process.env.FX_CURSOR_KEY_V1;
    admin.release();
    await Promise.all([adminPool.end(), appUserPool.end(), platformOpsPool.end()]);
  });
  beforeEach(async () => {
    await q(`DELETE FROM project_placements WHERE account_id = ANY($1::uuid[])`, [[A.accountId, B.accountId]]);
    await q(`DELETE FROM engine_sessions WHERE account_id = ANY($1::uuid[])`, [[A.accountId, B.accountId]]);
    await q(`DELETE FROM runners WHERE account_id = ANY($1::uuid[])`, [[A.accountId, B.accountId]]);
  });

  it('machine online with the engine fresh: live and online', async () => {
    const r = await runner(A, 10);
    await engine(A, r, A.repoId, 20);
    expect(byRepo(await list(A), A.repoId)).toMatchObject({ liveness: 'live', machine: 'online' });
  });

  it('machine online with the engine stale (the staging case): the engine reads stale and the machine still reads online', async () => {
    const r = await runner(A, 10);
    await engine(A, r, A.repoId, 6 * 3600);
    expect(byRepo(await list(A), A.repoId)).toMatchObject({ liveness: 'stale', machine: 'online' });
  });

  it('machine offline: stale and offline, and it is offline just past the 120 s window and online just inside it', async () => {
    const r = await runner(A, 3600);
    await engine(A, r, A.repoId, 3600);
    expect(byRepo(await list(A), A.repoId)).toMatchObject({ liveness: 'stale', machine: 'offline' });
    await q(`UPDATE runners SET last_seen_at = now() - interval '130 seconds' WHERE id = $1`, [r]);
    expect(byRepo(await list(A), A.repoId)!.machine).toBe('offline');
    await q(`UPDATE runners SET last_seen_at = now() - interval '100 seconds' WHERE id = $1`, [r]);
    expect(byRepo(await list(A), A.repoId)!.machine).toBe('online');
    await q(`UPDATE runners SET last_seen_at = NULL WHERE id = $1`, [r]);
    expect(byRepo(await list(A), A.repoId)!.machine).toBe('offline');
  });

  it('no machine: a repo with no session and no placement, and one whose runner was removed, read none', async () => {
    expect(byRepo(await list(A), A.repoId)).toMatchObject({ liveness: 'never', machine: 'none' });
    const r = await runner(A, 10);
    await engine(A, r, A.repoId, 20);
    expect(byRepo(await list(A), A.repoId)!.machine).toBe('online');
    await q(`UPDATE runners SET revoked_at = now() WHERE id = $1`, [r]);
    expect(byRepo(await list(A), A.repoId)).toMatchObject({ liveness: 'runner_removed', machine: 'none' });
  });

  it('a second repo of the same account has its own machine: a placement wins over the session\'s runner, and nothing leaks between repos', async () => {
    const up = await runner(A, 5);
    const down = await runner(A, 7200);
    await engine(A, down, A.repoId, 7200); // repo 1's engine ran on the machine that is now down
    await engine(A, up, repo2, 30); // repo 2's engine ran on the one that is up
    let items = await list(A);
    expect(byRepo(items, A.repoId)!.machine).toBe('offline');
    expect(byRepo(items, repo2)!.machine).toBe('online');
    // Repo 1 is placed on the machine that is up: the placement, not its old session, says which machine it is.
    await q(`INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')`, [A.repoId, A.accountId, up]);
    items = await list(A);
    expect(byRepo(items, A.repoId)!.machine).toBe('online');
  });

  it('agrees with the Machines list, which is the oracle for online', async () => {
    const up = await runner(A, 5);
    const down = await runner(A, 7200);
    const repos: Array<[string, string]> = [[A.repoId, up], [repo2, down]];
    for (const [repoId, r] of repos) await q(`INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'auto')`, [repoId, A.accountId, r]);
    const caps = await withTenant(appUserPool, A.accountId, A.userId, (c) => readMachineCapacity(c, A.accountId, { now: new Date() }));
    const items = await list(A);
    for (const [repoId, r] of repos) expect(byRepo(items, repoId)!.machine, repoId).toBe(caps.find((m) => m.runner_id === r)!.live ? 'online' : 'offline');
  });

  it('is tenant-scoped: another account\'s live runner never makes this repo online, and a foreign account id reads nothing', async () => {
    const rb = await runner(B, 1);
    await engine(B, rb, B.repoId, 5);
    const ra = await runner(A, 7200);
    await engine(A, ra, A.repoId, 7200);
    expect(byRepo(await list(A), A.repoId)!.machine).toBe('offline');
    expect(byRepo(await list(B), B.repoId)!.machine).toBe('online');
    // Through the RLS-bypassing admin client, with account B's id, account A's repo has no machine; with A's id it is read.
    expect((await readRepoMachines(admin, B.accountId, [A.repoId])).get(A.repoId)).toBe('none');
    expect((await readRepoMachines(admin, A.accountId, [A.repoId])).get(A.repoId)).toBe('offline');
    expect([...(await readRepoMachines(admin, A.accountId, []))]).toEqual([]);
  });
});
