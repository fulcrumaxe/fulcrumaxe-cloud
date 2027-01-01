import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { PARKED_STAGE_REGISTRY } from "@fx/pipeline";
import type { ExecutionTargetRegistry } from "@fx/runner";
import { decideSpecBuild } from "@fx/core/src/decisions/specBuildDial.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { estimateItem, firstRunReservationUsd } from "@fx/pipeline/estimate";
import { effectiveRoleModel } from "@fx/core/src/role-settings/runPrice.js";
import { currentEnvelope, itemSpentUsd, remainingAccountBudgetUsd } from "@fx/spend";
import { getWorkItemActivity, SPLIT_BUDGET_SHORT_CODE } from "@fx/core/src/work-items/activity.js";
import { splitBudgetSentence } from "@fx/api/src/routes/work-item-activity.js";
import { makeSplitChildrenByDial } from "../src/splitSpecChildren.js";
import { createStageResume } from "../src/stageResume.js";
import { createAdvanceModule, type AdvanceModuleDeps, type AdvanceStartArgs } from "../src/advance.js";

/**
 * D#587 [pg]: the `approve_spec_build` dial. After a feature's Spec is published the build follows with no second approval only when the repository's dial is `act`
 * (Autonomous). Real Postgres as the real roles; the only fakes are the workflow starter (records what it was asked to start) and the Spec step's publish (the PM's
 * run is not what is under test: the decision after it is). Not faked faithfully: the workflow engine, and the executor run itself.
 */
