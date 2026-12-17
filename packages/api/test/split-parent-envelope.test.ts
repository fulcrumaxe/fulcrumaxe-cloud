import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { withTenant } from '@fx/db/src/withTenant.js';
import { effectiveRoleModel } from '@fx/core/src/role-settings/runPrice.js';
import { estimateItem } from '@fx/pipeline/estimate';
import { EnvelopeWriteError, itemSpentUsd, remainingAccountBudgetUsd, writeEnvelopeVersion } from '@fx/spend';
import { loadPlanData, resetPlanDataCache } from '@fx/plan-data';
import { planSplitParentEnvelope } from '../src/routes/split-parent-envelope.js';
import { planEnvelope } from '../src/routes/proposal-envelopes.js';
import { seedAccountWithMember } from './helpers/seed.js';

const MARGIN_PCT = 20;
/** Fixture prices of one run of each role, so every count shows in the sum. Panel and project-manager runs cost 1 each; the build and review prices are high enough that the sized amount clears the first run's reservation floor. */
const PRICE: Record<string, number> = {
  'project-manager': 1,
  'technical-architect': 1,
  'security-expert': 1,
  'cost-analyst': 1,
  'product-owner': 1,
  'performance-expert': 1,
  researcher: 1,
  'ux-designer': 1,
  executor: 9,
  'code-reviewer': 6,
  'acceptance-tester': 6,
  'security-reviewer': 2,
  debater: 2,
};
/** What the parent already spent on its panel and Spec before the children existed. */
const PARENT_SPENT = 5.99;
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/**
 * A split parent's envelope sized for its children (live bug 167). M1's shape: a feature split into 2 pull requests, each built once, fixed once and accepted twice.
 * The old plan priced one build, one review and one acceptance per child, plus a panel and a Spec the children never run, and let the parent's own panel and Spec
 * spend come out of the children's room.
 */
