import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { PARKED_STAGE_REGISTRY } from "@fx/pipeline";
import type { ExecutionTargetRegistry } from "@fx/runner";
import { decideSpecBuild } from "@fx/core/src/decisions/specBuildDial.js";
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
    const fm = o.planned === undefined ? "{}" : JSON.stringify({ planned_prs: Array.from({ length: o.planned }, (_, i) => ({ key: `p${i}` })) });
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

    it("a halted item, a Spec that plans several pull requests, and an item with no approval are left alone", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      await parked(a, { halted: true });
      await parked(a, { planned: 2 });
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
      expect(await why({})).toEqual({ go: true, dialVersion: 1 });
      const held = await parked(a);
      await admin.query("INSERT INTO start_gate (account_id, work_item_id, decision_type, preset, dial_version, outcome, ask_id) VALUES ($1, $2, 'start_parent_item', 'autonomous', 1, 'asked', $3)", [a.accountId, held.id, randomUUID()]);
      expect(await decideSpecBuild(writerPool, a.accountId, held.id)).toEqual({ go: false, why: "start_held" });
      const b = await seedAccount(admin, randomUUID());
      expect(await decideSpecBuild(writerPool, b.accountId, (await parked(b)).id)).toEqual({ go: false, why: "dial_ask" });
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
    const who = (a: SeedRefs, w: string) => ({ accountId: a.accountId, userId: a.userId, workItemId: w, haltEpoch: 0 });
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

    it("an external item, a split Spec and a halted item wait even under act", async () => {
      const a = await seedAccount(admin, randomUUID());
      await dial(a, "act");
      const split = await parked(a, { planned: 2 });
      const halted = await parked(a, { halted: true });
      expect(await module(PUBLISHED).advanceSpec(who(a, split.id))).toEqual(PUBLISHED);
      expect(await module(PUBLISHED).advanceSpec(who(a, halted.id))).toEqual({ status: "refused", reason: expect.any(String) });
      const ext = await parked(a, { provenance: "external" });
      expect(await module(PUBLISHED).advanceSpec(who(a, ext.id))).toEqual({ status: "refused", reason: "external_requires_human" });
    });
  });
});
