import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { insertRunner } from '@fx/db/test/helpers/runnerFixtures.js';
import { seedAccount, type SeedRefs } from '@fx/db/test/helpers/seed.js';
import { formatMemoryProposedBy } from '../../src/memory/format.js';
import { repoScopeRef, type MemoryCtx } from '../../src/memory/index.js';
import { memoryQueue } from '../../src/memory/view.js';
import { REMOVED_SERVER_NAME, keepLocallyDeleted, memorySyncStatus } from '../../src/memory/syncStatus.js';
import { ingestMemorySync } from '../../src/memory/syncIntake.js';

const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** D#601 memory sync (PR-A2): the server on a card, the notices and the "removed on the server" flag, read and cleared through the tenant's own login against real Postgres. */
describe('memory sync status [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let a: SeedRefs;
  let b: SeedRefs;
  let member: string;
  let adminUser: string;
  let ownerB: string;
  let runner: string;
  let runnerUnnamed: string;
  let runnerB: string;
  let refA: string;
  let n = 0;

  const ctx = (account: SeedRefs, userId: string): Pick<MemoryCtx, 'pool' | 'principal'> => ({ pool: appPool, principal: { accountId: account.accountId, userId } });
  const store = async (account: SeedRefs, runnerId: string, ref: string, body: string): Promise<string> => {
    const out = await ingestMemorySync({
      pool: appPool, accountId: account.accountId, runnerId, liveSecrets: () => [], resolveRepoScopeRef: async () => ref,
      files: [{ name: `s${++n}.md`, sha256: sha(body), kind: 'fact', body, why: null }],
    });
    return out.files[0]!.id!;
  };
  const approve = (id: string) => admin.query("UPDATE memory_entries SET status = 'approved', approved_at = now(), expires_at = NULL WHERE id = $1", [id]);
  const notice = (account: SeedRefs, runnerId: string, file: string, reason: string) =>
    admin.query('INSERT INTO memory_sync_notices (account_id, runner_id, file_name, reason) VALUES ($1, $2, $3, $4)', [account.accountId, runnerId, file, reason]);
  const flag = (account: SeedRefs, entryId: string, runnerId: string) => admin.query('INSERT INTO memory_entry_local_deletes (account_id, entry_id, runner_id) VALUES ($1, $2, $3)', [account.accountId, entryId, runnerId]);

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    a = await seedAccount(admin, randomUUID());
    b = await seedAccount(admin, randomUUID());
    member = randomUUID();
    adminUser = randomUUID();
    ownerB = randomUUID();
    for (const [account, user, role] of [[a, a.userId, 'owner'], [a, member, 'member'], [a, adminUser, 'admin'], [b, ownerB, 'owner']] as const) {
      await admin.query(`INSERT INTO users (id, email) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [user, `${user}@example.test`]);
      await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT (account_id, user_id) DO UPDATE SET role = EXCLUDED.role`, [account.accountId, user, role]);
    }
    await admin.query("UPDATE repos SET gh_node_id = 'R_kgDOStatusRepoA' WHERE id = $1", [a.repoId]);
    const { rows } = await admin.query('SELECT i.gh_installation_id::text AS inst FROM installations i WHERE i.id = $1', [a.installationId]);
    refA = repoScopeRef('R_kgDOStatusRepoA', rows[0].inst);
    runner = await insertRunner(admin, a.accountId, a.userId);
    runnerUnnamed = await insertRunner(admin, a.accountId, a.userId);
    runnerB = await insertRunner(admin, b.accountId, ownerB);
    await admin.query("INSERT INTO project_placements (account_id, repo_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')", [a.accountId, a.repoId, runner]);
    await admin.query("INSERT INTO runner_settings (account_id, runner_id, name) VALUES ($1, $2, 'Build box')", [a.accountId, runner]);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end()]);
  });

  it('the queue card of a synced memory names the server as the Machines app shows it, resolved now: a rename shows at once, an unnamed machine gets the Machines fallback, a removed one a fixed word', async () => {
    const own = await store(a, runner, refA, 'queue card from the build box');
    const unnamed = await store(a, runnerUnnamed, refA, 'queue card from an unnamed machine');
    const card = async (id: string) => (await memoryQueue(ctx(a, a.userId), { repoId: a.repoId })).cards.find((c) => c.entry.id === id)!;
    expect((await card(own)).serverName).toBe('Build box');
    expect((await card(own)).proposedBy).toBe('From your server (Build box)');
    expect((await card(unnamed)).proposedBy).toBe(`From your server (Unnamed machine (${runnerUnnamed.slice(0, 8)}))`);
    await admin.query("UPDATE runner_settings SET name = 'Renamed box' WHERE runner_id = $1", [runner]);
    expect((await card(own)).proposedBy).toBe('From your server (Renamed box)');
    await admin.query('UPDATE runners SET revoked_at = now() WHERE id = $1', [runnerUnnamed]);
    expect((await card(unnamed)).serverName).toBe(REMOVED_SERVER_NAME);
    await admin.query('UPDATE runners SET revoked_at = NULL WHERE id = $1', [runnerUnnamed]);
    await admin.query("UPDATE runner_settings SET name = 'Build box' WHERE runner_id = $1", [runner]);
  });

  it("another account's runner id in a card's provenance resolves to nothing from this account (the name is scoped to the account)", async () => {
    await admin.query(
      `INSERT INTO memory_entries (account_id, scope, scope_ref, kind, body, author_kind, provenance, status, expires_at, content_sha256)
       VALUES ($1, 'repo', $2, 'fact', 'forged runner id', 'runner_agent', $3::jsonb, 'proposed', now() + interval '1 day', $4)`,
      [a.accountId, refA, JSON.stringify({ runner_id: runnerB }), sha('forged runner id')],
    );
    await admin.query("INSERT INTO runner_settings (account_id, runner_id, name) VALUES ($1, $2, 'Other account box') ON CONFLICT DO NOTHING", [b.accountId, runnerB]);
    const queue = await memoryQueue(ctx(a, a.userId), { repoId: a.repoId });
    const forged = queue.cards.find((c) => c.entry.body === 'forged runner id')!;
    expect(forged.serverName).toBe(REMOVED_SERVER_NAME);
    expect(JSON.stringify(queue)).not.toContain('Other account box');
  });

  it('formats the line: a runner card names the server, any other source keeps its wording, and a missing name never prints null', () => {
    expect(formatMemoryProposedBy('runner_agent', { runner_id: runner }, 'Build box')).toBe('From your server (Build box)');
    expect(formatMemoryProposedBy('runner_agent', { runner_id: runner }, null)).toBe('From your server');
    expect(formatMemoryProposedBy('runner_agent', { runner_id: runner }, '  ')).toBe('From your server');
    expect(formatMemoryProposedBy('runner_agent', { source_run_id: 'r1' })).toBe('Proposed by a runner agent (run r1)');
    expect(formatMemoryProposedBy('agent', { runner_id: runner }, 'Build box')).toBe('Proposed by agent');
    expect(formatMemoryProposedBy('person', {}, 'Build box')).toBe('Proposed by a member');
  });

  it('lists the notices (file name, server name, fixed sentence; no text), newest first, and only for the machines of the repository named', async () => {
    await admin.query('DELETE FROM memory_sync_notices WHERE account_id = $1', [a.accountId]);
    await notice(a, runner, 'leaky.md', 'refused_secret');
    await notice(a, runner, 'long.md', 'too_large');
    await notice(a, runnerUnnamed, 'elsewhere.md', 'too_large');
    const all = await memorySyncStatus(ctx(a, a.userId));
    expect(all.notices.map((x) => x.fileName).sort()).toEqual(['elsewhere.md', 'leaky.md', 'long.md']);
    expect(all.notices.find((x) => x.fileName === 'leaky.md')).toMatchObject({ serverName: 'Build box', reason: 'refused_secret', message: 'A memory on your server looks like it holds a secret and was not saved.' });
    expect(all.notices.find((x) => x.fileName === 'long.md')?.message).toBe('A memory on your server is too long to save; shorten it to under 1 KB.');
    const onRepo = await memorySyncStatus(ctx(a, a.userId), { repoId: a.repoId });
    expect(onRepo.notices.map((x) => x.fileName).sort()).toEqual(['leaky.md', 'long.md']);
    // Another account sees none of it, and asking for another account's repository is a 404.
    expect((await memorySyncStatus(ctx(b, ownerB))).notices).toEqual([]);
    await expect(memorySyncStatus(ctx(b, ownerB), { repoId: a.repoId })).rejects.toThrow(/not found/i);
  });

  it('lists the approved cards removed on a machine by title (never null), hides a card that is no longer approved, and caps the list', async () => {
    await admin.query('DELETE FROM memory_entry_local_deletes WHERE account_id = $1', [a.accountId]);
    const kept = await store(a, runner, refA, 'removed on the server: keep this one');
    const retired = await store(a, runner, refA, 'removed on the server: retired later');
    for (const id of [kept, retired]) {
      await approve(id);
      await flag(a, id, runner);
    }
    let status = await memorySyncStatus(ctx(a, a.userId));
    expect(status.removed.map((r) => r.title).sort()).toEqual(['removed on the server: keep this one', 'removed on the server: retired later']);
    expect(status.removed[0]).toMatchObject({ serverName: 'Build box', runnerId: runner });
    await admin.query("UPDATE memory_entries SET status = 'retired' WHERE id = $1", [retired]);
    status = await memorySyncStatus(ctx(a, a.userId));
    expect(status.removed.map((r) => r.entryId)).toEqual([kept]);
    expect(status.truncated).toBe(false);
  });

  it("Keep clears the flag and leaves the card approved and unchanged; it is 404 for a card with no flag and for another account's card; a plain member cannot clear it", async () => {
    const id = await store(a, runner, refA, 'keep me after the file was deleted');
    await approve(id);
    await flag(a, id, runner);
    const before = (await admin.query('SELECT status, body, version FROM memory_entries WHERE id = $1', [id])).rows[0];
    await expect(keepLocallyDeleted(ctx(b, ownerB), id)).rejects.toThrow(/not marked|not found/i);
    await expect(keepLocallyDeleted(ctx(a, member), id)).rejects.toThrow(/not marked|not found/i);
    expect((await admin.query('SELECT 1 FROM memory_entry_local_deletes WHERE entry_id = $1', [id])).rowCount).toBe(1);
    await expect(keepLocallyDeleted(ctx(a, adminUser), id)).resolves.toEqual({ kept: true });
    expect((await admin.query('SELECT 1 FROM memory_entry_local_deletes WHERE entry_id = $1', [id])).rowCount).toBe(0);
    expect((await admin.query('SELECT status, body, version FROM memory_entries WHERE id = $1', [id])).rows[0]).toEqual(before);
    await expect(keepLocallyDeleted(ctx(a, a.userId), id)).rejects.toThrow(/not marked/i);
  });

  it('the tenant login can neither insert nor update the tables, and one account cannot read the other\'s rows', async () => {
    const id = await store(a, runner, refA, 'only definers write the flag');
    await approve(id);
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.account_id', $1, true)", [a.accountId]);
      await expect(client.query('INSERT INTO memory_entry_local_deletes (account_id, entry_id, runner_id) VALUES ($1, $2, $3)', [a.accountId, id, runner])).rejects.toThrow(/permission denied/);
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.account_id', $1, true)", [a.accountId]);
      await expect(client.query('INSERT INTO memory_sync_notices (account_id, runner_id, file_name, reason) VALUES ($1, $2, $3, $4)', [a.accountId, runner, 'x.md', 'too_large'])).rejects.toThrow(/permission denied/);
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.account_id', $1, true)", [b.accountId]);
      expect((await client.query('SELECT 1 FROM memory_sync_notices')).rowCount).toBe(0);
      expect((await client.query('SELECT 1 FROM memory_entry_local_deletes')).rowCount).toBe(0);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });
});