describe('split parent envelope sizing (bug 167)', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  const saved = process.env.FX_PLAN_DATA;

  beforeAll(async () => {
    process.env.FX_PLAN_DATA = JSON.stringify({ ...loadPlanData(), envelope: { defaultMarginPct: MARGIN_PCT, expectedFixRounds: 1 } });
    resetPlanDataCache();
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.API_DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    if (saved === undefined) delete process.env.FX_PLAN_DATA;
    else process.env.FX_PLAN_DATA = saved;
    resetPlanDataCache();
    admin.release();
    await Promise.all([adminPool.end(), appUserPool.end()]);
  });

  async function scene() {
    const who = await seedAccountWithMember(admin, { role: 'owner' });
    const repoId = randomUUID();
    await admin.query(
      `INSERT INTO repos (id, account_id, gh_repo_id, product, execution_mode, gh_owner, gh_name) VALUES ($1, $2, $3, 'team', 'runner_local', 'acme', 'widgets')`,
      [repoId, who.accountId, Math.floor(Math.random() * 1e9)],
    );
    // Ten finished runs of every role at its fixture price: the tenant's own median prices them (history), never the seed.
    for (const [role, usd] of Object.entries(PRICE)) {
      for (let i = 0; i < 10; i++) {
        const runId = randomUUID();
        await admin.query(`INSERT INTO agent_runs (id, account_id, role, runtime, status, model) VALUES ($1, $2, $3, 'production', 'succeeded', $4)`, [runId, who.accountId, role, effectiveRoleModel(role, null)]);
        await admin.query(`INSERT INTO ledger (account_id, kind, source, usd, run_id) VALUES ($1, 'model', 'customer_gateway', $2, $3)`, [who.accountId, usd, runId]);
      }
    }
    // The parent's own panel and Spec, already spent.
    const parent = (await admin.query<{ id: string }>(`INSERT INTO work_items (account_id, repo_id, kind, provenance, title) VALUES ($1, $2, 'feature', 'internal', 'Parent') RETURNING id`, [who.accountId, repoId])).rows[0]!.id;
    const runId = randomUUID();
    await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, model) VALUES ($1, $2, $3, 'project-manager', 'production', 'succeeded', $4)`, [runId, who.accountId, parent, effectiveRoleModel('project-manager', null)]);
    await admin.query(`INSERT INTO ledger (account_id, kind, source, usd, run_id) VALUES ($1, 'model', 'customer_gateway', $2, $3)`, [who.accountId, PARENT_SPENT, runId]);
    const planned = [0, 1].map((i) => ({ id: randomUUID(), repo_id: repoId, title: `Part ${i + 1}`, summary: null, category_hint: 'feature' }));
    return { who, repoId, parent, planned };
  }

  /** The envelope the planner wrote for a parent: its first version's amount. */
  async function sized(): Promise<{ amount: number; spent: number; repoId: string; accountId: string }> {
    const s = await scene();
    const envelopeId = await withTenant(appUserPool, s.who.accountId, s.who.userId, async (client) => {
      const spent = await itemSpentUsd(client, s.who.accountId, s.parent);
      expect(spent).toBeCloseTo(PARENT_SPENT, 4);
      await planSplitParentEnvelope(client, { accountId: s.who.accountId, workItemId: s.parent, planned: s.planned });
      return (await client.query<{ id: string }>('SELECT id FROM approval_envelopes WHERE account_id = $1', [s.who.accountId])).rows[0]!.id;
    });
    const row = (await admin.query<{ amount_usd: string; estimate_usd: string }>('SELECT amount_usd::text, estimate_usd::text FROM approval_envelopes WHERE id = $1 AND version = 1', [envelopeId])).rows[0]!;
    return { amount: Number(row.amount_usd), spent: PARENT_SPENT, repoId: s.repoId, accountId: s.who.accountId };
  }

  // One child: executor 9 x (1 build + 1 fix) + code review 6 x 2 + acceptance 6 x (1 + 1 fix + 1 extra) = 18 + 12 + 18 = 48. Two children: 96.
  const CHILDREN_USD = 2 * (PRICE.executor! * 2 + PRICE['code-reviewer']! * 2 + PRICE['acceptance-tester']! * 3);

  it('covers two children that are each built, fixed once and accepted twice, and the parent spend so far on top', async () => {
    const { amount } = await sized();
    expect(amount).toBeCloseTo(round4(CHILDREN_USD * (1 + MARGIN_PCT / 100) + PARENT_SPENT), 4);
  });

  it('a child is not charged a panel or a Spec: its estimate is its build and review runs only', async () => {
    const { repoId, accountId } = await sized();
    const full = await withTenant(appUserPool, accountId, (c) => estimateItem(c, { accountId, repoId, category: 'feature', title: 'Part 1' }));
    const child = await withTenant(appUserPool, accountId, (c) => estimateItem(c, { accountId, repoId, category: 'feature', title: 'Part 1', slotPhaseOnly: true }));
    expect(child.total_usd).toBeCloseTo(CHILDREN_USD / 2, 4);
    expect(child.total_usd).toBe(child.slot_phase_usd);
    expect(full.total_usd).toBeGreaterThan(child.total_usd);
  });

  it('each fix round adds an executor, a code review and an acceptance run', async () => {
    const { repoId, accountId } = await sized();
    const est = (fixRounds: number | null) => withTenant(appUserPool, accountId, (c) => estimateItem(c, { accountId, repoId, category: 'feature', slotPhaseOnly: true, fixRounds }));
    // bare plan: 9 + 6 + 6; each fix round adds an executor, a code review and an acceptance run (9 + 6 + 6), and the plan adds one more acceptance run
    expect((await est(null)).total_usd).toBeCloseTo(21, 4);
    expect((await est(0)).total_usd).toBeCloseTo(27, 4);
    expect((await est(2)).total_usd).toBeCloseTo(69, 4);
  });

  /** A hosted (model-paid) repo, so the account's model budget is what bounds a limit. */
  async function paidScene(budget: number) {
    const who = await seedAccountWithMember(admin, { role: 'owner' });
    await admin.query('UPDATE accounts SET model_budget_usd_month = $2 WHERE id = $1', [who.accountId, budget]);
    const repoId = randomUUID();
    await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product, execution_mode, gh_owner, gh_name) VALUES ($1, $2, $3, 'team', 'sandbox', 'acme', 'widgets')`, [repoId, who.accountId, Math.floor(Math.random() * 1e9)]);
    return { who, repoId };
  }
  const write = (who: { accountId: string; userId: string }, repoId: string, w: { amountUsd: number; minAmountUsd: number; carriedUsd?: number }) =>
    withTenant(appUserPool, who.accountId, who.userId, async (c) => writeEnvelopeVersion(c, { accountId: who.accountId, scope: 'item', repoId, ...w }));
  const refusal = async (p: Promise<unknown>): Promise<string> => p.then(() => 'accepted', (e: unknown) => (e instanceof EnvelopeWriteError ? e.code : 'other'));

  it('on a model-paid repo the room bounds the new money only: sized + carried is accepted, new money above the room is refused', async () => {
    const { who, repoId } = await paidScene(100);
    const room = await withTenant(appUserPool, who.accountId, who.userId, (c) => remainingAccountBudgetUsd(c, who.accountId, new Date(), { modelPaidByAccount: true }));
    expect(room).toBeGreaterThan(10);
    expect(await refusal(write(who, repoId, { amountUsd: room + 5, minAmountUsd: 1, carriedUsd: 5 }))).toBe('accepted');
    expect(await refusal(write(who, repoId, { amountUsd: room + 6, minAmountUsd: 1, carriedUsd: 5 }))).toBe('over_account_budget');
    // a limit with nothing carried is bounded by the room exactly as before
    expect(await refusal(write(who, repoId, { amountUsd: room + 1, minAmountUsd: 1 }))).toBe('over_account_budget');
  });

  it('the first-run floor is about the new money: a carried part cannot make an unaffordable limit clear it', async () => {
    const { who, repoId } = await paidScene(100);
    // 8 new + 5 carried = 13 clears a floor of 10 gross, but the new money does not
    expect(await refusal(write(who, repoId, { amountUsd: 13, minAmountUsd: 10, carriedUsd: 5 }))).toBe('envelope_below_first_run');
    expect(await refusal(write(who, repoId, { amountUsd: 15, minAmountUsd: 10, carriedUsd: 5 }))).toBe('accepted');
  });

  it('a limit a person typed is written as typed: the spend so far is never added to it, and the room check is the plain one', async () => {
    const { who, repoId } = await paidScene(1000);
    const room = await withTenant(appUserPool, who.accountId, who.userId, (c) => remainingAccountBudgetUsd(c, who.accountId, new Date(), { modelPaidByAccount: true }));
    const planned = [{ id: randomUUID(), repo_id: repoId, title: 'Part', summary: null, category_hint: 'small' }];
    const typed = await withTenant(appUserPool, who.accountId, who.userId, async (c) => {
      await planEnvelope({ accountId: who.accountId, scope: 'item', amountUsd: 500, carriedUsd: 5 })(c, planned);
      return (await c.query<{ amount_usd: string }>('SELECT amount_usd::text FROM approval_envelopes WHERE account_id = $1', [who.accountId])).rows[0]!.amount_usd;
    });
    expect(Number(typed)).toBe(500);
    // above the room it is refused even with a carried figure given
    await expect(withTenant(appUserPool, who.accountId, who.userId, (c) => planEnvelope({ accountId: who.accountId, scope: 'item', amountUsd: room + 1, carriedUsd: 5 })(c, planned))).rejects.toMatchObject({ code: 'over_account_budget' });
  });

  it('the proposal pre-fill and the estimate price the expected fix rounds in; the bare plan stays available for the throughput preview', async () => {
    const { repoId, accountId } = await sized();
    const est = (fixRounds?: number | null) => withTenant(appUserPool, accountId, (c) => estimateItem(c, { accountId, repoId, category: 'small', ...(fixRounds !== undefined && { fixRounds }) }));
    const bare = await est(null);
    const standard = await est();
    // the file's plan data expects one round: an executor, a code review and two acceptance runs more than the bare plan
    expect(standard.total_usd - bare.total_usd).toBeCloseTo(PRICE.executor! + PRICE['code-reviewer']! + PRICE['acceptance-tester']! * 2, 4);
    expect(standard.slot_phase_usd).toBeGreaterThan(bare.slot_phase_usd);
  });
});
