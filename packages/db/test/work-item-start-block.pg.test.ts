import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';
import { findRlsViolations } from '../src/rlsInventory.js';
import { plannedFixture, row } from './helpers/plannedChildren.js';

/**
 * 1239: the check in agent_runs' create transaction. A stop on a spending question, or a planned PR whose parent will not be built, refuses every run until a person
 * presses something on the item. Presses are filed through run_action_request as a member, the way the routes file them.
 */
describe('agent run start block (1239)', () => {
  let adminPool: Pool;
  let appPool: Pool;
  let admin: PoolClient;
  let a: SeedRefs;
  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    admin = await adminPool.connect();
    a = await seedAccount(admin, randomUUID());
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await appPool.end();
  });

  /** Which account a row belongs to: a planned PR needs its own (its parent is approved the way the product approves one). */
  const owner = new Map<string, SeedRefs>();
  const of = (w: string) => owner.get(w) ?? a;
  async function item(stage = 'in_progress'): Promise<string> {
    const id = randomUUID();
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage) VALUES ($1, $2, $3, 'feature', 'internal', $4)", [id, a.accountId, a.repoId, stage]);
    return id;
  }
  async function piece(stage = 'triaged'): Promise<{ parent: string; w: string }> {
    const f = await plannedFixture(admin, appPool, { table: [row('k0'), row('k1')], dial: null, weeklyUsd: null });
    const w = f.kids.k0!;
    owner.set(w, f.t);
    owner.set(f.parent, f.t);
    await admin.query('UPDATE work_items SET stage = $2 WHERE id = $1', [w, stage]);
    await admin.query("UPDATE work_items SET stage = 'in_progress' WHERE id = $1", [f.parent]);
    return { parent: f.parent, w };
  }
  const run = (w: string | null, role = 'code-reviewer', mode: string | null = 'sandbox', status = 'pending') =>
    admin.query<{ id: string }>('INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, execution_mode) VALUES ($1, $2, $3, \'production\', $4, $5) RETURNING id', [of(w ?? '').accountId, w, role, status, mode]);
  const refused = (w: string, reason: string, role?: string) => expect(run(w, role)).rejects.toMatchObject({ code: 'HX409', message: reason });
  const allowed = (w: string | null, role?: string, mode?: string | null) => expect(run(w, role, mode === undefined ? 'sandbox' : mode)).resolves.toBeDefined();
  const read = (w: string) => withTenant(appPool, of(w).accountId, async (c) => (await c.query<{ b: string | null }>('SELECT work_item_start_block($1) AS b', [w])).rows[0]!.b);

  async function answered(w: string, choice: string, type = 'spend_past_envelope'): Promise<string> {
    const id = (await admin.query<{ id: string }>(
      `INSERT INTO decision_asks (account_id, work_item_id, decision_type, options, proposed, rationale, input_trust_classes, answer_due_at, timeout_outcome)
       VALUES ($1, $2, $3, '[{"id":"raise_limit","label":"Raise"},{"id":"stop_item","label":"Stop"}]', 'stop_item', 'why', '[]', now() + interval '1 day', 'stop_and_flag') RETURNING id`,
      [of(w).accountId, w, type])).rows[0]!.id;
    await admin.query("UPDATE decision_asks SET state = 'answered', answered_option = $2, answered_by = $3, answered_at = now() WHERE id = $1", [id, choice, of(w).userId]);
    return id;
  }
  const press = (kind: string, target: string) =>
    withTenant(appPool, of(target).accountId, of(target).userId, undefined, async (c) => (await c.query<{ action_id: string }>('SELECT action_id FROM run_action_request($1, $2, $3, $4)', [kind, target, randomUUID(), 'h'.repeat(64)])).rows[0]!.action_id);

  it('after "stop" no run of the item is made, whatever the role; raising the limit is not a stop; an item with no work item run is unaffected', async () => {
    const w = await item();
    await allowed(w);
    await answered(w, 'stop_item');
    for (const role of ['executor', 'code-reviewer', 'security-reviewer', 'acceptance-tester', 'project-manager', 'technical-architect', 'debater']) await refused(w, 'stopped_by_person', role);
    expect(await read(w)).toBe('stopped_by_person');
    const raised = await item();
    await answered(raised, 'raise_limit');
    await allowed(raised);
    await allowed(null);
  });

  it('a record of work (no mode, no repository) and the publication of a finished run are not starts', async () => {
    const w = await item();
    await answered(w, 'stop_item');
    await allowed(w, 'project-manager', null);
    await allowed(w, 'plane_publish');
  });

  it('a merged item is never refused: its verification and undo run', async () => {
    const { parent, w } = await piece('merged');
    await answered(w, 'stop_item');
    await admin.query("UPDATE work_items SET stage = 'closed', halted_at = now(), halt_action_id = gen_random_uuid() WHERE id = $1", [parent]);
    await allowed(w);
  });

  it.each(['advance_work_item', 'respec_work_item', 'amend_spec_work_item', 'continue_work_item'])("a person's %s after the stop ends it; one from before does not", async (kind) => {
    const w = await item();
    await press(kind, w);
    await answered(w, 'stop_item');
    await refused(w, 'stopped_by_person');
    await admin.query("UPDATE run_action_requests SET state = 'done', finished_at = now() WHERE target_id = $1", [w]);
    await press(kind, w);
    await allowed(w);
    expect(await read(w)).toBeNull();
  });

  it("a person's Retry of one of the item's runs ends the stop; a retry of another item's run and a cancel do not", async () => {
    const [w, other] = [await item(), await item()];
    const mine = (await run(w, 'code-reviewer', 'sandbox', 'failed')).rows[0]!.id;
    const theirs = (await run(other, 'code-reviewer', 'sandbox', 'failed')).rows[0]!.id;
    await answered(w, 'stop_item');
    await press('retry_run', theirs);
    await press('cancel_work_item', w);
    await refused(w, 'stopped_by_person');
    await press('retry_run', mine);
    await allowed(w);
  });

  it("the dial's own request (actor 'policy') is no press", async () => {
    const w = await item();
    await answered(w, 'stop_item');
    await admin.query(
      "INSERT INTO audit_log (account_id, actor, action, payload, created_at) VALUES ($1, 'policy', 'run_action.requested', jsonb_build_object('action_id', gen_random_uuid(), 'kind', 'advance_work_item', 'target_id', $2::text), clock_timestamp())",
      [of(w).accountId, w]);
    await refused(w, 'stopped_by_person');
  });

  it('a request marked automatic is no press; only the person a request names can mark it', async () => {
    const w = await item();
    await answered(w, 'stop_item');
    const action = await press('advance_work_item', w);
    const sql = 'SELECT run_action_mark_automatic($1::uuid)';
    await expect(withTenant(appPool, of(w).accountId, randomUUID(), undefined, (c) => c.query(sql, [action]))).rejects.toMatchObject({ code: '42501' });
    await expect(withTenant(appPool, of(w).accountId, (c) => c.query(sql, [action]))).rejects.toMatchObject({ code: '42501' });
    await withTenant(appPool, of(w).accountId, of(w).userId, undefined, (c) => c.query(sql, [action]));
    await refused(w, 'stopped_by_person');
  });

  // The read asks for no principal because of this: of the kinds that end a stop, a token can file none (and 'system' is tied to resume_decision by a table check).
  it('a token cannot file a press that would end a stop', async () => {
    const w = await item();
    const token = (await admin.query<{ id: string }>(
      "INSERT INTO api_tokens (account_id, created_by, token_hash, display_hint, scopes, expires_at) VALUES ($1, $2, $3, 'fx_…abcd', ARRAY['runs:cancel'], now() + interval '1 day') RETURNING id",
      [a.accountId, a.userId, randomUUID().replace(/-/g, '').padEnd(64, '0')])).rows[0]!.id;
    for (const kind of ['advance_work_item', 'respec_work_item', 'amend_spec_work_item', 'continue_work_item', 'retry_run']) {
      await expect(withTenant(appPool, a.accountId, a.userId, token, (c) => c.query('SELECT action_id FROM run_action_request($1, $2, $3, $4)', [kind, w, randomUUID(), 'h'.repeat(64)]))).rejects.toMatchObject({ code: '42501' });
    }
  });

  it("a person's answer to another question about the item ends the stop; the stop answer's own resume does not", async () => {
    const w = await item();
    const stop = await answered(w, 'stop_item');
    await press('resume_decision', stop);
    await refused(w, 'stopped_by_person');
    const other = await answered(w, 'raise_limit', 'decision_past_dial');
    await press('resume_decision', other);
    await allowed(w);
  });

  it("a parent's stop covers its planned PR, until a person approves the piece or the parent again", async () => {
    for (const where of ['piece', 'parent'] as const) {
      const { parent, w } = await piece();
      await answered(parent, 'stop_item');
      await refused(w, 'stopped_by_person', 'executor');
      await press('advance_work_item', where === 'piece' ? w : parent);
      await allowed(w, 'executor');
    }
  });

  it.each([['halted', 'parent_halted'], ['merged', 'parent_ended'], ['closed_unmerged', 'parent_ended'], ['closed', 'parent_ended']])(
    'a planned PR whose parent is %s starts only for a person who presses the piece',
    async (state, reason) => {
      const { parent, w } = await piece();
      await allowed(w, 'executor');
      if (state === 'halted') await admin.query('UPDATE work_items SET halted_at = now(), halt_action_id = gen_random_uuid(), updated_at = now() WHERE id = $1', [parent]);
      else await admin.query('UPDATE work_items SET stage = $2, updated_at = now() WHERE id = $1', [parent, state]);
      await refused(w, reason, 'executor');
      await refused(w, reason);
      expect(await read(w)).toBe(reason);
      // Approving the parent again is not a press on the piece.
      await press('advance_work_item', parent);
      await refused(w, reason);
      await press('advance_work_item', w);
      await allowed(w, 'executor');
    },
  );

  it('under a merged parent a piece that has built keeps its reviews and fix rounds; under a halted or closed one it does not', async () => {
    const { parent, w } = await piece('pr_opened');
    await run(w, 'executor', 'sandbox', 'succeeded');
    await admin.query("UPDATE work_items SET stage = 'merged', updated_at = now() WHERE id = $1", [parent]);
    await allowed(w, 'code-reviewer');
    await allowed(w, 'executor');
    await admin.query("UPDATE work_items SET stage = 'closed', updated_at = now() WHERE id = $1", [parent]);
    await refused(w, 'parent_ended');
    await admin.query("UPDATE work_items SET stage = 'merged', halted_at = now(), halt_action_id = gen_random_uuid() WHERE id = $1", [parent]);
    await refused(w, 'parent_halted');
  });

  it('a stop answered while a start is under way: whichever commits first wins, and the other sees it', async () => {
    const w = await item();
    const ask = (await admin.query<{ id: string }>(
      `INSERT INTO decision_asks (account_id, work_item_id, decision_type, options, proposed, rationale, input_trust_classes, answer_due_at, timeout_outcome)
       VALUES ($1, $2, 'spend_past_envelope', '[{"id":"raise_limit","label":"Raise"},{"id":"stop_item","label":"Stop"}]', 'stop_item', 'why', '[]', now() + interval '1 day', 'stop_and_flag') RETURNING id`,
      [a.accountId, w])).rows[0]!.id;
    const answer = "UPDATE decision_asks SET state = 'answered', answered_option = 'stop_item', answered_by = $2, answered_at = clock_timestamp() WHERE id = $1";
    const other = await adminPool.connect();
    const pid = (await other.query<{ p: number }>('SELECT pg_backend_pid() AS p')).rows[0]!.p;
    const waiting = async () => {
      for (let i = 0; i < 200; i++) {
        if ((await admin.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'", [pid])).rows.length > 0) return true;
        await new Promise((r) => setTimeout(r, 10));
      }
      return false;
    };
    const insert = "INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, execution_mode) VALUES ($1, $2, 'executor', 'production', 'pending', 'sandbox')";
    try {
      // The answer is first: the start waits for it, then is refused.
      await admin.query('BEGIN');
      await admin.query(answer, [ask, a.userId]);
      const start = other.query(insert, [a.accountId, w]).then(() => 'made', (e: { message: string }) => e.message);
      expect(await waiting()).toBe(true);
      await admin.query('COMMIT');
      expect(await start).toBe('stopped_by_person');
      // The start is first: the answer waits for it, and the run stands.
      const w2 = await item();
      const ask2 = (await admin.query<{ id: string }>(
        `INSERT INTO decision_asks (account_id, work_item_id, decision_type, options, proposed, rationale, input_trust_classes, answer_due_at, timeout_outcome)
         VALUES ($1, $2, 'spend_past_envelope', '[{"id":"raise_limit","label":"Raise"},{"id":"stop_item","label":"Stop"}]', 'stop_item', 'why', '[]', now() + interval '1 day', 'stop_and_flag') RETURNING id`,
        [a.accountId, w2])).rows[0]!.id;
      await admin.query('BEGIN');
      await admin.query(insert, [a.accountId, w2]);
      const late = other.query(answer, [ask2, a.userId]).then(() => 'answered');
      expect(await waiting()).toBe(true);
      await admin.query('COMMIT');
      expect(await late).toBe('answered');
    } finally {
      await admin.query('ROLLBACK').catch(() => undefined);
      other.release();
    }
  });

  it('the read answers for the caller\'s own account only, and the definer role changes no row: its one write is the automatic mark', async () => {
    const b = await seedAccount(admin, randomUUID());
    const w = await item();
    await answered(w, 'stop_item');
    expect(await withTenant(appPool, b.accountId, async (c) => (await c.query<{ b: string | null }>('SELECT work_item_start_block($1) AS b', [w])).rows[0]!.b)).toBeNull();
    await expect(appPool.query('SELECT work_item_start_block($1)', [w])).rejects.toMatchObject({ code: '42501' });
    await expect(withTenant(appPool, a.accountId, (c) => c.query('SELECT work_item_start_block_of($1, $2, false)', [a.accountId, w]))).rejects.toMatchObject({ code: '42501' });
    const writes = await admin.query<{ p: string }>(
      "SELECT tablename || '|' || cmd || '|' || coalesce(with_check, '') AS p FROM pg_policies WHERE roles = ARRAY['work_item_start_definer']::name[] AND cmd <> 'SELECT' ORDER BY 1");
    expect(writes.rows.map((r) => r.p.split('|').slice(0, 2).join('|'))).toEqual(['audit_log|INSERT', 'decision_asks|UPDATE', 'work_items|UPDATE']);
    expect(writes.rows[0]!.p).toContain("'run_action.automatic'");
    expect(writes.rows.slice(1).map((r) => r.p.split('|')[2])).toEqual(['false', 'false']);
    expect(await findRlsViolations(admin)).toEqual([]);
  });
});
