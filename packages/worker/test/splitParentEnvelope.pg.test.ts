import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { createRecordingRunActionSignal } from "@fx/core/src/runActions/index.js";
import { SESSION_COOKIE_NAME, signSession } from "@fx/core/src/auth/session.js";
import { itemSpentUsd, remainingAccountBudgetUsd } from "@fx/spend";
import { publishLightSpec } from "../../pipeline/src/advance/lightSpec.js";
import { runTriageStep } from "../../pipeline/src/plan/step.js";
import { OWNER, fixtureClassifier } from "../../pipeline/test/plan/helpers/panelFixtures.js";
import { handleApiRequest } from "../../api/src/handler.js";
import { ROUTES } from "../../api/src/routes/index.js";
import { runActionDeps } from "../../api/src/routes/run-actions.js";
import { prefill, priceProposals } from "../../api/src/routes/proposal-envelopes.js";
import { createAdvanceModule } from "../src/advance.js";

/**
 * [pg] The spend limit a split parent gets at the person's approval covers the WHOLE plan: one estimate per planned pull request, summed, times (1 + margin), capped at
 * the account's room. It was one estimate for the parent, so a plan of N pull requests stalled after the first child (`parent_envelope_reached`). The Spec is published by
 * the real `publishLightSpec`, and the approval is the real `POST /work-items/{id}/approve`; the expected amount is computed here from the same pricing the batch approval uses.
 */
