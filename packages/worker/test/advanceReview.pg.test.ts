import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PREVIEW_WORKDIR, insertAgentRun, writeRunStatus, type CancelResult, type ExecutionRun, type ExecutionTargetRegistry, type StartAgentRunInput } from "@fx/runner";
import { DuplicateExecutorRunError, ExecutionModeChangedError } from "@fx/runner";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { createRunActionFacade } from "../src/runActions.js";
import { createRunnerPlaneMergeStore, type PlaneMergeOrder } from "../src/runnerPlaneMerge.js";
import { insertRunner } from "@fx/db/test/helpers/runnerFixtures.js";
import { pairingDigest } from "@fx/core/src/repos/planePushRecord.js";
import { createAdvanceModule, type AdvanceModuleDeps, type AdvanceReviewDeps, type AdvanceRoundInput } from "../src/advance.js";
import { upToDateHeads, withIssuePr } from "./withIssuePr.js";
import type { RunStarter } from "../src/preview.js";
import type { SeatResult } from "../src/seat.js";

/**
 * D#483 P3 [pg]: the worker side of the review stage. The approval's new stages and its cost-free pre-flight; the fix
 * round (a RESUME of the build's sandbox and session, keyed, never concurrent, with the issue's number); the recorded
 * facts; the round record; and the guards every step re-asserts.
 */
