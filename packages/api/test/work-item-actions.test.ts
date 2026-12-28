import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { insertApiToken, type Scope } from '@fx/core/src/tokens/service.js';
import { createRecordingRunActionSignal } from '@fx/core/src/runActions/index.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { generateToken } from '../src/tokens/format.js';
import { hashToken } from '../src/tokens/resolve.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { runActionDeps } from '../src/routes/run-actions.js';
import { readReviewHold } from '@fx/core/src/work-items/reviewHold.js';
import { checkOrderDeps, queueActionDeps } from '../src/routes/work-item-actions.js';
import { CHECK_NOT_RUN_SANDBOX_CHANGES_SENTENCE, checkNotRunSandboxFixSentence, CHECK_NOT_RUN_SANDBOX_SENTENCE } from '@fx/core/src/work-items/checkFailure.js';
import { maxFixRounds } from '@fx/spend';
import { seedAccountWithMember, seedUser } from './helpers/seed.js';
import { withTenant } from '@fx/db/src/withTenant.js';
import { removeIntentRecent } from '@fx/core/src/work-items/queueIntent.js';
import { markBuildNeedsHuman, mergeQueue } from '@fx/pipeline';

interface Identity {
  accountId: string;
  userId: string;
}
interface ErrBody {
  error: { code: string; message: string; request_id: string };
}
interface Accepted {
  action_id: string;
  state: string;
}

let ghNumber = 500;
let discussionNumber = 900;

/**
 * Back to discussion, Treat as a feature and Close: POST /work-items/{id}/{back-to-discussion,treat-as-feature,close}
 * through the real dispatcher against real Postgres. Allowed paths, and every refusal (wrong role, a token, a live run,
 * an illegal stage, the wrong kind, an outsider's item, no repository, no issue, no Spec), each writing nothing.
 */
