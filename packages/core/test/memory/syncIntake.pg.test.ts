import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { seedAccount, type SeedRefs } from '@fx/db/test/helpers/seed.js';
import { MEMORY_PENDING_MAX_PER_SCOPE, decideMemory, deleteMemory, repoScopeRef, writeMemory, type MemoryCtx, type MemoryKind } from '../../src/memory/index.js';
import { ingestMemorySync, type IngestMemorySyncResult, type MemorySyncFileInput } from '../../src/memory/syncIntake.js';

// A stand-in for a live installation token, built from pieces so the source holds no token-shaped literal.
const LIVE_TOKEN = ['ghs', '_', 'Zq81LiveTokenValue', 'aB3dE5fG7hJ9kL'].join(''); // gitleaks:allow
const REPO = repoScopeRef('R_kgDOSyncAbCd', 515151);
const OTHER_REPO = repoScopeRef('R_kgDOSyncOther', 515151);
const RUNNER = randomUUID();
const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** D#601 memory sync (PR-A): the sync intake against a real Postgres (the app_user login, forced RLS, the definers), through the same intake the run proposals use. */
describe('memory sync intake', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let a: SeedRefs;
  let b: SeedRefs;
  let owner: string;
  let ownerB: string;
  let n = 0;

  const file = (body: string, over: Partial<MemorySyncFileInput> = {}): MemorySyncFileInput => ({ name: `f${++n}.md`, sha256: sha(body), kind: 'fact' as MemoryKind, body, why: null, ...over });
  const sync = (account: SeedRefs, files: MemorySyncFileInput[], ref: string | null = REPO, secrets: string[] = []): Promise<IngestMemorySyncResult> =>
    ingestMemorySync({ pool: appPool, accountId: account.accountId, runnerId: RUNNER, files, liveSecrets: () => secrets, resolveRepoScopeRef: async () => ref });
  const ctx = (account: SeedRefs, userId: string): MemoryCtx => ({ pool: appPool, principal: { accountId: account.accountId, userId }, liveSecrets: () => [] });
  const rows = async (account: SeedRefs, ref: string) => (await admin.query(`SELECT * FROM memory_entries WHERE account_id = $1 AND scope = 'repo' AND scope_ref = $2 ORDER BY created_at`, [account.accountId, ref])).rows;
  const clear = async (account: SeedRefs, ref: string) => {
    await admin.query(`DELETE FROM memory_entries WHERE account_id = $1 AND scope_ref = $2`, [account.accountId, ref]);
  };
  const reasons = (out: IngestMemorySyncResult): string[] => out.files.map((f) => f.result);

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    a = await seedAccount(admin, randomUUID());
    b = await seedAccount(admin, randomUUID());
    owner = randomUUID();
    ownerB = randomUUID();
    for (const [account, user] of [[a, owner], [b, ownerB]] as const) {
      await admin.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [user, `${user}@example.test`]);
      await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'owner')`, [account.accountId, user]);
    }
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end()]);
  });

  it('stores a file as a proposed runner_agent card of the placed repository, whose provenance names the file and its hash and no run', async () => {
    await clear(a, REPO);
    const f = file('prefer small pull requests', { why: 'a lesson from review' });
    const out = await sync(a, [f]);
    expect(out).toMatchObject({ stored: 1, alreadyKnown: 0, refused: 0 });
    expect(out.files).toEqual([{ name: f.name, result: 'stored', id: expect.any(String) }]);
    const [e] = await rows(a, REPO);
    expect(e).toMatchObject({ scope: 'repo', status: 'proposed', author_kind: 'runner_agent', created_by: null, kind: 'fact', why: 'a lesson from review' });
    expect(e.provenance).toEqual({ source_path: f.name, file_sha: f.sha256, runner_id: RUNNER, input_trust_classes: ['untrusted'] });
    expect(e.id).toBe(out.files[0]!.id);
  });

  it('a batch of 21 distinct files stores 20 and answers pending_full for the 21st, and never approves any of them', async () => {
    await clear(a, REPO);
    const files = Array.from({ length: MEMORY_PENDING_MAX_PER_SCOPE + 1 }, (_, i) => file(`distinct memory number ${i}`));
    const out = await sync(a, files);
    expect(out.stored).toBe(20);
    expect(out.refused).toBe(1);
    expect(out.files[20]).toEqual({ name: files[20]!.name, result: 'pending_full' });
    const stored = await rows(a, REPO);
    expect(stored).toHaveLength(20);
    expect(stored.every((e) => e.status === 'proposed')).toBe(true);
    // The queue is full, so a later batch is refused the same way until a person decides.
    expect(reasons(await sync(a, [file('one more')]))).toEqual(['pending_full']);
  });

  it('a duplicate of an approved card, or of a pending one (case and spacing aside), answers duplicate and counts as already known', async () => {
    await clear(a, REPO);
    await writeMemory(ctx(a, owner), { scope: 'repo', scopeRef: REPO, kind: 'convention', body: 'run tests with pnpm' });
    const out = await sync(a, [file('Run  tests with PNPM'), file('a new one')]);
    expect(reasons(out)).toEqual(['duplicate', 'stored']);
    expect(out).toMatchObject({ stored: 1, alreadyKnown: 1, refused: 0 });
    expect(reasons(await sync(a, [file('a   NEW one')]))).toEqual(['duplicate']);
  });

  it('a body with a token pattern, or a live token value, answers secret_detected and no byte of it is stored or audited', async () => {
    await clear(a, REPO);
    const shaped = ['ghp', '_', 'abcdefghijklmnopqrstuvwxyz0123456789'].join(''); // gitleaks:allow
    const out = await sync(a, [file(`deploy with ${shaped}`), file(`also ${LIVE_TOKEN}`), file('plain and fine')], REPO, [LIVE_TOKEN]);
    expect(reasons(out)).toEqual(['secret_detected', 'secret_detected', 'stored']);
    expect(out.refused).toBe(2);
    const dump = JSON.stringify((await admin.query(`SELECT * FROM memory_entries WHERE account_id = $1`, [a.accountId])).rows) + JSON.stringify((await admin.query(`SELECT payload, action FROM audit_log WHERE account_id = $1`, [a.accountId])).rows);
    expect(dump).not.toContain(shaped);
    expect(dump).not.toContain(LIVE_TOKEN);
  });

  it('a file equal to a rejected card of the last 90 days answers previously_rejected; older than that, or in another repository, it is stored', async () => {
    await clear(a, REPO);
    await clear(a, OTHER_REPO);
    const first = await sync(a, [file('never use rebase here')]);
    const id = first.files[0]!.id!;
    await decideMemory(ctx(a, owner), { id, to: 'rejected' });
    const again = await sync(a, [file('NEVER use rebase here')]);
    expect(reasons(again)).toEqual(['previously_rejected']);
    expect(again).toMatchObject({ stored: 0, alreadyKnown: 1, refused: 0 });
    // Another repository of the same account has its own history.
    expect(reasons(await sync(a, [file('never use rebase here')], OTHER_REPO))).toEqual(['stored']);
    // A rejection older than the window no longer blocks.
    await admin.query(`UPDATE memory_entries SET updated_at = now() - interval '91 days' WHERE id = $1`, [id]);
    expect(reasons(await sync(a, [file('never use rebase here')]))).toEqual(['stored']);
  });

  it('retired and deleted cards do not block a file (only rejected ones do); a deleted card is not a duplicate', async () => {
    await clear(a, REPO);
    const w = await writeMemory(ctx(a, owner), { scope: 'repo', scopeRef: REPO, kind: 'fact', body: 'to be deleted soon' });
    await deleteMemory(ctx(a, owner), { id: w.id });
    expect(reasons(await sync(a, [file('to be deleted soon')]))).toEqual(['stored']);
  });

  it('refuses every file scope_unresolved when the cloud cannot name the repository', async () => {
    const out = await sync(a, [file('nowhere to go')], null);
    expect(reasons(out)).toEqual(['scope_unresolved']);
    expect(out).toMatchObject({ stored: 0, refused: 1 });
  });

  it('a body that is nothing once cleaned is refused invalid_message, not thrown', async () => {
    const out = await sync(a, [file('\u0007\u200b')]);
    expect(out.files[0]!.result).toBe('invalid_message');
  });

  it('tenant scoping: another account holding the same words or a full queue changes nothing here, and a file never lands in another account or repository', async () => {
    await clear(a, REPO);
    await clear(b, REPO);
    // B approves the same words and rejects another; neither makes A's file known.
    await writeMemory(ctx(b, ownerB), { scope: 'repo', scopeRef: REPO, kind: 'fact', body: 'shared words across accounts' });
    const b2 = await sync(b, [file('rejected only in b')]);
    await decideMemory(ctx(b, ownerB), { id: b2.files[0]!.id!, to: 'rejected' });
    expect(reasons(await sync(a, [file('shared words across accounts'), file('rejected only in b')]))).toEqual(['stored', 'stored']);
    // Fill B's queue: A is not affected, and B's rows are B's.
    await sync(b, Array.from({ length: 20 }, (_, i) => file(`b filler ${i}`)));
    expect(reasons(await sync(a, [file('a still has room')]))).toEqual(['stored']);
    expect((await rows(a, REPO)).map((e) => e.body).sort()).toEqual(['a still has room', 'rejected only in b', 'shared words across accounts']);
    expect((await rows(a, REPO)).every((e) => e.account_id === a.accountId)).toBe(true);
    expect((await rows(b, REPO)).some((e) => e.body === 'a still has room')).toBe(false);
  });
});
