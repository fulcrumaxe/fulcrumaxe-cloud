import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lockEngineQuantity } from "@fx/core/src/onboarding/liveEngines.js";
import { seedF2, type F2Fixture } from "@fx/db/test/helpers/members.js";
import { draftRoute } from "../src/index.js";
import { harness, type Harness } from "./helpers.js";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * [pg] FU-374 fix round: plan approval takes the account's engine count lock BEFORE its first write. The subscription write (`applySubscriptionInTx`) takes that lock and then the account row `FOR UPDATE`;
 * approval's audit insert holds `FOR KEY SHARE` on the account row (the audit table's FK), so an approve that took the lock after its write formed a cycle with it (CWE-833, Postgres 40P01).
 * Real Postgres, the real approve route; the sync's lock order is played by a transaction that does what the sync does, in its order.
 */
describe("plan approval and the subscription quantity write never deadlock [pg]", () => {
  let h: Harness;
  beforeAll(async () => { h = await harness(); });
  afterAll(() => h.close());

  async function rig(): Promise<{ f: F2Fixture; setupId: string; draftId: string }> {
    const f = await seedF2(h.admin);
    const repoId = randomUUID();
    await h.admin.query("INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name, execution_mode) VALUES ($1, $2, $3, 'team', 'acme', 'widgets', 'runner_local')", [repoId, f.accountId, Math.floor(Math.random() * 1e12)]);
    const setupId = randomUUID();
    await h.admin.query("INSERT INTO project_setups (id, account_id, repo_id, kind, phase, state, created_by) VALUES ($1, $2, $3, 'existing', 'plan', 'ok', $4)", [setupId, f.accountId, repoId, f.o1]);
    const draftId = randomUUID();
    const roadmap = [{ row_key: "A", title: "Row A", summary: "s", size: "S", depends_on: [], keep: true }];
    await h.admin.query("INSERT INTO project_drafts (id, account_id, repo_id, setup_id, source, prd_md, roadmap, version) VALUES ($1, $2, $3, $4, 'survey', '# PRD', $5::jsonb, 1)", [draftId, f.accountId, repoId, setupId, JSON.stringify(roadmap)]);
    return { f, setupId, draftId };
  }
  const approve = (r: { f: F2Fixture; setupId: string }) =>
    draftRoute(h.deps({ repoVisibility: async () => "private" }), { accountId: r.f.accountId, userId: r.f.o1 }, "POST", r.setupId, "approve", { version: 1 });
  /** The subscription write, in its order: the count lock, then the account row `FOR UPDATE`, then the new quantity. `pauseAfterLock` keeps the lock for a while before the row. */
  async function quantityWrite(accountId: string, quantity: number, pauseAfterLock: number): Promise<void> {
    const c = await h.adminPool.connect();
    try {
      await c.query("BEGIN");
      await lockEngineQuantity(c, accountId);
      await sleep(pauseAfterLock);
      await c.query("SELECT id FROM accounts WHERE id = $1 FOR UPDATE", [accountId]);
      await c.query("UPDATE accounts SET engine_quantity = $2, stripe_subscription_status = 'active' WHERE id = $1", [accountId, quantity]);
      await c.query("COMMIT");
    } catch (error) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      c.release();
    }
  }
  const settle = async (a: Promise<unknown>, b: Promise<unknown>): Promise<unknown[]> => (await Promise.allSettled([a, b])).map((s) => (s.status === "fulfilled" ? null : s.reason));
  const codes = (errors: unknown[]): unknown[] => errors.filter((e) => e !== null).map((e) => (e as { code?: string }).code ?? String(e));

  it("the write takes the lock first and the approval arrives while it is held: both commit, no 40P01", async () => {
    for (let i = 0; i < 3; i++) {
      const r = await rig();
      const write = quantityWrite(r.f.accountId, 2 + i, 600);
      await sleep(150);
      const errors = await settle(write, approve(r));
      expect(codes(errors)).toEqual([]);
      expect((await h.admin.query("SELECT engine_quantity FROM accounts WHERE id = $1", [r.f.accountId])).rows[0].engine_quantity).toBe(2 + i);
      expect((await h.admin.query("SELECT status FROM project_drafts WHERE id = $1", [r.draftId])).rows[0].status).toBe("approved");
    }
  }, 60_000);

  it("the approval starts first and the write follows at staggered delays: both commit, no 40P01", async () => {
    for (const delay of [0, 3, 8, 15, 30, 60]) {
      const r = await rig();
      const first = approve(r);
      await sleep(delay);
      const errors = await settle(first, quantityWrite(r.f.accountId, 4, 0));
      expect(codes(errors)).toEqual([]);
      expect((await h.admin.query("SELECT status FROM project_drafts WHERE id = $1", [r.draftId])).rows[0].status).toBe("approved");
    }
  }, 60_000);

  it("repeated, in both orders at once: no deadlock, every approval lands", async () => {
    const rigs = await Promise.all(Array.from({ length: 6 }, () => rig()));
    const runs = rigs.map(async (r, i) => {
      const w = i % 2 === 0;
      const first = w ? quantityWrite(r.f.accountId, 5, 20) : approve(r);
      await sleep(i * 4);
      return settle(first, w ? approve(r) : quantityWrite(r.f.accountId, 5, 20));
    });
    const all = (await Promise.all(runs)).flat();
    expect(codes(all)).toEqual([]);
    for (const r of rigs) expect((await h.admin.query("SELECT status FROM project_drafts WHERE id = $1", [r.draftId])).rows[0].status).toBe("approved");
  }, 60_000);
});
