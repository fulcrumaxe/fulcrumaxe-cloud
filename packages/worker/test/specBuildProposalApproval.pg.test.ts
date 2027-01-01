import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { PARKED_STAGE_REGISTRY } from "@fx/pipeline";
import { withTenant } from "@fx/db/src/withTenant.js";
import { stageApprovalGate, buildStartsByItself, BUILD_STAGE_GATE } from "@fx/core/src/work-items/stageApprovalGate.js";
import { createStageResume } from "../src/stageResume.js";
import type { AdvanceStartArgs } from "../src/advance.js";

/**
 * D#587, live bug 140 [pg]: an item born from a proposal. The person's one "Approve and start" is filed on the card the proposal first made; triage retires that card and carries on in
 * a new root (the supersede record, the proposal's link moves to the root). The Spec-build dial's pass must read that click as the person's approval. Real Postgres as the real roles;
 * the only fake is the workflow starter. Not run for real: the workflow engine, the executor run, and a real triage of a real proposal.
 */
describe("the Spec-build dial reads the proposal's approval [pg]", { timeout: 60_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, writerPool]) await p.end();
  });

  const entry = PARKED_STAGE_REGISTRY.build!;
  let n = 41000;

  /**
   * The real shape after a triage: the proposal's card (`old`, closed, carrying the person's started advance) superseded by the root at Spec ready; the proposal approved and linked to the root.
   * `proposalOf` gives the account whose proposal links the root (another account's proposal cannot be linked in one: RLS and the same-account keys stop it, so the test files it under its own account).
   */
  async function born(a: SeedRefs, o: { planned?: number; proposal?: boolean; proposalState?: string; supersede?: boolean } = {}) {
    const root = randomUUID();
    const old = randomUUID();
    const num = n++;
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number) VALUES ($1, $2, $3, 'feature', 'internal', 'spec_ready', $4)", [root, a.accountId, a.repoId, num]);
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number) VALUES ($1, $2, $3, 'issue', 'internal', 'closed', $4)", [old, a.accountId, a.repoId, num]);
    const fm = o.planned === undefined ? "{}" : JSON.stringify({ planned_prs: Array.from({ length: o.planned }, (_, i) => ({ key: `p${i}`, title: `Page ${i}` })) });
    await admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, frontmatter, created_by_kind, created_at) VALUES ($1, $2, 1, 'spec', encode(sha256(convert_to('spec', 'UTF8')), 'hex'), $3::jsonb, 'system', now() - interval '2 hours')", [a.accountId, root, fm]);
    if (o.supersede !== false) await admin.query("INSERT INTO work_item_supersedes (account_id, old_work_item_id, root_work_item_id) VALUES ($1, $2, $3)", [a.accountId, old, root]);
    if (o.proposal !== false) {
      await admin.query(
        `INSERT INTO proposals (account_id, repo_id, dedupe_key, sources, title, provenance, owner_process, state, work_item_id, roadmap_position, decided_at)
         VALUES ($1, $2, $3, '{github_issue}', 'T', 'internal', 'product', $4, $5, $6, $7)`,
        [a.accountId, a.repoId, `gh:issue:${num}`, o.proposalState ?? "approved", root, o.proposalState === undefined ? num : null, o.proposalState === undefined ? new Date() : null],
      );
    }
    const approval = randomUUID();
    await admin.query(
      `INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, finished_at, outcome)
       VALUES ($1, $2, 'advance_work_item', $3, $4, 'session', $5, 'done', now() - interval '3 hours', $6::jsonb)`,
      [approval, a.accountId, old, `session:${a.userId}`, "h".repeat(64), JSON.stringify({ work_item_id: old, advance: "started" })],
    );
    return { root, old, approval };
  }
  async function act(a: SeedRefs) {
    await admin.query("INSERT INTO decision_settings (account_id, repo_id, decision_type, disposition, preset, version, changed_by) VALUES ($1, $2, 'approve_spec_build', 'act', NULL, 1, $3)", [a.accountId, a.repoId, a.userId]);
    await admin.query("UPDATE accounts SET model_budget_usd_month = 600 WHERE id = $1", [a.accountId]);
  }
  const sweeper = (started: AdvanceStartArgs[]) => createStageResume(writerPool, { resolveRunSeat: async () => { throw new Error("no seat is asked"); }, startAdvance: async (args) => void started.push(args), log: () => undefined });
  const mine = (started: AdvanceStartArgs[], a: SeedRefs) => started.filter((s) => s.accountId === a.accountId);
  const kids = async (id: string) => Number((await admin.query("SELECT count(*) AS n FROM work_items WHERE parent_id = $1 AND planned_pr_key IS NOT NULL", [id])).rows[0].n);

  it("a single-PR item born from an approved proposal builds under the dial, on the proposal's click", async () => {
    const a = await seedAccount(admin, randomUUID());
    await act(a);
    const w = await born(a);
    const started: AdvanceStartArgs[] = [];
    await sweeper(started).sweepSpecBuildDue(entry, 1);
    expect(mine(started, a)).toEqual([expect.objectContaining({ workItemId: w.root, actionId: w.approval, userId: a.userId, specBuildByDial: true })]);
  });

  it("a split item born from an approved proposal gets its children, in the approver's name", async () => {
    const a = await seedAccount(admin, randomUUID());
    await act(a);
    const w = await born(a, { planned: 2 });
    const started: AdvanceStartArgs[] = [];
    await sweeper(started).sweepSpecBuildDue(entry, 1);
    expect(mine(started, a)).toEqual([]);
    expect(await kids(w.root)).toBe(2);
    expect((await admin.query("SELECT approved_by FROM work_item_approvals WHERE work_item_id = $1", [w.root])).rows).toEqual([{ approved_by: a.userId }]);
  });

  it("an approval by someone who is no longer an owner or admin does not build or make children", async () => {
    const a = await seedAccount(admin, randomUUID());
    await act(a);
    const one = await born(a);
    const split = await born(a, { planned: 2 });
    await admin.query("UPDATE account_members SET role = 'member' WHERE account_id = $1 AND user_id = $2", [a.accountId, a.userId]);
    const started: AdvanceStartArgs[] = [];
    await sweeper(started).sweepSpecBuildDue(entry, 1);
    expect(mine(started, a)).toEqual([]);
    expect(await kids(split.root)).toBe(0);
    expect(one.root).not.toBe(split.root);
  });

  it("another account's proposal does not count: each account's item starts under its own account's click only, and an item with no proposal of its own gets nothing from a neighbour's", async () => {
    const a = await seedAccount(admin, randomUUID());
    const b = await seedAccount(admin, randomUUID());
    await act(a);
    await act(b);
    const wa = await born(a);
    const wb = await born(b);
    const lone = await born(a, { proposal: false });
    const started: AdvanceStartArgs[] = [];
    await sweeper(started).sweepSpecBuildDue(entry, 1);
    expect(mine(started, a)).toEqual([expect.objectContaining({ workItemId: wa.root, actionId: wa.approval, userId: a.userId })]);
    expect(mine(started, b)).toEqual([expect.objectContaining({ workItemId: wb.root, actionId: wb.approval, userId: b.userId })]);
    expect(mine(started, a).map((s) => s.workItemId)).not.toContain(lone.root);
  });

  it("an item with no proposal behind it (a retired card superseded into it, but no approved proposal) is not given the retired card's click", async () => {
    const a = await seedAccount(admin, randomUUID());
    await act(a);
    const none = await born(a, { proposal: false });
    const notApproved = await born(a, { proposalState: "new" });
    const unlinked = await born(a, { supersede: false });
    const started: AdvanceStartArgs[] = [];
    await sweeper(started).sweepSpecBuildDue(entry, 1);
    expect(mine(started, a)).toEqual([]);
    expect([none, notApproved, unlinked].length).toBe(3);
  });

  // A build parked at a limit: the person pressed "Approve and start" on the proposal, so the pause must not turn that into "a person presses".
  const gateOf = (a: SeedRefs, item: string) => withTenant(writerPool, a.accountId, (c) => stageApprovalGate(c, a.accountId, item, { stage: "build", ...BUILD_STAGE_GATE } as never));
  const byItself = (a: SeedRefs, item: string) => withTenant(writerPool, a.accountId, (c) => buildStartsByItself(c, item));

  it("a parked build of an approved proposal starts by itself under the proposal's click, where the dial lets a later Spec pass", async () => {
    const a = await seedAccount(admin, randomUUID());
    await act(a);
    const w = await born(a);
    expect(await gateOf(a, w.root)).toMatchObject({ approval: { id: w.approval, userId: a.userId } });
    expect(await byItself(a, w.root)).toBe(true);
    await admin.query("UPDATE work_items SET halted_at = now(), halt_action_id = gen_random_uuid() WHERE id = $1", [w.root]);
    expect(await gateOf(a, w.root)).toEqual({ skip: "halted" });
  });

  it("with the dial on ask, a Spec written after the click is the person's to decide; one the click saw is not", async () => {
    const a = await seedAccount(admin, randomUUID());
    const w = await born(a);
    expect(await gateOf(a, w.root)).toEqual({ skip: "spec_changed" });
    expect(await byItself(a, w.root)).toBe(false);
    await admin.query("UPDATE spec_versions SET created_at = now() - interval '4 hours' WHERE work_item_id = $1", [w.root]);
    expect(await gateOf(a, w.root)).toMatchObject({ approval: { id: w.approval } });
    expect(await byItself(a, w.root)).toBe(true);
  });

  it("no approved proposal behind the retired card, or an approver who may no longer approve: nobody's click", async () => {
    const a = await seedAccount(admin, randomUUID());
    await act(a);
    const rejected = await born(a, { proposalState: "new" });
    await admin.query("UPDATE proposals SET state = 'rejected', decided_at = now() WHERE work_item_id = $1", [rejected.root]);
    for (const w of [await born(a, { proposal: false }), await born(a, { proposalState: "new" }), rejected]) {
      expect(await gateOf(a, w.root)).toEqual({ skip: "no_approval" });
      expect(await byItself(a, w.root)).toBe(false);
    }
    const w = await born(a);
    await admin.query("UPDATE account_members SET role = 'member' WHERE account_id = $1 AND user_id = $2", [a.accountId, a.userId]);
    expect(await gateOf(a, w.root)).toEqual({ skip: "approver_gone" });
    expect(await byItself(a, w.root)).toBe(false);
  });
});
