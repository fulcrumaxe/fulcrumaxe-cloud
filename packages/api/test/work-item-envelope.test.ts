import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { envelopeDeps } from '../src/routes/proposal-envelopes.js';
import { delegationToken } from './helpers/delegationFixture.js';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { withTenant } from '@fx/db/src/withTenant.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { insertApiToken } from '@fx/core/src/tokens/service.js';
import { addSpec, plannedFixture, row } from '@fx/db/test/helpers/plannedChildren.js';
import { seedAccount } from '@fx/db/test/helpers/seed.js';
import { childFirstRunUsd, estimateItem } from '@fx/pipeline';
import { envelopeLockKey } from '@fx/spend';
import { generateToken } from '../src/tokens/format.js';
import { hashToken } from '../src/tokens/resolve.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { workItemEnvelopeSchema } from '../src/routes/work-items.js';
import { seedAccountWithMember } from './helpers/seed.js';

/** GET /api/v1/work-items/{id} carries the spend limit the item draws on, so a person can see (and raise) what a split parent's children are held by. */
describe('GET /api/v1/work-items/{id}: envelope', { timeout: 60_000 }, () => {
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
    await adminPool.end();
    await appUserPool.end();
    await platformOpsPool.end();
  });

  async function get(who: { accountId: string; userId: string }, itemId: string): Promise<Response> {
    const headers = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession(who)}` });
    return handleApiRequest(new Request(`http://localhost/api/v1/work-items/${itemId}`, { method: 'GET', headers }), appUserPool, platformOpsPool, ROUTES);
  }
  async function getAsToken(bearer: string, itemId: string): Promise<Response> {
    const headers = new Headers({ authorization: `Bearer ${bearer}` });
    return handleApiRequest(new Request(`http://localhost/api/v1/work-items/${itemId}`, { method: 'GET', headers }), appUserPool, platformOpsPool, ROUTES);
  }

  async function seed(mode = 'runner_local') {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const repoId = randomUUID();
    await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product, execution_mode, gh_owner, gh_name, settings) VALUES ($1, $2, $3, 'team', $4, 'acme', 'docs', '{}'::jsonb)`, [repoId, owner.accountId, Math.floor(Math.random() * 1e9), mode]);
    return { owner, repoId };
  }
  const item = async (f: Awaited<ReturnType<typeof seed>>, envelopeId: string | null, repoId: string | null | undefined = undefined): Promise<string> =>
    (await admin.query<{ id: string }>(`INSERT INTO work_items (account_id, repo_id, kind, provenance, stage, envelope_id) VALUES ($1, $2, 'feature', 'internal', 'spec_ready', $3) RETURNING id`, [f.owner.accountId, repoId === undefined ? f.repoId : repoId, envelopeId])).rows[0]!.id;
  /** Pins a work item's `envelope_id` directly, the way a successful launch (`work_item_set_child_envelope`) leaves a planned PR child: `triaged`, no run, counted by `waiting_items`. A planned PR child itself can only be made through the real approval flow (the `work_items_planned_pr_guard` trigger), so `plannedFixture` makes it and this only pins it. */
  const pin = (childId: string, envelopeId: string) => admin.query('UPDATE work_items SET envelope_id = $2 WHERE id = $1', [childId, envelopeId]);
  async function addMember(accountId: string, role: 'admin' | 'member'): Promise<{ accountId: string; userId: string }> {
    const userId = randomUUID();
    await admin.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [userId, `${userId}@example.test`]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)`, [accountId, userId, role]);
    return { accountId, userId };
  }
  async function readToken(who: { accountId: string; userId: string }): Promise<string> {
    const plaintext = generateToken();
    await insertApiToken(appUserPool, { accountId: who.accountId, createdBy: who.userId, tokenHash: hashToken(plaintext), displayHint: 'fxat_...test', scopes: ['read', 'work_items:write'] as never, expiresAt: new Date(Date.now() + 86_400_000) });
    return plaintext;
  }

  it('an item with no envelope answers envelope: null', async () => {
    const f = await seed();
    const res = await get(f.owner, await item(f, null));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { envelope: unknown }).envelope).toBeNull();
  });

  it('an item on an envelope answers its id, scope, version, amount, what it has spent and what its next run needs', async () => {
    const f = await seed();
    const envelopeId = randomUUID();
    await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'item', 30, 1, $3)`, [envelopeId, f.owner.accountId, f.owner.userId]);
    await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'item', 45, 2, $3)`, [envelopeId, f.owner.accountId, f.owner.userId]);
    const itemId = await item(f, envelopeId);
    // A finished run on the person's own machine, priced at $1.25 by the cloud.
    const runner = randomUUID();
    const jkt = runner.replace(/-/g, '').padEnd(43, 'k');
    await admin.query(`INSERT INTO runners (id, account_id, registered_by, public_key_jwk, jkt, credential_mode) VALUES ($1, $2, $3, $4::jsonb, $5, 'subscription')`, [runner, f.owner.accountId, f.owner.userId, JSON.stringify({ kty: 'OKP', crv: 'Ed25519', x: jkt }), jkt]);
    const runId = randomUUID();
    await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, execution_mode, status, runner_id, dispatch_repo_id) VALUES ($1, $2, $3, 'project-manager', 'runner', 'runner_local', 'succeeded', $4, $5)`, [runId, f.owner.accountId, itemId, runner, f.repoId]);
    await admin.query(`INSERT INTO runner_run_usage (account_id, run_id, runner_id, credential_mode, model, input_tokens, output_tokens, api_equivalent_usd, price_table_version) VALUES ($1, $2, $3, 'subscription', 'sonnet-5', 10, 10, 1.25, '2026-11-01')`, [f.owner.accountId, runId, runner]);

    const res = await get(f.owner, itemId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { envelope: unknown };
    expect(workItemEnvelopeSchema.parse(body.envelope)).toEqual(body.envelope);
    expect(body.envelope).toMatchObject({ id: envelopeId, scope: 'item', version: 2, amount_usd: 45, spent_usd: 1.25, may_raise: true, waiting_items: 0, needed_usd: null });
    expect((body.envelope as { next_run_need_usd: number }).next_run_need_usd).toBeGreaterThan(0);
  });

  it("another account's item is a 404, never its envelope", async () => {
    const a = await seed();
    const b = await seed();
    const envelopeId = randomUUID();
    await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'item', 30, 1, $3)`, [envelopeId, b.owner.accountId, b.owner.userId]);
    expect((await get(a.owner, await item(b, envelopeId))).status).toBe(404);
  });

  describe('may_raise', () => {
    it('is true for an owner and an admin, false for a member and for a token, whatever its scopes', async () => {
      const f = await seed();
      const envelopeId = randomUUID();
      await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'item', 30, 1, $3)`, [envelopeId, f.owner.accountId, f.owner.userId]);
      const itemId = await item(f, envelopeId);
      const adminUser = await addMember(f.owner.accountId, 'admin');
      const member = await addMember(f.owner.accountId, 'member');
      const token = await readToken(f.owner);
      expect(((await (await get(f.owner, itemId)).json()) as { envelope: { may_raise: boolean } }).envelope.may_raise).toBe(true);
      expect(((await (await get(adminUser, itemId)).json()) as { envelope: { may_raise: boolean } }).envelope.may_raise).toBe(true);
      expect(((await (await get(member, itemId)).json()) as { envelope: { may_raise: boolean } }).envelope.may_raise).toBe(false);
      expect(((await (await getAsToken(token, itemId)).json()) as { envelope: { may_raise: boolean } }).envelope.may_raise).toBe(false);
    });

    it("is false for an owner on the weekly auto-start envelope: PUT /api/v1/envelopes/{id} refuses that scope with 409 envelope_scope", async () => {
      const f = await seed();
      const envelopeId = randomUUID();
      await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'weekly_autostart', 30, 1, $3)`, [envelopeId, f.owner.accountId, f.owner.userId]);
      const itemId = await item(f, envelopeId);
      const body = (await (await get(f.owner, itemId)).json()) as { envelope: { scope: string; may_raise: boolean } };
      expect(body.envelope).toMatchObject({ scope: "weekly_autostart", may_raise: false });
    });
  });

  /** A split parent whose envelope amount is chosen from the ACTUAL price of its children's first run, so a test can put the limit exactly at,
   * just above, or just below the boundary that matters -- `work_item_set_envelope` only allows attaching after approval (when the parent
   * already has children and a run) inside the SAME transaction as that approval, so unlike `plannedFixture`'s own `envelopeUsd` option, the
   * amount has to be chosen and attached BEFORE `work_item_approval_record` runs, not patched on afterward. */
  async function splitFixture(table: unknown[], amountUsd: (price: number) => number): Promise<{ t: Awaited<ReturnType<typeof seedAccount>>; parent: string; kids: Record<string, string>; envelope: string; price: number }> {
    const t = await seedAccount(admin, randomUUID());
    await admin.query(`UPDATE repos SET execution_mode = 'runner_local', gh_owner = 'acme', gh_name = 'docs', settings = '{}'::jsonb WHERE id = $1`, [t.repoId]);
    const price = await withTenant(appUserPool, t.accountId, t.userId, (c) => childFirstRunUsd(c, { accountId: t.accountId, repoId: t.repoId }));
    const parent = (await admin.query<{ id: string }>(
      `INSERT INTO work_items (account_id, repo_id, kind, provenance, title) VALUES ($1, $2, 'feature', 'internal', 'The parent feature') RETURNING id`,
      [t.accountId, t.repoId],
    )).rows[0]!.id;
    await addSpec(admin, t, parent, 1, table);
    const envelope = randomUUID();
    await admin.query(`INSERT INTO approval_envelopes (id, account_id, repo_id, scope, amount_usd, version, created_by) VALUES ($1, $2, NULL, 'batch', $3, 1, $4)`, [envelope, t.accountId, amountUsd(price), t.userId]);
    await withTenant(appUserPool, t.accountId, t.userId, (c) => c.query('SELECT work_item_set_envelope($1, $2)', [parent, envelope]));
    await withTenant(appUserPool, t.accountId, t.userId, (c) => c.query(`SELECT * FROM work_item_approval_record($1, 'work_item_approve')`, [parent]));
    // plannedFixture's own pmRun, mirrored here: a succeeded (not cancelled) run of the parent's own planner, the same thing that keeps a normal
    // split parent out of envelopeWaitingItems' "still waiting on a run" count -- without it, the parent itself would wrongly read as a 5th
    // waiting item alongside its own children, in the shared-envelope test below.
    await admin.query(`INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status) VALUES ($1, $2, 'project-manager', 'local', 'succeeded')`, [t.accountId, parent]);
    const kids: Record<string, string> = {};
    for (const r of (await admin.query<{ id: string; planned_pr_key: string }>('SELECT id, planned_pr_key FROM work_items WHERE parent_id = $1 AND planned_pr_key IS NOT NULL', [parent])).rows) kids[r.planned_pr_key] = r.id;
    return { t, parent, kids, envelope, price };
  }
  /** Deliberately short of even one child's first run, so the limit never fits regardless of how many waiting items there are. */
  const shortOfOne = (price: number): number => price / 2;

  describe('waiting_items and needed_usd', () => {
    it("count the planned PR children already pinned to the envelope, excluding a started one, and price needed_usd from the launch check's own arithmetic", async () => {
      const f = await splitFixture([row('a'), row('b')], shortOfOne);
      await pin(f.kids.a!, f.envelope);
      await pin(f.kids.b!, f.envelope);

      const body1 = ((await (await get(f.t, f.parent)).json()) as { envelope: { waiting_items: number; needed_usd: number; next_run_need_usd: number; spent_usd: number } }).envelope;
      expect(body1.waiting_items).toBe(2);
      expect(body1.needed_usd).toBeCloseTo(Math.ceil((body1.spent_usd + 2 * f.price) * 100) / 100, 6);

      // A started child (a live run) no longer waits.
      await admin.query(`INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status) VALUES ($1, $2, 'executor', 'local', 'running')`, [f.t.accountId, f.kids.a]);
      const body2 = ((await (await get(f.t, f.parent)).json()) as { envelope: { waiting_items: number; needed_usd: number; spent_usd: number } }).envelope;
      expect(body2.waiting_items).toBe(1);
      expect(body2.needed_usd).toBeCloseTo(Math.ceil((body2.spent_usd + 1 * f.price) * 100) / 100, 6);
    });

    it('counts a planned PR child even before it is ever admitted: a launch that would refuse it parent_envelope_reached never sets its envelope_id, so neither child here has one', async () => {
      const f = await splitFixture([row('a'), row('b')], shortOfOne);
      // Neither child is pinned: both are still at the point prepareChildLaunch would refuse parent_envelope_reached (no envelope_id of their own).

      const body = ((await (await get(f.t, f.parent)).json()) as { envelope: { waiting_items: number; needed_usd: number; spent_usd: number } }).envelope;
      expect(body.waiting_items).toBe(2);
      expect(body.needed_usd).toBeCloseTo(Math.ceil((body.spent_usd + 2 * f.price) * 100) / 100, 6);
    });

    it('counts one child already pinned to the envelope and one still waiting on it together (the release case envelope-settings.test.ts plays out)', async () => {
      const f = await splitFixture([row('pending'), row('blocked')], shortOfOne);
      await pin(f.kids.pending!, f.envelope);
      // f.kids.blocked keeps no envelope_id: the other half of what is waiting on this limit.

      const body = ((await (await get(f.t, f.parent)).json()) as { envelope: { waiting_items: number; needed_usd: number; spent_usd: number } }).envelope;
      expect(body.waiting_items).toBe(2);
      expect(body.needed_usd).toBeCloseTo(Math.ceil((body.spent_usd + 2 * f.price) * 100) / 100, 6);
    });

    it('needed_usd is null when next_run_need_usd cannot be priced (the item has no repo), even with items waiting', async () => {
      const f = await plannedFixture(admin, appUserPool, { table: [row('a'), row('b')], envelopeUsd: 30 });
      await pin(f.kids.a!, f.envelope!);
      await admin.query('UPDATE work_items SET repo_id = NULL WHERE id = $1', [f.parent]);

      const body = ((await (await get(f.t, f.parent)).json()) as { envelope: { waiting_items: number; needed_usd: number | null; next_run_need_usd: number | null } }).envelope;
      expect(body.waiting_items).toBe(1);
      expect(body.next_run_need_usd).toBeNull();
      expect(body.needed_usd).toBeNull();
    });

    describe('compared against the room the launch check would see', () => {
      it('ample room: the limit already covers every waiting item\'s first run, so none of them is really waiting on it', async () => {
        const f = await splitFixture([row('a'), row('b')], (price) => Math.ceil(2 * price * 100) / 100 + 5);
        const body = ((await (await get(f.t, f.parent)).json()) as { envelope: { waiting_items: number; needed_usd: number | null } }).envelope;
        expect(body.waiting_items).toBe(0);
        expect(body.needed_usd).toBeNull();
      });

      it('exactly enough room fits too: the boundary counts as covered, not as short', async () => {
        const f = await splitFixture([row('a'), row('b')], (price) => Math.ceil(2 * price * 100) / 100);
        const body = ((await (await get(f.t, f.parent)).json()) as { envelope: { waiting_items: number; needed_usd: number | null } }).envelope;
        expect(body.waiting_items).toBe(0);
        expect(body.needed_usd).toBeNull();
      });

      it('one cent short of that boundary does not fit: one of the two waits, and needed_usd still asks for the same figure', async () => {
        const f = await splitFixture([row('a'), row('b')], (price) => Math.ceil(2 * price * 100) / 100 - 0.01);
        const needed = Math.ceil(2 * f.price * 100) / 100;
        const body = ((await (await get(f.t, f.parent)).json()) as { envelope: { waiting_items: number; needed_usd: number | null } }).envelope;
        expect(body.waiting_items).toBe(1);
        expect(body.needed_usd).toBeCloseTo(needed, 6);
      });
    });

    it('needed_usd would be wrong if it dropped spent_usd: a part-spent envelope needs the spend covered too, not just the waiting items\' own runs', async () => {
      const f = await splitFixture([row('a'), row('b')], shortOfOne);
      const spendRun = (await admin.query<{ id: string }>(`INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status) VALUES ($1, $2, 'executor', 'local', 'succeeded') RETURNING id`, [f.t.accountId, f.parent])).rows[0]!.id;
      await admin.query(`INSERT INTO ledger (account_id, kind, source, usd, run_id) VALUES ($1, 'model', 'customer_gateway', 1.5, $2)`, [f.t.accountId, spendRun]);

      const body = ((await (await get(f.t, f.parent)).json()) as { envelope: { waiting_items: number; needed_usd: number; spent_usd: number } }).envelope;
      expect(body.spent_usd).toBeCloseTo(1.5, 6);
      expect(body.waiting_items).toBe(2);
      // Dropping spent_usd from the formula would answer Math.ceil(2 * price * 100) / 100 here, 1.50 short of the real figure.
      expect(body.needed_usd).toBeCloseTo(Math.ceil((1.5 + 2 * f.price) * 100) / 100, 6);
      expect(body.needed_usd).not.toBeCloseTo(Math.ceil(2 * f.price * 100) / 100, 2);
    });

    it('needed_usd would be wrong without rounding up to the cent: a price with a fraction of a cent must still round up, not truncate', async () => {
      // planned_pr_children_create only makes children for a table of two or more rows; 'b' depends on 'a', so 'b' is held back by the sibling
      // wait rather than money (same shape as childRoom.test.ts's own sibling-wait test) and only 'a' counts as waiting on the limit.
      const f = await splitFixture([row('a'), row('b', 'Title of b', ['a'])], shortOfOne);
      const body = ((await (await get(f.t, f.parent)).json()) as { envelope: { waiting_items: number; needed_usd: number } }).envelope;
      expect(body.waiting_items).toBe(1);
      const truncated = Math.floor(f.price * 100) / 100;
      const roundedUp = Math.ceil(f.price * 100) / 100;
      if (truncated !== roundedUp) expect(body.needed_usd).toBeCloseTo(roundedUp, 6);
      expect(body.needed_usd).toBeGreaterThanOrEqual(f.price);
    });

    it('counts every waiting item on a batch envelope shared by two split parents, not just the one asked about', async () => {
      const a = await splitFixture([row('x'), row('y')], shortOfOne);

      // A second split parent, on the same account, approved on its own but sharing the SAME batch envelope -- approveProposalBatch's own
      // shape (packages/core/src/plan/approve.ts): one planEnvelope call attaches one envelope to several proposals at once.
      const second = (await admin.query<{ id: string }>(
        `INSERT INTO work_items (account_id, repo_id, kind, provenance, title) VALUES ($1, $2, 'feature', 'internal', 'Second parent feature') RETURNING id`,
        [a.t.accountId, a.t.repoId],
      )).rows[0]!.id;
      await addSpec(admin, a.t, second, 1, [row('p'), row('q')]);
      await withTenant(appUserPool, a.t.accountId, a.t.userId, (c) => c.query('SELECT work_item_set_envelope($1, $2)', [second, a.envelope]));
      await withTenant(appUserPool, a.t.accountId, a.t.userId, (c) => c.query(`SELECT * FROM work_item_approval_record($1, 'work_item_approve')`, [second]));
      // Same as splitFixture's own parent: a succeeded planner run, so `second` itself (sitting at triaged, sharing the envelope) does not also
      // read as a waiting item alongside its own children.
      await admin.query(`INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status) VALUES ($1, $2, 'project-manager', 'local', 'succeeded')`, [a.t.accountId, second]);

      const body = ((await (await get(a.t, a.parent)).json()) as { envelope: { waiting_items: number; needed_usd: number; spent_usd: number } }).envelope;
      // a's own x and y plus second's own p and q: four children on one shared limit, none of them admitted.
      expect(body.waiting_items).toBe(4);
      expect(body.needed_usd).toBeCloseTo(Math.ceil((body.spent_usd + 4 * a.price) * 100) / 100, 6);
    });
  });

  describe("to_come_usd: everything still to come on a split's limit", () => {
    type Env = { amount_usd: number; spent_usd: number; needed_usd: number | null; to_come_usd: number | null; account_left_usd: number | null };
    const envelopeOf = async (who: { accountId: string; userId: string }, itemId: string): Promise<Env> => ((await (await get(who, itemId)).json()) as { envelope: Env }).envelope;
    const cents = (usd: number): number => Math.ceil(Math.round(usd * 10_000) / 100) / 100;
    /** A part's price: its build and reviews, as the split sized the limit. */
    const priceOf = async (t: { accountId: string; userId: string; repoId: string }, childId: string, slotPhaseOnly = true): Promise<number> => {
      const c = (await admin.query<{ kind: string; title: string }>('SELECT kind, title FROM work_items WHERE id = $1', [childId])).rows[0]!;
      const e = await withTenant(appUserPool, t.accountId, t.userId, (client) => estimateItem(client, { accountId: t.accountId, repoId: t.repoId, category: c.kind, title: c.title, ...(slotPhaseOnly && { slotPhaseOnly: true }) }));
      expect(e.basis).not.toBe('none');
      return e.total_usd;
    };
    /** Sets columns a test cannot reach through the product's own steps. */
    const force = async (sql: string, args: unknown[]) => {
      await admin.query('SET session_replication_role = replica');
      try {
        await admin.query(sql, args);
      } finally {
        await admin.query('SET session_replication_role = DEFAULT');
      }
    };

    it('is what is used plus each unfinished part at its price less what it has used; a finished part drops out and a follow-up is added', async () => {
      const f = await splitFixture([row('a'), row('b')], shortOfOne);
      const [a, b] = [await priceOf(f.t, f.kids.a!), await priceOf(f.t, f.kids.b!)];
      const first = await envelopeOf(f.t, f.parent);
      expect(first.to_come_usd).toBeCloseTo(cents(first.spent_usd + a + b), 6);
      expect(first.to_come_usd!).toBeGreaterThan(first.needed_usd!); // the next starts are only part of it

      // What a part has used moves from "to come" to "used": the total stays.
      await pin(f.kids.a!, f.envelope);
      const run = (await admin.query<{ id: string }>(`INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status) VALUES ($1, $2, 'executor', 'local', 'succeeded') RETURNING id`, [f.t.accountId, f.kids.a])).rows[0]!.id;
      await admin.query(`INSERT INTO ledger (account_id, kind, source, usd, run_id, budget) VALUES ($1, 'model', 'customer_gateway', 0.01, $2, 'model')`, [f.t.accountId, run]);
      const used = await envelopeOf(f.t, f.parent);
      expect(used.spent_usd).toBeCloseTo(first.spent_usd + 0.01, 6);
      expect(used.to_come_usd).toBeCloseTo(cents(used.spent_usd + a - 0.01 + b), 6);

      await force(`UPDATE work_items SET stage = 'merged' WHERE id = $1`, [f.kids.a]);
      const merged = await envelopeOf(f.t, f.parent);
      expect(merged.to_come_usd).toBeCloseTo(cents(merged.spent_usd + b), 6);

      // A follow-up made into an item is priced with its own Spec.
      const made = randomUUID();
      const followUp = randomUUID();
      await force(
        `INSERT INTO work_items (id, account_id, repo_id, kind, provenance, title, parent_id, planned_pr_key, follow_up_id) VALUES ($1, $2, $3, 'small', 'internal', 'Follow-up: one more test', $4, $5, $6)`,
        [made, f.t.accountId, f.t.repoId, f.parent, `fu-${followUp.replace(/-/g, '').slice(0, 12)}`, followUp],
      );
      const c = await priceOf(f.t, made, false);
      const followed = await envelopeOf(f.t, f.parent);
      expect(followed.to_come_usd).toBeCloseTo(cents(followed.spent_usd + b + c), 6);
      // A part's own page shows the same figure.
      await pin(f.kids.b!, f.envelope);
      expect((await envelopeOf(f.t, f.kids.b!)).to_come_usd).toBeCloseTo(followed.to_come_usd!, 6);
    });

    it('is null when the limit is not a split’s alone', async () => {
      const f = await splitFixture([row('a'), row('b')], shortOfOne);
      expect((await envelopeOf(f.t, f.parent)).to_come_usd).not.toBeNull();
      await admin.query(`INSERT INTO work_items (account_id, repo_id, kind, provenance, stage, envelope_id) VALUES ($1, $2, 'feature', 'internal', 'spec_ready', $3)`, [f.t.accountId, f.t.repoId, f.envelope]);
      expect((await envelopeOf(f.t, f.parent)).to_come_usd).toBeNull();
    });

    it('says what the account can still spend only when a raise alone would not reach the figure', async () => {
      const f = await splitFixture([row('a'), row('b')], shortOfOne);
      // Runner mode: the account pays no model, so no monthly model budget cuts the limit.
      expect((await envelopeOf(f.t, f.parent)).account_left_usd).toBeNull();
      await admin.query(`UPDATE repos SET execution_mode = 'sandbox' WHERE id = $1`, [f.t.repoId]);
      await admin.query('UPDATE accounts SET model_budget_usd_month = 100000 WHERE id = $1', [f.t.accountId]);
      expect((await envelopeOf(f.t, f.parent)).account_left_usd).toBeNull();
      await admin.query('UPDATE accounts SET model_budget_usd_month = 0, hosted_plan_paid = false WHERE id = $1', [f.t.accountId]);
      const short = await envelopeOf(f.t, f.parent);
      expect(short.to_come_usd!).toBeGreaterThan(short.amount_usd);
      expect(short.account_left_usd).toBe(0);

      // A delegation token is not told the account's budget; the rest of the read is the same.
      const bearer = await delegationToken(appUserPool, f.t, f.t.repoId);
      const delegated = ((await (await getAsToken(bearer, f.parent)).json()) as { envelope: Env }).envelope;
      expect(delegated).toMatchObject({ to_come_usd: short.to_come_usd, account_left_usd: null });

      // A budget that cannot be read leaves only this figure out. The last look-up of the account is the one that reading makes.
      const real = envelopeDeps.isOperatorAccount;
      let looks = 0;
      const spy = vi.spyOn(envelopeDeps, 'isOperatorAccount').mockImplementation((id) => (looks++, real(id)));
      await envelopeOf(f.t, f.parent);
      const total = looks;
      expect(total).toBeGreaterThan(0);
      looks = 0;
      spy.mockImplementation((id) => {
        if (++looks === total) throw new Error('the budget cannot be read');
        return real(id);
      });
      try {
        expect(await envelopeOf(f.t, f.parent)).toMatchObject({ to_come_usd: short.to_come_usd, account_left_usd: null });
      } finally {
        spy.mockRestore();
      }
    });

    it('says nothing about the account once the limit covers the figure', async () => {
      const f = await splitFixture([row('a'), row('b')], () => 100_000);
      await admin.query(`UPDATE repos SET execution_mode = 'sandbox' WHERE id = $1`, [f.t.repoId]);
      const env = await envelopeOf(f.t, f.parent);
      expect(env.to_come_usd!).toBeLessThan(env.amount_usd);
      expect(env.account_left_usd).toBeNull();
    });
  });

  it('answers while another transaction holds the envelope lock: the read takes no lock of its own', async () => {
    const f = await seed();
    const envelopeId = randomUUID();
    await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'item', 30, 1, $3)`, [envelopeId, f.owner.accountId, f.owner.userId]);
    const itemId = await item(f, envelopeId);
    const holder = await adminPool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [envelopeLockKey(f.owner.accountId, envelopeId)]);
      const res = await get(f.owner, itemId);
      expect(res.status).toBe(200);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });
});
