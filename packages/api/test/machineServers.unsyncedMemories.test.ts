import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { insertRunner } from '@fx/db/test/helpers/runnerFixtures.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { serverListSchema } from '../src/routes/machine-servers.js';
import { seedAccountWithMember, seedUser } from './helpers/seed.js';

const API = 'http://localhost/api/v1';
type Who = { accountId: string; userId: string };

/** D#601 memory sync (PR-A): the delete-server sheet's read. GET /machine-servers?repo_id= answers `unsynced_memories {count, as_of}` from the runner's own report, to an owner or admin only. */
describe('machine servers: unsynced memories', () => {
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

  const call = async (who: Who, path: string): Promise<Response> => {
    await admin.query("DELETE FROM rate_limit_windows WHERE bucket_key LIKE 'session%'");
    return handleApiRequest(new Request(`${API}${path}`, { headers: new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession(who)}` }) }), appUserPool, platformOpsPool, ROUTES);
  };
  const withRole = async (accountId: string, role: 'admin' | 'member'): Promise<Who> => {
    const userId = randomUUID();
    await seedUser(admin, userId);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)`, [accountId, userId, role]);
    return { accountId, userId };
  };
  /** A server of the account with its own runner, the repo placed on that runner, and the runner's report. */
  async function world(report: { count: number; ageMinutes: number } | null) {
    const o = await seedAccountWithMember(admin, { role: 'owner' });
    const repoId = randomUUID();
    await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, $3, 'team', 'acme', 'widgets')`, [repoId, o.accountId, Math.floor(Math.random() * 1e9) + 1]);
    const runnerId = await insertRunner(admin, o.accountId, o.userId);
    await admin.query('SET session_replication_role = replica');
    try {
      await admin.query(
        `INSERT INTO managed_servers (account_id, kind, credential_id, name, status, provisioning_token_id, created_by, runner_id) VALUES ($1, 'hetzner_cloud', $2, 'box', 'ready', $3, $4, $5)`,
        [o.accountId, randomUUID(), randomUUID(), o.userId, runnerId],
      );
    } finally {
      await admin.query('SET session_replication_role = DEFAULT');
    }
    await admin.query(`INSERT INTO project_placements (account_id, repo_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')`, [o.accountId, repoId, runnerId]);
    if (report !== null) await admin.query(`UPDATE runners SET memory_unsynced = $2, memory_unsynced_at = now() - make_interval(mins => $3) WHERE id = $1`, [runnerId, report.count, report.ageMinutes]);
    return { o, repoId, runnerId };
  }
  const list = async (who: Who, repoId: string) => {
    const res = await call(who, `/machine-servers?repo_id=${repoId}`);
    return { status: res.status, body: (await res.json()) as { servers: Array<Record<string, unknown>> } };
  };

  it('an owner and an admin get unsynced_memories {count, as_of} from the runner of the server, on the repo_id read and on the plain list', async () => {
    const w = await world({ count: 3, ageMinutes: 2 });
    const adminUser = await withRole(w.o.accountId, 'admin');
    for (const who of [w.o, adminUser]) {
      const { status, body } = await list(who, w.repoId);
      expect(status).toBe(200);
      expect(serverListSchema.safeParse(body).success).toBe(true);
      expect(body.servers).toHaveLength(1);
      const u = body.servers[0]!.unsynced_memories as { count: number; as_of: string };
      expect(u.count).toBe(3);
      expect(Math.abs(Date.now() - new Date(u.as_of).getTime() - 2 * 60_000)).toBeLessThan(30_000);
    }
    const plain = (await (await call(w.o, '/machine-servers')).json()) as { servers: Array<Record<string, unknown>> };
    expect(plain.servers[0]!.unsynced_memories).toMatchObject({ count: 3 });
  });

  it('a runner that never reported says so: count and as_of are null (the sheet then says it cannot tell), and a zero count is a zero, not null', async () => {
    const never = await world(null);
    expect((await list(never.o, never.repoId)).body.servers[0]!.unsynced_memories).toEqual({ count: null, as_of: null });
    const zero = await world({ count: 0, ageMinutes: 1 });
    expect((await list(zero.o, zero.repoId)).body.servers[0]!.unsynced_memories).toMatchObject({ count: 0 });
  });

  it('a plain member is refused the read (403) and so never sees the count; the key is absent from a view built for a member', async () => {
    const w = await world({ count: 5, ageMinutes: 1 });
    const plain = await withRole(w.o.accountId, 'member');
    const res = await call(plain, `/machine-servers?repo_id=${w.repoId}`);
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain('unsynced_memories');
    const { listServers } = await import('../src/machines/servers.js');
    const asMember = await listServers({ pool: appUserPool, principal: { accountId: w.o.accountId, userId: plain.userId, role: 'member' } });
    expect(asMember).toHaveLength(1);
    expect('unsynced_memories' in asMember[0]!).toBe(false);
  });

  it("another account's runner count never shows: each account sees its own server's report only", async () => {
    const a = await world({ count: 11, ageMinutes: 1 });
    const b = await world({ count: 22, ageMinutes: 1 });
    expect((await list(a.o, a.repoId)).body.servers.map((s) => (s.unsynced_memories as { count: number }).count)).toEqual([11]);
    expect((await list(b.o, b.repoId)).body.servers.map((s) => (s.unsynced_memories as { count: number }).count)).toEqual([22]);
    expect((await list(a.o, b.repoId)).body.servers).toEqual([]);
  });
});
