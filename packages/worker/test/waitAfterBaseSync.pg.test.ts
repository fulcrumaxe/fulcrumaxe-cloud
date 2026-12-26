import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { insertAgentRun, writeRunStatus, type ExecutionTargetRegistry } from "@fx/runner";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { PARKED_STAGE_REGISTRY } from "@fx/pipeline";
import { recordDriverEvent } from "@fx/core/src/work-items/driverEvents.js";
import { getWorkItemActivity } from "@fx/core/src/work-items/activity.js";
import { HEAD_MOVED_WAIT_LEAD } from "@fx/core/src/work-items/baseSync.js";
import { HEAD_WAIT_ORPHAN_SECONDS } from "@fx/core/src/work-items/waitedHead.js";
import { createAdvanceModule, type AdvanceModuleDeps, type AdvanceReviewDeps, type AdvanceStartArgs } from "../src/advance.js";
import { createStageResume, STAGE_RESUME_ORPHAN_AFTER_SECONDS } from "../src/stageResume.js";
import type { RunStarter } from "../src/preview.js";
import type { SeatResult } from "../src/seat.js";

/**
 * [pg] A fix round: the platform merges the base branch into the item's branch, then a limit refuses the run, and the wait names the head from before the merge.
 * Raising the limit must start the round, once. The fix round start, the sweep, the facts and the card are the real ones; GitHub, the seat and the run are stand-ins.
 */