describe("a split parent's envelope is priced for every planned pull request [pg]", { timeout: 90_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let appPool: Pool;
  let opsPool: Pool;
  const signal = createRecordingRunActionSignal();
  let nextNumber = 9900;

  beforeAll(async () => {
    process.env.FX_SESSION_SECRET = "s".repeat(32);
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
    opsPool = createPool(process.env.WORKER_DATABASE_URL_PLATFORM_OPS!);
  });
  afterAll(async () => {
    delete process.env.FX_SESSION_SECRET;
    admin.release();
    for (const p of [adminPool, writerPool, appPool, opsPool]) await p.end();
  });
  beforeEach(() => {
    runActionDeps.getRunActionSignal = () => signal;
  });
  afterEach(() => {
    runActionDeps.getRunActionSignal = () => null;
  });

  const plan = (n: number) => {
    const rows = Array.from({ length: n }, (_, i) => ({ key: `page-${i}`, title: `Docs page ${i}`, depends_on: [] as string[] }));
    return { feasible: true, reason: "", split_proposed: n > 1, summary: "Pages.", spec: rows.map((r, i) => `${i + 1}. ${r.title} exists.`).join("\n"), acceptance_files: ["docs/a.md"], planned_prs: rows };
  };

  /** A triaged doc item with NO envelope and its short Spec published with `n` planned pull requests. */
  async function specReady(n: number, budgetUsd = 600): Promise<{ a: SeedRefs; workItemId: string }> {
    const a = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [a.repoId]);
    await admin.query("UPDATE accounts SET model_budget_usd_month = $2 WHERE id = $1", [a.accountId, budgetUsd]);
    const t = await runTriageStep(
      { pool: writerPool, accountId: a.accountId, classifier: fixtureClassifier("doc") },
      { mode: "new", event: { ...OWNER, body: "Document the pages." }, title: "Docs pages", sourceEventId: randomUUID(), repoId: a.repoId },
    );
    if (t.status !== "triaged") throw new Error(`fixture: ${JSON.stringify(t)}`);
    const workItemId = t.workItemId;
    await admin.query("UPDATE work_items SET gh_number = $2, repo_id = $3 WHERE id = $1", [workItemId, nextNumber++, a.repoId]);
    const pmRun = randomUUID();
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope) VALUES ($1, $2, $3, 'project-manager', 'production', 'succeeded', $4::jsonb)", [pmRun, a.accountId, workItemId, JSON.stringify(plan(n))]);
    const mod = createAdvanceModule(writerPool, { starter: null as never, resolveRunSeat: null as never, startAdvance: async () => undefined, triage: null, registry: {} as never, lightSpec: publishLightSpec });
    expect(await mod.advanceLightSpec({ accountId: a.accountId, userId: a.userId, workItemId, haltEpoch: 0 }, pmRun, randomUUID())).toMatchObject({ status: "published", version: 1 });
    return { a, workItemId };
  }

  async function approve(a: SeedRefs, workItemId: string): Promise<Response> {
    const h = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession({ accountId: a.accountId, userId: a.userId })}` });
    return handleApiRequest(new Request(`http://localhost/api/v1/work-items/${workItemId}/approve`, { method: "POST", headers: h }), appPool, opsPool, ROUTES);
  }
  const amountOf = async (workItemId: string): Promise<number | null> => {
    const r = await admin.query<{ amount_usd: string }>("SELECT e.amount_usd FROM approval_envelopes e JOIN work_items w ON w.envelope_id = e.id WHERE w.id = $1 ORDER BY e.version DESC LIMIT 1", [workItemId]);
    return r.rows[0] ? Number(r.rows[0].amount_usd) : null;
  };

  /** What the split parent's pricing says for these planned pull requests: each priced for its build and reviews with the expected fix rounds, summed, times (1 + margin), capped, plus the parent's own spend. */
  async function expected(a: SeedRefs, workItemId: string, children: number): Promise<{ one: number; all: number; capped: boolean; estimate: number; carried: number }> {
    return withTenant(appPool, a.accountId, a.userId, async (c) => {
      const kids = (await c.query<{ id: string; title: string; kind: string }>("SELECT id, title, kind FROM work_items WHERE parent_id = $1 AND planned_pr_key IS NOT NULL ORDER BY planned_pr_key", [workItemId])).rows;
      expect(kids).toHaveLength(children);
      const asProposal = (k: { id: string; title: string; kind: string }) => ({ id: k.id, repo_id: a.repoId, title: k.title, summary: null, category_hint: k.kind });
      const pricedAll = await priceProposals(c, { accountId: a.accountId, repoId: a.repoId, proposals: kids.map(asProposal), slotPhaseOnly: true });
      const pricedOne = await priceProposals(c, { accountId: a.accountId, repoId: a.repoId, proposals: [asProposal(kids[0]!)], slotPhaseOnly: true });
      const carried = await itemSpentUsd(c, a.accountId, workItemId);
      const all = prefill(pricedAll.totalUsd, pricedAll.marginPct, pricedAll.remainingUsd, pricedAll.firstRunUsd);
      const one = prefill(pricedOne.totalUsd, pricedOne.marginPct, pricedOne.remainingUsd, pricedOne.firstRunUsd);
      return { one: one.amountUsd, all: all.amountUsd + carried, capped: all.capped, estimate: pricedAll.totalUsd, carried };
    });
  }

  it("a 3-PR plan's envelope is the sum of three estimates times the margin, and larger than one PR's", async () => {
    const { a, workItemId } = await specReady(3);
    expect((await approve(a, workItemId)).status).toBe(202);
    const want = await expected(a, workItemId, 3);
    expect(want.estimate).toBeGreaterThan(0);
    expect(want.capped).toBe(false);
    expect(want.all).toBeGreaterThan(want.one);
    expect(await amountOf(workItemId)).toBeCloseTo(want.all, 4);
  });

  it("the cap holds: with less room than the plan needs the envelope is the account's remaining budget", async () => {
    const free = await specReady(3);
    expect((await approve(free.a, free.workItemId)).status).toBe(202);
    const full = (await amountOf(free.workItemId))!;
    // Room for the limit of one pull request but not of three.
    const { a, workItemId } = await specReady(3, Math.max(full / 2, 1));
    expect((await approve(a, workItemId)).status).toBe(202);
    const room = await withTenant(appPool, a.accountId, a.userId, (c) => remainingAccountBudgetUsd(c, a.accountId, new Date(), { modelPaidByAccount: true }));
    const want = await expected(a, workItemId, 3);
    expect(want.capped).toBe(true);
    const got = (await amountOf(workItemId))!;
    expect(got).toBeCloseTo(want.all, 4);
    expect(got).toBeLessThanOrEqual(Math.floor(room * 1e4) / 1e4 + want.carried + 1e-6);
    expect(got).toBeLessThan(full);
  });

  it("a plan of one pull request attaches no envelope, as before", async () => {
    const { a, workItemId } = await specReady(1);
    expect((await approve(a, workItemId)).status).toBe(202);
    expect(await amountOf(workItemId)).toBeNull();
  });
});