describe("the Spec-approval dial [pg]", { timeout: 60_000 }, () => {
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
  let n = 7000;

  async function dial(a: SeedRefs, disposition: "act" | "ask" | null, version = 1) {
    if (disposition === null) return;
    await admin.query("INSERT INTO decision_settings (account_id, repo_id, decision_type, disposition, preset, version, changed_by) VALUES ($1, $2, 'approve_spec_build', $3, NULL, $4, $5)", [a.accountId, a.repoId, disposition, version, a.userId]);
  }
  /** A Feature item parked at Spec ready: a person's performed approval (an hour before the Spec, unless `specAfter` is false), a Spec, no run and no waiting fact. */
  async function parked(a: SeedRefs, o: { provenance?: string; halted?: boolean; specAfter?: boolean; planned?: number } = {}): Promise<{ id: string; approval: string }> {
    const id = randomUUID();
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number, halted_at, halt_action_id) VALUES ($1, $2, $3, 'feature', $4, 'spec_ready', $5, $6, $7)", [id, a.accountId, a.repoId, o.provenance ?? "internal", n++, o.halted === true ? new Date() : null, o.halted === true ? randomUUID() : null]);
    const fm = o.planned === undefined ? "{}" : JSON.stringify({ planned_prs: Array.from({ length: o.planned }, (_, i) => ({ key: `p${i}`, title: `Page ${i}` })) });
    await admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, frontmatter, created_by_kind) VALUES ($1, $2, 1, 'spec', encode(sha256(convert_to('spec', 'UTF8')), 'hex'), $3::jsonb, 'system')", [a.accountId, id, fm]);
    const approval = randomUUID();
    await admin.query(
      `INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, finished_at, outcome)
       VALUES ($1, $2, 'advance_work_item', $3, $4, 'session', $5, 'done', now() - interval '3 hours', $6::jsonb)`,
      [approval, a.accountId, id, `session:${a.userId}`, "h".repeat(64), JSON.stringify({ work_item_id: id, advance: "started" })],
    );
    // The Spec was written AFTER the approval (the normal Feature path: approve, panel, Spec).
    await admin.query("UPDATE spec_versions SET created_at = now() - interval '2 hours' WHERE work_item_id = $1", [id]);
    return { id, approval };
  }
  const sweeper = (started: AdvanceStartArgs[]) => createStageResume(writerPool, { resolveRunSeat: async () => { throw new Error("no seat is asked"); }, startAdvance: async (args) => void started.push(args), log: () => undefined });
  const mine = (started: AdvanceStartArgs[], a: SeedRefs) => started.filter((s) => s.accountId === a.accountId);
  const who = (a: SeedRefs, w: string) => ({ accountId: a.accountId, userId: a.userId, workItemId: w, haltEpoch: 0 });
  const factsOf = async (id: string) => (await admin.query("SELECT kind, code FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'spec_build_by_dial'", [id])).rows;

  describe("a parked item (the sweep)", () => {
    it("Autonomous (act): an item parked at Spec ready is built under its own approval, with no person; the Spec written after the approval does not stop it", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const w = await parked(a);
      const started: AdvanceStartArgs[] = [];
      await sweeper(started).sweepSpecBuildDue(entry, 1);
      expect(mine(started, a)).toEqual([expect.objectContaining({ workItemId: w.id, actionId: w.approval, specVersion: 1, specBuildByDial: true })]);
      expect(await factsOf(w.id)).toEqual([{ kind: "spec_build_by_dial", code: "dial_act" }]);
    });

    it.each([[2, 1], [3, 0]])("after %i failed jobs since the person's press the dial's pass starts it %i times", async (failures, starts) => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const w = await parked(a);
      for (let i = 0; i < failures; i += 1) await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'stopped', 'job_failed', $3)", [a.accountId, w.id, randomUUID()]);
      const started: AdvanceStartArgs[] = [];
      await sweeper(started).sweepSpecBuildDue(entry, 1);
      expect(mine(started, a)).toHaveLength(starts);
    });

    it("a Spec just published while the build slot is busy, then free: the sweep leaves the publishing workflow alone, which starts the one build", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const w = await parked(a);
      // Published a moment ago, under an approval from before it.
      await admin.query("UPDATE spec_versions SET created_at = now() - interval '1 second' WHERE work_item_id = $1", [w.id]);
      let free = false;
      const builds: string[] = [];
      const driver = createAdvanceModule(writerPool, {
        starter: { start: async () => ({ runId: randomUUID() }) }, resolveRunSeat: vi.fn(async () => ({ ok: false, reason: "unused" }) as never), startAdvance: async () => undefined, triage: null, registry: {} as unknown as ExecutionTargetRegistry,
        build: (async () => (free ? (builds.push("publisher"), { status: "started", runId: randomUUID() }) : { status: "refused", reason: "waiting_for_build_slot_account" })) as never,
      });
      const started: AdvanceStartArgs[] = [];
      const pass = async (bucket: number) => {
        await sweeper(started).sweepSpecBuildDue(entry, bucket);
        return mine(started, a);
      };
      expect(await pass(1)).toEqual([]);
      expect(await driver.advanceBuild(who(a, w.id), w.approval, 1)).toMatchObject({ status: "refused", reason: "waiting_for_build_slot_account" });
      // Waiting for longer than the Spec is young: the wait it records says that it is there.
      await admin.query("UPDATE spec_versions SET created_at = now() - interval '2 hours' WHERE work_item_id = $1", [w.id]);
      expect(await pass(2)).toEqual([]);
      free = true;
      expect(await driver.advanceBuild(who(a, w.id), w.approval, 1)).toMatchObject({ status: "started" });
      expect(builds).toEqual(["publisher"]);
      expect(await factsOf(w.id)).toEqual([]);
    });

    it("a press a moment ago has its own workflow: the sweep starts none beside it, and does once that one is gone", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const w = await parked(a);
      await admin.query("UPDATE run_action_requests SET finished_at = now() WHERE id = $1", [w.approval]);
      const started: AdvanceStartArgs[] = [];
      // Skipped, with the time it would count as gone, so that it is looked at again.
      expect((await sweeper(started).sweepSpecBuildDue(entry, 1)).recheckAt).toBeLessThanOrEqual(Date.now() + 11 * 60_000);
      expect(mine(started, a)).toEqual([]);
      await admin.query("UPDATE run_action_requests SET finished_at = now() - interval '11 minutes' WHERE id = $1", [w.approval]);
      await sweeper(started).sweepSpecBuildDue(entry, 2);
      expect(mine(started, a).map((s) => s.workItemId)).toEqual([w.id]);
    });

    it("an orphaned slot waiter the dial's pass starts is not started again by the slot wake of the same tick", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const w = await parked(a, { specAfter: false });
      await admin.query("UPDATE spec_versions SET created_at = now() - interval '4 hours' WHERE work_item_id = $1", [w.id]);
      await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, stage, code, attempt, dedupe_key) VALUES ($1, $2, 'stage_waiting', 'build', 'waiting_for_build_slot_account', 0, 'wait:dead')", [a.accountId, w.id]);
      const started: AdvanceStartArgs[] = [];
      const out = await createStageResume(writerPool, { resolveRunSeat: async () => { throw new Error("no seat is asked"); }, startAdvance: async (args) => void started.push(args), buildWaitReason: async () => null, log: () => undefined, now: () => Date.now() + 20 * 60_000 }).sweepParkedStages([entry]);
      expect(mine(started, a).map((s) => s.workItemId)).toEqual([w.id]);
      expect(out.nextDueAt).not.toBeNull();
    });

    it.each([
      ["a build that waited for a slot", true],
      ["a build with no wait on record", false],
    ])("%s: a second sweep a pass later, before the run exists, starts no second workflow", async (_label, waited) => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const w = await parked(a, { specAfter: false });
      await admin.query("UPDATE spec_versions SET created_at = now() - interval '4 hours' WHERE work_item_id = $1", [w.id]);
      if (waited) {
        // The fact's clock trigger writes "now" over any time given, so it is off for this one insert.
        await admin.query("ALTER TABLE work_item_driver_events DISABLE TRIGGER USER");
        await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, stage, code, attempt, dedupe_key, created_at) VALUES ($1, $2, 'stage_waiting', 'build', 'waiting_for_build_slot_account', 0, 'wait:dead', now() - interval '3 hours')", [a.accountId, w.id]);
        await admin.query("ALTER TABLE work_item_driver_events ENABLE TRIGGER USER");
      }
      const started: AdvanceStartArgs[] = [];
      // The two passes are two seconds apart and fall in different pass windows, so the claim's window does not cover the second one.
      const boundary = Math.floor(Date.now() / 900_000) * 900_000;
      const sweep = (at: number) =>
        createStageResume(writerPool, { resolveRunSeat: async () => { throw new Error("no seat is asked"); }, startAdvance: async (args) => void started.push(args), buildWaitReason: async () => null, log: () => undefined, now: () => at }).sweepParkedStages([entry]);
      await sweep(boundary - 1000);
      await sweep(boundary + 1000);
      expect(mine(started, a).map((s) => s.workItemId)).toEqual([w.id]);
    });

    it("the pass runs inside the parked-stage sweep itself (the cron and the dial-change wake call this one)", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const w = await parked(a);
      const started: AdvanceStartArgs[] = [];
      const out = await sweeper(started).sweepParkedStages([entry]);
      expect(mine(started, a).map((s) => s.workItemId)).toEqual([w.id]);
      expect(out.resumed).toBeGreaterThanOrEqual(1);
    });

    it("Balanced and Cautious (no row, or ask): nothing starts, and the Spec change after the approval still stops a restart", async () => {
      for (const d of [null, "ask"] as const) {
        const a = await seedAccount(admin, randomUUID());
        await dial(a, d);
        const w = await parked(a);
        const started: AdvanceStartArgs[] = [];
        await sweeper(started).sweepParkedStages([entry]);
        expect(mine(started, a)).toEqual([]);
        expect(await factsOf(w.id)).toEqual([]);
      }
    });

    it("a dial turned back to ask stops it: the newest version decides", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act", 1);
      await dial(a, "ask", 2);
      await parked(a);
      const started: AdvanceStartArgs[] = [];
      await sweeper(started).sweepSpecBuildDue(entry, 1);
      expect(mine(started, a)).toEqual([]);
    });

    it("an item from outside the team (external) is never built by the dial", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      await parked(a, { provenance: "external" });
      const started: AdvanceStartArgs[] = [];
      await sweeper(started).sweepSpecBuildDue(entry, 1);
      expect(mine(started, a)).toEqual([]);
    });

    it("D#6: a Spec that leaves the browser nothing is not built by the dial, and the card shows why and what each point was marked as", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const w = await parked(a);
      const body = "1. [ui] [changes: other] [person: role] A member sees no button.";
      await admin.query("UPDATE spec_versions SET body = $2, body_sha256 = encode(sha256(convert_to($2, 'UTF8')), 'hex') WHERE work_item_id = $1", [w.id, body]);
      const started: AdvanceStartArgs[] = [];
      await sweeper(started).sweepSpecBuildDue(entry, 1);
      expect(mine(started, a)).toEqual([]);
      const read = () => getWorkItemActivity({ pool: writerPool, principal: { accountId: a.accountId, userId: a.userId } }, w.id);
      expect((await read()).approval_check).toMatchObject({ total: 1, browser: 0, nothing_by_browser: true, marked: [], person: [{ n: 1, why: "needs another role than the test account has" }] });
      const marked = "1. [ui] [changes: nothing] The theme stays.";
      await admin.query("UPDATE spec_versions SET body = $2, body_sha256 = encode(sha256(convert_to($2, 'UTF8')), 'hex') WHERE work_item_id = $1", [w.id, marked]);
      expect((await read()).approval_check).toMatchObject({ person: [], marked: [{ n: 1, text: "The theme stays.", mark: "marked as changing nothing" }] });
    });

    it("D#6: in a repository checked in our sandbox, a Spec with only billing points waits for a person; one with other points too is built", async () => {
      const build = async (body: string) => {
        const a = await seedAccount(admin, randomUUID());
        await dial(a, "act");
        const w = await parked(a);
        await admin.query("UPDATE spec_versions SET body = $2, body_sha256 = encode(sha256(convert_to($2, 'UTF8')), 'hex') WHERE work_item_id = $1", [w.id, body]);
        const started: AdvanceStartArgs[] = [];
        await sweeper(started).sweepSpecBuildDue(entry, 1);
        const card = await getWorkItemActivity({ pool: writerPool, principal: { accountId: a.accountId, userId: a.userId } }, w.id);
        return { started: mine(started, a).length, check: card.approval_check };
      };
      const billing = "1. [ui] [changes: nothing] Open Budget & Billing and read the month line.";
      expect(await build(billing)).toMatchObject({ started: 0, check: { browser: 0, nothing_by_browser: true, person: [{ n: 1, why: "is about what the Budget & Billing page shows, and the check cannot open that page" }] } });
      expect(await build(`${billing}\n2. [ui] [changes: nothing] The theme stays.`)).toMatchObject({ started: 1 });
    });

    it("a halted item and an item with no approval are left alone", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      await parked(a, { halted: true });
      const noApproval = await parked(a);
      await admin.query("DELETE FROM run_action_requests WHERE target_id = $1", [noApproval.id]);
      const started: AdvanceStartArgs[] = [];
      await sweeper(started).sweepSpecBuildDue(entry, 1);
      expect(mine(started, a)).toEqual([]);
    });

    it("an open question about starting the item (a hold) stands: the dial does not override it", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const w = await parked(a);
      await admin.query("INSERT INTO start_gate (account_id, work_item_id, decision_type, preset, dial_version, outcome, ask_id) VALUES ($1, $2, 'start_parent_item', 'autonomous', 1, 'asked', $3)", [a.accountId, w.id, randomUUID()]);
      const started: AdvanceStartArgs[] = [];
      await sweeper(started).sweepSpecBuildDue(entry, 1);
      expect(mine(started, a)).toEqual([]);
    });

    it("two passes in the same window start one workflow", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      await parked(a);
      const started: AdvanceStartArgs[] = [];
      const s = sweeper(started);
      await s.sweepSpecBuildDue(entry, 5);
      await s.sweepSpecBuildDue(entry, 5);
      expect(mine(started, a)).toHaveLength(1);
    });
  });

  describe("the decision itself, whatever calls it", () => {
    it("every fixed rule answers no under act, with its own reason: an outside item (external_needs_approval), a halt, a split Spec, a hold on the start; ask answers dial_ask", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const why = async (o: Parameters<typeof parked>[1]) => (await decideSpecBuild(writerPool, a.accountId, (await parked(a, o)).id));
      expect(await why({ provenance: "external" })).toEqual({ go: false, why: "external_needs_approval" });
      expect(await why({ halted: true })).toEqual({ go: false, why: "halted" });
      expect(await why({ planned: 2 })).toEqual({ go: false, why: "parent_splits" });
      expect(await why({})).toEqual({ go: true, dialVersion: 1, split: false });
      // A caller that makes the children (and never builds) asks for the split answer; every other rule still stands for it.
      const asSplit = async (o: Parameters<typeof parked>[1]) => decideSpecBuild(writerPool, a.accountId, (await parked(a, o)).id, { allowSplit: true });
      expect(await asSplit({ planned: 2 })).toEqual({ go: true, dialVersion: 1, split: true });
      expect(await asSplit({ planned: 2, halted: true })).toEqual({ go: false, why: "halted" });
      expect(await asSplit({ planned: 2, provenance: "external" })).toEqual({ go: false, why: "external_needs_approval" });
      const held = await parked(a);
      await admin.query("INSERT INTO start_gate (account_id, work_item_id, decision_type, preset, dial_version, outcome, ask_id) VALUES ($1, $2, 'start_parent_item', 'autonomous', 1, 'asked', $3)", [a.accountId, held.id, randomUUID()]);
      expect(await decideSpecBuild(writerPool, a.accountId, held.id)).toEqual({ go: false, why: "start_held" });
      const b = await seedAccount(admin, randomUUID());
      expect(await decideSpecBuild(writerPool, b.accountId, (await parked(b)).id)).toEqual({ go: false, why: "dial_ask" });
    });
  });


  describe("a split parent (a Spec that plans several pull requests): the dial makes the children, as the person's approval does", () => {
    const FOUR = { status: "published", stage: "spec_ready", version: 2 };
    /** A split parent whose newest Spec (version 2) plans three pull requests, over a first Spec (version 1) that planned two. */
    async function splitParent(a: SeedRefs) {
      // The account can spend: the envelope a person's approval gives a parent that has none is priced against what the account can still spend this month.
      await admin.query("UPDATE accounts SET model_budget_usd_month = 600 WHERE id = $1", [a.accountId]);
      const w = await parked(a, { planned: 2 });
      const fm = JSON.stringify({ planned_prs: [0, 1, 2].map((i) => ({ key: `n${i}`, title: `Newer ${i}` })) });
      await admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, frontmatter, created_by_kind) VALUES ($1, $2, 2, 'spec 2', encode(sha256(convert_to('spec 2', 'UTF8')), 'hex'), $3::jsonb, 'system')", [a.accountId, w.id, fm]);
      return w;
    }
    const kids = async (id: string) => (await admin.query("SELECT w.planned_pr_key, w.stage, s.version FROM work_items w JOIN spec_versions s ON s.id = w.planned_pr_spec_version_id WHERE w.parent_id = $1 ORDER BY w.planned_pr_key", [id])).rows;
    const approvals = async (id: string) => (await admin.query("SELECT approved_by, source FROM work_item_approvals WHERE work_item_id = $1", [id])).rows;
    const stageOf = async (id: string) => (await admin.query("SELECT stage FROM work_items WHERE id = $1", [id])).rows[0].stage;
    const splitModule = (published: { status: string; stage: string; version: number }) =>
      createAdvanceModule(writerPool, { starter: { start: async () => ({ runId: randomUUID() }) }, resolveRunSeat: vi.fn(async () => ({ ok: false, reason: "unused" }) as never), startAdvance: async () => undefined, triage: null, spec: (async () => published) as never, registry: {} as unknown as ExecutionTargetRegistry });

    it("the dial's split asks about a person's amount that is too low, once, and asks nothing when nobody set one", async () => {
      const asks: unknown[] = [];
      const raise = async (input: unknown) => (asks.push(input), "raised" as const);
      for (const [amount, expected] of [[0.01, 1], [null, 0]] as const) {
        const a = await seedAccount(admin, randomUUID());
        await dial(a, "act");
        const w = await splitParent(a);
        if (amount !== null) {
          const envelope = randomUUID();
          await admin.query("INSERT INTO approval_envelopes (id, account_id, repo_id, scope, amount_usd, version, created_by) VALUES ($1, $2, NULL, 'item', $3, 1, $4)", [envelope, a.accountId, amount, a.userId]);
          await admin.query("UPDATE work_items SET envelope_id = $2 WHERE id = $1", [w.id, envelope]);
        }
        asks.length = 0;
        expect(await makeSplitChildrenByDial(writerPool, { accountId: a.accountId, userId: a.userId, workItemId: w.id, raiseEnvelopeAsk: raise })).toEqual({ made: 3 });
        expect(await makeSplitChildrenByDial(writerPool, { accountId: a.accountId, userId: a.userId, workItemId: w.id, raiseEnvelopeAsk: raise })).not.toHaveProperty("made");
        expect(asks).toHaveLength(expected);
        if (expected === 1) expect(asks[0]).toMatchObject({ workItemId: w.id, split: { parts: 3 } });
      }
    });

    it("the sweep (Autonomous): children are made once from the NEWEST Spec, in the approver's name, the parent is not built, and a rerun adds nothing", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const w = await splitParent(a);
      const started: AdvanceStartArgs[] = [];
      const s = sweeper(started);
      await s.sweepSpecBuildDue(entry, 1);
      expect(mine(started, a)).toEqual([]);
      expect(await kids(w.id)).toEqual([0, 1, 2].map((i) => ({ planned_pr_key: `n${i}`, stage: "triaged", version: 2 })));
      expect(await approvals(w.id)).toEqual([{ approved_by: a.userId, source: "work_item_approve" }]);
      expect(await factsOf(w.id)).toEqual([{ kind: "spec_build_by_dial", code: "dial_act" }]);
      expect(await stageOf(w.id)).toBe("spec_ready");
      // The parent had no spend limit: it got one, as the person's approval would give it, and its children draw on it.
      const env = (await admin.query("SELECT envelope_id FROM work_items WHERE id = $1", [w.id])).rows[0].envelope_id;
      expect(env).not.toBeNull();
      await s.sweepSpecBuildDue(entry, 2);
      await s.sweepSpecBuildDue(entry, 3);
      expect(await kids(w.id)).toHaveLength(3);
      expect(await approvals(w.id)).toHaveLength(1);
      expect(await factsOf(w.id)).toHaveLength(1);
      expect((await admin.query("SELECT envelope_id FROM work_items WHERE id = $1", [w.id])).rows[0].envelope_id).toBe(env);
    });

    // D#587 live bug 141: the spend limit planned for a split parent is the estimate with the margin, capped at what the account can spend, and never under the first run's
    // reservation while the account can afford that. The seeded account's first run (project-manager per-run cap 20 plus its compute) reserves 45.92; the repo has 17 left with no model budget.
    const envelopeOf = async (a: SeedRefs, id: string) => {
      const envId = (await admin.query("SELECT envelope_id FROM work_items WHERE id = $1", [id])).rows[0].envelope_id as string | null;
      return envId === null ? null : withTenant(writerPool, a.accountId, (c) => currentEnvelope(c, a.accountId, envId));
    };
    const firstRun = (a: SeedRefs) => withTenant(writerPool, a.accountId, (c) => firstRunReservationUsd(c, { accountId: a.accountId, repoId: a.repoId }));
    const noticeOf = async (a: SeedRefs, id: string) => (await getWorkItemActivity({ pool: adminPool, principal: { accountId: a.accountId, userId: a.userId } }, id)).notice;

    it("a split parent whose priced limit is below the first run's reservation gets a limit of at least the reservation, and its children", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const w = await splitParent(a);
      // The children are priced for their build and reviews only, with the expected fix round, from the account's own run history: ten cheap finished runs per role make the
      // plan come to far less than the first run's reservation (a project-manager cap of 200: 225.92), so the margin-priced limit is under what the first run reserves.
      await admin.query("UPDATE work_items SET kind = 'small' WHERE id = $1", [w.id]);
      await admin.query("INSERT INTO run_limits (account_id, role, per_run_usd) VALUES ($1, 'project-manager', 200)", [a.accountId]);
      for (const role of ["executor", "code-reviewer", "acceptance-tester"]) {
        await admin.query("INSERT INTO run_limits (account_id, role, per_run_usd) VALUES ($1, $2, 1)", [a.accountId, role]);
        for (let i = 0; i < 10; i++) {
          const runId = randomUUID();
          await admin.query("INSERT INTO agent_runs (id, account_id, role, runtime, status, model) VALUES ($1, $2, $3, 'production', 'succeeded', $4)", [runId, a.accountId, role, effectiveRoleModel(role, null)]);
          await admin.query("INSERT INTO ledger (account_id, kind, source, usd, run_id) VALUES ($1, 'model', 'customer_gateway', 2, $2)", [a.accountId, runId]);
        }
      }
      const need = await firstRun(a);
      const child = await withTenant(writerPool, a.accountId, (c) => estimateItem(c, { accountId: a.accountId, repoId: a.repoId, category: "small", slotPhaseOnly: true }));
      expect(3 * child.total_usd).toBeLessThan(need);
      const out = await sweeper([]).sweepSpecBuildDue(entry, 1);
      expect(out.failed).toBe(0);
      expect(await kids(w.id)).toHaveLength(3);
      // The limit is raised to the reservation (the new money must be able to start the first run), plus what the parent had already spent; it is not the plan's own figure.
      const carried = await withTenant(writerPool, a.accountId, (c) => itemSpentUsd(c, a.accountId, w.id));
      expect((await envelopeOf(a, w.id))!.amountUsd).toBeCloseTo(need + carried, 3);
    });

    it("a feature parent's limit is three items' estimates times the margin, capped at what the account can still spend", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const w = await splitParent(a);
      // Three children priced for build and reviews come to 429.2484 with the margin; a smaller monthly budget puts the account's room below that, so the room is the cap.
      await admin.query("UPDATE accounts SET model_budget_usd_month = 300 WHERE id = $1", [a.accountId]);
      await sweeper([]).sweepSpecBuildDue(entry, 1);
      const room = await withTenant(writerPool, a.accountId, (c) => remainingAccountBudgetUsd(c, a.accountId, new Date(), { modelPaidByAccount: true }));
      expect(room).toBeLessThan(429.2484);
      expect(room).toBeGreaterThan(await firstRun(a));
      // The cap bounds the new money; the parent's own spend so far rides on top of it.
      const carried = await withTenant(writerPool, a.accountId, (c) => itemSpentUsd(c, a.accountId, w.id));
      expect((await envelopeOf(a, w.id))!.amountUsd).toBeCloseTo(Math.floor(room * 1e4) / 1e4 + carried, 3);
    });

    it("an account whose budget is below the first run: no children, ONE fact, no error on any pass, and the card says what is needed; raising the budget makes the children", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const w = await splitParent(a);
      await admin.query("UPDATE accounts SET model_budget_usd_month = 0 WHERE id = $1", [a.accountId]);
      const logs: string[] = [];
      const s = createStageResume(writerPool, { resolveRunSeat: async () => { throw new Error("no seat is asked"); }, startAdvance: async () => undefined, log: (l) => void logs.push(l) });
      for (const bucket of [1, 2, 3]) expect((await s.sweepSpecBuildDue(entry, bucket)).failed).toBe(0);
      expect(await kids(w.id)).toEqual([]);
      expect(await approvals(w.id)).toEqual([]);
      expect(await envelopeOf(a, w.id)).toBeNull();
      // The Spec-build claim was undone with the rest; the one fact is the stop.
      expect(await factsOf(w.id)).toEqual([]);
      expect((await admin.query("SELECT code FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'stopped'", [w.id])).rows).toEqual([{ code: SPLIT_BUDGET_SHORT_CODE }]);
      expect(logs.filter((l) => l.includes("item_failed"))).toEqual([]);
      expect(await noticeOf(a, w.id)).toMatchObject({ kind: "build_slot_wait", reason: SPLIT_BUDGET_SHORT_CODE });
      const need = await firstRun(a);
      expect(splitBudgetSentence({ left: 17, need, budget: "model" })).toContain(`This month's budget has $17.00 left; the first run needs $${need.toFixed(2)}.`);
      // The person raises the budget: the next pass makes the children, and the notice goes with them.
      await admin.query("UPDATE accounts SET model_budget_usd_month = 600 WHERE id = $1", [a.accountId]);
      expect((await s.sweepSpecBuildDue(entry, 4)).failed).toBe(0);
      expect(await kids(w.id)).toHaveLength(3);
      expect((await envelopeOf(a, w.id))!.amountUsd).toBeGreaterThanOrEqual(need);
      expect(await noticeOf(a, w.id)).toBeNull();
    });

    // Live bug 141 (review): an operator account's runs and a runner repo's runs draw no model money from the account, so a model budget of 0 must not hold the children.
    const operatorSweeper = (operator: boolean) => createStageResume(writerPool, { resolveRunSeat: async () => { throw new Error("no seat is asked"); }, startAdvance: async () => undefined, isOperatorAccount: () => operator, log: () => undefined });
    const noModelBudget = (a: SeedRefs) => admin.query("UPDATE accounts SET model_budget_usd_month = 0 WHERE id = $1", [a.accountId]);

    it("an operator account with no model budget: its compute covers the first run, so the parent gets its limit and its children with no person step", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const w = await splitParent(a);
      await noModelBudget(a);
      const out = await operatorSweeper(true).sweepSpecBuildDue(entry, 1);
      expect(out.failed).toBe(0);
      expect(await kids(w.id)).toHaveLength(3);
      // The limit counts the model part at the API rate, as always: the priced limit, not a cap by a model budget the account never spends.
      expect((await envelopeOf(a, w.id))!.amountUsd).toBeGreaterThanOrEqual(await firstRun(a));
      expect(await noticeOf(a, w.id)).toBeNull();
    });

    it("a runner_local repository with no model budget: nothing of the first run is the account's, so the parent gets its limit and its children", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const w = await splitParent(a);
      await noModelBudget(a);
      await admin.query("UPDATE repos SET execution_mode = 'runner_local' WHERE id = $1", [a.repoId]);
      const out = await operatorSweeper(false).sweepSpecBuildDue(entry, 1);
      expect(out.failed).toBe(0);
      expect(await kids(w.id)).toHaveLength(3);
      expect(await envelopeOf(a, w.id)).not.toBeNull();
    });

    it("an operator account short on COMPUTE waits with one fact, and the card names the compute allowance with its real numbers", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const w = await splitParent(a);
      await noModelBudget(a);
      // No paid hosted plan: no compute allowance (0) against the first run's compute (1.92).
      await admin.query("UPDATE accounts SET hosted_plan_paid = false WHERE id = $1", [a.accountId]);
      const s = operatorSweeper(true);
      for (const bucket of [1, 2]) expect((await s.sweepSpecBuildDue(entry, bucket)).failed).toBe(0);
      expect(await kids(w.id)).toEqual([]);
      expect((await admin.query("SELECT code FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'stopped'", [w.id])).rows).toEqual([{ code: SPLIT_BUDGET_SHORT_CODE }]);
      expect(await noticeOf(a, w.id)).toMatchObject({ kind: "build_slot_wait", reason: SPLIT_BUDGET_SHORT_CODE });
      const sentence = splitBudgetSentence({ left: 0, need: 1.92, budget: "compute" });
      expect(sentence).toContain("compute allowance has $0.00 left; the first run needs $1.92");
      expect(sentence).not.toContain("model budget");
    });

    it("an operator account's model budget is not compute: with 600 of model budget and no compute allowance it still waits", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const w = await splitParent(a);
      await admin.query("UPDATE accounts SET hosted_plan_paid = false WHERE id = $1", [a.accountId]);
      expect((await operatorSweeper(true).sweepSpecBuildDue(entry, 1)).failed).toBe(0);
      expect(await kids(w.id)).toEqual([]);
    });

    it("a parent that already has children (a person approved it) gets no second set and no second approval, even with the fact missing", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const w = await splitParent(a);
      await sweeper([]).sweepSpecBuildDue(entry, 1);
      // The Spec is rewritten with other keys and the fact is gone: only the children guard stands between this pass and a second set.
      await admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, frontmatter, created_by_kind) VALUES ($1, $2, 3, 'spec 3', encode(sha256(convert_to('spec 3', 'UTF8')), 'hex'), $3::jsonb, 'system')", [a.accountId, w.id, JSON.stringify({ planned_prs: [{ key: 'z0', title: 'Z0' }, { key: 'z1', title: 'Z1' }] })]);
      await admin.query("DELETE FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'spec_build_by_dial'", [w.id]);
      await sweeper([]).sweepSpecBuildDue(entry, 2);
      expect(await kids(w.id)).toHaveLength(3);
      expect(await approvals(w.id)).toHaveLength(1);
      expect(await factsOf(w.id)).toEqual([]);
    });

    it("Balanced and Cautious (no row, or ask): nothing is made", async () => {
      for (const d of [null, "ask"] as const) {
        const a = await seedAccount(admin, randomUUID());
        await dial(a, d);
        const w = await splitParent(a);
        await sweeper([]).sweepSpecBuildDue(entry, 1);
        expect(await kids(w.id)).toEqual([]);
        expect(await approvals(w.id)).toEqual([]);
        expect(await factsOf(w.id)).toEqual([]);
      }
    });

    it("a hold on the start, a halt and an outside item stand: nothing is made", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const held = await splitParent(a);
      await admin.query("INSERT INTO start_gate (account_id, work_item_id, decision_type, preset, dial_version, outcome, ask_id) VALUES ($1, $2, 'start_parent_item', 'autonomous', 1, 'asked', $3)", [a.accountId, held.id, randomUUID()]);
      const halted = await parked(a, { planned: 2, halted: true });
      const outside = await parked(a, { planned: 2, provenance: "external" });
      await sweeper([]).sweepSpecBuildDue(entry, 1);
      for (const w of [held, halted, outside]) {
        expect(await kids(w.id)).toEqual([]);
        expect(await approvals(w.id)).toEqual([]);
      }
    });

    it("a halt (or a hold) that lands after the decision was read but before the write: no children, no approval, no fact", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const w = await splitParent(a);
      // The caller's earlier read said go; the item is halted (and, for the second, held) before the writing transaction starts.
      await admin.query("UPDATE work_items SET halted_at = now(), halt_action_id = $2 WHERE id = $1", [w.id, randomUUID()]);
      expect(await makeSplitChildrenByDial(writerPool, { accountId: a.accountId, userId: a.userId, workItemId: w.id })).toEqual({ skip: "not_go" });
      const h = await splitParent(a);
      await admin.query("INSERT INTO start_gate (account_id, work_item_id, decision_type, preset, dial_version, outcome, ask_id) VALUES ($1, $2, 'start_parent_item', 'autonomous', 1, 'asked', $3)", [a.accountId, h.id, randomUUID()]);
      expect(await makeSplitChildrenByDial(writerPool, { accountId: a.accountId, userId: a.userId, workItemId: h.id })).toEqual({ skip: "not_go" });
      for (const x of [w, h]) {
        expect(await kids(x.id)).toEqual([]);
        expect(await approvals(x.id)).toEqual([]);
        expect(await factsOf(x.id)).toEqual([]);
      }
    });

    it("an item with no approval of its own is left alone (the dial only carries a person's approval on)", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const w = await splitParent(a);
      await admin.query("DELETE FROM run_action_requests WHERE target_id = $1", [w.id]);
      await sweeper([]).sweepSpecBuildDue(entry, 1);
      expect(await kids(w.id)).toEqual([]);
    });

    it("the Spec step's publish (Autonomous): the children are made at once, the answer is a plain Spec ready (no build), and a replay adds none", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const w = await splitParent(a);
      const m = splitModule(FOUR);
      expect(await m.advanceSpec(who(a, w.id))).toEqual(FOUR);
      expect(await kids(w.id)).toHaveLength(3);
      expect(await factsOf(w.id)).toHaveLength(1);
      expect(await m.advanceSpec(who(a, w.id))).toEqual(FOUR);
      expect(await kids(w.id)).toHaveLength(3);
      expect(await approvals(w.id)).toHaveLength(1);
    });

    it("the Spec step's publish on ask makes nothing", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "ask");
      const w = await splitParent(a);
      expect(await splitModule(FOUR).advanceSpec(who(a, w.id))).toEqual(FOUR);
      expect(await kids(w.id)).toEqual([]);
    });
  });

  describe("the Spec step's publish", () => {
    function module(published: { status: string; stage: string; version: number }) {
      const deps: AdvanceModuleDeps = {
        starter: { start: async () => ({ runId: randomUUID() }) },
        resolveRunSeat: vi.fn(async () => ({ ok: false, reason: "unused" }) as never),
        startAdvance: async () => undefined,
        triage: null,
        spec: (async () => published) as never,
        registry: {} as unknown as ExecutionTargetRegistry,
      };
      return createAdvanceModule(writerPool, deps);
    }
    const PUBLISHED = { status: "published", stage: "spec_ready", version: 1 };

    it("Autonomous (act): publishing the Spec answers buildByDial and records the fact the card can show", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const w = await parked(a);
      const out = await module(PUBLISHED).advanceSpec(who(a, w.id));
      expect(out).toEqual({ ...PUBLISHED, buildByDial: true });
      expect(await factsOf(w.id)).toEqual([{ kind: "spec_build_by_dial", code: "dial_act" }]);
    });

    it("a replay of the publish writes the fact once", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const w = await parked(a);
      const m = module(PUBLISHED);
      await m.advanceSpec(who(a, w.id));
      expect(await m.advanceSpec(who(a, w.id))).toMatchObject({ buildByDial: true });
      expect(await factsOf(w.id)).toHaveLength(1);
    });

    it("Balanced and Cautious (no row, or ask): the Spec waits at Spec ready, no fact", async () => {
      for (const d of [null, "ask"] as const) {
        const a = await seedAccount(admin, randomUUID());
        await dial(a, d);
        const w = await parked(a);
        expect(await module(PUBLISHED).advanceSpec(who(a, w.id))).toEqual(PUBLISHED);
        expect(await factsOf(w.id)).toEqual([]);
      }
    });

    it("an external item, a halted item wait even under act (a split Spec builds nothing either, and makes children: see below)", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const halted = await parked(a, { halted: true });
      expect(await module(PUBLISHED).advanceSpec(who(a, halted.id))).toEqual({ status: "refused", reason: expect.any(String) });
      const ext = await parked(a, { provenance: "external" });
      expect(await module(PUBLISHED).advanceSpec(who(a, ext.id))).toEqual({ status: "refused", reason: "external_requires_human" });
    });
  });
});