describe("a fix round refused for money after the base branch was merged in [pg]", { timeout: 90_000 }, () => {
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

  const ASKED = "a".repeat(40);
  const BASE = "f".repeat(40);
  const MERGE = "9".repeat(40);
  const PERSON = "c".repeat(40);
  let nextNumber = 52000;

  async function parkedAfterMerge() {
    const a: SeedRefs = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets', execution_mode = 'sandbox' WHERE id = $1", [a.repoId]);
    await admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE account_id = $1", [a.accountId]);
    const w = randomUUID();
    const n = nextNumber++;
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number) VALUES ($1, $2, $3, 'issue', 'internal', 'pr_opened', $4)", [w, a.accountId, a.repoId, n]);
    const d = randomUUID();
    await admin.query("INSERT INTO discussions (id, account_id, number, kind, title, root_work_item_id, provenance, created_by_kind) VALUES ($1, $2, $3, 'feature', 't', $4, 'internal', 'user')", [d, a.accountId, n, w]);
    await admin.query("UPDATE work_items SET discussion_id = $1 WHERE id = $2", [d, w]);
    await admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, 'spec', encode(sha256(convert_to('spec', 'UTF8')), 'hex'), 'system')", [a.accountId, w]);
    await admin.query("UPDATE spec_versions SET created_at = now() - interval '2 days' WHERE work_item_id = $1", [w]);
    const spec = (await admin.query<{ id: string }>("SELECT id FROM spec_versions WHERE work_item_id = $1", [w])).rows[0]!.id;
    const actionId = randomUUID();
    await admin.query(
      `INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, finished_at, outcome)
       VALUES ($1, $2, 'advance_work_item', $3, $4, 'session', $5, 'done', now() - interval '1 day', $6::jsonb)`,
      [actionId, a.accountId, w, `session:${a.userId}`, "h".repeat(64), JSON.stringify({ work_item_id: w, advance: "started" })],
    );
    const branch = `fx/issue-${n}`;
    const { id: build } = await insertAgentRun(writerPool, { id: randomUUID(), accountId: a.accountId, workItemId: w, specVersionId: spec, role: "executor", runtime: "production", executionMode: "sandbox", dispatchRepoId: a.repoId, dispatchPrNumber: n });
    await writeRunStatus(writerPool, { accountId: a.accountId, runId: build, from: "pending", to: "running" });
    await writeRunStatus(writerPool, { accountId: a.accountId, runId: build, from: "running", to: "succeeded", result: { sessionId: "cc-session-1", envelope: { verdict: "done", pr: 41, branch } } });

    const limit = { short: true, head: ASKED, mergedAlready: false };
    const started: string[] = [];
    const starter: RunStarter = {
      async start(input) {
        const { id } = await insertAgentRun(writerPool, { id: randomUUID(), accountId: input.accountId, workItemId: input.workItemId, parentRunId: input.parentRunId, role: "executor", runtime: "production", executionMode: "sandbox", dispatchRepoId: input.repoId, dispatchPrNumber: input.pr ?? null, idempotency: input.idempotency, inCreateTransaction: input.inCreateTransaction });
        if (limit.short) {
          await writeRunStatus(writerPool, { accountId: input.accountId, runId: id, from: "pending", to: "refused_spend", failureReason: "account_budget_exceeded" });
          return { runId: id, refused: "account_budget_exceeded" } as never;
        }
        await writeRunStatus(writerPool, { accountId: input.accountId, runId: id, from: "pending", to: "running" });
        started.push(input.idempotency!.key);
        return { runId: id } as never;
      },
    };
    const SEAT: SeatResult = { ok: true, seat: { repoId: "unused", product: "team", roleCard: "card", model: "haiku-4.5", capUsd: 5, spend: { plan: "starter", purpose: "run", trigger: "foreground", estimateModelUsd: 5, estimateComputeUsd: 0, monthlyModelBudgetUsd: 1000, perSpawnCapUsd: 40 }, limits: { maxRunMs: 1_800_000, maxTurns: 100, maxModelCalls: 300, meteringSilenceMs: 900_000 }, timeoutMs: 2_400_000, maxExtensions: 3 } as never };
    const review: AdvanceReviewDeps = { load: vi.fn(), recordRound: vi.fn(), resume: vi.fn(), mergeGate: vi.fn() } as never;
    const deps: AdvanceModuleDeps = {
      starter, resolveRunSeat: vi.fn(async () => SEAT), startAdvance: async () => undefined, triage: null, registry: {} as ExecutionTargetRegistry, review,
      fixHeads: {
        publicHead: async () => "d".repeat(40),
        privateHead: async () => limit.head,
        syncBase: async () => (limit.mergedAlready ? { kind: "up_to_date", baseSha: BASE, baseRef: "main", stacked: false } : ((limit.mergedAlready = true), (limit.head = MERGE), { kind: "merged", sha: MERGE, parents: [ASKED, BASE], baseSha: BASE, baseRef: "main", stacked: false })),
      },
    };
    const module = createAdvanceModule(writerPool, deps);
    const who = { accountId: a.accountId, userId: a.userId, workItemId: w, haltEpoch: 0 };
    const ask = (headSha: string, more: Record<string, unknown> = {}) => module.advanceStartFix(who, { issue: n, headSha, prompt: "fix it", round: 1, actionId, reviewer: "code", failingRunId: randomUUID(), pr: { number: 41, branch }, ...more });

    // The round as the workflow runs it: the base is merged in, the limit refuses the run, and the wait it leaves names the head the round was asked for.
    expect(await ask(ASKED)).toEqual({ ok: false, reason: "account_budget_exceeded" });
    const write = (e: Parameters<typeof recordDriverEvent>[2]) => withTenant(writerPool, a.accountId, (c) => recordDriverEvent(c, a.accountId, e));
    await write({ workItemId: w, kind: "stage_waiting", stage: "fix_round", code: "account_budget_reached", attempt: 0, dedupeKey: `wait:fix_round:${ASKED}:0:0`, headSha: ASKED, prNumber: 41, round: 0 });
    // The webhook for the merge commit arrives after it.
    const webhook = (headSha: string) => write({ workItemId: w, kind: "pr_head_pushed", code: "synchronize", dedupeKey: `push:${randomUUID()}`, headSha, prNumber: 41 });
    await webhook(MERGE);

    const restarts: AdvanceStartArgs[] = [];
    const seatFor = (budget: number) => async () => ({ ok: true, seat: { spend: { plan: "starter", purpose: "run", trigger: "foreground", workItemId: w, workItemKind: "issue", estimateModelUsd: 5, estimateComputeUsd: 0, monthlyModelBudgetUsd: budget, perSpawnCapUsd: 40 } } }) as never;
    const sweep = async (budget: number) => {
      await admin.query("UPDATE work_item_driver_events SET created_at = created_at - interval '20 minutes' WHERE work_item_id = $1", [w]);
      await createStageResume(writerPool, { resolveRunSeat: seatFor(budget) as never, startAdvance: async (args) => void restarts.push(args), log: () => undefined }).sweepParkedStages([PARKED_STAGE_REGISTRY.fix_round!]);
      return restarts.filter((r) => r.workItemId === w);
    };
    const card = async () => (await getWorkItemActivity({ pool: adminPool, principal: { accountId: a.accountId, userId: a.userId, role: "owner" } } as never, w)).notice;
    return { a, w, limit, ask, sweep, webhook, card, started };
  }

  it("starts once after the limit is raised, on the merge commit", async () => {
    const p = await parkedAfterMerge();
    expect(await p.sweep(1)).toHaveLength(0);
    expect((await p.card())?.reason ?? "").not.toContain(HEAD_MOVED_WAIT_LEAD);
    const restarts = await p.sweep(600);
    expect(restarts).toHaveLength(1);
    // What the restarted workflow asks for once it has read the pull request's head.
    p.limit.short = false;
    expect(await p.ask(MERGE, restarts[0]!.startAttempt === undefined ? {} : { spendAttempt: restarts[0]!.startAttempt })).toMatchObject({ ok: true });
    expect(await p.sweep(600)).toHaveLength(1);
    expect(p.started).toEqual([expect.stringContaining(`:fix:${MERGE}:`)]);
  });

  it("with a person's push after the merge nothing starts, and the card says what to press", async () => {
    const p = await parkedAfterMerge();
    await p.webhook(PERSON);
    expect(await p.sweep(600)).toHaveLength(0);
    expect(await p.card()).toEqual({ kind: "public_update_stopped", reason: `${HEAD_MOVED_WAIT_LEAD} Press Request changes to run another round.` });
  });

  it("the card waits as long as the sweep does before calling a wait abandoned", () => {
    expect(HEAD_WAIT_ORPHAN_SECONDS).toBe(STAGE_RESUME_ORPHAN_AFTER_SECONDS);
  });
});
