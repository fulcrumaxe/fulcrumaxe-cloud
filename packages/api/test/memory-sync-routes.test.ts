import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { insertRunner } from '@fx/db/test/helpers/runnerFixtures.js';
import { seedAccount, type SeedRefs } from '@fx/db/test/helpers/seed.js';
import { withTenant } from '@fx/core/src/tenancy/withTenant.js';
import { repoScopeRef } from '@fx/core/src/memory/index.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { handleApiRequest } from '../src/handler.js';
import { effectivePrincipals } from '../src/registry.js';
import { ROUTES } from '../src/routes/index.js';

const NODE = 'R_kgDOApiSync01';
const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

interface Identity {
  accountId: string;
  userId: string;
}

/** D#601 memory sync (PR-A2): the sync-status read, Keep, and the server name on the queue card, through the real dispatcher on real Postgres (forced row security). */
describe('D#601 memory sync routes', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  let a: SeedRefs;
  let b: SeedRefs;
  let aAdmin: Identity;
  let aMember: Identity;
  let bAdmin: Identity;
  let repoRef: string;
  let runner: string;
  let runnerB: string;

  async function addMember(accountId: string, role: 'admin' | 'member'): Promise<Identity> {
    const userId = randomUUID();
    await admin.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [userId, `${userId}@example.test`]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)`, [accountId, userId, role]);
    return { accountId, userId };
  }
  async function call(who: Identity | string, method: string, urlPath: string, body?: unknown) {
    const h = new Headers();
    if (typeof who === 'string') h.set('authorization', `Bearer ${who}`);
    else h.set('cookie', `${SESSION_COOKIE_NAME}=${await signSession(who)}`);
    if (body !== undefined) h.set('content-type', 'application/json');
    return handleApiRequest(new Request(`http://localhost/api/v1${urlPath}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), appUserPool, platformOpsPool, ROUTES);
  }
  const schemaOf = (operationId: string) => ROUTES.find((r) => r.operationId === operationId)!.responseSchema;
  const runnerCard = (accountId: string, runnerId: string, body: string): Promise<string> =>
    withTenant(appUserPool, accountId, async (c) => {
      const { rows } = await c.query<{ id: string }>(`SELECT memory_propose('repo', $1, 'fact', $2, NULL, 'runner_agent', $3::jsonb) AS id`, [
        repoRef, body, JSON.stringify({ source_path: 'a.md', file_sha: sha(body), runner_id: runnerId }),
      ]);
      return rows[0]!.id;
    });
  const approve = (id: string) => admin.query(`UPDATE memory_entries SET status = 'approved', approved_at = now(), expires_at = NULL WHERE id = $1`, [id]);

  beforeAll(async () => {
    process.env.FX_SESSION_SECRET = 's'.repeat(32);
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    a = await seedAccount(admin, randomUUID());
    b = await seedAccount(admin, randomUUID());
    aAdmin = await addMember(a.accountId, 'admin');
    aMember = await addMember(a.accountId, 'member');
    bAdmin = await addMember(b.accountId, 'admin');
    const inst = (await admin.query<{ g: string }>(`SELECT gh_installation_id::text AS g FROM installations WHERE id = $1`, [a.installationId])).rows[0]!.g;
    await admin.query(`UPDATE repos SET gh_node_id = $2, gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1`, [a.repoId, NODE]);
    repoRef = repoScopeRef(NODE, inst);
    runner = await insertRunner(admin, a.accountId, a.userId);
    runnerB = await insertRunner(admin, b.accountId, bAdmin.userId);
    await admin.query(`INSERT INTO runner_settings (account_id, runner_id, name) VALUES ($1, $2, 'Build box')`, [a.accountId, runner]);
    await admin.query(`INSERT INTO project_placements (account_id, repo_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')`, [a.accountId, a.repoId, runner]);
  });
  afterAll(async () => {
    delete process.env.FX_SESSION_SECRET;
    admin.release();
    await Promise.all([adminPool.end(), platformOpsPool.end(), appUserPool.end()]);
  });

  it('registers the two operations, session only, owner or admin', () => {
    for (const op of ['getMemorySyncStatus', 'keepMemoryRemovedOnServer']) {
      const entry = ROUTES.find((r) => r.operationId === op);
      expect(entry, op).toBeDefined();
      expect(effectivePrincipals(entry!), op).toEqual(['session']);
      expect(entry!.minRole, op).toBe('admin');
    }
  });

  it('the queue card of a runner-written memory carries server_name and the "From your server" line, and one of any other source carries null', async () => {
    const id = await runnerCard(a.accountId, runner, `card from the box ${randomUUID()}`);
    const other = await withTenant(appUserPool, a.accountId, async (c) => (await c.query<{ id: string }>(`SELECT memory_propose('repo', $1, 'fact', $2, NULL, 'import', '{"source_path":"CLAUDE.md"}'::jsonb) AS id`, [repoRef, `imported ${randomUUID()}`])).rows[0]!.id);
    const res = await call(aMember, 'GET', `/memory/queue?repo_id=${a.repoId}`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { cards: Array<{ entry: { id: string }; server_name: string | null; proposed_by: string }> };
    expect(schemaOf('getMemoryQueue').safeParse(json).success).toBe(true);
    expect(json.cards.find((c) => c.entry.id === id)).toMatchObject({ server_name: 'Build box', proposed_by: 'From your server (Build box)' });
    expect(json.cards.find((c) => c.entry.id === other)?.server_name).toBeNull();
  });

  it('GET sync-status is owner or admin only (a member 403; a token cannot reach it, which the registration test above pins) and answers the notices and the removed cards by name, never any text', async () => {
    await admin.query(`DELETE FROM memory_sync_notices WHERE account_id = $1`, [a.accountId]);
    await admin.query(`INSERT INTO memory_sync_notices (account_id, runner_id, file_name, reason) VALUES ($1, $2, 'leaky.md', 'refused_secret'), ($1, $2, 'long.md', 'too_large')`, [a.accountId, runner]);
    const id = await runnerCard(a.accountId, runner, `removed on the box ${randomUUID()}`);
    await approve(id);
    await admin.query(`INSERT INTO memory_entry_local_deletes (account_id, entry_id, runner_id) VALUES ($1, $2, $3)`, [a.accountId, id, runner]);
    expect((await call(aMember, 'GET', '/memory/sync-status')).status).toBe(403);
    const res = await call(aAdmin, 'GET', `/memory/sync-status?repo_id=${a.repoId}`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { notices: Array<{ file_name: string; reason: string; server_name: string; message: string }>; removed: Array<{ entry_id: string; server_name: string }>; truncated: boolean };
    expect(schemaOf('getMemorySyncStatus').safeParse(json).success).toBe(true);
    expect(json.notices.map((n) => `${n.file_name}:${n.reason}:${n.server_name}`).sort()).toEqual(['leaky.md:refused_secret:Build box', 'long.md:too_large:Build box']);
    expect(json.removed.map((r) => r.entry_id)).toEqual([id]);
    expect(json.truncated).toBe(false);
  });

  it("cross-account and cross-repo: another account's admin sees none of it and gets 404 for this repository; a repository with no placement shows no notices", async () => {
    expect(await (await call(bAdmin, 'GET', '/memory/sync-status')).json()).toEqual({ notices: [], removed: [], truncated: false });
    expect((await call(bAdmin, 'GET', `/memory/sync-status?repo_id=${a.repoId}`)).status).toBe(404);
    const other = randomUUID();
    await admin.query(`INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product) VALUES ($1, $2, $3, 777991, 'team')`, [other, a.accountId, a.installationId]);
    await admin.query(`UPDATE repos SET gh_node_id = 'R_kgDOApiSync02' WHERE id = $1`, [other]);
    const json = (await (await call(aAdmin, 'GET', `/memory/sync-status?repo_id=${other}`)).json()) as { notices: unknown[]; removed: unknown[] };
    expect(json.notices).toEqual([]);
    expect(json.removed).toEqual([]);
    void runnerB;
  });

  it('POST keep clears the mark (200 kept), leaves the memory approved, is 403 for a member, 404 for another account and 404 the second time; retire is the existing route and is unchanged', async () => {
    const id = await runnerCard(a.accountId, runner, `keep after delete ${randomUUID()}`);
    await approve(id);
    await admin.query(`INSERT INTO memory_entry_local_deletes (account_id, entry_id, runner_id) VALUES ($1, $2, $3)`, [a.accountId, id, runner]);
    expect((await call(aMember, 'POST', `/memory/${id}/keep`)).status).toBe(403);
    expect((await call(bAdmin, 'POST', `/memory/${id}/keep`)).status).toBe(404);
    const res = await call(aAdmin, 'POST', `/memory/${id}/keep`);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(schemaOf('keepMemoryRemovedOnServer').safeParse(json).success).toBe(true);
    expect(json).toEqual({ kept: true });
    expect((await admin.query(`SELECT status FROM memory_entries WHERE id = $1`, [id])).rows[0].status).toBe('approved');
    expect((await call(aAdmin, 'POST', `/memory/${id}/keep`)).status).toBe(404);
    expect((await call(aAdmin, 'POST', `/memory/${randomUUID()}/keep`)).status).toBe(404);
    expect(ROUTES.find((r) => r.operationId === 'revertMemory')).toBeDefined();
  });
});