describe('work item actions: back to discussion, treat as a feature, close', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  const signal = createRecordingRunActionSignal();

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
    runActionDeps.getRunActionSignal = () => signal;
    signal.sent.length = 0;
  });
  afterEach(() => {
    runActionDeps.getRunActionSignal = () => null;
  });

  async function post(who: Identity | string, urlPath: string, extra: { headers?: Record<string, string>; body?: string } = {}): Promise<Response> {
    const h = new Headers(extra.headers ?? {});
    if (typeof who === 'string') h.set('authorization', `Bearer ${who}`);
    else h.set('cookie', `${SESSION_COOKIE_NAME}=${await signSession(who)}`);
    if (extra.body !== undefined) h.set('content-type', 'application/json');
    return handleApiRequest(new Request(`http://localhost/api/v1${urlPath}`, { method: 'POST', headers: h, body: extra.body }), appUserPool, platformOpsPool, ROUTES);
  }
  const person = (role: 'owner' | 'admin' | 'member') => seedAccountWithMember(admin, { role });
  const code = async (res: Response) => ((await res.json()) as ErrBody).error.code;
  async function tokenFor(who: Identity, scopes: Scope[]): Promise<string> {
    const plaintext = generateToken();
    await insertApiToken(appUserPool, {
      accountId: who.accountId,
      createdBy: who.userId,
      tokenHash: hashToken(plaintext),
      displayHint: 'fxat_...test',
      scopes,
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    return plaintext;
  }

  interface Seed {
    stage?: string;
    kind?: string;
    spec?: boolean;
    discussion?: boolean;
    provenance?: string;
    repo?: boolean;
    number?: boolean;
    /** The Spec stores a readable file list (default: it does not, as every Spec written before D#6 R4d-5a). */
    list?: boolean;
  }
  /** The pipeline's card for an issue: a work item with its discussion of `kind`, and (unless `spec` is false) one published Spec. */
  async function seed(accountId: string, over: Seed = {}): Promise<{ item: string; discussion: string | null }> {
    const item = randomUUID();
    const repo = over.repo === false ? null : randomUUID();
    if (repo) await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, $3, 'team', 'acme', 'widgets')`, [repo, accountId, Math.floor(Math.random() * 1_000_000_000) + 1]);
    const kind = over.kind ?? 'feature';
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, gh_number, provenance, stage) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [
      item,
      accountId,
      repo,
      kind,
      over.number === false ? null : ghNumber++,
      over.provenance ?? 'internal',
      over.stage ?? 'needs_human',
    ]);
    let discussion: string | null = null;
    if (over.discussion !== false) {
      discussion = randomUUID();
      await admin.query(`INSERT INTO discussions (id, account_id, number, kind, title, root_work_item_id, provenance, created_by_kind) VALUES ($1, $2, $3, $4, 't', $5, 'internal', 'user')`, [discussion, accountId, discussionNumber++, kind, item]);
      await admin.query('UPDATE work_items SET discussion_id = $1 WHERE id = $2', [discussion, item]);
    }
    if (over.spec !== false) {
      await admin.query(`INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 1, 'spec', encode(sha256(convert_to('spec', 'UTF8')), 'hex'), 'system', $3::jsonb)`, [accountId, item, JSON.stringify(over.list === true ? { acceptance_files: ['src/**'] } : {})]);
    }
    return { item, discussion };
  }
  async function seedRun(accountId: string, workItemId: string, status: string): Promise<void> {
    await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'executor', 'local', $4)`, [randomUUID(), accountId, workItemId, status]);
  }
  const one = async <T>(sql: string, params: unknown[]): Promise<T | undefined> => (await admin.query(sql, params)).rows[0] as T | undefined;
  const stageOf = async (item: string) => (await one<{ stage: string }>('SELECT stage FROM work_items WHERE id = $1', [item]))!.stage;
  const kindsOf = async (item: string, discussion: string) => ({
    card: (await one<{ kind: string }>('SELECT kind FROM work_items WHERE id = $1', [item]))!.kind,
    discussion: (await one<{ kind: string }>('SELECT kind FROM discussions WHERE id = $1', [discussion]))!.kind,
  });
  const count = async (sql: string, accountId: string) => Number((await admin.query<{ n: string }>(sql, [accountId])).rows[0]!.n);
  const requests = (a: string) => count('SELECT count(*) AS n FROM run_action_requests WHERE account_id = $1', a);
  const audits = (a: string) => count(`SELECT count(*) AS n FROM audit_log WHERE account_id = $1 AND action LIKE 'work_item.%'`, a);
  const transitions = (a: string) => count(`SELECT count(*) AS n FROM work_item_transitions WHERE account_id = $1`, a);
  /** The item is exactly as seeded: same stage, nothing requested, nothing audited, no transition, no signal. */
  async function expectUntouched(a: string, item: string, stage: string) {
    expect(await stageOf(item)).toBe(stage);
    expect(await requests(a)).toBe(0);
    expect(await audits(a)).toBe(0);
    expect(await transitions(a)).toBe(0);
    expect(signal.sent).toEqual([]);
  }

  describe('Re-spec (D#6 R4d-5b)', () => {
    const path = (id: string) => `/work-items/${id}/respec`;

    it.each([
      ['owner', 'spec_ready'],
      ['admin', 'needs_human'],
    ] as const)('an %s re-specs an item at %s whose Spec has no list: 202, one respec_work_item request and its signal, and NOTHING else is written (no stage move, no audit, no Spec)', async (role, stage) => {
      const p = await person(role);
      const { item } = await seed(p.accountId, { stage });
      const res = await post(p, path(item));
      expect(res.status).toBe(202);
      const body = (await res.json()) as Accepted;
      expect(body.state).toBe('accepted');
      expect(await one('SELECT 1 AS x FROM run_action_requests WHERE id = $1 AND kind = $2 AND target_id = $3', [body.action_id, 'respec_work_item', item])).toBeTruthy();
      expect(signal.sent).toEqual([{ actionId: body.action_id, accountId: p.accountId, kind: 'respec_work_item' }]);
      expect(await stageOf(item)).toBe(stage);
      expect(await audits(p.accountId)).toBe(0);
      expect(await transitions(p.accountId)).toBe(0);
      expect(Number((await one<{ n: string }>('SELECT count(*) AS n FROM spec_versions WHERE work_item_id = $1', [item]))!.n)).toBe(1);
    });

    it('a keyed repeat is the same action, and a second press while one is accepted is the same live request', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'spec_ready' });
      const first = (await (await post(p, path(item), { headers: { 'idempotency-key': 'k1' } })).json()) as Accepted;
      const again = (await (await post(p, path(item), { headers: { 'idempotency-key': 'k1' } })).json()) as Accepted;
      expect(again.action_id).toBe(first.action_id);
      expect(await requests(p.accountId)).toBe(1);
    });

    it('F11: an item whose newest Spec already has a readable list is 409 action_not_available and nothing is written', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'spec_ready', list: true });
      const res = await post(p, path(item));
      expect(res.status).toBe(409);
      expect(await code(res)).toBe('action_not_available');
      await expectUntouched(p.accountId, item, 'spec_ready');
    });

    it.each(['triaged', 'discussing', 'in_progress', 'pr_opened', 'merged', 'closed'])('an item at %s is 409 action_not_available', async (stage) => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage });
      const res = await post(p, path(item));
      expect(res.status).toBe(409);
      expect(await code(res)).toBe('action_not_available');
      await expectUntouched(p.accountId, item, stage);
    });

    it('a member is 403 insufficient_role, a token is 403 session_required, an external item is 403 external_requires_human, no repository is 409 no_repo; nothing is written', async () => {
      const m = await person('member');
      const mine = await seed(m.accountId, { stage: 'spec_ready' });
      const res = await post(m, path(mine.item));
      expect(res.status).toBe(403);
      expect(await code(res)).toBe('insufficient_role');
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'spec_ready' });
      const viaToken = await post(await tokenFor(p, ['read', 'runs:cancel']), path(item));
      expect(viaToken.status).toBe(403);
      expect(await code(viaToken)).toBe('session_required');
      expect(await code(await post(p, path((await seed(p.accountId, { stage: 'spec_ready', provenance: 'external' })).item)))).toBe('external_requires_human');
      expect(await code(await post(p, path((await seed(p.accountId, { stage: 'spec_ready', repo: false })).item)))).toBe('no_repo');
      expect(await requests(p.accountId)).toBe(0);
      expect(await requests(m.accountId)).toBe(0);
    });

    it.each(['pending', 'running', 'paused'])('a %s run on the item is 409 already_running', async (status) => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'needs_human' });
      await seedRun(p.accountId, item, status);
      const res = await post(p, path(item));
      expect(res.status).toBe(409);
      expect(await code(res)).toBe('already_running');
      await expectUntouched(p.accountId, item, 'needs_human');
    });

    it("a malformed, an unknown and another account's id all get the same 404", async () => {
      const a = await person('owner');
      const b = await person('owner');
      const foreign = (await seed(b.accountId, { stage: 'spec_ready' })).item;
      for (const id of ['not-a-uuid', randomUUID(), foreign]) expect((await post(a, path(id))).status, id).toBe(404);
    });
  });

  describe('Back to discussion', () => {
    const path = (id: string) => `/work-items/${id}/back-to-discussion`;

    it.each(['owner', 'admin'] as const)('an %s sends a Needs-a-person feature with a Spec back: 202, the stage is discussing, one transition, one audit row, one advance_work_item request, one signal', async (role) => {
      const p = await person(role);
      const { item } = await seed(p.accountId);
      const res = await post(p, path(item));
      expect(res.status).toBe(202);
      const body = (await res.json()) as Accepted;
      expect(body.state).toBe('accepted');
      expect(await stageOf(item)).toBe('discussing');
      const t = await one<{ from_stage: string; to_stage: string; source: string; source_ref: string }>('SELECT from_stage, to_stage, source, source_ref FROM work_item_transitions WHERE work_item_id = $1', [item]);
      expect(t).toMatchObject({ from_stage: 'needs_human', to_stage: 'discussing', source: 'control_plane' });
      expect(t!.source_ref).toMatch(/^back_to_discussion:/);
      const a = await one<{ actor: string; payload: Record<string, string> }>(`SELECT actor, payload FROM audit_log WHERE account_id = $1 AND action = 'work_item.sent_back'`, [p.accountId]);
      expect(a!.actor).toBe(p.userId);
      expect(a!.payload).toMatchObject({ work_item_id: item, from_stage: 'needs_human', to_stage: 'discussing' });
      expect(await one('SELECT 1 AS x FROM run_action_requests WHERE id = $1 AND kind = $2 AND target_id = $3', [body.action_id, 'advance_work_item', item])).toBeTruthy();
      expect(signal.sent).toEqual([{ actionId: body.action_id, accountId: p.accountId, kind: 'advance_work_item' }]);
    });

    it('the Spec stays published (the new panel and Spec supersede it); the item can be approved at discussing afterwards', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { kind: 'critical' });
      expect((await post(p, path(item))).status).toBe(202);
      expect(Number((await one<{ n: string }>('SELECT count(*) AS n FROM spec_versions WHERE work_item_id = $1', [item]))!.n)).toBe(1);
      await admin.query('DELETE FROM run_action_requests WHERE account_id = $1', [p.accountId]);
      expect((await post(p, `/work-items/${item}/approve`)).status).toBe(202);
    });

    it('a plain member is 403 insufficient_role and nothing is written', async () => {
      const p = await person('member');
      const { item } = await seed(p.accountId);
      const res = await post(p, path(item));
      expect(res.status).toBe(403);
      expect(await code(res)).toBe('insufficient_role');
      await expectUntouched(p.accountId, item, 'needs_human');
    });

    it('any token is 403 session_required, whatever its scope, and nothing is written', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId);
      for (const scopes of [['read'], ['runs:cancel'], ['read', 'runs:cancel']] as Scope[][]) {
        const res = await post(await tokenFor(p, scopes), path(item));
        expect(res.status).toBe(403);
        expect(await code(res)).toBe('session_required');
      }
      await expectUntouched(p.accountId, item, 'needs_human');
    });

    it.each(['triaged', 'discussing', 'spec_ready', 'in_progress', 'pr_opened', 'review_passed', 'merged', 'closed_unmerged', 'closed'])('an item at %s is 409 action_not_available and nothing is written', async (stage) => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage });
      const res = await post(p, path(item));
      expect(res.status).toBe(409);
      expect(await code(res)).toBe('action_not_available');
      await expectUntouched(p.accountId, item, stage);
    });

    it.each([
      ['a bug (no panel)', { kind: 'bug' }],
      ['a doc (no panel)', { kind: 'doc' }],
      ['a project', { kind: 'project' }],
      ['an item with no published Spec', { spec: false }],
      ['an item with no discussion', { discussion: false }],
    ])('%s is 409 action_not_available and nothing is written', async (_n, over) => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, over);
      const res = await post(p, path(item));
      expect(res.status).toBe(409);
      expect(await code(res)).toBe('action_not_available');
      await expectUntouched(p.accountId, item, 'needs_human');
    });

    it('an external item is 403 external_requires_human, no repository is 409 no_repo, no issue is 409 action_not_available; nothing is written', async () => {
      const p = await person('owner');
      const external = await seed(p.accountId, { provenance: 'external' });
      const res = await post(p, path(external.item));
      expect(res.status).toBe(403);
      expect(await code(res)).toBe('external_requires_human');
      expect(await code(await post(p, path((await seed(p.accountId, { repo: false })).item)))).toBe('no_repo');
      expect(await code(await post(p, path((await seed(p.accountId, { number: false })).item)))).toBe('action_not_available');
      expect(await requests(p.accountId)).toBe(0);
      expect(await audits(p.accountId)).toBe(0);
      expect(await transitions(p.accountId)).toBe(0);
    });

    it.each(['pending', 'running', 'paused'])('a %s run on the item is 409 already_running; a finished run does not block', async (status) => {
      const p = await person('owner');
      const { item } = await seed(p.accountId);
      await seedRun(p.accountId, item, status);
      const res = await post(p, path(item));
      expect(res.status).toBe(409);
      expect(await code(res)).toBe('already_running');
      await expectUntouched(p.accountId, item, 'needs_human');
      await admin.query(`UPDATE agent_runs SET status = 'failed' WHERE work_item_id = $1`, [item]);
      expect((await post(p, path(item))).status).toBe(202);
    });

    it('a request body is refused and nothing is written (the route takes none)', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId);
      for (const body of ['{}', '{"anything":1}']) {
        const res = await post(p, path(item), { body });
        expect(res.status, body).toBeGreaterThanOrEqual(400);
        expect(res.status, body).toBeLessThan(500);
      }
      await expectUntouched(p.accountId, item, 'needs_human');
    });

    it("a malformed, an unknown and another account's id all get the same 404 body", async () => {
      const a = await person('owner');
      const b = await person('owner');
      const foreign = (await seed(b.accountId)).item;
      const seen = new Set<string>();
      for (const id of ['not-a-uuid', randomUUID(), foreign]) {
        const res = await post(a, path(id));
        expect(res.status, id).toBe(404);
        const body = (await res.json()) as ErrBody;
        seen.add(JSON.stringify({ ...body, error: { ...body.error, request_id: '' } }));
      }
      expect(seen.size).toBe(1);
      expect(await stageOf(foreign)).toBe('needs_human');
      expect(await audits(b.accountId)).toBe(0);
    });

    it('with no signal registered it is 503 run_actions_unavailable before any write', async () => {
      runActionDeps.getRunActionSignal = () => null;
      const p = await person('owner');
      const { item } = await seed(p.accountId);
      const res = await post(p, path(item));
      expect(res.status).toBe(503);
      expect(await code(res)).toBe('run_actions_unavailable');
      await expectUntouched(p.accountId, item, 'needs_human');
    });

    it('a keyed repeat replays the original action_id and does not move or audit twice', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId);
      const headers = { 'idempotency-key': 'k-back-1' };
      const first = (await (await post(p, path(item), { headers })).json()) as Accepted;
      const again = await post(p, path(item), { headers });
      expect(again.status).toBe(202);
      expect(again.headers.get('idempotent-replayed')).toBe('true');
      expect(((await again.json()) as Accepted).action_id).toBe(first.action_id);
      expect(await transitions(p.accountId)).toBe(1);
      expect(await audits(p.accountId)).toBe(1);
      expect(signal.sent).toHaveLength(1);
    });

    it('a second send-back (after the first panel ran and the item came back) is a new generation: its own transition row', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId);
      expect((await post(p, path(item))).status).toBe(202);
      await admin.query(`UPDATE work_items SET stage = 'needs_human' WHERE id = $1`, [item]);
      await admin.query('DELETE FROM run_action_requests WHERE account_id = $1', [p.accountId]);
      expect((await post(p, path(item))).status).toBe(202);
      expect(Number((await one<{ n: string }>(`SELECT count(*) AS n FROM work_item_transitions WHERE work_item_id = $1 AND from_stage = 'needs_human' AND to_stage = 'discussing'`, [item]))!.n)).toBe(2);
    });
  });

  describe('Treat as a feature', () => {
    const path = (id: string) => `/work-items/${id}/treat-as-feature`;

    it.each(['owner', 'admin'] as const)('an %s changes a discussing project to a feature: 202, both kinds say feature, one audit row with old and new kind and who, one request, one signal', async (role) => {
      const p = await person(role);
      const { item, discussion } = await seed(p.accountId, { stage: 'discussing', kind: 'project', spec: false });
      const res = await post(p, path(item));
      expect(res.status).toBe(202);
      const body = (await res.json()) as Accepted;
      expect(await kindsOf(item, discussion!)).toEqual({ card: 'feature', discussion: 'feature' });
      expect(await stageOf(item)).toBe('discussing');
      const a = await one<{ actor: string; payload: Record<string, string> }>(`SELECT actor, payload FROM audit_log WHERE account_id = $1 AND action = 'work_item.kind_changed'`, [p.accountId]);
      expect(a!.actor).toBe(p.userId);
      expect(a!.payload).toMatchObject({ work_item_id: item, discussion_id: discussion, from_kind: 'project', to_kind: 'feature' });
      expect(signal.sent).toEqual([{ actionId: body.action_id, accountId: p.accountId, kind: 'advance_work_item' }]);
      expect(await requests(p.accountId)).toBe(1);
    });

    it.each(['feature', 'critical', 'bug', 'question'])('a discussing %s is 409 action_not_available (only a project is treated as a feature) and keeps its kind', async (kind) => {
      const p = await person('owner');
      const { item, discussion } = await seed(p.accountId, { stage: 'discussing', kind, spec: false });
      const res = await post(p, path(item));
      expect(res.status).toBe(409);
      expect(await code(res)).toBe('action_not_available');
      expect(await kindsOf(item, discussion!)).toEqual({ card: kind, discussion: kind });
      expect(await audits(p.accountId)).toBe(0);
      expect(await requests(p.accountId)).toBe(0);
    });

    it.each(['triaged', 'spec_ready', 'in_progress', 'needs_human', 'merged', 'closed'])('a project at %s is 409 action_not_available and keeps its kind', async (stage) => {
      const p = await person('owner');
      const { item, discussion } = await seed(p.accountId, { stage, kind: 'project', spec: false });
      expect(await code(await post(p, path(item)))).toBe('action_not_available');
      expect(await kindsOf(item, discussion!)).toEqual({ card: 'project', discussion: 'project' });
      expect(await audits(p.accountId)).toBe(0);
    });

    it('a member is 403, a token is 403 session_required, an external item is 403 external_requires_human; the kind is unchanged', async () => {
      const m = await person('member');
      const mine = await seed(m.accountId, { stage: 'discussing', kind: 'project', spec: false });
      expect(await code(await post(m, path(mine.item)))).toBe('insufficient_role');
      const o = await person('owner');
      const theirs = await seed(o.accountId, { stage: 'discussing', kind: 'project', spec: false });
      expect(await code(await post(await tokenFor(o, ['read']), path(theirs.item)))).toBe('session_required');
      const outside = await seed(o.accountId, { stage: 'discussing', kind: 'project', spec: false, provenance: 'external' });
      expect(await code(await post(o, path(outside.item)))).toBe('external_requires_human');
      for (const s of [mine, theirs, outside]) expect(await kindsOf(s.item, s.discussion!)).toEqual({ card: 'project', discussion: 'project' });
      expect(await audits(m.accountId)).toBe(0);
      expect(await audits(o.accountId)).toBe(0);
      expect(signal.sent).toEqual([]);
    });

    it('no repository is 409 no_repo, no issue is 409 action_not_available, a live run is 409 already_running; the kind is unchanged', async () => {
      const p = await person('owner');
      const noRepo = await seed(p.accountId, { stage: 'discussing', kind: 'project', spec: false, repo: false });
      const noIssue = await seed(p.accountId, { stage: 'discussing', kind: 'project', spec: false, number: false });
      const live = await seed(p.accountId, { stage: 'discussing', kind: 'project', spec: false });
      await seedRun(p.accountId, live.item, 'running');
      expect(await code(await post(p, path(noRepo.item)))).toBe('no_repo');
      expect(await code(await post(p, path(noIssue.item)))).toBe('action_not_available');
      expect(await code(await post(p, path(live.item)))).toBe('already_running');
      for (const s of [noRepo, noIssue, live]) expect(await kindsOf(s.item, s.discussion!)).toEqual({ card: 'project', discussion: 'project' });
      expect(await audits(p.accountId)).toBe(0);
    });

    it('with no signal registered it is 503 before the kind changes', async () => {
      runActionDeps.getRunActionSignal = () => null;
      const p = await person('owner');
      const { item, discussion } = await seed(p.accountId, { stage: 'discussing', kind: 'project', spec: false });
      expect((await post(p, path(item))).status).toBe(503);
      expect(await kindsOf(item, discussion!)).toEqual({ card: 'project', discussion: 'project' });
      expect(await audits(p.accountId)).toBe(0);
    });

    it('after the change the item is an ordinary discussing feature: Approve starts the panel (the recovery if the request had failed)', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'discussing', kind: 'project', spec: false });
      expect(await code(await post(p, `/work-items/${item}/approve`))).toBe('not_approvable');
      expect((await post(p, path(item))).status).toBe(202);
      await admin.query('DELETE FROM run_action_requests WHERE account_id = $1', [p.accountId]);
      expect((await post(p, `/work-items/${item}/approve`)).status).toBe(202);
    });

    it('a second press after the change is 409 (it is a feature now) and audits nothing more', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'discussing', kind: 'project', spec: false });
      expect((await post(p, path(item))).status).toBe(202);
      expect(await code(await post(p, path(item)))).toBe('action_not_available');
      expect(await audits(p.accountId)).toBe(1);
    });
  });

  describe('Close', () => {
    const path = (id: string) => `/work-items/${id}/close`;
    const CLOSABLE = ['triaged', 'discussing', 'spec_ready', 'in_progress', 'needs_human'];

    it.each(CLOSABLE)('an owner closes an item at %s: 200 { work_item_id, stage }, the stage is closed, one transition, one audit row naming the person and the old stage; no run action, no signal', async (stage) => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage });
      const res = await post(p, path(item));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ work_item_id: item, stage: 'closed' });
      expect(await stageOf(item)).toBe('closed');
      const t = await one<{ from_stage: string; to_stage: string; source: string; source_ref: string }>('SELECT from_stage, to_stage, source, source_ref FROM work_item_transitions WHERE work_item_id = $1', [item]);
      expect(t).toMatchObject({ from_stage: stage, to_stage: 'closed', source: 'control_plane' });
      expect(t!.source_ref).toMatch(/^close:/);
      const a = await one<{ actor: string; payload: Record<string, string> }>(`SELECT actor, payload FROM audit_log WHERE account_id = $1 AND action = 'work_item.closed'`, [p.accountId]);
      expect(a!.actor).toBe(p.userId);
      expect(a!.payload).toMatchObject({ work_item_id: item, from_stage: stage });
      expect(await requests(p.accountId)).toBe(0);
      expect(signal.sent).toEqual([]);
    });

    it('an admin closes an item too', async () => {
      const p = await person('admin');
      const { item } = await seed(p.accountId, { stage: 'spec_ready' });
      expect((await post(p, path(item))).status).toBe(200);
    });

    it('closing works with no run-action signal registered (no agent is involved)', async () => {
      runActionDeps.getRunActionSignal = () => null;
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'triaged', repo: false, number: false });
      expect((await post(p, path(item))).status).toBe(200);
    });

    it.each(['pr_opened', 'changes_requested', 'review_passed'])('an item at %s (an open pull request) is 409 action_not_available: it is closed by closing the pull request on GitHub', async (stage) => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage });
      const res = await post(p, path(item));
      expect(res.status).toBe(409);
      expect(await code(res)).toBe('action_not_available');
      await expectUntouched(p.accountId, item, stage);
    });

    it.each(['merged', 'closed_unmerged', 'closed'])('an item at %s is 409 action_not_available and nothing is written', async (stage) => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage });
      expect(await code(await post(p, path(item)))).toBe('action_not_available');
      await expectUntouched(p.accountId, item, stage);
    });

    it('a plain member is 403 insufficient_role and nothing is written', async () => {
      const p = await person('member');
      const { item } = await seed(p.accountId);
      const res = await post(p, path(item));
      expect(res.status).toBe(403);
      expect(await code(res)).toBe('insufficient_role');
      await expectUntouched(p.accountId, item, 'needs_human');
    });

    it('any token is 403 session_required and nothing is written', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId);
      for (const scopes of [['read'], ['runs:cancel']] as Scope[][]) {
        const res = await post(await tokenFor(p, scopes), path(item));
        expect(res.status).toBe(403);
        expect(await code(res)).toBe('session_required');
      }
      await expectUntouched(p.accountId, item, 'needs_human');
    });

    it('an external item is 403 external_requires_human and stays open', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { provenance: 'external' });
      const res = await post(p, path(item));
      expect(res.status).toBe(403);
      expect(await code(res)).toBe('external_requires_human');
      await expectUntouched(p.accountId, item, 'needs_human');
    });

    it.each(['pending', 'running', 'paused'])('a %s run is 409 already_running (cancel it first); a finished run does not block', async (status) => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'in_progress' });
      await seedRun(p.accountId, item, status);
      const res = await post(p, path(item));
      expect(res.status).toBe(409);
      expect(await code(res)).toBe('already_running');
      await expectUntouched(p.accountId, item, 'in_progress');
      await admin.query(`UPDATE agent_runs SET status = 'cancelled' WHERE work_item_id = $1`, [item]);
      expect((await post(p, path(item))).status).toBe(200);
    });

    it('no body, and an empty body, both still parse and close with no reason', async () => {
      const p = await person('owner');
      for (const body of [undefined, '{}']) {
        const { item } = await seed(p.accountId, { stage: 'triaged' });
        const res = await post(p, path(item), body === undefined ? {} : { body });
        expect(res.status, String(body)).toBe(200);
        const closing = await one<{ reason: string | null; closed_by: string }>('SELECT reason, closed_by FROM work_item_closings WHERE work_item_id = $1', [item]);
        expect(closing, String(body)).toEqual({ reason: null, closed_by: p.userId });
      }
    });

    it('an unknown field in the body is refused and the item stays open', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId);
      const res = await post(p, path(item), { body: '{"anything":1}' });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      await expectUntouched(p.accountId, item, 'needs_human');
    });

    it('a reason is trimmed, kept with the closing, and attributed to the caller', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'triaged' });
      const res = await post(p, path(item), { body: JSON.stringify({ reason: '  Duplicate of an older item  ' }) });
      expect(res.status).toBe(200);
      const t = await one<{ id: string }>(`SELECT id FROM work_item_transitions WHERE work_item_id = $1 AND to_stage = 'closed'`, [item]);
      const closing = await one<{ transition_id: string; reason: string; closed_by: string }>('SELECT transition_id, reason, closed_by FROM work_item_closings WHERE work_item_id = $1', [item]);
      expect(closing).toEqual({ transition_id: t!.id, reason: 'Duplicate of an older item', closed_by: p.userId });
    });

    it('a reason of null, or whitespace-only, closes with no reason', async () => {
      const p = await person('owner');
      for (const reason of [null, '   ']) {
        const { item } = await seed(p.accountId, { stage: 'triaged' });
        const res = await post(p, path(item), { body: JSON.stringify({ reason }) });
        expect(res.status, String(reason)).toBe(200);
        const closing = await one<{ reason: string | null }>('SELECT reason FROM work_item_closings WHERE work_item_id = $1', [item]);
        expect(closing!.reason, String(reason)).toBeNull();
      }
    });

    it('a reason of 501 code points is 422 invalid_reason and nothing is written; exactly 500 is accepted', async () => {
      const p = await person('owner');
      const { item: tooLong } = await seed(p.accountId, { stage: 'triaged' });
      const over = await post(p, path(tooLong), { body: JSON.stringify({ reason: 'x'.repeat(501) }) });
      expect(over.status).toBe(422);
      expect(await code(over)).toBe('invalid_reason');
      await expectUntouched(p.accountId, tooLong, 'triaged');
      expect(await one('SELECT 1 FROM work_item_closings WHERE work_item_id = $1', [tooLong])).toBeUndefined();

      const { item: exact } = await seed(p.accountId, { stage: 'triaged' });
      const ok = await post(p, path(exact), { body: JSON.stringify({ reason: 'x'.repeat(500) }) });
      expect(ok.status).toBe(200);
    });

    it('a reason holding a NUL character is 422 invalid_reason and nothing is written', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'triaged' });
      const res = await post(p, path(item), { body: JSON.stringify({ reason: 'bad\u0000reason' }) });
      expect(res.status).toBe(422);
      expect(await code(res)).toBe('invalid_reason');
      await expectUntouched(p.accountId, item, 'triaged');
    });

    it('two presses with the same key and the same reason leave exactly one closed transition and one closing row; the same key with a different reason is 422 idempotency_key_reused and the first reason still stands; a second press with no key is 409 action_not_available, the one closing row unchanged', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'triaged' });
      const body = JSON.stringify({ reason: 'first reason' });
      const first = await post(p, path(item), { headers: { 'idempotency-key': 'close1' }, body });
      expect(first.status).toBe(200);
      const again = await post(p, path(item), { headers: { 'idempotency-key': 'close1' }, body });
      expect(again.status).toBe(200);
      expect(await stageOf(item)).toBe('closed');
      expect(await one('SELECT 1 FROM work_item_transitions WHERE work_item_id = $1 AND to_stage = $2', [item, 'closed'])).toBeTruthy();
      const transitionCount = (await admin.query('SELECT count(*)::int AS n FROM work_item_transitions WHERE work_item_id = $1', [item])).rows[0].n;
      expect(transitionCount).toBe(1);
      const closingRowsBefore = (await admin.query('SELECT reason FROM work_item_closings WHERE work_item_id = $1', [item])).rows;
      expect(closingRowsBefore).toEqual([{ reason: 'first reason' }]);

      const reused = await post(p, path(item), { headers: { 'idempotency-key': 'close1' }, body: JSON.stringify({ reason: 'a different reason' }) });
      expect(reused.status).toBe(422);
      expect(await code(reused)).toBe('idempotency_key_reused');
      expect((await admin.query('SELECT reason FROM work_item_closings WHERE work_item_id = $1', [item])).rows).toEqual([{ reason: 'first reason' }]);

      const noKey = await post(p, path(item), { body });
      expect(noKey.status).toBe(409);
      expect(await code(noKey)).toBe('action_not_available');
      expect((await admin.query('SELECT reason FROM work_item_closings WHERE work_item_id = $1', [item])).rows).toEqual([{ reason: 'first reason' }]);
    });

    it("a malformed, an unknown and another account's id all get the same 404 body, and the other account's item stays open", async () => {
      const a = await person('owner');
      const b = await person('owner');
      const foreign = (await seed(b.accountId)).item;
      const seen = new Set<string>();
      for (const id of ['not-a-uuid', randomUUID(), foreign]) {
        const res = await post(a, path(id));
        expect(res.status, id).toBe(404);
        const body = (await res.json()) as ErrBody;
        seen.add(JSON.stringify({ ...body, error: { ...body.error, request_id: '' } }));
      }
      expect(seen.size).toBe(1);
      await expectUntouched(b.accountId, foreign, 'needs_human');
    });

    it('a second close is 409 (already closed) and writes nothing more; a keyed repeat replays the first answer', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId);
      const headers = { 'idempotency-key': 'k-close-1' };
      expect((await post(p, path(item), { headers })).status).toBe(200);
      const again = await post(p, path(item), { headers });
      expect(again.status).toBe(200);
      expect(again.headers.get('idempotent-replayed')).toBe('true');
      expect(await code(await post(p, path(item)))).toBe('action_not_available');
      expect(await transitions(p.accountId)).toBe(1);
      expect(await audits(p.accountId)).toBe(1);
    });

    it('a closed item can be reopened by the graph (closed to triaged) and closed again: each close is its own transition and audit row', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'triaged' });
      expect((await post(p, path(item))).status).toBe(200);
      await admin.query(`UPDATE work_items SET stage = 'triaged' WHERE id = $1`, [item]);
      expect((await post(p, path(item))).status).toBe(200);
      expect(await transitions(p.accountId)).toBe(2);
      expect(await audits(p.accountId)).toBe(2);
    });
  });

  describe('Reopen', () => {
    const path = (id: string) => `/work-items/${id}/reopen`;

    it('an owner reopens a closed item: 200, triaged, one transition and one audit row (sent_back, action reopen) naming the person; no run action', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'closed' });
      const res = await post(p, path(item));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ work_item_id: item, stage: 'triaged' });
      expect(await stageOf(item)).toBe('triaged');
      const t = await one<{ from_stage: string; to_stage: string; source: string; source_ref: string }>('SELECT from_stage, to_stage, source, source_ref FROM work_item_transitions WHERE work_item_id = $1', [item]);
      expect(t).toMatchObject({ from_stage: 'closed', to_stage: 'triaged', source: 'control_plane' });
      expect(t!.source_ref).toMatch(/^reopen:/);
      const a = await one<{ actor: string; payload: Record<string, string> }>(`SELECT actor, payload FROM audit_log WHERE account_id = $1 AND action = 'work_item.sent_back'`, [p.accountId]);
      expect(a!.actor).toBe(p.userId);
      expect(a!.payload).toMatchObject({ work_item_id: item, from_stage: 'closed', to_stage: 'triaged', action: 'reopen' });
      expect(await requests(p.accountId)).toBe(0);
      expect(signal.sent).toEqual([]);
    });

    it('an admin reopens too', async () => {
      const p = await person('admin');
      const { item } = await seed(p.accountId, { stage: 'closed' });
      expect((await post(p, path(item))).status).toBe(200);
    });

    it.each(['triaged', 'discussing', 'spec_ready', 'in_progress', 'needs_human', 'pr_opened', 'review_passed', 'merged', 'closed_unmerged'])('an item at %s is 409 action_not_available and nothing is written', async (stage) => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage });
      const res = await post(p, path(item));
      expect(res.status).toBe(409);
      expect(await code(res)).toBe('action_not_available');
      await expectUntouched(p.accountId, item, stage);
    });

    it('a plain member is 403 insufficient_role and nothing is written', async () => {
      const p = await person('member');
      const { item } = await seed(p.accountId, { stage: 'closed' });
      const res = await post(p, path(item));
      expect(res.status).toBe(403);
      expect(await code(res)).toBe('insufficient_role');
      await expectUntouched(p.accountId, item, 'closed');
    });

    it('any token is 403 and nothing is written', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'closed' });
      expect((await post(await tokenFor(p, ['read']), path(item))).status).toBe(403);
      await expectUntouched(p.accountId, item, 'closed');
    });

    it('an external item is refused', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'closed', provenance: 'external' });
      expect(await code(await post(p, path(item)))).toBe('external_requires_human');
      await expectUntouched(p.accountId, item, 'closed');
    });

    it('a second reopen is 409 (no longer closed), and the item can then be closed again', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'closed' });
      expect((await post(p, path(item))).status).toBe(200);
      expect(await code(await post(p, path(item)))).toBe('action_not_available');
      expect((await post(p, `/work-items/${item}/close`)).status).toBe(200);
    });
  });

  describe('Request changes', () => {
    const path = (id: string) => `/work-items/${id}/request-changes`;
    const note = (text: string) => ({ body: JSON.stringify({ note: text }) });
    const notesOf = async (item: string) => (await admin.query<{ body: string; status: string; kind: string }>('SELECT body, status, kind FROM work_item_corrections WHERE work_item_id = $1', [item])).rows;

    it.each([
      ['owner', 'review_passed'],
      ['admin', 'pr_opened'],
      ['owner', 'changes_requested'],
    ] as const)('an %s asks for changes at %s: 202, the note is stored as an accepted run note, the item moves to changes_requested, and the stage driver is asked', async (role, stage) => {
      const p = await person(role);
      const { item } = await seed(p.accountId, { stage });
      const res = await post(p, path(item), note('Change "recieve" to "receive" in the comment.'));
      expect(res.status).toBe(202);
      const body = (await res.json()) as Accepted;
      expect(await one('SELECT 1 AS x FROM run_action_requests WHERE id = $1 AND kind = $2 AND target_id = $3', [body.action_id, 'advance_work_item', item])).toBeTruthy();
      expect(signal.sent).toEqual([{ actionId: body.action_id, accountId: p.accountId, kind: 'advance_work_item' }]);
      expect(await stageOf(item)).toBe('changes_requested');
      expect(await notesOf(item)).toEqual([{ body: 'Change "recieve" to "receive" in the comment.', status: 'accepted', kind: 'run_note' }]);
    });

    it('a keyed repeat writes nothing again and answers with the same action', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'review_passed' });
      const first = (await (await post(p, path(item), { headers: { 'idempotency-key': 'rc1' }, ...note('one') })).json()) as Accepted;
      const again = await post(p, path(item), { headers: { 'idempotency-key': 'rc1' }, ...note('one') });
      expect(again.status).toBe(202);
      expect(((await again.json()) as Accepted).action_id).toBe(first.action_id);
      expect(await notesOf(item)).toHaveLength(1);
      expect(await transitions(p.accountId)).toBe(1);
    });

    it('the same key with a different note is refused idempotency_key_reused (422, the API-wide answer), and nothing more is written; the same note again stays 202', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'review_passed' });
      const first = (await (await post(p, path(item), { headers: { 'idempotency-key': 'rc2' }, ...note('one') })).json()) as Accepted;
      const other = await post(p, path(item), { headers: { 'idempotency-key': 'rc2' }, ...note('two') });
      expect(other.status).toBe(422);
      expect(await code(other)).toBe('idempotency_key_reused');
      expect(await notesOf(item)).toEqual([expect.objectContaining({ body: 'one' })]);
      expect(await transitions(p.accountId)).toBe(1);
      expect(await requests(p.accountId)).toBe(1);
      const same = await post(p, path(item), { headers: { 'idempotency-key': 'rc2' }, ...note('one') });
      expect(same.status).toBe(202);
      expect(((await same.json()) as Accepted).action_id).toBe(first.action_id);
    });

    it.each(['triaged', 'discussing', 'spec_ready', 'in_progress', 'merged', 'closed'])('an item at %s is 409 action_not_available and nothing is written', async (stage) => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage });
      const res = await post(p, path(item), note('x'));
      expect(res.status).toBe(409);
      expect(await code(res)).toBe('action_not_available');
      await expectUntouched(p.accountId, item, stage);
      expect(await notesOf(item)).toEqual([]);
    });

    it('needs_human that did not come from a pull request is 409 action_not_available', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'needs_human' });
      expect(await code(await post(p, path(item), note('x')))).toBe('action_not_available');
      expect(await notesOf(item)).toEqual([]);
    });

    it('a member is 403 insufficient_role and a token is 403 session_required; nothing is written', async () => {
      const m = await person('member');
      const mine = await seed(m.accountId, { stage: 'review_passed' });
      const res = await post(m, path(mine.item), note('x'));
      expect(res.status).toBe(403);
      expect(await code(res)).toBe('insufficient_role');
      await expectUntouched(m.accountId, mine.item, 'review_passed');
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'review_passed' });
      const t = await tokenFor(p, ['read', 'runs:cancel', 'work_items:write']);
      const tok = await post(t, path(item), note('x'));
      expect(tok.status).toBe(403);
      expect(await code(tok)).toBe('session_required');
      await expectUntouched(p.accountId, item, 'review_passed');
    });

    it('an empty note, a note over 2000 characters, a missing note and an extra field are 422 validation_failed; nothing is written', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'review_passed' });
      for (const body of [JSON.stringify({ note: '   ' }), JSON.stringify({ note: 'a'.repeat(2001) }), JSON.stringify({}), JSON.stringify({ note: 'x', extra: 1 })]) {
        const res = await post(p, path(item), { body });
        expect(res.status, body.slice(0, 40)).toBe(422);
      }
      await expectUntouched(p.accountId, item, 'review_passed');
      expect((await post(p, path(item), note('a'.repeat(2000)))).status).toBe(202);
    });

    it('a live run is 409 already_running, and an item that used its fix rounds is 409 escalate; nothing is written', async () => {
      const p = await person('owner');
      const busy = await seed(p.accountId, { stage: 'review_passed' });
      await seedRun(p.accountId, busy.item, 'running');
      expect(await code(await post(p, path(busy.item), note('x')))).toBe('already_running');
      const spent = await seed(p.accountId, { stage: 'changes_requested' });
      for (let i = 0; i < maxFixRounds(); i++) {
        await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, dedupe_key) VALUES ($1, $2, 'fix_round_started', $3)`, [p.accountId, spent.item, `r${i}`]);
      }
      const res = await post(p, path(spent.item), note('x'));
      expect(res.status).toBe(409);
      expect(await code(res)).toBe('escalate');
      expect(await notesOf(busy.item)).toEqual([]);
      expect(await notesOf(spent.item)).toEqual([]);
      expect(await requests(p.accountId)).toBe(0);
    });

    it("another account's item is 404", async () => {
      const p = await person('owner');
      const other = await person('owner');
      const { item } = await seed(other.accountId, { stage: 'review_passed' });
      expect((await post(p, path(item), note('x'))).status).toBe(404);
      expect(await notesOf(item)).toEqual([]);
    });
  });

  describe('a run lost to a sandbox the runner could not start', () => {
    const card = async (who: Identity, item: string) => {
      const res = await handleApiRequest(new Request(`http://localhost/api/v1/work-items/${item}/activity`, { headers: { cookie: `${SESSION_COOKIE_NAME}=${await signSession(who)}` } }), appUserPool, platformOpsPool, ROUTES);
      expect(res.status).toBe(200);
      return (await res.json()) as { actions: string[]; notice: { kind: string; reason: string } | null };
    };
    const stop = (accountId: string, item: string, code: string) => admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', $3, $4)`, [accountId, item, code, `stop-${code}`]);
    /** One fix round the driver started, with its run; `lost` records that the runner could not start its sandbox for the check. */
    async function round(accountId: string, item: string, key: string, lost: boolean): Promise<void> {
      const run = randomUUID();
      await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'executor', 'local', $4)`, [run, accountId, item, lost ? 'failed' : 'succeeded']);
      if (lost) await admin.query(`INSERT INTO run_checks (account_id, run_id, exit_code, duration_ms, timed_out, skipped_tests, summary, reason) VALUES ($1, $2, NULL, 0, false, NULL, 'x', 'sandbox_unavailable')`, [accountId, run]);
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, run_id, dedupe_key) VALUES ($1, $2, 'fix_round_started', $3, $4)`, [accountId, item, run, key]);
    }

    it('a lost build: the real write moves it to Needs a person, the card says so and offers Build again, and the press starts the work', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'in_progress' });
      // What the workflow does, through the real store: the failure write, then the stop.
      expect(await markBuildNeedsHuman(appUserPool, p.accountId, item, null, 'check_not_run_sandbox', 'lost')).toEqual({ status: 'recorded', stage: 'needs_human' });
      await stop(p.accountId, item, 'check_not_run_sandbox');
      const seen = await card(p, item);
      expect(seen.notice?.reason).toBe(CHECK_NOT_RUN_SANDBOX_SENTENCE);
      expect(seen.actions).toContain('build_again');
      expect((await post(p, `/work-items/${item}/approve`)).status).toBe(202);
      expect(await requests(p.accountId)).toBe(1);
    });

    it('a lost fix round: the card at changes requested says so, and Continue the review (the approve press of that stage) starts it', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'changes_requested' });
      await round(p.accountId, item, 'lost', true);
      await stop(p.accountId, item, 'check_not_run_sandbox_fix');
      expect((await card(p, item)).notice?.reason).toBe(checkNotRunSandboxFixSentence('changes_requested'));
      expect((await post(p, `/work-items/${item}/approve`)).status).toBe(202);
      expect(await requests(p.accountId)).toBe(1);
    });

    it.each([['pr_opened', 'Approve and review'], ['changes_requested', 'Continue the review'], ['review_passed', 'Check the merge']])('a lost round on an item at %s names %s, and that press is accepted', async (stage, button) => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage });
      await round(p.accountId, item, 'lost', true);
      await stop(p.accountId, item, 'check_not_run_sandbox_fix');
      expect((await card(p, item)).notice?.reason).toContain(`${button} takes it up again`);
      expect((await post(p, `/work-items/${item}/approve`)).status).toBe(202);
    });

    it('after three lost rounds in a row the card names the computer; two, or one that was judged between them, do not', async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'changes_requested' });
      await stop(p.accountId, item, 'check_not_run_sandbox_fix');
      const computer = 'the computer that runs the check is the likely problem';
      await round(p.accountId, item, 'one', true);
      await round(p.accountId, item, 'two', true);
      expect((await card(p, item)).notice?.reason).not.toContain(computer);
      await round(p.accountId, item, 'three', true);
      expect((await card(p, item)).notice?.reason).toContain(computer);
      await round(p.accountId, item, 'judged', false);
      expect((await card(p, item)).notice?.reason).not.toContain(computer);
    });

    it("a lost round for a person's request: Request changes is offered and accepted, the lost round using up none of the plan's rounds", async () => {
      const p = await person('owner');
      const { item } = await seed(p.accountId, { stage: 'changes_requested' });
      for (let i = 1; i < maxFixRounds(); i++) await round(p.accountId, item, `r${i}`, false);
      await round(p.accountId, item, 'lost', true);
      await stop(p.accountId, item, 'check_not_run_sandbox_changes');
      const seen = await card(p, item);
      expect(seen.notice?.reason).toBe(CHECK_NOT_RUN_SANDBOX_CHANGES_SENTENCE);
      expect(seen.actions).toContain('request_changes');
      expect((await post(p, `/work-items/${item}/request-changes`, { body: JSON.stringify({ note: 'again' }) })).status).toBe(202);
    });
  });

  describe('Remove from queue and Queue again (D#694 B6-5)', () => {
    const HEAD = 'a'.repeat(40);
    const PR = 41;
    const removePath = (id: string) => `/work-items/${id}/remove-from-queue`;
    const againPath = (id: string) => `/work-items/${id}/queue-again`;
    const calls: Array<{ prNumber: number; audited: number }> = [];
    let dequeueAnswer: 'dequeued' | 'not_queued' | 'throws' = 'dequeued';
    beforeEach(() => {
      calls.length = 0;
      dequeueAnswer = 'dequeued';
      queueActionDeps.dequeue = async ({ accountId, prNumber }) => {
        calls.push({ prNumber, audited: await queueAudits(accountId) });
        if (dequeueAnswer === 'throws') throw new Error('github down');
        return dequeueAnswer;
      };
    });
    afterEach(() => {
      queueActionDeps.dequeue = null;
    });

    const queueAudits = (a: string) => count(`SELECT count(*) AS n FROM audit_log WHERE account_id = $1 AND action = 'work_item.sent_back' AND payload->>'action' IN ('queue_remove', 'queue_again')`, a);
    /** A review-passed item whose newest gate answer and newest enqueue name pull request 41, then (optionally) a removal of that head by `removedBy`. */
    async function queuedItem(accountId: string, removedBy?: 'actor_app' | 'actor_user' | 'actor_you') {
      const { item } = await seed(accountId, { stage: 'review_passed' });
      const ev = (kind: string, key: string, reasons: string[] = []) =>
        admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, dedupe_key, code, reasons, head_sha, pr_number) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [accountId, item, kind, key, kind === 'merge_dequeued' ? 'ci_failure' : 'queue', reasons, HEAD, PR]);
      await ev('merge_gate', 'g');
      await ev('merge_enqueued', 'e');
      if (removedBy) await ev('merge_dequeued', 'd', [removedBy]);
      return item;
    }
    const noRequests = async (a: string) => {
      expect(await requests(a)).toBe(0);
      expect(signal.sent).toEqual([]);
    };

    it('an owner removes a queued pull request: the audit row (item, pull request, head, who) is committed BEFORE the host is asked, and nothing else is written', async () => {
      const p = await person('owner');
      const item = await queuedItem(p.accountId);
      const res = await post(p, removePath(item));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ work_item_id: item, result: 'removed' });
      expect(calls).toEqual([{ prNumber: PR, audited: 1 }]);
      const a = await one<{ actor: string; payload: Record<string, unknown> }>(`SELECT actor, payload FROM audit_log WHERE account_id = $1 AND payload->>'action' = 'queue_remove'`, [p.accountId]);
      expect(a!.actor).toBe(p.userId);
      expect(a!.payload).toMatchObject({ work_item_id: item, pr_number: PR, head_sha: HEAD });
      expect(await stageOf(item)).toBe('review_passed');
      expect(await transitions(p.accountId)).toBe(0);
      await noRequests(p.accountId);
    });

    it.each([
      ['never queued', undefined],
      ['already removed by GitHub', 'actor_app'],
      ['already removed by you', 'actor_you'],
    ] as const)('an item that is not waiting in the queue (%s) is 409 not_in_queue: nothing is written and the host is not asked', async (_name, removedBy) => {
      const p = await person('owner');
      const item = removedBy === undefined ? (await seed(p.accountId, { stage: 'review_passed' })).item : await queuedItem(p.accountId, removedBy);
      const res = await post(p, removePath(item));
      expect(res.status).toBe(409);
      expect(await code(res)).toBe('not_in_queue');
      expect(calls).toEqual([]);
      expect(await queueAudits(p.accountId)).toBe(0);
    });

    it('the host saying it is not queued is 409 not_in_queue too; the host failing is 503 and the item stays queued (the intent row stands, the window is ten minutes)', async () => {
      const p = await person('owner');
      const item = await queuedItem(p.accountId);
      dequeueAnswer = 'not_queued';
      expect(await code(await post(p, removePath(item)))).toBe('not_in_queue');
      // The press removed nothing, and says so on record: a no-op row for the same item, pull request and head, naming the press it answers.
      const pressed = await one<{ id: string }>(`SELECT id FROM audit_log WHERE account_id = $1 AND payload->>'action' = 'queue_remove'`, [p.accountId]);
      expect(await one(`SELECT payload FROM audit_log WHERE account_id = $1 AND payload->>'action' = 'queue_remove_noop'`, [p.accountId])).toMatchObject({ payload: { work_item_id: item, pr_number: PR, head_sha: HEAD, answers: pressed!.id } });
      dequeueAnswer = 'throws';
      const res = await post(p, removePath(item));
      expect(res.status).toBe(503);
      expect(await code(res)).toBe('run_actions_unavailable');
      expect(await stageOf(item)).toBe('review_passed');
    });

    it('a double press: A\'s Remove dequeues it, B\'s a moment later is told not queued; the removal that follows is still yours, and no automatic retry follows', async () => {
      const a = await person('owner');
      const b = { accountId: a.accountId, userId: randomUUID() };
      await seedUser(admin, b.userId);
      await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'admin')`, [b.accountId, b.userId]);
      const item = await queuedItem(a.accountId);
      expect((await post(a, removePath(item))).status).toBe(200);
      // GitHub has not delivered A's removal yet, so the item still reads as queued and B's press goes through to the host, which says it is not queued.
      dequeueAnswer = 'not_queued';
      expect(await code(await post(b, removePath(item)))).toBe('not_in_queue');
      const rows = (await admin.query<{ id: string; actor: string; payload: { action: string; answers?: string } }>(`SELECT id, actor, payload FROM audit_log WHERE account_id = $1 AND payload->>'action' IN ('queue_remove', 'queue_remove_noop') ORDER BY created_at, id`, [a.accountId])).rows;
      expect(rows.map((r) => [r.actor, r.payload.action])).toEqual([[a.userId, 'queue_remove'], [b.userId, 'queue_remove'], [b.userId, 'queue_remove_noop']]);
      expect(rows[2]!.payload.answers).toBe(rows[1]!.id);
      // What the webhook and the reconcile ask when GitHub's removal of A's press arrives: it is yours.
      const byYou = await withTenant(appUserPool, a.accountId, (c) => removeIntentRecent(c, a.accountId, item, PR, HEAD));
      expect(byYou).toBe(true);
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, dedupe_key, code, reasons, head_sha, pr_number) VALUES ($1, $2, 'merge_dequeued', 'dq', 'manual', $3, $4, $5)`, [a.accountId, item, [byYou ? 'actor_you' : 'actor_app'], HEAD, PR]);
      // A person's removal is never retried: the queue stops the entry and waits for Queue again.
      expect(await withTenant(appUserPool, a.accountId, (c) => mergeQueue.removalVerdict(c, { accountId: a.accountId, workItemId: item, prNumber: PR }))).toEqual({ verdict: 'removed', headSha: HEAD });
    });

    it('a member, a token, an unregistered host call and another account\'s item are refused before anything is written', async () => {
      const m = await person('member');
      const memberItem = await queuedItem(m.accountId);
      expect(await code(await post(m, removePath(memberItem)))).toBe('insufficient_role');
      const o = await person('owner');
      const item = await queuedItem(o.accountId);
      expect((await post(await tokenFor(o, ['read', 'runs:cancel']), removePath(item))).status).toBe(403);
      expect((await post(o, removePath(randomUUID()))).status).toBe(404);
      expect((await post(o, removePath(memberItem))).status).toBe(404);
      queueActionDeps.dequeue = null;
      expect((await post(o, removePath(item))).status).toBe(503);
      expect(await queueAudits(o.accountId)).toBe(0);
      expect(await queueAudits(m.accountId)).toBe(0);
    });

    it('a live run is 409 already_running and nothing is written', async () => {
      const p = await person('owner');
      const item = await queuedItem(p.accountId);
      await seedRun(p.accountId, item, 'running');
      expect(await code(await post(p, removePath(item)))).toBe('already_running');
      expect(await queueAudits(p.accountId)).toBe(0);
    });

    it.each(['actor_app', 'actor_user', 'actor_you'] as const)('Queue again after a removal (%s): 202, the audit row, the stopped queue entry goes back to review, and the item\'s normal advance is asked for; the host is never called', async (by) => {
      const p = await person('owner');
      const item = await queuedItem(p.accountId, by);
      const repo = (await one<{ repo_id: string }>('SELECT repo_id FROM work_items WHERE id = $1', [item]))!.repo_id;
      await admin.query(`INSERT INTO merge_queue_entries (account_id, repo_id, work_item_id, pr_number, head_sha, approved_at, state, reason) VALUES ($1, $2, $3, $4, $5, now(), 'stopped', 'removed_from_merge_queue')`, [p.accountId, repo, item, PR, HEAD]);
      const res = await post(p, againPath(item));
      expect(res.status).toBe(202);
      expect(await one('SELECT 1 AS x FROM run_action_requests WHERE account_id = $1 AND kind = $2', [p.accountId, 'advance_work_item'])).toBeDefined();
      expect(signal.sent).toHaveLength(1);
      expect(await one<{ payload: Record<string, unknown> }>(`SELECT payload FROM audit_log WHERE account_id = $1 AND payload->>'action' = 'queue_again'`, [p.accountId])).toMatchObject({ payload: { work_item_id: item, pr_number: PR, head_sha: HEAD } });
      expect(await one<{ state: string; reason: string | null }>('SELECT state, reason FROM merge_queue_entries WHERE work_item_id = $1', [item])).toEqual({ state: 'in_review', reason: null });
      expect(calls).toEqual([]);
    });

    it.each([
      ['a used-up retry', 'merge_queue_retry_used', 'actor_app'],
      ['the host\'s silence', 'merge_queue_no_answer', null],
    ] as const)('Queue again from Needs a person after %s: the audit row is written and the item\'s normal advance (which re-enters the review there) is asked for', async (_n, escalation, removedBy) => {
      const p = await person('owner');
      const item = await queuedItem(p.accountId, removedBy ?? undefined);
      await admin.query(`UPDATE work_items SET stage = 'needs_human' WHERE id = $1`, [item]);
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, dedupe_key, code, head_sha, pr_number) VALUES ($1, $2, 'escalated', 'esc', $3, $4, $5)`, [p.accountId, item, escalation, HEAD, PR]);
      expect((await post(p, againPath(item))).status).toBe(202);
      // No stage is written: the item stays at Needs a person, and the advance re-enters the review there (a hold the queue's escalations are part of).
      expect(await stageOf(item)).toBe('needs_human');
      expect(await transitions(p.accountId)).toBe(0);
      // The driver reads the same escalation as a review hold, so the advance re-enters the review (not a rebuild).
      expect(await readReviewHold(admin, item)).toBe(true);
      expect(signal.sent).toHaveLength(1);
    });

    it('Queue again from Needs a person for any other reason is 409 and writes nothing', async () => {
      const p = await person('owner');
      const item = await queuedItem(p.accountId, 'actor_app');
      await admin.query(`UPDATE work_items SET stage = 'needs_human' WHERE id = $1`, [item]);
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, dedupe_key, code) VALUES ($1, $2, 'escalated', 'esc', 'max_fix_rounds')`, [p.accountId, item]);
      expect(await code(await post(p, againPath(item)))).toBe('action_not_available');
      expect(await readReviewHold(admin, item)).toBe(false);
      expect(await stageOf(item)).toBe('needs_human');
      expect(await queueAudits(p.accountId)).toBe(0);
    });

    it('Queue again on an item that is still queued, or never was, is 409 action_not_available; a member is refused; nothing is written', async () => {
      const p = await person('owner');
      const queued = await queuedItem(p.accountId);
      const never = (await seed(p.accountId, { stage: 'review_passed' })).item;
      for (const item of [queued, never]) {
        const res = await post(p, againPath(item));
        expect(res.status).toBe(409);
        expect(await code(res)).toBe('action_not_available');
      }
      const m = await person('member');
      expect(await code(await post(m, againPath(await queuedItem(m.accountId, 'actor_app'))))).toBe('insufficient_role');
      expect(await queueAudits(p.accountId)).toBe(0);
      await noRequests(p.accountId);
    });
  });

  // D#749: a person's "Verify again" on a finished post-merge check. No run action: the write is a new verify row, and the answer's action_id is that row's id.
  describe('Verify again', () => {
    const path = (id: string) => `/work-items/${id}/verify-again`;
    const MERGE = 'c'.repeat(40);

    /** A merged item in a repository with the post-merge check on, and one verify row in `status`. */
    async function seedChecked(accountId: string, status: 'pending' | 'deploying' | 'running' | 'verified' | 'failed' | 'unverified', over: Seed & { on?: boolean } = {}) {
      const { item } = await seed(accountId, { stage: 'merged', ...over });
      // A Spec with a criterion a browser can check: without one the new row would end at once (`no_visible_journeys`) instead of waiting.
      const body = '## Spec (Acceptance)\n\n1. [ui] The page shows Hello';
      await admin.query(`UPDATE spec_versions SET body = $2, body_sha256 = encode(sha256(convert_to($2, 'UTF8')), 'hex') WHERE work_item_id = $1`, [item, body]);
      const repo = (await one<{ repo_id: string }>('SELECT repo_id FROM work_items WHERE id = $1', [item]))!.repo_id;
      if (over.on !== false) await admin.query(`INSERT INTO verify_settings (account_id, repo_id, enabled, base_url, eligibility) VALUES ($1, $2, true, 'https://app.example', 'all')`, [accountId, repo]);
      const batch = (await one<{ id: string }>('INSERT INTO verify_batches (account_id, repo_id) VALUES ($1, $2) RETURNING id', [accountId, repo]))!.id;
      const row = (await one<{ id: string }>(`INSERT INTO verify_rows (account_id, repo_id, batch_id, work_item_id, pr_number, merge_sha, journeys) VALUES ($1, $2, $3, $4, 9, $5, '[{"id":"c1","text":"Open the page","source":"spec"}]'::jsonb) RETURNING id`, [accountId, repo, batch, item, MERGE]))!.id;
      if (status !== 'pending') await admin.query(`UPDATE verify_rows SET status = 'deploying', deploy_by_order = true WHERE id = $1`, [row]);
      if (status === 'unverified') await admin.query(`UPDATE verify_rows SET status = 'unverified', reason_code = 'deployment_unreachable', finished_at = now() WHERE id = $1`, [row]);
      if (status === 'running' || status === 'verified' || status === 'failed') {
        await admin.query(`UPDATE verify_rows SET status = 'running', method = 'chrome_runner', deployed_commit = $2, started_at = now() WHERE id = $1`, [row, MERGE]);
      }
      if (status === 'verified' || status === 'failed') {
        const result = JSON.stringify([{ id: 'c1', result: status === 'failed' ? 'fail' : 'pass', steps: [{ did: 'opened the page', dom_fact: 'heading', number: 1 }], console_errors: 0, undo_checked: true, reloaded: true }]);
        await admin.query(`UPDATE verify_rows SET status = $2, result = $3::jsonb, finished_at = now() WHERE id = $1`, [row, status, result]);
      }
      return { item, row, repo };
    }
    const rowsOf = async (item: string) => (await admin.query<{ id: string; attempt: number; status: string; merge_sha: string; pr_number: number }>('SELECT id, attempt, status, merge_sha, pr_number FROM verify_rows WHERE work_item_id = $1 ORDER BY attempt', [item])).rows;
    const auditsOf = async (accountId: string) => (await admin.query<{ actor: string; payload: Record<string, unknown> }>(`SELECT actor, payload FROM audit_log WHERE account_id = $1 AND action = 'work_item.sent_back' AND payload ->> 'action' = 'verify_again'`, [accountId])).rows;
    const activity = async (who: Identity, item: string) =>
      (await (await handleApiRequest(new Request(`http://localhost/api/v1/work-items/${item}/activity`, { headers: { cookie: `${SESSION_COOKIE_NAME}=${await signSession(who)}` } }), appUserPool, platformOpsPool, ROUTES)).json()) as { actions: string[]; verify?: { status: string } };

    it.each([['owner', 'unverified'], ['admin', 'failed']] as const)('an %s on a finished %s check: 202 accepted, a NEW row for the same merge, the old row kept, one audit row naming the person, no run action', async (role, status) => {
      const p = await person(role);
      const { item, row } = await seedChecked(p.accountId, status);
      const res = await post(p, path(item));
      expect(res.status).toBe(202);
      const body = (await res.json()) as Accepted;
      expect(body.state).toBe('accepted');
      const rows = await rowsOf(item);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ id: row, attempt: 1, status, merge_sha: MERGE });
      expect(rows[1]).toMatchObject({ id: body.action_id, attempt: 2, status: 'pending', merge_sha: MERGE, pr_number: 9 });
      expect(await auditsOf(p.accountId)).toEqual([{ actor: p.userId, payload: expect.objectContaining({ work_item_id: item, verify_row_id: body.action_id, attempt: 2 }) }]);
      expect(await requests(p.accountId)).toBe(0);
      expect(signal.sent).toEqual([]);
      // The activity read offers it no more (the new row is waiting) and shows the new row.
      const act = await activity(p, item);
      expect(act.actions).not.toContain('verify_again');
      expect(act.verify?.status).toBe('pending');
    });

    it('the activity read lists verify_again for an owner on a finished unverified check, and not for a passed one', async () => {
      const p = await person('owner');
      const a = await seedChecked(p.accountId, 'unverified');
      const b = await seedChecked(p.accountId, 'verified');
      expect((await activity(p, a.item)).actions).toEqual(['verify_again']);
      expect((await activity(p, b.item)).actions).toEqual([]);
    });

    it.each(['pending', 'deploying', 'running', 'verified'] as const)('a check that is %s is 409 action_not_available and nothing is written', async (status) => {
      const p = await person('owner');
      const { item } = await seedChecked(p.accountId, status);
      const res = await post(p, path(item));
      expect(res.status).toBe(409);
      expect(await code(res)).toBe('action_not_available');
      expect(await rowsOf(item)).toHaveLength(1);
      expect(await auditsOf(p.accountId)).toEqual([]);
    });

    it('is 409 when the post-merge check is off for the repository, when the item is not merged, and when it has no check at all', async () => {
      const p = await person('owner');
      const off = await seedChecked(p.accountId, 'unverified', { on: false });
      expect(await code(await post(p, path(off.item)))).toBe('action_not_available');
      const moved = await seedChecked(p.accountId, 'unverified');
      await admin.query(`UPDATE work_items SET stage = 'closed' WHERE id = $1`, [moved.item]);
      expect(await code(await post(p, path(moved.item)))).toBe('action_not_available');
      const bare = await seed(p.accountId, { stage: 'merged' });
      expect(await code(await post(p, path(bare.item)))).toBe('action_not_available');
      expect(await rowsOf(off.item)).toHaveLength(1);
      expect(await rowsOf(moved.item)).toHaveLength(1);
    });

    it('a plain member is 403 insufficient_role, a token is 403, an external item is refused, and an unknown id is 404: nothing is written', async () => {
      const p = await person('member');
      const { item } = await seedChecked(p.accountId, 'unverified');
      const res = await post(p, path(item));
      expect(res.status).toBe(403);
      expect(await code(res)).toBe('insufficient_role');
      const o = await person('owner');
      const mine = await seedChecked(o.accountId, 'unverified');
      expect((await post(await tokenFor(o, ['read']), path(mine.item))).status).toBe(403);
      const ext = await seedChecked(o.accountId, 'unverified', { provenance: 'external' });
      expect(await code(await post(o, path(ext.item)))).toBe('external_requires_human');
      expect((await post(o, path(randomUUID()))).status).toBe(404);
      expect((await post(o, path('not-a-uuid'))).status).toBe(404);
      for (const x of [item, mine.item, ext.item]) expect(await rowsOf(x)).toHaveLength(1);
    });

    it('another account\'s item is 404, and a second press (or a keyed replay) opens no second row', async () => {
      const mine = await person('owner');
      const theirs = await person('owner');
      const t = await seedChecked(theirs.accountId, 'unverified');
      expect((await post(mine, path(t.item))).status).toBe(404);
      expect(await rowsOf(t.item)).toHaveLength(1);

      const { item } = await seedChecked(mine.accountId, 'failed');
      const first = await post(mine, path(item), { headers: { 'idempotency-key': 'va-1' } });
      expect(first.status).toBe(202);
      const firstBody = (await first.json()) as Accepted;
      const replay = await post(mine, path(item), { headers: { 'idempotency-key': 'va-1' } });
      expect(replay.status).toBe(202);
      expect(((await replay.json()) as Accepted).action_id).toBe(firstBody.action_id);
      expect(await code(await post(mine, path(item)))).toBe('action_not_available');
      expect(await rowsOf(item)).toHaveLength(2);
      expect(await auditsOf(mine.accountId)).toHaveLength(1);
    });
  });

  // D#6: a person answers a point a passed check left to a person. Sessions of an owner or admin only.
  describe('Judging the points left to a person', () => {
    const MERGE = 'd'.repeat(40);
    const answersOf = async (row: string) => (await admin.query<{ point: number; answer: string; note: string | null; answered_by: string }>('SELECT point, answer, note, answered_by FROM verify_person_answers WHERE verify_row_id = $1 ORDER BY point', [row])).rows;

    /** A merged item whose check passed in the browser with criterion 2 left to a person. */
    async function seedPassed(accountId: string) {
      const { item } = await seed(accountId, { stage: 'merged' });
      const repo = (await one<{ repo_id: string }>('SELECT repo_id FROM work_items WHERE id = $1', [item]))!.repo_id;
      await admin.query(`INSERT INTO verify_settings (account_id, repo_id, enabled, base_url, eligibility) VALUES ($1, $2, true, 'https://app.example', 'all')`, [accountId, repo]);
      const batch = (await one<{ id: string }>('INSERT INTO verify_batches (account_id, repo_id) VALUES ($1, $2) RETURNING id', [accountId, repo]))!.id;
      const row = (await one<{ id: string }>(
        `INSERT INTO verify_rows (account_id, repo_id, batch_id, work_item_id, pr_number, merge_sha, journeys, person_criteria, person_points)
         VALUES ($1, $2, $3, $4, 9, $5, '[{"id":"c1","text":"Open the page","source":"spec"}]'::jsonb, '[2]'::jsonb, '[{"n":2,"text":"It feels right"}]'::jsonb) RETURNING id`,
        [accountId, repo, batch, item, MERGE],
      ))!.id;
      await admin.query(`UPDATE verify_rows SET status = 'deploying', deploy_by_order = true WHERE id = $1`, [row]);
      await admin.query(`UPDATE verify_rows SET status = 'running', method = 'chrome_runner', deployed_commit = $2, started_at = now() WHERE id = $1`, [row, MERGE]);
      const result = JSON.stringify([{ id: 'c1', result: 'pass', steps: [{ did: 'opened the page', dom_fact: 'heading', number: 1 }], console_errors: 0, undo_checked: true, reloaded: true }]);
      await admin.query(`UPDATE verify_rows SET status = 'verified', result = $2::jsonb, finished_at = now() WHERE id = $1`, [row, result]);
      return { item, row };
    }
    const answer = (who: Identity | string, item: string, body: Record<string, unknown>) => post(who, `/work-items/${item}/verify-judgement`, { body: JSON.stringify(body) });
    const bug = (who: Identity | string, item: string, body: Record<string, unknown>) => post(who, `/work-items/${item}/verify-judgement-bug`, { body: JSON.stringify(body) });

    it.each(['owner', 'admin'] as const)('an %s answers, the activity read shows it, and only a second press files the bug item', async (role) => {
      const p = await person(role);
      const { item, row } = await seedPassed(p.accountId);
      const at = { verify_row_id: row, merge_sha: MERGE };
      const res = await answer(p, item, { ...at, point: 2, answer: 'broken', note: 'nothing happens' });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ work_item_id: item, result: 'saved' });
      expect(await answersOf(row)).toEqual([{ point: 2, answer: 'broken', note: 'nothing happens', answered_by: p.userId }]);
      expect((await one<{ bug_item_id: string | null }>('SELECT bug_item_id FROM verify_rows WHERE id = $1', [row]))!.bug_item_id).toBeNull();

      const act = await handleApiRequest(new Request(`http://localhost/api/v1/work-items/${item}/activity`, { headers: { cookie: `${SESSION_COOKIE_NAME}=${await signSession(p)}` } }), appUserPool, platformOpsPool, ROUTES);
      expect(((await act.json()) as { verify: { status: string; person_check: Record<string, unknown> } }).verify).toMatchObject({
        status: 'failed',
        person_check: { row_id: row, merge_sha: MERGE, verdict: 'broken', can_answer: true, points: [{ point: 2, text: 'It feels right', answer: 'broken' }] },
      });

      const filed = await bug(p, item, at);
      expect(filed.status).toBe(200);
      const body = (await filed.json()) as { bug_item_id: string };
      expect((await one<{ bug_item_id: string }>('SELECT bug_item_id FROM verify_rows WHERE id = $1', [row]))!.bug_item_id).toBe(body.bug_item_id);
    });

    it('a member, a token and another account are refused; a replaced row, a long note and an extra field write nothing', async () => {
      const member = await person('member');
      const theirs = await seedPassed(member.accountId);
      const res = await answer(member, theirs.item, { verify_row_id: theirs.row, merge_sha: MERGE, point: 2, answer: 'works' });
      expect(res.status).toBe(403);
      expect(await code(res)).toBe('insufficient_role');

      const o = await person('owner');
      const mine = await seedPassed(o.accountId);
      const good = { verify_row_id: mine.row, merge_sha: MERGE, point: 2, answer: 'works' };
      const token = await tokenFor(o, ['read']);
      expect((await answer(token, mine.item, good)).status).toBe(403);
      expect((await bug(token, mine.item, { verify_row_id: mine.row, merge_sha: MERGE })).status).toBe(403);
      expect((await answer(o, theirs.item, { ...good, verify_row_id: theirs.row })).status).toBe(404);
      expect(await code(await answer(o, mine.item, { ...good, verify_row_id: randomUUID() }))).toBe('action_not_available');
      expect(await code(await answer(o, mine.item, { ...good, merge_sha: 'e'.repeat(40) }))).toBe('action_not_available');
      expect(await code(await bug(o, mine.item, { verify_row_id: mine.row, merge_sha: MERGE }))).toBe('action_not_available');
      expect((await answer(o, mine.item, { ...good, note: 'x'.repeat(501) })).status).toBe(422);
      expect((await answer(o, mine.item, { ...good, answered_by: member.userId })).status).toBe(422);
      for (const row of [mine.row, theirs.row]) expect(await answersOf(row)).toEqual([]);
    });
  });

  describe('Run the check again (D#6)', () => {
    const HEAD = 'a'.repeat(40);
    const ordered: unknown[] = [];
    let answer: { ok: true; runId: string; headSha: string } | { ok: false; reason: string };
    beforeEach(() => {
      ordered.length = 0;
      answer = { ok: true, runId: randomUUID(), headSha: HEAD };
      checkOrderDeps.order = async (who, beforeStart) => {
        // As the worker does it: the callback runs only when a start is about to be made, and before it.
        if (answer.ok) await beforeStart(answer.headSha);
        ordered.push(who);
        return answer;
      };
    });
    afterEach(() => {
      checkOrderDeps.order = null;
    });
    const audit = async (accountId: string) =>
      (await admin.query("SELECT actor, payload FROM audit_log WHERE account_id = $1 AND action = 'work_item.check_ordered'", [accountId])).rows;
    const press = (who: Identity | string, item: string) => post(who, `/work-items/${item}/check-again`);

    it.each(['owner', 'admin'] as const)('an %s orders it for their own item, and the audit row names who and which commit', async (role) => {
      const who = await person(role);
      const { item } = await seed(who.accountId, { stage: 'review_passed' });
      const res = await press(who, item);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ result: 'ordered', head_sha: HEAD });
      expect(ordered).toEqual([{ accountId: who.accountId, workItemId: item, userId: who.userId }]);
      expect(await audit(who.accountId)).toEqual([{ actor: who.userId, payload: expect.objectContaining({ work_item_id: item, head_sha: HEAD }) }]);
    });

    it('a member, a token, a stranger and the owner of another account order nothing', async () => {
      const owner = await person('owner');
      const { item } = await seed(owner.accountId, { stage: 'review_passed' });
      const member = await person('member');
      const mine = await seed(member.accountId, { stage: 'review_passed' });
      expect((await press(member, mine.item)).status).toBe(403);
      expect((await press(await tokenFor(owner, ['work_items:write']), item)).status).toBe(403);
      // A signed-in user who is no member of the account, with a session that names it.
      const stranger = randomUUID();
      await seedUser(admin, stranger);
      expect([401, 403, 404]).toContain((await press({ accountId: owner.accountId, userId: stranger }, item)).status);
      expect((await press(await person('owner'), item)).status).toBe(404);
      expect(ordered).toEqual([]);
      expect(await audit(owner.accountId)).toEqual([]);
    });

    it.each([
      ['not_held', /no longer holds/],
      ['not_on_runner', /no longer runs on your runner/],
      ['runner_daily_limit', /runner runs for today/],
      ['run_precheck_refused', /as it is set up now/],
      ['already_running', /already running/],
      ['already_checked', /already been checked/],
      ['halted', /halted/],
      ['no_runner_for_check', /can run just the check/],
      ['runner_offline', /offline/],
      ['no_check_command', /no approved check command/],
      ['spend_cap', /could not be started just now/],
    ])('when nothing is ordered (%s) the answer says why in words, and nothing is logged', async (reason, words) => {
      const who = await person('owner');
      const { item } = await seed(who.accountId, { stage: 'review_passed' });
      answer = { ok: false, reason };
      const body = (await (await press(who, item)).json()) as { result: string; sentence: string };
      expect(body.result).toBe('refused');
      expect(body.sentence).toMatch(words);
      expect(body.sentence).not.toContain('_');
      expect(await audit(who.accountId)).toEqual([]);
    });

    it('the audit row is there before anything is queued, and a press whose row cannot be written queues nothing', async () => {
      const who = await person('owner');
      const { item } = await seed(who.accountId, { stage: 'review_passed' });
      let rowsAtStart = -1;
      let started = 0;
      checkOrderDeps.order = async (_who, beforeStart) => {
        await beforeStart(HEAD);
        rowsAtStart = (await audit(who.accountId)).length;
        started += 1;
        return answer;
      };
      expect((await press(who, item)).status).toBe(200);
      expect([rowsAtStart, started]).toEqual([1, 1]);
      // Over the audit function's byte limit: the write is refused.
      checkOrderDeps.order = async (_who, beforeStart) => {
        await beforeStart(randomBytes(100_000).toString('base64'));
        started += 1;
        return answer;
      };
      expect((await press(who, item)).status).toBeGreaterThanOrEqual(400);
      expect(started).toBe(1);
    });

    it('with no worker to order it, the route answers 503', async () => {
      const who = await person('owner');
      const { item } = await seed(who.accountId, { stage: 'review_passed' });
      checkOrderDeps.order = null;
      expect((await press(who, item)).status).toBe(503);
    });
  });
});