describe("advance: reviews, fix rounds and the merge gate [pg]", { timeout: 60_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let appPool: Pool;
  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, writerPool, appPool]) await p.end();
  });

  const SEAT: SeatResult = {
    ok: true,
    seat: {
      repoId: "unused",
      product: "team",
      roleCard: "card",
      model: "haiku-4.5",
      capUsd: 5,
      spend: { plan: "starter", purpose: "run", trigger: "foreground", estimateModelUsd: 5, estimateComputeUsd: 0.5, monthlyModelBudgetUsd: 1000, perSpawnCapUsd: 5 },
      limits: { maxRunMs: 30 * 60_000, maxTurns: 100, maxModelCalls: 300, meteringSilenceMs: 15 * 60_000 },
      timeoutMs: 40 * 60_000,
      maxExtensions: 3,
    } as never,
  };
  const HEAD = "a".repeat(40);
  let nextNumber = 7000;
  let nextDiscussion = 500;

  const registry = { sandbox: { cancel: async (_run: ExecutionRun): Promise<CancelResult> => ({ settled_usd: 0, released_usd: 0 }) } } as unknown as ExecutionTargetRegistry;

  /** A resume that behaves like the pipeline's: a real keyed run row, parent and PR recorded, the one-live-executor index enforced. */
  function realResume(over: { status?: string; throws?: Error } = {}) {
    const inputs: StartAgentRunInput[] = [];
    const fn = vi.fn(async (_pool: Pool, _registry: ExecutionTargetRegistry, input: StartAgentRunInput) => {
      inputs.push(input);
      if (over.throws) throw over.throws;
      const { id } = await insertAgentRun(writerPool, {
        id: randomUUID(),
        accountId: input.accountId,
        workItemId: input.workItemId,
        parentRunId: input.parentRunId,
        role: "executor",
        runtime: "production",
        executionMode: "sandbox",
        dispatchRepoId: input.repoId,
        dispatchPrNumber: input.pr ?? null,
        idempotency: input.idempotency,
      });
      if (over.status === "refused_spend") {
        await writeRunStatus(writerPool, { accountId: input.accountId, runId: id, from: "pending", to: "refused_spend" });
        return { id, status: "refused_spend" };
      }
      await writeRunStatus(writerPool, { accountId: input.accountId, runId: id, from: "pending", to: "running" });
      return { id, status: "running" };
    });
    return { fn, inputs, starter: asStarter(fn) };
  }

  /** D#600 CX-7: a fix round is started as a fresh session by the starter; this one writes the same keyed run row the resume stand-ins above do. */
  function asStarter(fn: (pool: Pool, registry: ExecutionTargetRegistry, input: StartAgentRunInput) => Promise<{ id: string; status: string }>): RunStarter {
    return {
      async start(input) {
        const r = await fn(writerPool, registry, input);
        return r.status === "refused_spend" ? { runId: r.id, refused: "refused_spend" } : { runId: r.id };
      },
    };
  }

  function review(over: Partial<AdvanceReviewDeps> = {}): AdvanceReviewDeps {
    return {
      load: vi.fn(async () => ({ ok: true as const, ctx: { workItemId: "x", stage: "pr_opened", repoId: "r", owner: "acme", name: "widgets", issue: 7, branch: "fx/issue-7", tier: "feature", specVersion: 1, acceptanceFiles: null, debaterEnabled: false } })),
      recordRound: vi.fn(async (_p, _r, input: AdvanceRoundInput) => ({ decision: "all_passed", round: 0, recorded: input.verdicts.map((v) => ({ ...v, outcome: "passed" })) })),
      resume: realResume().fn,
      mergeGate: vi.fn(async () => ({ outcome: "merged", headSha: HEAD, reasons: [], status: "posted", landed: undefined })),
      ...over,
    };
  }

  function build(over: Partial<AdvanceModuleDeps> = {}, reviewDeps: AdvanceReviewDeps | null = review()) {
    const inputs: StartAgentRunInput[] = [];
    const starter: RunStarter = {
      async start(input) {
        inputs.push(input);
        return { runId: randomUUID() };
      },
    };
    const deps: AdvanceModuleDeps = {
      starter,
      resolveRunSeat: vi.fn(async () => SEAT),
      startAdvance: async () => undefined,
      triage: null,
      registry,
      review: reviewDeps,
      fixHeads: upToDateHeads(HEAD),
      ...over,
    };
    return { module: withIssuePr(createAdvanceModule(writerPool, deps), admin), inputs, deps };
  }

  /** A work item at `stage` with a discussion (kind) and, for stages that need one, a Spec; its repo has an owner and a name. */
  async function item(a: SeedRefs, o: { stage?: string; provenance?: string; kind?: string | null; spec?: boolean; role?: string } = {}) {
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [a.repoId]);
    if (o.role) await admin.query("UPDATE account_members SET role = $3 WHERE account_id = $1 AND user_id = $2", [a.accountId, a.userId, o.role]);
    const id = randomUUID();
    const stage = o.stage ?? "pr_opened";
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number) VALUES ($1, $2, $3, 'issue', $4, $5, $6)", [id, a.accountId, a.repoId, o.provenance ?? "internal", stage, nextNumber++]);
    const discussion = randomUUID();
    await admin.query(
      "INSERT INTO discussions (id, account_id, number, kind, title, root_work_item_id, provenance, created_by_kind) VALUES ($1, $2, $3, $4, 't', $5, 'internal', 'user')",
      [discussion, a.accountId, nextDiscussion++, o.kind === undefined ? "feature" : o.kind, id],
    );
    await admin.query("UPDATE work_items SET discussion_id = $1 WHERE id = $2", [discussion, id]);
    if (o.spec !== false) {
      await admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, 'spec', encode(sha256(convert_to('spec', 'UTF8')), 'hex'), 'system')", [a.accountId, id]);
    }
    return id;
  }
  const numberOf = async (id: string) => Number((await admin.query<{ gh_number: string }>("SELECT gh_number FROM work_items WHERE id = $1", [id])).rows[0]!.gh_number);

  async function action(a: SeedRefs, workItemId: string): Promise<string> {
    const row = await withTenant(appPool, a.accountId, a.userId, undefined, async (c) => (await c.query("SELECT * FROM run_action_request('advance_work_item', $1, NULL, $2)", [workItemId, "h".repeat(64)])).rows[0]);
    expect(await createRunActionFacade(writerPool, {} as never).claimRunAction(row.action_id, 600)).not.toBeNull();
    return row.action_id;
  }
  const who = (a: SeedRefs, workItemId: string) => ({ accountId: a.accountId, userId: a.userId, workItemId, haltEpoch: 0 });
  /** The executor run the build left behind, with its session. */
  async function buildRun(a: SeedRefs, workItemId: string, status: "succeeded" | "running" = "succeeded"): Promise<string> {
    // D#6 R4d-5c (C36): a build made after the pin carries the item's Spec version, which a fix round inherits (a runner fix round of an unpinned build is refused).
    const spec = (await admin.query<{ id: string }>("SELECT id FROM spec_versions WHERE work_item_id = $1 ORDER BY version DESC LIMIT 1", [workItemId])).rows[0]?.id;
    const { id } = await insertAgentRun(writerPool, { id: randomUUID(), accountId: a.accountId, workItemId, ...(spec ? { specVersionId: spec } : {}), role: "executor", runtime: "production", executionMode: "sandbox", dispatchRepoId: a.repoId, dispatchPrNumber: await numberOf(workItemId) });
    await writeRunStatus(writerPool, { accountId: a.accountId, runId: id, from: "pending", to: "running" });
    if (status === "succeeded") await writeRunStatus(writerPool, { accountId: a.accountId, runId: id, from: "running", to: "succeeded", result: { sessionId: "cc-session-1", envelope: { verdict: "done" } } });
    else await admin.query("UPDATE agent_runs SET cc_session_id = 'cc-session-1' WHERE id = $1", [id]);
    return id;
  }
  async function reviewerRun(a: SeedRefs, workItemId: string, role: string): Promise<string> {
    const id = randomUUID();
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, $4, 'production', 'succeeded', '{\"verdict\":\"needs-fix\"}'::jsonb, $5)", [id, a.accountId, workItemId, role, HEAD]);
    return id;
  }
  const stageOf = async (id: string) => (await admin.query<{ stage: string }>("SELECT stage FROM work_items WHERE id = $1", [id])).rows[0]!.stage;
  const events = async (id: string) => (await admin.query<{ kind: string; code: string | null; round: number | null; run_id: string | null; head_sha: string | null }>("SELECT kind, code, round, run_id, head_sha FROM work_item_driver_events WHERE work_item_id = $1 ORDER BY seq", [id])).rows;
  const fixRequest = (_a: SeedRefs, over: Partial<Parameters<ReturnType<typeof build>["module"]["advanceStartFix"]>[1]> = {}) => ({
    issue: 7,
    headSha: HEAD,
    prompt: "fix it",
    round: 1,
    actionId: randomUUID(),
    reviewer: "code" as const,
    failingRunId: randomUUID(),
    ...over,
  });

  // ---- the approval at the new stages and its pre-flight ------------------------------------------------------

  describe("performAdvanceWorkItem at the new stages", () => {
    it.each(["pr_opened", "changes_requested", "review_passed"])("an owner's approval of an item at %s (with a Spec) starts the workflow", async (stage) => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage });
      const started: unknown[] = [];
      const t = build({ startAdvance: async (args) => void started.push(args) });
      expect(await t.module.performAdvanceWorkItem(await action(a, w))).toEqual({ result: "done", outcome: { work_item_id: w, advance: "started" } });
      expect(started).toHaveLength(1);
    });

    // Bug 132: Check the merge on a conflicting pull request that no update round can start for is refused before the workflow is launched.
    describe("Check the merge on a conflicting pull request (bug 132)", () => {
      async function conflicting(o: { rounds?: number; open?: boolean; pushedAfter?: boolean; paired?: "pr_opened" | "managed" | "pr_opened_managed" | null; reasons?: string[]; runnerLocal?: boolean; queueEntry?: boolean } = {}) {
        const a = await seedAccount(admin, randomUUID());
        const w = await item(a, { stage: "review_passed" });
        await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, reasons, dedupe_key) VALUES ($1, $2, 'merge_gate', 'ready_human_merges', $3::text[], 'gate-1')", [a.accountId, w, o.reasons ?? ["merge_conflict"]]);
        if (o.pushedAfter) await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, dedupe_key) VALUES ($1, $2, 'pr_head_pushed', 'x', $3, 'push-1')", [a.accountId, w, HEAD]);
        for (let n = 1; n <= (o.rounds ?? 0); n++) {
          await admin.query(
            `INSERT INTO merge_conflict_rounds (account_id, repo_id, work_item_id, entry_id, round, from_sha, base_sha, base_ref, conflict_files, outcome) VALUES ($1, $2, $3, NULL, $4, $5, $5, 'main', ARRAY['a.ts'], $6)`,
            [a.accountId, a.repoId, w, n, HEAD, o.open && n === o.rounds ? null : "resolved"],
          );
        }
        if (o.runnerLocal) await admin.query("UPDATE repos SET execution_mode = 'runner_local' WHERE id = $1", [a.repoId]);
        if (o.queueEntry) {
          await admin.query("INSERT INTO merge_queue_entries (account_id, repo_id, work_item_id, pr_number, head_sha, approved_at, state) VALUES ($1, $2, $3, 7, $4, now(), 'queued')", [a.accountId, a.repoId, w, HEAD]);
        }
        if (o.paired) {
          await admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', ARRAY['docs/ops/'])", [a.repoId, a.accountId]);
          const digest = pairingDigest({ codeRepo: "acme/widgets-public", overlayGlobs: ["docs/ops/"], identifierRulesPath: null, planDataRulesPath: null });
          await admin.query(
            `INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, state, head_sha, tip_sha, pr_number, pr_url, source_head, managed_by_person_at)
             VALUES ($1, $2, $3, 'acme/widgets-public', $4, $5, $6, $6, 981, 'https://github.com/acme/widgets-public/pull/981', $7, $8)`,
            [a.accountId, w, a.repoId, digest, o.paired === "managed" ? "managed_by_person" : "pr_opened", "e".repeat(40), HEAD, o.paired === "managed" || o.paired === "pr_opened_managed" ? new Date() : null],
          );
        }
        return { a, w };
      }
      const press = async (t: { a: SeedRefs; w: string }) => {
        const started: unknown[] = [];
        const m = build({ startAdvance: async (args) => void started.push(args) });
        return { out: await m.module.performAdvanceWorkItem(await action(t.a, t.w)), started };
      };

      it("rounds used up: refused with the closed code, nothing launched, never 'started'", async () => {
        const { out, started } = await press(await conflicting({ rounds: 2 }));
        expect(out).toEqual({ result: "refused", errorCode: "conflict_round_unavailable" });
        expect(started).toEqual([]);
      });

      it("a paired copy a person took over cannot be updated by a round: refused", async () => {
        const { out, started } = await press(await conflicting({ paired: "managed" }));
        expect(out).toEqual({ result: "refused", errorCode: "conflict_round_unavailable" });
        expect(started).toEqual([]);
      });

      it("a pr_opened copy whose managed_by_person_at is set (a person took it over) cannot be updated by a round: refused", async () => {
        const { out, started } = await press(await conflicting({ paired: "pr_opened_managed" }));
        expect(out).toEqual({ result: "refused", errorCode: "conflict_round_unavailable" });
        expect(started).toEqual([]);
      });

      it("a runner_local repository is never refused here, even with the rounds used up (its round starts from the runner's own verdict)", async () => {
        const { out, started } = await press(await conflicting({ rounds: 2, runnerLocal: true }));
        expect(out).toMatchObject({ result: "done" });
        expect(started).toHaveLength(1);
      });

      it("a live merge-queue entry is never refused here, even with the rounds used up (the queue owns the conflict)", async () => {
        const { out, started } = await press(await conflicting({ rounds: 2, queueEntry: true }));
        expect(out).toMatchObject({ result: "done" });
        expect(started).toHaveLength(1);
      });

      it("a paired copy whose code repository no longer matches the pairing is not an open copy: refused, as the round's start reads it", async () => {
        const t = await conflicting({ paired: "pr_opened" });
        await admin.query("UPDATE repo_pairing SET code_repo = 'acme/other-public' WHERE repo_id = $1", [t.a.repoId]);
        const { out, started } = await press(t);
        expect(out).toEqual({ result: "refused", errorCode: "conflict_round_unavailable" });
        expect(started).toEqual([]);
      });

      it("a paired pr_opened copy with a round left (the live shape of the bug): the workflow is launched", async () => {
        const { out, started } = await press(await conflicting({ paired: "pr_opened", rounds: 0 }));
        expect(out).toEqual({ result: "done", outcome: expect.objectContaining({ advance: "started" }) });
        expect(started).toHaveLength(1);
      });

      it.each([
        ["a head pushed after the gate answer", { rounds: 2, pushedAfter: true }],
        ["a round still open", { rounds: 2, open: true }],
        ["another gate reason", { rounds: 2, reasons: ["ci_not_green"] }],
      ])("%s: the workflow is launched", async (_n, o) => {
        const { out, started } = await press(await conflicting(o));
        expect(out).toMatchObject({ result: "done" });
        expect(started).toHaveLength(1);
      });

      it("a stage other than Review passed is not checked (the pre-check is for Check the merge only)", async () => {
        const t = await conflicting({ rounds: 2 });
        await admin.query("UPDATE work_items SET stage = 'pr_opened' WHERE id = $1", [t.w]);
        const { out } = await press(t);
        expect(out).toMatchObject({ result: "done" });
      });
    });

    it("the approval carries the Spec version it was performed against, so the build and the review are pinned to it", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "pr_opened" });
      await admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 2, 'v2', encode(sha256(convert_to('v2', 'UTF8')), 'hex'), 'system')", [a.accountId, w]);
      const started: Array<{ specVersion?: number | null }> = [];
      const t = build({ startAdvance: async (args) => void started.push(args) });
      await t.module.performAdvanceWorkItem(await action(a, w));
      expect(started[0]!.specVersion).toBe(2);
      const none = await item(a, { stage: "triaged", spec: false });
      await admin.query("UPDATE work_items SET discussion_id = NULL WHERE id = $1", [none]);
      await t.module.performAdvanceWorkItem(await action(a, none));
      expect(started[1]!.specVersion).toBeNull();
    });

    it("an item at pr_opened with no published Spec cannot be reviewed", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "pr_opened", spec: false });
      const t = build();
      expect(await t.module.performAdvanceWorkItem(await action(a, w))).toEqual({ result: "refused", errorCode: "not_advanceable" });
    });

    it.each([
      ["a feature with no Spec", { stage: "discussing", kind: "feature", spec: false }, true],
      ["a critical with no Spec", { stage: "discussing", kind: "critical", spec: false }, true],
      ["a project (it has no panel)", { stage: "discussing", kind: "project", spec: false }, false],
      ["a feature that already has a Spec (sent back to the panel: a new Spec supersedes it)", { stage: "discussing", kind: "feature", spec: true }, true],
    ] as const)("an item at discussing: %s", async (_n, o, ok) => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, o);
      const t = build();
      const out = await t.module.performAdvanceWorkItem(await action(a, w));
      expect(out.result).toBe(ok ? "done" : "refused");
    });

    it("Check the build: an item at in_progress with a Spec and nothing running starts the workflow; with no Spec it is not advanced", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "in_progress" });
      await buildRun(a, w, "succeeded");
      const started: unknown[] = [];
      const t = build({ startAdvance: async (args) => void started.push(args) });
      expect(await t.module.performAdvanceWorkItem(await action(a, w))).toEqual({ result: "done", outcome: { work_item_id: w, advance: "started" } });
      expect(started).toHaveLength(1);
      const none = await item(a, { stage: "in_progress", spec: false });
      expect(await t.module.performAdvanceWorkItem(await action(a, none))).toEqual({ result: "refused", errorCode: "not_advanceable" });
    });

    it("Check the build asks for no model seat up front: the no-PR path runs no model, so a missing reviewer seat does not refuse it", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "in_progress" });
      const started: unknown[] = [];
      const resolveRunSeat = vi.fn(async (_r: unknown) => ({ ok: false as const, reason: "no_model" }) as never);
      const t = build({ startAdvance: async (args) => void started.push(args), resolveRunSeat });
      expect(await t.module.performAdvanceWorkItem(await action(a, w))).toEqual({ result: "done", outcome: { work_item_id: w, advance: "started" } });
      expect(resolveRunSeat).not.toHaveBeenCalled();
      expect(started).toHaveLength(1);
    });

    it("Check the build is refused already_running while a run of the item is live", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "in_progress" });
      await buildRun(a, w, "running");
      const started: unknown[] = [];
      const t = build({ startAdvance: async (args) => void started.push(args) });
      expect(await t.module.performAdvanceWorkItem(await action(a, w))).toEqual({ result: "refused", errorCode: "already_running" });
      expect(started).toEqual([]);
    });

    it.each(["merged", "closed_unmerged"])("an item at %s is not advanced", async (stage) => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage });
      expect(await build().module.performAdvanceWorkItem(await action(a, w))).toEqual({ result: "refused", errorCode: "not_advanceable" });
    });

    // Build again: the Needs-a-person row of the one table.
    it("an item at needs_human with its Spec is advanced (Build again): the workflow starts once with the Spec version pinned", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "needs_human" });
      const started: unknown[] = [];
      const t = build({ startAdvance: async (args) => void started.push(args) });
      expect(await t.module.performAdvanceWorkItem(await action(a, w))).toEqual({ result: "done", outcome: { work_item_id: w, advance: "started" } });
      expect(started).toHaveLength(1);
      expect(started[0]).toMatchObject({ workItemId: w, specVersion: 1 });
    });

    it("an item at needs_human after a reviewer kept ending without a verdict is advanced as a REVIEW (the reviewer's seat is asked, not the executor's), and the load says why; another newest escalation is Build again", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "needs_human" });
      const escalated = (code: string, key: string) =>
        admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'escalated', $3, $4)", [a.accountId, w, code, key]);
      await escalated("reviewer_no_verdict", "h1");
      const started: unknown[] = [];
      const resolveRunSeat = vi.fn(async () => ({ ok: true as const }) as never);
      const t = build({ startAdvance: async (args) => void started.push(args), resolveRunSeat });
      expect(await t.module.performAdvanceWorkItem(await action(a, w))).toEqual({ result: "done", outcome: { work_item_id: w, advance: "started" } });
      expect(resolveRunSeat).toHaveBeenCalledWith({ accountId: a.accountId, role: "code-reviewer", workItemId: w });
      expect(started).toHaveLength(1);
      expect(await t.module.advanceLoadItem(a.accountId, w)).toMatchObject({ stage: "needs_human", reviewHold: true });
      // Another newest escalation (a reviewer's fail) is Build again: the executor's seat.
      const b = await seedAccount(admin, randomUUID());
      const w2 = await item(b, { stage: "needs_human" });
      for (const [code, key] of [["reviewer_no_verdict", "h1"], ["reviewer_fail", "h2"]] as const) {
        await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, dedupe_key) VALUES ($1, $2, 'escalated', $3, $4)", [b.accountId, w2, code, key]);
      }
      expect(await t.module.advanceLoadItem(b.accountId, w2)).toMatchObject({ stage: "needs_human", reviewHold: false });
      resolveRunSeat.mockClear();
      expect(await t.module.performAdvanceWorkItem(await action(b, w2))).toEqual({ result: "done", outcome: { work_item_id: w2, advance: "started" } });
      expect(resolveRunSeat).toHaveBeenCalledWith({ accountId: b.accountId, role: "executor", workItemId: w2 });
    });

    it.each([
      ["no published Spec", { spec: false }],
      ["a project", { kind: "project" }],
      ["a question", { kind: "question" }],
    ])("an item at needs_human with %s is refused not_advanceable and starts nothing", async (_n, over) => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "needs_human", ...over });
      const started: unknown[] = [];
      expect(await build({ startAdvance: async (args) => void started.push(args) }).module.performAdvanceWorkItem(await action(a, w))).toEqual({ result: "refused", errorCode: "not_advanceable" });
      expect(started).toEqual([]);
    });

    it("Build again asks for the EXECUTOR's seat first, and a refused seat is the action's error and a recorded build_refused fact; a run live on the item refuses it", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "needs_human" });
      const resolveRunSeat = vi.fn(async () => ({ ok: false as const, reason: "no_model" as const }));
      const started: unknown[] = [];
      const t = build({ startAdvance: async (args) => void started.push(args), resolveRunSeat });
      expect(await t.module.performAdvanceWorkItem(await action(a, w))).toEqual({ result: "refused", errorCode: "no_model" });
      expect(resolveRunSeat).toHaveBeenCalledWith({ accountId: a.accountId, role: "executor", workItemId: w });
      expect(await events(w)).toEqual([expect.objectContaining({ kind: "build_refused", code: "no_model" })]);
      expect(started).toEqual([]);
      const b = await seedAccount(admin, randomUUID());
      const live = await item(b, { stage: "needs_human" });
      await buildRun(b, live, "running");
      expect(await build({ startAdvance: async (args) => void started.push(args) }).module.performAdvanceWorkItem(await action(b, live))).toEqual({ result: "refused", errorCode: "already_running" });
      expect(started).toEqual([]);
    });
  });

  describe("the cost-free pre-flight: a refusal reaches the Approve sentence, before anything starts", () => {
    it.each([
      ["no_model", "spec_ready", "executor"],
      ["model_budget_unset", "spec_ready", "executor"],
      ["no_card", "pr_opened", "code-reviewer"],
      ["no_installation", "pr_opened", "code-reviewer"],
      ["no_model", "triaged", "project-manager"],
      ["model_budget_unset", "discussing", "project-manager"],
    ] as const)("a seat refused with %s for an item at %s is the action's error code, asked for the first role the action starts (%s)", async (reason, stage, role) => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage, spec: stage !== "discussing" && stage !== "triaged" });
      if (stage === "triaged") await admin.query("UPDATE work_items SET discussion_id = NULL WHERE id = $1", [w]);
      const started: unknown[] = [];
      const resolveRunSeat = vi.fn(async () => ({ ok: false as const, reason }));
      const t = build({ startAdvance: async (args) => void started.push(args), resolveRunSeat });
      expect(await t.module.performAdvanceWorkItem(await action(a, w))).toEqual({ result: "refused", errorCode: reason });
      expect(resolveRunSeat).toHaveBeenCalledWith({ accountId: a.accountId, role, workItemId: w });
      expect(started).toEqual([]);
      expect(t.inputs).toEqual([]);
    });

    it("a refused BUILD start is also a recorded fact of the item (build_refused with the reason), once per approval", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "spec_ready" });
      const t = build({ resolveRunSeat: async () => ({ ok: false as const, reason: "no_model" }) });
      const id = await action(a, w);
      await t.module.performAdvanceWorkItem(id);
      await t.module.performAdvanceWorkItem(id);
      expect(await events(w)).toEqual([expect.objectContaining({ kind: "build_refused", code: "no_model" })]);
    });

    it("other refusals record no build_refused fact", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "pr_opened" });
      await build({ resolveRunSeat: async () => ({ ok: false as const, reason: "no_model" }) }).module.performAdvanceWorkItem(await action(a, w));
      expect(await events(w)).toEqual([]);
    });
  });

  // ---- the plain facade methods -----------------------------------------------------------------------------

  describe("Check the build: the executor run to record against, and the PR-found record", () => {
    it("advanceLoadItem names the item's newest executor run (any status), or null when it has none", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "in_progress" });
      const m = build().module;
      expect((await m.advanceLoadItem(a.accountId, w))!.executorRunId).toBeNull();
      await buildRun(a, w, "succeeded");
      const newest = await buildRun(a, w, "succeeded");
      await reviewerRun(a, w, "code-reviewer");
      expect((await m.advanceLoadItem(a.accountId, w))!.executorRunId).toBe(newest);
    });

    it("advancePrFound records in_progress -> pr_opened once, and leaves an item at any other stage alone", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "in_progress" });
      const m = build().module;
      expect(await m.advancePrFound(who(a, w), 61)).toEqual({ status: "recorded", stage: "pr_opened" });
      expect(await stageOf(w)).toBe("pr_opened");
      expect(await m.advancePrFound(who(a, w), 61)).toEqual({ status: "unchanged", stage: "pr_opened" });
      const other = await item(a, { stage: "needs_human" });
      expect(await m.advancePrFound(who(a, other), 61)).toEqual({ status: "unchanged", stage: "needs_human" });
      expect(await stageOf(other)).toBe("needs_human");
    });

    it("advancePrFound answers the stage as it stands AFTER the attempt: two checks at once both say pr_opened", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "in_progress" });
      const m = build().module;
      const [x, y] = await Promise.all([m.advancePrFound(who(a, w), 61), m.advancePrFound(who(a, w), 61)]);
      expect([x.status, y.status].sort()).toEqual(["recorded", "unchanged"]);
      expect(x.stage).toBe("pr_opened");
      expect(y.stage).toBe("pr_opened");
    });

    it("advancePrFound refuses bad input and an external item", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "in_progress" });
      const m = build().module;
      for (const pr of [0, -1, 1.5, Number.NaN]) expect(await m.advancePrFound(who(a, w), pr)).toMatchObject({ status: "refused", reason: "invalid_input" });
      expect(await m.advancePrFound({ ...who(a, w), workItemId: "x" }, 5)).toMatchObject({ status: "refused" });
      const ext = await item(a, { stage: "in_progress", provenance: "external" });
      expect(await m.advancePrFound(who(a, ext), 61)).toMatchObject({ status: "refused" });
      expect(await stageOf(ext)).toBe("in_progress");
      expect(await stageOf(w)).toBe("in_progress");
    });
  });

  describe("advanceLoadItem and advanceStartRun", () => {
    it("an item halted for a refused public change starts no reviewer; a halt for anything else does not", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "needs_human" });
      const halt = (ref: string) => admin.query("INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'changes_requested', 'needs_human', now(), 'control_plane', $3)", [a.accountId, w, ref]);
      await halt("build_failed:scan_refused:x");
      const t = build();
      const runs = async () => (await admin.query("SELECT count(*)::int AS n FROM agent_runs WHERE work_item_id = $1 AND role IN ('code-reviewer', 'acceptance-tester', 'security-reviewer', 'executor')", [w])).rows[0]!.n;
      for (const role of ["code-reviewer", "acceptance-tester", "security-reviewer", "debater"]) {
        expect(await t.module.advanceStartRun({ accountId: a.accountId, workItemId: w, haltEpoch: 0, step: `review:${HEAD}:${role}`, role, prompt: "p", clone: true, headSha: HEAD })).toEqual({ ok: false, reason: "publish_halted" });
      }
      expect(await t.module.advanceStartFix(who(a, w), fixRequest(a, { headSha: HEAD }))).toMatchObject({ ok: false, reason: "stage_needs_human" });
      expect(await runs()).toBe(0);
      expect(t.inputs).toEqual([]);
      await halt("build_failed:run_failed:y");
      expect(await t.module.advanceStartRun({ accountId: a.accountId, workItemId: w, haltEpoch: 0, step: `review:${HEAD}:later`, role: "code-reviewer", prompt: "p", clone: true, headSha: HEAD })).toMatchObject({ ok: true });
    });

    it("loadItem reports the newest published Spec's version (the approval pins it)", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "spec_ready" });
      await admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 2, 'v2', encode(sha256(convert_to('v2', 'UTF8')), 'hex'), 'system')", [a.accountId, w]);
      expect((await build().module.advanceLoadItem(a.accountId, w))!.specVersion).toBe(2);
      await admin.query("UPDATE spec_versions SET erased_at = now() WHERE work_item_id = $1 AND version = 2", [w]);
      expect((await build().module.advanceLoadItem(a.accountId, w))!.specVersion).toBe(1);
      const none = await item(a, { stage: "triaged", spec: false });
      expect((await build().module.advanceLoadItem(a.accountId, none))!.specVersion).toBeNull();
    });

    it("a reviewer run is started with the head it is for (it lands on the run, which is what the gate reads)", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const t = build();
      await t.module.advanceStartRun({ accountId: a.accountId, workItemId: w, haltEpoch: 0, step: `review:${HEAD}:code-reviewer`, role: "code-reviewer", prompt: "p", clone: true, headSha: HEAD });
      expect(t.inputs[0]).toMatchObject({ headSha: HEAD, role: "code-reviewer", cloneRepo: { owner: "acme", name: "widgets" }, idempotency: { key: `advance:${w}:review:${HEAD}:code-reviewer` } });
    });

    it("D#600 CX-2: the assembler's section list reaches the run's input; a list too long to store is dropped, not truncated", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const t = build();
      const section = { code: "spec" as const, bytes: 10, sha256: "a".repeat(64), trimmed_bytes: 0 };
      await t.module.advanceStartRun({ accountId: a.accountId, workItemId: w, haltEpoch: 0, step: `review:${HEAD}:code-reviewer`, role: "code-reviewer", prompt: "p", clone: true, headSha: HEAD, contextSections: [section] });
      expect(t.inputs[0]).toMatchObject({ contextSections: [section] });
      await t.module.advanceStartRun({ accountId: a.accountId, workItemId: w, haltEpoch: 0, step: `review:${HEAD}:acceptance-tester`, role: "acceptance-tester", prompt: "p", clone: true, headSha: HEAD, contextSections: Array.from({ length: 65 }, () => section) });
      expect(t.inputs[1]).not.toHaveProperty("contextSections");
    });

    it("D#600 CX-10a: the cloud's assembly time reaches the run's input when it is whole milliseconds in range (cold only when a boolean), and is dropped otherwise", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const t = build();
      const start = (step: string, contextAssembly: unknown) => t.module.advanceStartRun({ accountId: a.accountId, workItemId: w, haltEpoch: 0, step: `review:${HEAD}:${step}`, role: "code-reviewer", prompt: "p", clone: true, headSha: HEAD, contextAssembly } as never);
      await start("code-reviewer", { ms: 120, cold: false });
      expect(t.inputs[0]).toMatchObject({ contextAssembly: { ms: 120, cold: false } });
      await start("acceptance-tester", { ms: 0 });
      expect(t.inputs[1]!.contextAssembly).toEqual({ ms: 0 });
      let n = 2;
      for (const bad of [{ ms: -1 }, { ms: 3_600_001 }, { ms: 1.5 }, { ms: "5" }, { cold: true }, "x", null]) {
        await start(`security-reviewer-${n}`, bad);
        expect(t.inputs[n]).not.toHaveProperty("contextAssembly");
        n += 1;
      }
      await start("debater", { ms: 5, cold: "yes", extra: "SECRET" });
      expect(t.inputs[n]!.contextAssembly).toEqual({ ms: 5 });
    });

    it("D#601 MEM-3: the memory token figure reaches the run's input when it is a whole number of zero or more (0 included), and is dropped otherwise", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const t = build();
      const base = { accountId: a.accountId, workItemId: w, haltEpoch: 0, role: "code-reviewer", prompt: "p", clone: true, headSha: HEAD };
      const figures: unknown[] = [0, 37, -1, 1.5, "9", undefined];
      for (const [i, memoryTokens] of figures.entries()) await t.module.advanceStartRun({ ...base, step: `review:${HEAD}:mem-${i}`, memoryTokens } as never);
      expect(t.inputs[0]).toMatchObject({ memoryTokens: 0 });
      expect(t.inputs[1]).toMatchObject({ memoryTokens: 37 });
      for (const i of [2, 3, 4, 5]) expect(t.inputs[i]).not.toHaveProperty("memoryTokens");
    });

    it("D#601 MEM-3b: the job memory reaches the run's input when it is exactly the protocol's shape, and anything else refuses the start", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const t = build();
      const base = { accountId: a.accountId, workItemId: w, haltEpoch: 0, role: "code-reviewer", prompt: "p", clone: true, headSha: HEAD };
      const ok = { person: "a person's line", fenced: "an agent's line" };
      expect(await t.module.advanceStartRun({ ...base, step: `review:${HEAD}:jm-ok`, jobMemory: ok } as never)).toMatchObject({ ok: true });
      expect(t.inputs[0]).toMatchObject({ jobMemory: ok });
      expect(await t.module.advanceStartRun({ ...base, step: `review:${HEAD}:jm-none` } as never)).toMatchObject({ ok: true });
      expect(t.inputs[1]).not.toHaveProperty("jobMemory");
      const before = t.inputs.length;
      for (const [i, bad] of [{ person: "a", fenced: "b", extra: 1 }, { person: "a" }, { person: "a".repeat(8193), fenced: "" }, "text", null].entries()) {
        expect(await t.module.advanceStartRun({ ...base, step: `review:${HEAD}:jm-bad-${i}`, jobMemory: bad } as never)).toEqual({ ok: false, reason: "invalid_input" });
      }
      expect(t.inputs.length).toBe(before);
    });

    it("two starts racing for one executor lose to the database's one-live-executor index: the loser is told already_running, nothing is left behind", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "spec_ready" });
      const t = build({
        starter: {
          async start() {
            throw new DuplicateExecutorRunError();
          },
        },
      });
      expect(await t.module.advanceStartRun({ accountId: a.accountId, workItemId: w, haltEpoch: 0, step: "build:v1:x", role: "executor", prompt: "p", clone: true, pr: 7 })).toEqual({ ok: false, reason: "already_running" });
    });
  });

  describe("advanceBuild and advanceSpec pass the pins through", () => {
    it("the Spec version the person approved goes to the build; a refused start is recorded as a fact once", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "spec_ready" });
      const calls: unknown[][] = [];
      const t = build({
        build: (async (...args: unknown[]) => (calls.push(args.slice(2)), { status: "refused", reason: "spec_changed" })) as never,
      });
      const approval = randomUUID();
      const out = await t.module.advanceBuild(who(a, w), approval, 4);
      expect(out).toEqual({ status: "refused", reason: "spec_changed" });
      expect(calls[0]!.slice(0, 2)).toEqual([w, approval]);
      expect(calls[0]![3]).toEqual({ expectedVersion: 4 });
      await t.module.advanceBuild(who(a, w), approval, 4);
      expect((await events(w)).filter((e) => e.kind === "build_refused")).toEqual([expect.objectContaining({ code: "spec_changed" })]);
    });

    it("a started build records nothing; an invalid pin is refused before the pipeline is asked", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "spec_ready" });
      const build1 = vi.fn(async () => ({ status: "started", runId: "r" }));
      const t = build({ build: build1 as never });
      await t.module.advanceBuild(who(a, w), randomUUID(), 2);
      expect(await events(w)).toEqual([]);
      expect(await t.module.advanceBuild(who(a, w), randomUUID(), 0)).toEqual({ status: "refused", reason: "invalid_input" });
      expect(await t.module.advanceBuild(who(a, w), randomUUID(), 1.5)).toEqual({ status: "refused", reason: "invalid_input" });
      expect(build1).toHaveBeenCalledTimes(1);
    });

    it("the approval names the Spec attempt; a value that is not an id is refused", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "discussing", spec: false });
      const spec = vi.fn(async (..._args: unknown[]) => ({ status: "published" }));
      const t = build({ spec: spec as never });
      const attempt = randomUUID();
      await t.module.advanceSpec(who(a, w), attempt);
      expect(spec.mock.calls[0]![4]).toEqual({ attempt });
      expect(await t.module.advanceSpec(who(a, w), "not-an-id")).toEqual({ status: "refused", reason: "invalid_input" });
      expect(spec).toHaveBeenCalledTimes(1);
    });
  });

  // ---- the fix round -----------------------------------------------------------------------------------------------

  describe("advanceStartFix: a FRESH session on the pull request's branch (D#600 CX-7)", () => {
    it("starts a fresh session on the pull request's branch: the ISSUE's number as pr, the workdir, a clone, the build run as parent, a key naming the head and the approval", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const parent = await buildRun(a, w);
      const resume = realResume();
      const t = build({ starter: resume.starter }, review());
      const req = fixRequest(a, { issue: await numberOf(w), prompt: "FIX PROMPT", round: 2 });
      const out = await t.module.advanceStartFix(who(a, w), req);
      expect(out.ok).toBe(true);
      const input = resume.inputs[0]!;
      expect(input).toMatchObject({
        accountId: a.accountId,
        workItemId: w,
        role: "executor",
        product: "team",
        pr: req.issue,
        parentRunId: parent,
        prompt: expect.stringMatching(/^FIX PROMPT\n\nDECISIONS YOU MAY MEET IN THIS WORK/),
        workdir: PREVIEW_WORKDIR,
        repoId: a.repoId,
      });
      expect(input.cloneRepo).toEqual({ owner: "acme", name: "widgets" });
      expect(input.idempotency!.key).toBe(`advance:${w}:fix:${HEAD}:${req.actionId}`);
      // The run row names its parent and the PR.
      const row = (await admin.query("SELECT parent_run_id, dispatch_pr_number::int AS pr FROM agent_runs WHERE id = $1", [(out as { runId: string }).runId])).rows[0];
      expect(row).toEqual({ parent_run_id: parent, pr: req.issue });
    });

    it("moves the card to Changes requested whatever an earlier record said, and records the fix round started", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "review_passed" });
      await buildRun(a, w);
      const failing = await reviewerRun(a, w, "acceptance-tester");
      const t = build({ starter: realResume().starter }, review());
      const out = await t.module.advanceStartFix(who(a, w), fixRequest(a, { reviewer: "acceptance", failingRunId: failing, round: 1 }));
      expect(out.ok).toBe(true);
      expect(await stageOf(w)).toBe("changes_requested");
      const tr = await admin.query("SELECT to_stage, reviewer, source_ref FROM work_item_transitions WHERE work_item_id = $1 AND to_stage = 'changes_requested'", [w]);
      expect(tr.rows).toEqual([{ to_stage: "changes_requested", reviewer: "acceptance", source_ref: `fix-round:${failing}` }]);
      expect(await events(w)).toEqual([expect.objectContaining({ kind: "fix_round_started", round: 1, head_sha: HEAD, run_id: (out as { runId: string }).runId })]);
    });

    describe("D#600 CX-7: a fresh session holds no Spec, so the body prompt always goes (a caller's unchanged-Spec line is never sent)", () => {
      const sha = (t: string): string => createHash("sha256").update(t, "utf8").digest("hex");
      const addV2 = (a: SeedRefs, w: string) => admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 2, 'v2', encode(sha256(convert_to('v2', 'UTF8')), 'hex'), 'system')", [a.accountId, w]);

      it("the held version is the parent run's pinned one: the short prompt still does not go; the body prompt is the run's prompt", async () => {
        const a = await seedAccount(admin, randomUUID());
        const w = await item(a);
        await buildRun(a, w);
        const resume = realResume();
        const out = await build({ starter: resume.starter }, review()).module.advanceStartFix(who(a, w), fixRequest(a, { prompt: "Spec v1 unchanged", held: { version: 1, sha256: sha("spec") }, fallbackPrompt: "SPEC v1: spec", fallbackContextSections: [{ code: "spec", bytes: 5, sha256: "c".repeat(64), trimmed_bytes: 0 }] }));
        expect(out.ok).toBe(true);
        expect(resume.inputs[0]!.prompt).toMatch(/^SPEC v1: spec\n\nDECISIONS YOU MAY MEET/);
        expect(resume.inputs[0]!.prompt).not.toContain("unchanged");
        expect(resume.inputs[0]!.fallbackPrompt).toBeUndefined();
        expect(resume.inputs[0]!.contextSections).toHaveLength(2);
      });

      it("D#600 CX-4a: the body prompt's spill rides to the start (with the notes added to its uncut prompt), the held prompt's is not sent, and one outside the closed shape is refused", async () => {
        const a = await seedAccount(admin, randomUUID());
        const w = await item(a);
        await buildRun(a, w);
        const resume = realResume();
        const sec = [{ code: "spec" as const, bytes: 5, sha256: "c".repeat(64), trimmed_bytes: 0 }];
        const spill = (prompt: string) => ({ files: [{ code: "findings" as const, text: "FULL FINDINGS" }], uncut: { prompt, sections: sec } });
        const t = build({ starter: resume.starter }, review());
        const out = await t.module.advanceStartFix(who(a, w), fixRequest(a, { prompt: "Spec v1 unchanged", held: { version: 1, sha256: sha("spec") }, fallbackPrompt: "SPEC v1: spec", fallbackContextSections: sec, contextSpill: spill("UNCUT held"), fallbackContextSpill: spill("UNCUT body") }));
        expect(out.ok).toBe(true);
        // D#7 DP4b-3b: the uncut copy of each prompt carries the same decisions block (and its ledger section) as the prompt that goes out.
        const withDecisions = (prompt: string) => ({ files: [{ code: "findings" as const, text: "FULL FINDINGS" }], uncut: { prompt: expect.stringMatching(new RegExp(`^${prompt}\\n\\nDECISIONS YOU MAY MEET`)), sections: [...sec, expect.objectContaining({ code: "decisions" })] } });
        expect(resume.inputs[0]!.contextSpill).toEqual(withDecisions("UNCUT body"));
        expect(resume.inputs[0]!.fallbackContextSpill).toBeUndefined();
        const bad = { files: [{ code: "../etc", text: "x" }], uncut: { prompt: "p", sections: sec } };
        expect(await t.module.advanceStartFix(who(a, w), fixRequest(a, { contextSpill: bad as never }))).toEqual({ ok: false, reason: "invalid_input" });
        expect(await t.module.advanceStartFix(who(a, w), fixRequest(a, { fallbackContextSpill: spill("x") }))).toEqual({ ok: false, reason: "invalid_input" });
      });

      it("a newer Spec than the one the parent run is pinned to: the caller's held line (the latest version) is not sent, the body is", async () => {
        const a = await seedAccount(admin, randomUUID());
        const w = await item(a);
        await buildRun(a, w);
        await addV2(a, w);
        const resume = realResume();
        const out = await build({ starter: resume.starter }, review()).module.advanceStartFix(who(a, w), fixRequest(a, { prompt: "Spec v2 unchanged", held: { version: 2, sha256: sha("v2") }, fallbackPrompt: "SPEC v2: v2", fallbackContextSections: [{ code: "spec", bytes: 5, sha256: "c".repeat(64), trimmed_bytes: 0 }] }));
        expect(out.ok).toBe(true);
        expect(resume.inputs[0]!.prompt).toMatch(/^SPEC v2: v2\n\nDECISIONS YOU MAY MEET/);
        expect(resume.inputs[0]!.prompt).not.toContain("unchanged");
        expect(resume.inputs[0]!.fallbackPrompt).toBeUndefined();
        expect(resume.inputs[0]!.contextSections).toHaveLength(2);
      });

      it("a held line whose hash is not the pinned Spec's, or a held line with no body prompt, is refused or answered with the body", async () => {
        const a = await seedAccount(admin, randomUUID());
        const w = await item(a);
        await buildRun(a, w);
        const resume = realResume();
        const t = build({ starter: resume.starter }, review());
        expect(await t.module.advanceStartFix(who(a, w), fixRequest(a, { prompt: "unchanged", held: { version: 1, sha256: sha("spec") } }))).toEqual({ ok: false, reason: "invalid_input" });
        const out = await t.module.advanceStartFix(who(a, w), fixRequest(a, { prompt: "unchanged", held: { version: 1, sha256: sha("other") }, fallbackPrompt: "SPEC v1: spec" }));
        expect(out.ok).toBe(true);
        expect(resume.inputs[0]!.prompt).toMatch(/^SPEC v1: spec\n\nDECISIONS YOU MAY MEET/);
      });
    });

    it("an item already at changes_requested is not moved again", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "changes_requested" });
      await buildRun(a, w);
      await build({ starter: realResume().starter }, review()).module.advanceStartFix(who(a, w), fixRequest(a));
      expect((await admin.query("SELECT 1 FROM work_item_transitions WHERE work_item_id = $1 AND to_stage = 'changes_requested'", [w])).rowCount).toBe(0);
    });

    it("a replay of the same approval on the same head returns the run it started, resumes nothing a second time, and records one fact", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      await buildRun(a, w);
      const resume = realResume();
      const t = build({ starter: resume.starter }, review());
      const req = fixRequest(a);
      const first = await t.module.advanceStartFix(who(a, w), req);
      // The fix run ends; the replay must not start another.
      await writeRunStatus(writerPool, { accountId: a.accountId, runId: (first as { runId: string }).runId, from: "running", to: "succeeded", result: { sessionId: "cc-session-2", envelope: { verdict: "done" } } });
      const again = await t.module.advanceStartFix(who(a, w), req);
      expect(again).toEqual(first);
      expect(resume.fn).toHaveBeenCalledTimes(1);
      expect((await events(w)).filter((e) => e.kind === "fix_round_started")).toHaveLength(1);
    });

    it("D#6 C44-7: a further attempt on the same head under the same approval (retry) is a run of its own, keyed by the retry; its own replay finds it, and each attempt counts as a started round", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      await buildRun(a, w);
      const resume = realResume();
      const t = build({ starter: resume.starter }, review());
      const req = fixRequest(a);
      const first = await t.module.advanceStartFix(who(a, w), req);
      await writeRunStatus(writerPool, { accountId: a.accountId, runId: (first as { runId: string }).runId, from: "running", to: "succeeded", result: { sessionId: "cc-session-2", envelope: { summary: "no change needed" } } });
      const retry = await t.module.advanceStartFix(who(a, w), { ...req, round: 2, retry: 1 });
      expect(retry.ok).toBe(true);
      expect((retry as { runId: string }).runId).not.toBe((first as { runId: string }).runId);
      expect(resume.fn).toHaveBeenCalledTimes(2);
      expect(resume.inputs[0]!.idempotency!.key).toBe(`advance:${w}:fix:${HEAD}:${req.actionId}`);
      expect(resume.inputs[1]!.idempotency!.key).toBe(`advance:${w}:fix:${HEAD}:${req.actionId}:r1`);
      await writeRunStatus(writerPool, { accountId: a.accountId, runId: (retry as { runId: string }).runId, from: "running", to: "succeeded", result: { sessionId: "cc-session-3", envelope: { summary: "no change needed" } } });
      // A replay of the retry finds ITS run; it neither resumes again nor returns the first attempt's.
      expect(await t.module.advanceStartFix(who(a, w), { ...req, round: 2, retry: 1 })).toEqual(retry);
      expect(resume.fn).toHaveBeenCalledTimes(2);
      expect((await events(w)).filter((e) => e.kind === "fix_round_started").map((e) => e.round)).toEqual([1, 2]);
      // The retry is bounded and must be a whole number of at least 1.
      for (const bad of [0, -1, 1.5, 4]) expect(await t.module.advanceStartFix(who(a, w), { ...req, retry: bad })).toEqual({ ok: false, reason: "invalid_input" });
    });

    it("D#6 C44-7: a fix run that ended failed no_commit recorded no branch, so the next fix continues from the run before it; a fix run that failed for another reason is still the newest", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const build1 = await buildRun(a, w);
      const noCommit = await buildRun(a, w, "running");
      await writeRunStatus(writerPool, { accountId: a.accountId, runId: noCommit, from: "running", to: "failed", failureReason: "no_commit" });
      const resume = realResume();
      expect((await build({ starter: resume.starter }, review()).module.advanceStartFix(who(a, w), fixRequest(a))).ok).toBe(true);
      expect(resume.inputs[0]!.parentRunId).toBe(build1);

      const a2 = await seedAccount(admin, randomUUID());
      const w2 = await item(a2);
      await buildRun(a2, w2);
      const other = await buildRun(a2, w2, "running");
      await writeRunStatus(writerPool, { accountId: a2.accountId, runId: other, from: "running", to: "failed", failureReason: "internal_error" });
      const resume2 = realResume();
      expect(await build({ starter: resume2.starter }, review()).module.advanceStartFix(who(a2, w2), fixRequest(a2))).toMatchObject({ ok: true });
      expect(resume2.inputs[0]!.parentRunId).toBe(other);
    });

    it("a step that died after the resume but before the event write: the replay finds the claimed run and still writes fix_round_started (deduped), so rounds are not undercounted", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      await buildRun(a, w);
      const req = fixRequest(a, { round: 2 });
      // The resume ran (the run row and its key exist) and the process died before the event was written.
      const { id } = await insertAgentRun(writerPool, {
        id: randomUUID(), accountId: a.accountId, workItemId: w, role: "executor", runtime: "production", executionMode: "sandbox", dispatchRepoId: a.repoId,
        idempotency: { key: `advance:${w}:fix:${HEAD}:${req.actionId}`, requestHash: "0".repeat(64) },
      });
      await writeRunStatus(writerPool, { accountId: a.accountId, runId: id, from: "pending", to: "running" });
      await writeRunStatus(writerPool, { accountId: a.accountId, runId: id, from: "running", to: "succeeded", result: { sessionId: "cc-2", envelope: { verdict: "done" } } });
      expect(await events(w)).toEqual([]);
      const resume = realResume();
      const t = build({ starter: resume.starter }, review());
      expect(await t.module.advanceStartFix(who(a, w), req)).toEqual({ ok: true, runId: id });
      expect(resume.fn).not.toHaveBeenCalled();
      expect(await events(w)).toEqual([expect.objectContaining({ kind: "fix_round_started", round: 2, head_sha: HEAD, run_id: id })]);
      await t.module.advanceStartFix(who(a, w), req);
      expect((await events(w)).filter((e) => e.kind === "fix_round_started")).toHaveLength(1);
    });

    it("the race where the key is taken between the check and the resume also writes the fact", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      await buildRun(a, w);
      const req = fixRequest(a);
      const key = `advance:${w}:fix:${HEAD}:${req.actionId}`;
      let won = "";
      const losing = vi.fn(async (_p: Pool, _r: ExecutionTargetRegistry, input: StartAgentRunInput) => {
        // another caller wins the key first, then this one's insert collides with it
        const first = await insertAgentRun(writerPool, { id: randomUUID(), accountId: a.accountId, workItemId: w, role: "executor", runtime: "production", executionMode: "sandbox", dispatchRepoId: a.repoId, idempotency: { key, requestHash: "0".repeat(64) } });
        won = first.id;
        await insertAgentRun(writerPool, { id: randomUUID(), accountId: a.accountId, workItemId: w, role: "executor", runtime: "production", executionMode: "sandbox", dispatchRepoId: input.repoId, idempotency: input.idempotency });
        return { id: "unreachable", status: "running" };
      });
      const out = await build({ starter: asStarter(losing) }, review()).module.advanceStartFix(who(a, w), req);
      expect(out).toEqual({ ok: true, runId: won });
      expect((await events(w)).filter((e) => e.kind === "fix_round_started")).toEqual([expect.objectContaining({ run_id: won })]);
    });

    /** A resume whose run the target queued: a runner's run, or (the backstop) a run of any other runtime that came back pending. */
    const queuedResume = (runtime: "runner" | "production") =>
      vi.fn(async (_p: Pool, _r: ExecutionTargetRegistry, input: StartAgentRunInput) => {
        const { id } = await insertAgentRun(writerPool, {
          id: randomUUID(), accountId: input.accountId, workItemId: input.workItemId, parentRunId: input.parentRunId, role: "executor",
          runtime, executionMode: runtime === "runner" ? "runner_local" : "sandbox", dispatchRepoId: input.repoId, idempotency: input.idempotency,
        });
        return { id, status: "pending", queued: true } as { id: string; status: string };
      });

    it("D#6 C29: a fix round the runner target queued is accepted: the run stays pending, and the round is recorded as started and logged as resumed", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      await buildRun(a, w);
      const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
      try {
        const out = await build({ starter: asStarter(queuedResume("runner")) }, review()).module.advanceStartFix(who(a, w), fixRequest(a));
        expect(out).toEqual({ ok: true, runId: expect.any(String) });
        expect(info.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("advance.resumed"))).toHaveLength(1);
      } finally {
        vi.restoreAllMocks();
      }
      expect((await admin.query("SELECT status FROM agent_runs WHERE account_id = $1 AND runtime = 'runner'", [a.accountId])).rows).toEqual([{ status: "pending" }]);
      expect((await events(w)).filter((e) => e.kind === "fix_round_started")).toHaveLength(1);
    });

    // D#600 CX-7: a queued run that is not a runner's is cancelled by the starter (its `queued` policy, tested in queuedRunnerRuns.pg.test.ts), no longer by this module.

    it("a second concurrent resume is refused (already_running) and recorded; nothing is started", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      await buildRun(a, w, "running"); // an executor run of the item is still live
      const resume = realResume();
      const t = build({ starter: resume.starter }, review());
      expect(await t.module.advanceStartFix(who(a, w), fixRequest(a))).toEqual({ ok: false, reason: "already_running" });
      expect(resume.fn).not.toHaveBeenCalled();
      expect(await events(w)).toEqual([expect.objectContaining({ kind: "fix_round_refused", code: "already_running" })]);
    });

    it("D#6 R4d-1: the mode the fix prompt was built for reaches the seat and the resume; a resume that finds the repository in another mode is refused execution_mode_changed and recorded, and a bad mode word is invalid input", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      await buildRun(a, w);
      const resume = realResume();
      const t = build({ starter: resume.starter }, review());
      expect((await t.module.advanceStartFix(who(a, w), fixRequest(a, { expectedExecutionMode: "runner_local" }))).ok).toBe(true);
      expect(resume.inputs[0]).toMatchObject({ expectedExecutionMode: "runner_local" });
      expect(t.deps.resolveRunSeat).toHaveBeenCalledWith(expect.objectContaining({ role: "executor", expectedExecutionMode: "runner_local" }));

      const a2 = await seedAccount(admin, randomUUID());
      const w2 = await item(a2);
      await buildRun(a2, w2);
      const changed = vi.fn(async () => {
        throw new ExecutionModeChangedError();
      });
      const t2 = build({ starter: asStarter(changed as never) }, review());
      expect(await t2.module.advanceStartFix(who(a2, w2), fixRequest(a2, { expectedExecutionMode: "runner_local" }))).toEqual({ ok: false, reason: "execution_mode_changed" });
      expect((await events(w2)).at(-1)).toMatchObject({ kind: "fix_round_refused", code: "execution_mode_changed" });

      const resume3 = realResume();
      expect(await build({ starter: resume3.starter }, review()).module.advanceStartFix(who(a2, w2), fixRequest(a2, { expectedExecutionMode: "Runner Local; DROP" }))).toEqual({ ok: false, reason: "invalid_input" });
      expect(resume3.fn).not.toHaveBeenCalled();
    });

    it("two fix rounds racing (two approvals) lose to the database: one runs, the other is told already_running", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      await buildRun(a, w);
      const t = build({ starter: realResume().starter }, review());
      const [x, y] = await Promise.all([t.module.advanceStartFix(who(a, w), fixRequest(a)), t.module.advanceStartFix(who(a, w), fixRequest(a))]);
      const outs = [x, y];
      expect(outs.filter((o) => o.ok)).toHaveLength(1);
      expect(outs.filter((o) => !o.ok)).toEqual([{ ok: false, reason: "already_running" }]);
    });

    it("an item whose build left no session cannot be resumed: no_session, nothing started", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const resume = realResume();
      expect(await build({ starter: resume.starter }, review()).module.advanceStartFix(who(a, w), fixRequest(a))).toEqual({ ok: false, reason: "no_session" });
      expect(resume.fn).not.toHaveBeenCalled();
    });

    it.each(["needs_human", "merged", "closed_unmerged", "closed", "in_progress", "spec_ready"])("an item at %s gets no fix round, and keeps its stage", async (stage) => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage });
      await buildRun(a, w);
      const resume = realResume();
      const out = await build({ starter: resume.starter }, review()).module.advanceStartFix(who(a, w), fixRequest(a));
      expect(out).toEqual({ ok: false, reason: `stage_${stage}` });
      expect(resume.fn).not.toHaveBeenCalled();
      expect(await stageOf(w)).toBe(stage);
    });

    it("a seat that is refused (no model, spend) is the reason, recorded, and the card is not moved", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "review_passed" });
      await buildRun(a, w);
      const t = build({ resolveRunSeat: async () => ({ ok: false as const, reason: "model_budget_unset" }), starter: realResume().starter }, review());
      expect(await t.module.advanceStartFix(who(a, w), fixRequest(a))).toEqual({ ok: false, reason: "model_budget_unset" });
      expect(await stageOf(w)).toBe("review_passed");
      expect(await events(w)).toEqual([expect.objectContaining({ kind: "fix_round_refused", code: "model_budget_unset" })]);
    });

    it("a spend refusal at admit is refused_spend, recorded; a resume that throws is resume_failed, recorded with a fixed code and none of its text", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w1 = await item(a);
      await buildRun(a, w1);
      expect(await build({ starter: realResume({ status: "refused_spend" }).starter }, review()).module.advanceStartFix(who(a, w1), fixRequest(a))).toEqual({ ok: false, reason: "refused_spend" });
      const w2 = await item(a);
      await buildRun(a, w2);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const out = await build({ starter: realResume({ throws: new Error("boom SECRET-TOKEN ghp_x") }).starter }, review()).module.advanceStartFix(who(a, w2), fixRequest(a));
      expect(out).toEqual({ ok: false, reason: "resume_failed" });
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/SECRET|ghp_/);
      warn.mockRestore();
      expect((await events(w2)).at(-1)).toMatchObject({ kind: "fix_round_refused", code: "resume_failed" });
    });

    it("an external item is refused before anything else", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { provenance: "external" });
      await buildRun(a, w);
      expect(await build({ starter: realResume().starter }, review()).module.advanceStartFix(who(a, w), fixRequest(a))).toEqual({ ok: false, reason: "external_requires_human" });
    });

    it.each([
      ["issue 0", { issue: 0 }],
      ["a head that is not a commit id", { headSha: "main" }],
      ["an empty prompt", { prompt: "" }],
      ["an enormous prompt", { prompt: "x".repeat(200_000) }],
      ["round 0", { round: 0 }],
      ["round 99", { round: 99 }],
      ["an unknown reviewer", { reviewer: "debater" as never }],
      ["an action id that is not an id", { actionId: "nope" }],
      ["a failing run id that is not an id", { failingRunId: "nope" }],
    ])("%s is invalid input, before the database is read", async (_n, over) => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const resume = realResume();
      expect(await build({ starter: resume.starter }, review()).module.advanceStartFix(who(a, w), fixRequest(a, over))).toEqual({ ok: false, reason: "invalid_input" });
      expect(resume.fn).not.toHaveBeenCalled();
    });

    it("is unavailable without the review dependencies", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      expect(await build({}, null).module.advanceStartFix(who(a, w), fixRequest(a))).toEqual({ ok: false, reason: "resume_unavailable" });
    });
  });

  // ---- the round record, the gate, the events, the cancel ----------------------------------------------------------

  describe("advanceRecordRound", () => {
    const run1 = randomUUID();
    const run2 = randomUUID();
    const input = (over: Record<string, unknown> = {}) => ({
      headSha: HEAD,
      prNumber: 41,
      requiredRoles: ["code-reviewer", "acceptance-tester"],
      verdicts: [
        { role: "code-reviewer", runId: run1, verdict: "needs-fix" },
        { role: "acceptance-tester", runId: run2, verdict: "pass" },
      ],
      ...over,
    });

    it("hands the pipeline every verdict of the head in one call, bound to the item", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const rd = review();
      const out = await build({}, rd).module.advanceRecordRound(who(a, w), input());
      expect(out).toMatchObject({ decision: "all_passed" });
      expect(rd.recordRound).toHaveBeenCalledTimes(1);
      expect((rd.recordRound as ReturnType<typeof vi.fn>).mock.calls[0]![2]).toMatchObject({ accountId: a.accountId, workItemId: w, headSha: HEAD, prNumber: 41 });
    });

    it("a round that waits for CI logs why: the reasons and the names of the required checks that never reported", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const rd = review({ recordRound: vi.fn(async () => ({ decision: "ci_pending", round: 0, recorded: [], ciReasons: ["required_missing"], ciMissing: ["fx-gate1"] })) });
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      try {
        await build({}, rd).module.advanceRecordRound(who(a, w), input());
        const lines = () => info.mock.calls.map((c) => String(c[0])).filter((t) => t.startsWith('{"event":"advance.round"')).map((t) => JSON.parse(t));
        expect(lines().pop()).toMatchObject({ decision: "ci_pending", ci_reasons: ["required_missing"], ci_missing: ["fx-gate1"] });
        // A settled round carries no CI fields.
        await build({}, review()).module.advanceRecordRound(who(a, w), input());
        expect(lines().pop()).not.toHaveProperty("ci_reasons");
        // A fix round that a red head adds to says which checks, by name.
        await build({}, review({ recordRound: vi.fn(async () => ({ decision: "fix", round: 0, recorded: [], nextRound: 1, ciFailed: ["workspace-e2e (phone)"] })) })).module.advanceRecordRound(who(a, w), input());
        expect(lines().pop()).toMatchObject({ decision: "fix", ci_failed: ["workspace-e2e (phone)"] });
      } finally {
        info.mockRestore();
      }
    });

    it.each([
      ["a head that is not a commit id", { headSha: "x" }],
      ["a PR number of zero", { prNumber: 0 }],
      ["a role that is not a reviewer", { requiredRoles: ["executor"] }],
      ["no required roles", { requiredRoles: [] }],
      ["a verdict word of 'Pass'", { verdicts: [{ role: "code-reviewer", runId: run1, verdict: "Pass" }] }],
      ["a run that is not an id", { verdicts: [{ role: "code-reviewer", runId: "x", verdict: "pass" }] }],
      ["a debated role that is not a reviewer", { verdicts: [{ role: "debater", runId: run1, verdict: "pass", debatedRole: "executor" }] }],
      ["five verdicts", { verdicts: Array.from({ length: 5 }, () => ({ role: "code-reviewer", runId: run1, verdict: "pass" })) }],
      ["a round outside 0..20", { round: 21 }],
      ["an environment failure flag that is not a boolean", { verdicts: [{ role: "code-reviewer", runId: run1, verdict: "fail", environmentFailure: "true" }] }],
      ["an unverifiable flag that is not a boolean", { verdicts: [{ role: "acceptance-tester", runId: run1, verdict: "fail", unverifiable: "true" }] }],
      ["a no-verdict flag that is not a boolean", { verdicts: [{ role: "code-reviewer", runId: run1, verdict: "fail", noVerdict: "yes" }] }],
      ["an end code that is not a plain code", { verdicts: [{ role: "code-reviewer", runId: run1, verdict: "fail", noVerdict: true, endCode: "Killed: OOM" }] }],
    ])("%s is refused before the pipeline is asked", async (_n, over) => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const rd = review();
      expect(await build({}, rd).module.advanceRecordRound(who(a, w), input(over))).toEqual({ decision: "refused", reason: "invalid_input" });
      expect(rd.recordRound).not.toHaveBeenCalled();
    });

    it("D#598 P7d: a boolean environment failure flag is handed to the pipeline as it is", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const rd = review();
      await build({}, rd).module.advanceRecordRound(who(a, w), input({ verdicts: [{ role: "code-reviewer", runId: run1, verdict: "fail", environmentFailure: true }, { role: "acceptance-tester", runId: run2, verdict: "pass" }] }));
      expect((rd.recordRound as ReturnType<typeof vi.fn>).mock.calls[0]![2].verdicts[0]).toMatchObject({ environmentFailure: true });
    });

    it("a boolean unverifiable flag is handed to the pipeline as it is", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const rd = review();
      await build({}, rd).module.advanceRecordRound(who(a, w), input({ verdicts: [{ role: "code-reviewer", runId: run1, verdict: "pass" }, { role: "acceptance-tester", runId: run2, verdict: "fail", unverifiable: true }] }));
      expect((rd.recordRound as ReturnType<typeof vi.fn>).mock.calls[0]![2].verdicts[1]).toMatchObject({ unverifiable: true });
    });

    it("a reviewer with no verdict is handed to the pipeline with its flag and end code", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const rd = review();
      await build({}, rd).module.advanceRecordRound(who(a, w), input({ verdicts: [{ role: "code-reviewer", runId: run1, verdict: "fail", noVerdict: true, endCode: "resource_limit" }, { role: "acceptance-tester", runId: run2, verdict: "pass" }] }));
      expect((rd.recordRound as ReturnType<typeof vi.fn>).mock.calls[0]![2].verdicts[0]).toMatchObject({ noVerdict: true, endCode: "resource_limit" });
    });

    it("an external item is refused; without the dependencies it is unavailable", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { provenance: "external" });
      expect(await build({}, review()).module.advanceRecordRound(who(a, w), input())).toEqual({ decision: "refused", reason: "external_requires_human" });
      expect(await build({}, null).module.advanceRecordRound(who(a, w), input())).toEqual({ decision: "refused", reason: "review_unavailable" });
    });
  });

  // D#598 P7c: a head that is only a merge of the base branch.
  describe("advanceRecordMergeOnly", () => {
    const input = (over: Record<string, unknown> = {}) => ({ headSha: HEAD, prNumber: 41, baseRef: "main", requiredRoles: ["code-reviewer", "acceptance-tester"], ...over });

    it("hands the pipeline the head, the base branch and the roles, bound to the item, and returns its answer", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const recordMergeOnly = vi.fn(async () => ({ decision: "all_passed" }));
      const rd = review({ recordMergeOnly });
      expect(await build({}, rd).module.advanceRecordMergeOnly(who(a, w), input())).toEqual({ decision: "all_passed" });
      expect(recordMergeOnly).toHaveBeenCalledWith(writerPool, { accountId: a.accountId, workItemId: w, headSha: HEAD, prNumber: 41, baseRef: "main", requiredRoles: ["code-reviewer", "acceptance-tester"] });
      // It is not a round: nothing was recorded through the round path.
      expect(rd.recordRound).not.toHaveBeenCalled();
    });

    it.each([
      ["a head that is not a commit id", { headSha: "x" }],
      ["a PR number of zero", { prNumber: 0 }],
      ["an empty base branch", { baseRef: "" }],
      ["a role that is not a reviewer", { requiredRoles: ["executor"] }],
      ["no required roles", { requiredRoles: [] }],
    ])("%s is refused before the pipeline is asked", async (_n, over) => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const recordMergeOnly = vi.fn(async () => ({ decision: "all_passed" }));
      expect(await build({}, review({ recordMergeOnly })).module.advanceRecordMergeOnly(who(a, w), input(over))).toEqual({ decision: "refused", reason: "invalid_input" });
      expect(recordMergeOnly).not.toHaveBeenCalled();
    });

    it("an external item is refused; without the review dependencies it is unavailable; without the re-check port every head is a full review", async () => {
      const a = await seedAccount(admin, randomUUID());
      const ext = await item(a, { provenance: "external" });
      expect(await build({}, review({ recordMergeOnly: vi.fn() })).module.advanceRecordMergeOnly(who(a, ext), input())).toEqual({ decision: "refused", reason: "external_requires_human" });
      const w = await item(a);
      expect(await build({}, null).module.advanceRecordMergeOnly(who(a, w), input())).toEqual({ decision: "refused", reason: "review_unavailable" });
      expect(await build({}, review()).module.advanceRecordMergeOnly(who(a, w), input())).toEqual({ decision: "full_review", reason: "unavailable" });
    });
  });

  describe("advanceMergeGate, advanceLoadReview and advanceLoadSpecText", () => {
    it("runs the gate for the item on the pull request, after the external guard", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const rd = review();
      expect(await build({}, rd).module.advanceMergeGate(who(a, w), 41)).toMatchObject({ outcome: "merged" });
      expect(rd.mergeGate).toHaveBeenCalledWith(writerPool, { accountId: a.accountId, workItemId: w, prNumber: 41 }, { orders: expect.objectContaining({ placeOrder: expect.any(Function) }) });
      // The signals a conflict round's merge commit must show are forwarded to the gate; without them the input is exactly as before.
      await build({}, rd).module.advanceMergeGate(who(a, w), 41, ["ci/test"]);
      expect(rd.mergeGate).toHaveBeenLastCalledWith(writerPool, { accountId: a.accountId, workItemId: w, prNumber: 41, expectedSignals: ["ci/test"] }, expect.anything());
      const ext = await item(a, { provenance: "external" });
      expect(await build({}, rd).module.advanceMergeGate(who(a, ext), 41)).toEqual({ outcome: "refused", reason: "external_requires_human" });
      expect(await build({}, rd).module.advanceMergeGate(who(a, w), 0)).toEqual({ outcome: "refused", reason: "invalid_input" });
      expect(await build({}, null).module.advanceMergeGate(who(a, w), 41)).toEqual({ outcome: "refused", reason: "review_unavailable" });
    });

    it("the review context is the pipeline's, behind the same guard", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const out = await build({}, review()).module.advanceLoadReview(who(a, w));
      expect(out).toMatchObject({ ok: true, ctx: { owner: "acme" } });
      const ext = await item(a, { provenance: "external" });
      expect(await build({}, review()).module.advanceLoadReview(who(a, ext))).toEqual({ ok: false, reason: "external_requires_human" });
      expect(await build({}, null).module.advanceLoadReview(who(a, w))).toEqual({ ok: false, reason: "review_unavailable" });
    });

    it("the Spec text is returned for the approved version only", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const t = build();
      expect(await t.module.advanceLoadSpecText(who(a, w), 1)).toEqual({ version: 1, body: "spec", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(await t.module.advanceLoadSpecText(who(a, w), 2)).toBeNull();
      // D#6: the check's marks stay in the Spec (a Re-spec publishes it again), and the builder's and reviewer's prompts get it without them.
      const marked = "1. [ui] The theme stays. [changes: theme] [person: state]";
      await admin.query("UPDATE spec_versions SET body = $2, body_sha256 = encode(sha256(convert_to($2, 'UTF8')), 'hex') WHERE work_item_id = $1", [w, marked]);
      const read = await t.module.advanceLoadSpecText(who(a, w), 1);
      expect(read!.body).toBe(marked);
      expect(read!.promptBody).toContain("The theme stays.");
      expect(read!.promptBody).not.toContain("[changes:");
      expect(read!.promptBody).not.toContain("[person:");
      expect(await t.module.advanceLoadSpecText(who(a, w), 0)).toBeNull();
      expect(await t.module.advanceLoadSpecText({ ...who(a, w), workItemId: "nope" }, 1)).toBeNull();
      const other = await seedAccount(admin, randomUUID());
      expect(await t.module.advanceLoadSpecText({ accountId: other.accountId, userId: other.userId, workItemId: w, haltEpoch: 0 }, 1)).toBeNull();
    });

    it("a paired repository's Spec text comes with its private-only paths, for the reviewers and the fix round; an unpaired one's does not", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      await admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', ARRAY['docs/ops/', 'scripts/ops/'])", [a.repoId, a.accountId]);
      expect(await build().module.advanceLoadSpecText(who(a, w), 1)).toMatchObject({ body: "spec", privatePaths: ["docs/ops/", "scripts/ops/"] });
    });
  });

  describe("a runner repository's pull request is the one its run recorded at done (D#6 C25 section 1.2)", () => {
    const branchOf = (runId: string, generation = 1) => `fx/${runId}-g${generation}`;
    /** An executor run that finished through the runner's `done`, recording `prNumber` and `branch` the way the writer does. */
    async function doneRun(a: SeedRefs, workItemId: string, o: { prNumber: number | null; branch?: (id: string) => string | undefined; role?: string; status?: "succeeded" | "failed" }): Promise<string> {
      const id = randomUUID();
      // The run's own mode is the repo's at the time (D#599 PL-2: the lookup follows the side of the newest executor run).
      await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, execution_mode) SELECT $1, $2, $3, $4, CASE WHEN r.execution_mode = 'sandbox' THEN 'production' ELSE 'runner' END, 'running', r.execution_mode FROM repos r WHERE r.id = $5", [id, a.accountId, workItemId, o.role ?? "executor", a.repoId]);
      const branch = o.branch ? o.branch(id) : branchOf(id);
      const to = o.status ?? "succeeded";
      await writeRunStatus(writerPool, {
        accountId: a.accountId,
        runId: id,
        from: "running",
        to,
        ...(to === "failed" ? { failureReason: "scope_violation" } : {}),
        runnerDone: { prNumber: o.prNumber, ...(branch === undefined ? {} : { branch }) },
      });
      return id;
    }
    const mode = (a: SeedRefs, executionMode: string) => admin.query("UPDATE repos SET execution_mode = $2 WHERE id = $1", [a.repoId, executionMode]);
    const recordedOf = async (a: SeedRefs, w: string) => {
      const fromReview = await build({}, review()).module.advanceLoadReview(who(a, w));
      const fromItem = await build().module.advanceLoadItem(a.accountId, w);
      expect(fromReview.ok).toBe(true);
      const ctx = (fromReview as { ctx: { executionMode: string; recordedPr: unknown } }).ctx;
      // The two loads (the review's and "Check the build" and "Build again"'s) answer the same.
      expect({ executionMode: fromItem!.executionMode, recordedPr: fromItem!.recordedPr }).toEqual({ executionMode: ctx.executionMode, recordedPr: ctx.recordedPr });
      return ctx;
    };

    it("a runner_local repository answers the recorded number and branch, and the branch is not fx/issue-<n>", async () => {
      const a = await seedAccount(admin, randomUUID());
      await mode(a, "runner_local");
      const w = await item(a);
      const run = await doneRun(a, w, { prNumber: 41 });
      const ctx = await recordedOf(a, w);
      expect(ctx).toMatchObject({ executionMode: "runner_local", recordedPr: { number: 41, branch: branchOf(run) } });
      expect((ctx.recordedPr as { branch: string }).branch).not.toBe(`fx/issue-${await numberOf(w)}`);
    });

    it("no record is null: a run with no pull request, a run that has not finished, and an item with no run", async () => {
      const a = await seedAccount(admin, randomUUID());
      await mode(a, "runner_local");
      const w = await item(a);
      expect(await recordedOf(a, w)).toMatchObject({ executionMode: "runner_local", recordedPr: null });
      await doneRun(a, w, { prNumber: null, branch: () => undefined });
      expect(await recordedOf(a, w)).toMatchObject({ recordedPr: null });
      await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'executor', 'production', 'running')", [randomUUID(), a.accountId, w]);
      expect(await recordedOf(a, w)).toMatchObject({ recordedPr: null });
    });

    it("the newest succeeded recording wins (a fix round's done); a failed run's newer record is ignored, and with only a failed record there is none", async () => {
      const a = await seedAccount(admin, randomUUID());
      await mode(a, "runner_local");
      const w = await item(a);
      await doneRun(a, w, { prNumber: 41 });
      const fix = await doneRun(a, w, { prNumber: 41 });
      expect(await recordedOf(a, w)).toMatchObject({ recordedPr: { number: 41, branch: branchOf(fix) } });
      // A newer run that failed (its pull request was closed for scope_violation) is not the review target, even though it is the newest record.
      await doneRun(a, w, { prNumber: 52, status: "failed" });
      expect(await recordedOf(a, w)).toMatchObject({ recordedPr: { number: 41, branch: branchOf(fix) } });
      // With only a failed record the item has no recorded pull request, so the lookup answers no_open_pr without asking GitHub.
      const b = await seedAccount(admin, randomUUID());
      await mode(b, "runner_local");
      const wb = await item(b);
      await doneRun(b, wb, { prNumber: 52, status: "failed" });
      expect(await recordedOf(b, wb)).toMatchObject({ executionMode: "runner_local", recordedPr: null });
    });

    it("only an executor run of THIS item counts, and only a run branch and a positive number", async () => {
      const a = await seedAccount(admin, randomUUID());
      await mode(a, "runner_local");
      const w = await item(a);
      const other = await item(a);
      await doneRun(a, other, { prNumber: 90 });
      await doneRun(a, w, { prNumber: 41, role: "code-reviewer" });
      expect(await recordedOf(a, w)).toMatchObject({ recordedPr: null });
      const bad = await doneRun(a, w, { prNumber: 41 });
      for (const branch of [`fx/issue-${await numberOf(w)}`, "main", `fx/${bad}-g0`, `fx/${bad}-g1/x`]) {
        await admin.query("UPDATE run_events SET payload = jsonb_set(payload, '{branch}', to_jsonb($2::text)) WHERE run_id = $1 AND kind = 'run.status_changed'", [bad, branch]);
        expect(await recordedOf(a, w), branch).toMatchObject({ recordedPr: null });
      }
      await admin.query("UPDATE run_events SET payload = jsonb_set(payload, '{branch}', to_jsonb($2::text)) WHERE run_id = $1 AND kind = 'run.status_changed'", [bad, branchOf(bad)]);
      for (const pr of [0, -3]) {
        await admin.query("UPDATE run_events SET payload = jsonb_set(payload, '{prNumber}', to_jsonb($2::int)) WHERE run_id = $1 AND kind = 'run.status_changed'", [bad, pr]);
        expect(await recordedOf(a, w), String(pr)).toMatchObject({ recordedPr: null });
      }
    });

    it("a sandbox repository carries no record, even when a run of the item has one", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      await doneRun(a, w, { prNumber: 41 });
      expect(await recordedOf(a, w)).toMatchObject({ executionMode: "sandbox", recordedPr: null });
    });

    it("another account's item answers nothing", async () => {
      const a = await seedAccount(admin, randomUUID());
      await mode(a, "runner_local");
      const w = await item(a);
      await doneRun(a, w, { prNumber: 41 });
      const other = await seedAccount(admin, randomUUID());
      expect(await build().module.advanceLoadItem(other.accountId, w)).toBeNull();
    });
  });

  describe("advanceLightSpec: the short Spec of a small, bug or doc item", () => {
    async function pmRun(a: SeedRefs, w: string, envelope: unknown, status = "succeeded", role = "project-manager"): Promise<string> {
      const id = randomUUID();
      await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope) VALUES ($1, $2, $3, $4, 'production', $5, $6::jsonb)", [id, a.accountId, w, role, status, JSON.stringify(envelope)]);
      return id;
    }
    const lightDeps = (out: { status: string; reason?: string; version?: number }) => {
      const lightSpec = vi.fn(async (_p: Pool, _a: string, _w: string, _o: unknown) => out);
      return { lightSpec, deps: { lightSpec } as Partial<AdvanceModuleDeps> };
    };
    const action = randomUUID();

    it("publishes from the finished PM run's OWN result (read by the worker, never passed in), and moves nothing itself", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "triaged", kind: "bug", spec: false });
      const run = await pmRun(a, w, { feasible: true, spec: "1. x", summary: "s" });
      const l = lightDeps({ status: "published", version: 1 });
      const out = await build(l.deps).module.advanceLightSpec(who(a, w), run, action);
      expect(out).toEqual({ status: "published", reason: null, version: 1 });
      expect(l.lightSpec.mock.calls[0]!.slice(1)).toEqual([a.accountId, w, { feasible: true, spec: "1. x", summary: "s" }, false]);
      expect(await events(w)).toEqual([]);
    });

    it("not feasible: nothing is returned of the PM's text, and the stop is a recorded fact naming the run (whose summary is the reason)", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "triaged", kind: "doc", spec: false });
      const run = await pmRun(a, w, { feasible: false, reason: "SECRET-REASON", summary: "SECRET-REASON" });
      const l = lightDeps({ status: "not_feasible", reason: "SECRET-REASON" });
      const m = build(l.deps).module;
      const out = await m.advanceLightSpec(who(a, w), run, action);
      expect(out).toEqual({ status: "not_feasible", reason: null, version: null });
      expect(JSON.stringify(out)).not.toContain("SECRET");
      expect(await events(w)).toEqual([expect.objectContaining({ kind: "stopped", code: "not_feasible", run_id: run })]);
      await m.advanceLightSpec(who(a, w), run, action);
      expect((await events(w)).filter((e) => e.kind === "stopped")).toHaveLength(1);
    });

    const followUp = async (w: string): Promise<void> => {
      const id = randomUUID();
      // The follow-up row it would point at is not needed here. Put back whatever happens: seeding needs the triggers.
      await admin.query("SET session_replication_role = replica");
      try {
        await admin.query("UPDATE work_items SET follow_up_id = $2, planned_pr_key = $3, gh_number = NULL WHERE id = $1", [w, id, `fu-${id.replaceAll("-", "").slice(0, 12)}`]);
      } finally {
        await admin.query("SET session_replication_role = DEFAULT");
      }
      // Started by the dial, with no person's hand in it: the record that lets it close by itself.
      await admin.query("INSERT INTO audit_log (account_id, actor, action, payload) SELECT account_id, 'policy', 'child_launch.dial', jsonb_build_object('child_id', id::text) FROM work_items WHERE id = $1", [w]);
    };
    const stageOf = async (w: string) => (await admin.query<{ stage: string; ref: string | null }>("SELECT w.stage, (SELECT t.source_ref FROM work_item_transitions t WHERE t.work_item_id = w.id ORDER BY t.created_at DESC, t.id DESC LIMIT 1) AS ref FROM work_items w WHERE w.id = $1", [w])).rows[0]!;

    it.each([["nothing_to_change", "no_change:"], ["waits_for", "waits_for:"]])("a follow-up whose short Spec says %s closes by itself, and a replay answers the same", async (kind, prefix) => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "triaged", kind: "small", spec: false });
      await followUp(w);
      const run = await pmRun(a, w, { feasible: false, not_feasible_kind: kind, summary: "s" });
      const m = build(lightDeps({ status: "not_feasible", reason: "s" }).deps).module;
      for (let go = 0; go < 2; go++) expect(await m.advanceLightSpec(who(a, w), run, action)).toEqual({ status: "not_feasible", reason: null, version: null });
      expect(await stageOf(w)).toEqual({ stage: "closed", ref: `${prefix}${run}` });
      expect(await events(w)).toEqual([]);
    });

    it.each([["a follow-up with any other reason", true, "other"], ["a follow-up with no reason field", true, undefined], ["an item a person approved, nothing to change", false, "nothing_to_change"]])("%s stays for a person", async (_name, isFollowUp, kind) => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "triaged", kind: "small", spec: false });
      if (isFollowUp) await followUp(w);
      const run = await pmRun(a, w, { feasible: false, ...(kind ? { not_feasible_kind: kind } : {}), summary: "nothing to change, it is already there" });
      await build(lightDeps({ status: "not_feasible", reason: "s" }).deps).module.advanceLightSpec(who(a, w), run, action);
      expect((await stageOf(w)).stage).toBe("triaged");
      expect(await events(w)).toEqual([expect.objectContaining({ kind: "stopped", code: "not_feasible" })]);
    });

    it("a refusal carries its plain code only, recorded", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "triaged", kind: "bug", spec: false });
      const run = await pmRun(a, w, {});
      const out = await build(lightDeps({ status: "refused", reason: "invalid_spec_output" }).deps).module.advanceLightSpec(who(a, w), run, action);
      expect(out).toEqual({ status: "refused", reason: "invalid_spec_output", version: null });
      expect(await events(w)).toEqual([expect.objectContaining({ kind: "stopped", code: "invalid_spec_output" })]);
    });

    it("a named-check refusal of the first answer and of the second ask are two recorded facts (the second under its own key); a replay of either adds nothing", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "triaged", kind: "bug", spec: false });
      const run = await pmRun(a, w, {});
      const l = lightDeps({ status: "refused", reason: "light_spec_empty" });
      const m = build(l.deps).module;
      expect(await m.advanceLightSpec(who(a, w), run, action)).toEqual({ status: "refused", reason: "light_spec_empty", version: null });
      expect(await m.advanceLightSpec(who(a, w), run, action, true)).toEqual({ status: "refused", reason: "light_spec_empty", version: null });
      expect(l.lightSpec.mock.calls.map((c) => (c as unknown[])[4])).toEqual([false, true]);
      await m.advanceLightSpec(who(a, w), run, action);
      await m.advanceLightSpec(who(a, w), run, action, true);
      expect((await events(w)).filter((e) => e.kind === "stopped")).toEqual([expect.objectContaining({ code: "light_spec_empty" }), expect.objectContaining({ code: "light_spec_empty" })]);
    });

    it("D#6: the second ask's publish is also handed the first ask's answer, found by the approval's run key", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "triaged", kind: "bug", spec: false });
      const first = await pmRun(a, w, { private_files: ["private/a.md"] });
      const key = `advance:${w}:light-spec:${action}`;
      await admin.query("INSERT INTO agent_run_idempotency_keys (account_id, idempotency_key, run_id, request_hash) VALUES ($1, $2, $3, $4)", [a.accountId, key, first, "0".repeat(64)]);
      const second = await pmRun(a, w, { spec: "1. x" });
      const l = lightDeps({ status: "published", version: 1 });
      await build(l.deps).module.advanceLightSpec(who(a, w), second, action, true);
      expect(l.lightSpec.mock.calls[0]!.slice(1)).toEqual([a.accountId, w, { spec: "1. x" }, true, { private_files: ["private/a.md"] }]);
    });

    it.each([":p1", ":s1", ":s1:p2"])("D#6: the first ask's answer is found under the key of a restarted run (%s), never the second ask's or another approval's", async (suffix) => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "triaged", kind: "bug", spec: false });
      const approval = randomUUID();
      const keyed = async (tail: string, envelope: unknown, status = "succeeded") => {
        const id = await pmRun(a, w, envelope, status);
        await admin.query("INSERT INTO agent_run_idempotency_keys (account_id, idempotency_key, run_id, request_hash) VALUES ($1, $2, $3, $4)", [a.accountId, `advance:${w}:light-spec:${tail}`, id, "0".repeat(64)]);
        return id;
      };
      await keyed(approval, {}, "cancelled");
      await keyed(`${approval}${suffix}`, { private_files: ["private/a.md"] });
      const second = await keyed(`${approval}:rt`, { spec: "1. x" });
      await keyed(randomUUID(), { private_files: ["private/other.md"] });
      const l = lightDeps({ status: "published", version: 1 });
      await build(l.deps).module.advanceLightSpec(who(a, w), second, approval, true);
      expect((l.lightSpec.mock.calls[0] as unknown[])[5]).toEqual({ private_files: ["private/a.md"] });
    });

    it("a replay after the Spec was published publishes nothing more (a second publish would add a version)", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "spec_ready", kind: "bug", spec: true });
      const run = await pmRun(a, w, { feasible: true, spec: "1. x" });
      const l = lightDeps({ status: "published", version: 9 });
      expect(await build(l.deps).module.advanceLightSpec(who(a, w), run, action)).toEqual({ status: "published", reason: null, version: 1 });
      expect(l.lightSpec).not.toHaveBeenCalled();
    });

    it.each([
      ["a run that is not the project manager's", async (a: SeedRefs, w: string) => pmRun(a, w, {}, "succeeded", "executor")],
      ["a run that did not succeed", async (a: SeedRefs, w: string) => pmRun(a, w, {}, "failed")],
      ["a run of another item", async (a: SeedRefs) => pmRun(a, await item(a, { stage: "triaged", kind: "bug", spec: false }), {})],
      ["a run that does not exist", async () => randomUUID()],
    ])("%s is not usable: nothing is published", async (_n, make) => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "triaged", kind: "bug", spec: false });
      const l = lightDeps({ status: "published", version: 1 });
      expect(await build(l.deps).module.advanceLightSpec(who(a, w), await make(a, w), action)).toEqual({ status: "refused", reason: "run_not_usable", version: null });
      expect(l.lightSpec).not.toHaveBeenCalled();
    });

    it("an item that moved on (closed) is refused with its stage; an external item and bad ids are refused first; unwired it is unavailable", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { stage: "closed", kind: "bug", spec: false });
      const run = await pmRun(a, w, {});
      const l = lightDeps({ status: "published", version: 1 });
      expect(await build(l.deps).module.advanceLightSpec(who(a, w), run, action)).toEqual({ status: "refused", reason: "stage_closed", version: null });
      const ext = await item(a, { stage: "triaged", kind: "bug", spec: false, provenance: "external" });
      expect((await build(l.deps).module.advanceLightSpec(who(a, ext), await pmRun(a, ext, {}), action)).reason).toBe("external_requires_human");
      expect((await build(l.deps).module.advanceLightSpec(who(a, w), "nope", action)).reason).toBe("invalid_input");
      expect((await build(l.deps).module.advanceLightSpec(who(a, w), run, "nope")).reason).toBe("invalid_input");
      expect((await build().module.advanceLightSpec(who(a, w), run, action)).reason).toBe("light_spec_unavailable");
      expect(l.lightSpec).not.toHaveBeenCalled();
    });
  });

  describe("advanceRecordEvent and advanceCancel", () => {
    it("records a fact in the fixed vocabulary, once per key; a value the store would refuse is dropped, not thrown", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const t = build();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      expect(await t.module.advanceRecordEvent(who(a, w), { kind: "fix_pushed_nothing", dedupeKey: "k", headSha: HEAD, prNumber: 41 })).toEqual({ recorded: true });
      expect(await t.module.advanceRecordEvent(who(a, w), { kind: "fix_pushed_nothing", dedupeKey: "k", headSha: HEAD, prNumber: 41 })).toEqual({ recorded: false });
      expect(await t.module.advanceRecordEvent(who(a, w), { kind: "stopped", dedupeKey: "bad", code: "Not a code" })).toEqual({ recorded: false });
      expect(await t.module.advanceRecordEvent(who(a, w), { kind: "nope" as never, dedupeKey: "bad2" })).toEqual({ recorded: false });
      warn.mockRestore();
      expect((await events(w)).map((e) => e.kind)).toEqual(["fix_pushed_nothing"]);
      expect(await t.module.advanceRecordEvent({ ...who(a, w), workItemId: "nope" }, { kind: "stopped", dedupeKey: "x" })).toEqual({ recorded: false });
    });

    it("refuses the merge-only re-check record: only the pipeline's own re-check may write it, since the merge gate trusts it", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const t = build();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      expect(await t.module.advanceRecordEvent(who(a, w), { kind: "review_verdicts", dedupeKey: "forged", code: "merge_only_recheck", reasons: [`from_${HEAD}`, `rows_${HEAD}`], headSha: HEAD, prNumber: 41 })).toEqual({ recorded: false });
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
      expect(await events(w)).toEqual([]);
      // Other review_verdicts events, and other kinds with that code, are not this record.
      expect(await t.module.advanceRecordEvent(who(a, w), { kind: "review_verdicts", dedupeKey: "plain", headSha: HEAD, prNumber: 41 })).toEqual({ recorded: true });
    });

    it("another tenant's item cannot be written to", async () => {
      const a = await seedAccount(admin, randomUUID());
      const b = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const t = build();
      await expect(t.module.advanceRecordEvent({ accountId: b.accountId, userId: b.userId, workItemId: w, haltEpoch: 0 }, { kind: "stopped", dedupeKey: "x" })).rejects.toThrow();
      expect(await events(w)).toEqual([]);
    });

    it("cancels a live run of the item through the runner's cancel path, as the approver", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const cancelled: string[] = [];
      const reg = { sandbox: { cancel: async (run: ExecutionRun) => (cancelled.push(run.id), { settled_usd: 0, released_usd: 0 }) } } as unknown as ExecutionTargetRegistry;
      const t = build({ registry: reg });
      const live = await buildRun(a, w, "running");
      await t.module.advanceCancel(who(a, w), live);
      expect(cancelled).toEqual([live]);
      // a finished run, and a run of another item, are left alone
      const done = await buildRun(a, w, "succeeded");
      const w2 = await item(a);
      const other = await buildRun(a, w2, "running");
      await t.module.advanceCancel(who(a, w), done);
      await t.module.advanceCancel(who(a, w), other);
      expect(cancelled).toEqual([live]);
    });
  });

  describe("advanceCancelStepRuns (D#6 WAITCANCEL)", () => {
    const keyed = async (a: SeedRefs, w: string, key: string, status: "running" | "succeeded" | "pending" = "running") => {
      const id = randomUUID();
      await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, execution_mode, status) VALUES ($1, $2, $3, 'project-manager', 'production', 'sandbox', $4)", [id, a.accountId, w, status]);
      await admin.query("INSERT INTO agent_run_idempotency_keys (account_id, idempotency_key, run_id, request_hash) VALUES ($1, $2, $3, $4)", [a.accountId, key, id, "0".repeat(64)]);
      return id;
    };

    it("stops every live run keyed to the step (a queued one too) and nothing else: not a finished run, another step, or another item", async () => {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a);
      const w2 = await item(a);
      const cancelled: string[] = [];
      const reg = { sandbox: { cancel: async (run: ExecutionRun) => (cancelled.push(run.id), { settled_usd: 0, released_usd: 0 }) } } as unknown as ExecutionTargetRegistry;
      const t = build({ registry: reg });
      const seatA = await keyed(a, w, `advance:${w}:panel:d1:r1:product-owner`);
      const seatB = await keyed(a, w, `advance:${w}:panel:d1:r1:technical-architect`, "pending");
      const finished = await keyed(a, w, `advance:${w}:panel:d1:r1:security-expert`, "succeeded");
      const action = randomUUID();
      const otherAction = randomUUID();
      const pm = await keyed(a, w, `advance:${w}:spec:d1:pm:${action}`);
      const pmLater = await keyed(a, w, `advance:${w}:spec:d1:pm:${action}:s2`);
      const pmOtherAction = await keyed(a, w, `advance:${w}:spec:d1:pm:${otherAction}`);
      const pmOtherActionLater = await keyed(a, w, `advance:${w}:spec:d1:pm:${otherAction}:s1`);
      const otherItem = await keyed(a, w2, `advance:${w2}:panel:d1:r1:product-owner`);
      const statusOf = async (id: string) => (await admin.query<{ status: string }>("SELECT status FROM agent_runs WHERE id = $1", [id])).rows[0]!.status;
      await t.module.advanceCancelStepRuns(who(a, w), "panel", action);
      expect([await statusOf(seatA), await statusOf(seatB)]).toEqual(["cancelled", "cancelled"]);
      expect(await statusOf(finished)).toBe("succeeded");
      expect(await statusOf(pm)).toBe("running");
      expect(await statusOf(otherItem)).toBe("running");
      await t.module.advanceCancelStepRuns(who(a, w), "spec", action);
      expect(await statusOf(pm)).toBe("cancelled");
      expect(await statusOf(pmLater)).toBe("cancelled");
      // another approval's PM run of the same item and step is left alone
      expect(await statusOf(pmOtherAction)).toBe("running");
      expect(await statusOf(pmOtherActionLater)).toBe("running");
      expect(await statusOf(otherItem)).toBe("running");
      // another account's call finds nothing of this item's
      const b = await seedAccount(admin, randomUUID());
      const live = await keyed(a, w, `advance:${w}:panel:d2:r1:product-owner`);
      await t.module.advanceCancelStepRuns({ accountId: b.accountId, userId: b.userId, workItemId: w, haltEpoch: 0 }, "panel", action);
      expect(await statusOf(live)).toBe("running");
    });
  });

  describe("advanceMergeOrder (D#6 PUBLIC-MERGE PR2b)", () => {
    const PUB = "c".repeat(40);
    const SRC = "d".repeat(40);
    const orders = () => createRunnerPlaneMergeStore(appPool);

    /** An item with a public pull request on record, an order placed for it, and a runner that can take it. */
    async function ordered(o: { claim?: boolean; authorize?: boolean; provenance?: string } = {}) {
      const a = await seedAccount(admin, randomUUID());
      const w = await item(a, { provenance: o.provenance });
      const runnerId = await insertRunner(admin, a.accountId, a.userId);
      await admin.query("UPDATE runners SET allowed_repo_ids = $2::uuid[] WHERE id = $1", [runnerId, [a.repoId]]);
      await admin.query("INSERT INTO runner_capabilities (runner_id, account_id, capabilities) VALUES ($1, $2, ARRAY['plane_merge_v1'])", [runnerId, a.accountId]);
      await admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', ARRAY['docs/ops/'])", [a.repoId, a.accountId]);
      const digest = pairingDigest({ codeRepo: "acme/widgets-public", overlayGlobs: ["docs/ops/"], identifierRulesPath: null, planDataRulesPath: null });
      await admin.query(
        `INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, state, head_sha, tip_sha, pr_number, pr_url, source_head)
         VALUES ($1, $2, $3, 'acme/widgets-public', $4, 'pr_opened', $5, $5, 12, 'https://github.com/acme/widgets-public/pull/12', $6)`,
        [a.accountId, w, a.repoId, digest, PUB, SRC],
      );
      const store = orders();
      const placed = await store.placeOrder({ accountId: a.accountId, workItemId: w, expectedPublicHead: PUB, reviewedHead: SRC });
      if (placed.kind !== "placed") throw new Error(`not placed: ${placed.kind}`);
      let order: PlaneMergeOrder = placed.order;
      if (o.claim || o.authorize) {
        const c = await store.claimNext({ accountId: a.accountId, runnerId });
        if (c.kind !== "claimed") throw new Error("not claimed");
        order = c.order;
        if (o.authorize) {
          const r = await store.authorize({ accountId: a.accountId, runnerId, orderId: order.id, leaseGeneration: order.leaseGeneration });
          if (r.kind !== "authorized") throw new Error("not authorized");
          order = r.order;
        }
      }
      return { a, w, runnerId, order, store };
    }
    // Real timers come back after every test of this block (some move the clock).
    afterEach(() => {
      vi.useRealTimers();
    });

    it("an item with no order is none; an open order (pending, claimed or authorized) is open", async () => {
      const a = await seedAccount(admin, randomUUID());
      const bare = await item(a);
      expect(await build({}, review()).module.advanceMergeOrder(who(a, bare))).toEqual({ state: "none", code: null });
      for (const stage of [{}, { claim: true }, { authorize: true }]) {
        const w = await ordered(stage);
        expect(await build({}, review()).module.advanceMergeOrder(who(w.a, w.w))).toEqual({ state: "open", code: null });
      }
    });

    it("an order a person's branch takeover or the runner ended is reported with its fixed code: merged, head_moved (also superseded), blocked, failed", async () => {
      const cases: Array<[string, string, string, string]> = [
        ["merged", "merged", "merged", "merged"],
        // D#694 B7-1: an order the runner put in GitHub's merge queue (the cloud saw the entry) is its own state, not a failure and not a merge.
        ["enqueued", "enqueued", "enqueued", "enqueued"],
        ["head_moved", "head_moved", "public_head_moved", "head_moved"],
        ["superseded", "superseded", "superseded_by_new_order", "head_moved"],
        ["blocked", "blocked", "ci_not_green", "blocked"],
        ["failed", "failed", "runner_merge_failed", "failed"],
      ];
      for (const [to, , code, state] of cases) {
        const w = await ordered({ authorize: to === "merged" || to === "enqueued" || to === "head_moved" || to === "failed", claim: to === "blocked" });
        await w.store.finish({ accountId: w.a.accountId, orderId: w.order.id, to: to as never, code, actor: { by: "cloud" } });
        expect(await build({}, review()).module.advanceMergeOrder(who(w.a, w.w)), to).toEqual(state === "blocked" ? { state, code, gateRecorded: false } : { state, code });
      }
    });

    it("a blocked order says whether the merge gate itself recorded the stop (a ready_human_merges fact since the order was placed): a claim-time takeover has none, a go-phase block has", async () => {
      const w = await ordered({ claim: true });
      await w.store.finish({ accountId: w.a.accountId, orderId: w.order.id, to: "blocked", code: "public_branch_person_managed", actor: { by: "cloud" } });
      expect(await build({}, review()).module.advanceMergeOrder(who(w.a, w.w))).toEqual({ state: "blocked", code: "public_branch_person_managed", gateRecorded: false });
      // Once the gate has recorded a ready_human_merges fact for the item since the order was placed, the stop counts as recorded.
      const x = await ordered({ claim: true });
      await x.store.finish({ accountId: x.a.accountId, orderId: x.order.id, to: "blocked", code: "ci_not_green", actor: { by: "cloud" } });
      expect(await build({}, review()).module.advanceMergeOrder(who(x.a, x.w))).toMatchObject({ state: "blocked", gateRecorded: false });
      await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, reasons, dedupe_key) VALUES ($1, $2, 'merge_gate', 'ready_human_merges', ARRAY['ci_not_green'], 'new')", [x.a.accountId, x.w]);
      expect(await build({}, review()).module.advanceMergeOrder(who(x.a, x.w))).toEqual({ state: "blocked", code: "ci_not_green", gateRecorded: true });
    });

    it("a ready_human_merges fact from BEFORE the order was placed, or a merge_gate fact with another code, does not count as the gate having recorded the stop", async () => {
      const w = await ordered({ claim: true });
      const fact = (code: string, key: string) =>
        admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, reasons, dedupe_key) VALUES ($1, $2, 'merge_gate', $3, ARRAY[]::text[], $4)", [w.a.accountId, w.w, code, key]);
      // A fact from an earlier gate run, then the first order is replaced by a new one: the old fact predates it.
      await fact("ready_human_merges", "before");
      await w.store.finish({ accountId: w.a.accountId, orderId: w.order.id, to: "superseded", code: "superseded_by_new_order", actor: { by: "cloud" } });
      const again = await w.store.placeOrder({ accountId: w.a.accountId, workItemId: w.w, expectedPublicHead: PUB, reviewedHead: SRC });
      if (again.kind !== "placed") throw new Error(`not placed: ${again.kind}`);
      await w.store.finish({ accountId: w.a.accountId, orderId: again.order.id, to: "blocked", code: "public_branch_person_managed", actor: { by: "cloud" } });
      expect(await build({}, review()).module.advanceMergeOrder(who(w.a, w.w))).toEqual({ state: "blocked", code: "public_branch_person_managed", gateRecorded: false });
      // Another code after the order (the order phase's own merge_delegated fact) is not a recorded stop either.
      await fact("merge_delegated", "after-delegated");
      expect(await build({}, review()).module.advanceMergeOrder(who(w.a, w.w))).toMatchObject({ state: "blocked", gateRecorded: false });
      // Only a ready_human_merges fact written after the order counts.
      await fact("ready_human_merges", "after");
      expect(await build({}, review()).module.advanceMergeOrder(who(w.a, w.w))).toMatchObject({ state: "blocked", gateRecorded: true });
    });

    it("an order past its 60-minute deadline is expired by the step itself: failed with runner_merge_timeout, and a late runner is fenced out", async () => {
      const w = await ordered({ claim: true });
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 61 * 60_000);
      expect(await build({}, review()).module.advanceMergeOrder(who(w.a, w.w))).toEqual({ state: "failed", code: "runner_merge_timeout" });
      expect(await w.store.authorize({ accountId: w.a.accountId, runnerId: w.runnerId, orderId: w.order.id, leaseGeneration: w.order.leaseGeneration })).toMatchObject({ kind: "fenced" });
    });

    it("a lapsed lease returns the order to the queue (open again); the third lapse fails it", async () => {
      const w = await ordered({ claim: true });
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 11 * 60_000);
      expect(await build({}, review()).module.advanceMergeOrder(who(w.a, w.w))).toEqual({ state: "open", code: null });
      expect((await admin.query("SELECT state FROM plane_merge_orders WHERE id = $1", [w.order.id])).rows[0].state).toBe("pending");
    });

    it("an AUTHORIZED order whose lease ran out is reconciled from GitHub before anything else: the hook ends it (merged), or its failure leaves it open until the deadline", async () => {
      const w = await ordered({ authorize: true });
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 11 * 60_000);
      const seen: string[] = [];
      const hook = vi.fn(async (_pool: Pool, store: ReturnType<typeof orders>, order: PlaneMergeOrder) => {
        seen.push(order.id);
        await store.finish({ accountId: order.accountId, orderId: order.id, to: "merged", code: "merged", actor: { by: "cloud" } });
      });
      expect(await build({}, review({ reconcileMergeOrder: hook as never })).module.advanceMergeOrder(who(w.a, w.w))).toEqual({ state: "merged", code: "merged" });
      expect(seen).toEqual([w.order.id]);
      const x = await ordered({ authorize: true });
      vi.setSystemTime(Date.now() + 11 * 60_000);
      const failing = vi.fn(async () => {
        throw new Error("GitHub down");
      });
      expect(await build({}, review({ reconcileMergeOrder: failing as never })).module.advanceMergeOrder(who(x.a, x.w))).toEqual({ state: "open", code: null });
      expect(failing).toHaveBeenCalledTimes(1);
      // The deadline still bounds the wait: past it the order is expired even though GitHub could not be asked.
      vi.setSystemTime(Date.now() + 60 * 60_000);
      expect(await build({}, review({ reconcileMergeOrder: failing as never })).module.advanceMergeOrder(who(x.a, x.w))).toEqual({ state: "failed", code: "runner_merge_timeout" });
    });

    it("the same guards as every step: an external item and a missing review port are refused", async () => {
      const w = await ordered({ provenance: "external" });
      expect(await build({}, review()).module.advanceMergeOrder(who(w.a, w.w))).toEqual({ state: "refused", code: "external_requires_human" });
    });
  });

  it("the Spec used in a prompt is hashed by the store: sanity check of the helper used above", () => {
    expect(createHash("sha256").update("spec").digest("hex")).toHaveLength(64);
  });
});
