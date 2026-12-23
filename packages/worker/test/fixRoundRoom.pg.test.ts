import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { insertAgentRun, writeRunStatus, type StartAgentRunInput } from "@fx/runner";
import { createPool } from "@fx/db/src/pool.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { answerAsk } from "@fx/core/src/decisions/index.js";
import { reserve } from "@fx/spend";
import { createAdvanceModule, type AdvanceReviewDeps } from "../src/advance.js";
import { createEnvelopeAsk } from "../src/envelopeAsk.js";
import { raiseItemEnvelope } from "../src/envelopeRaise.js";
import { fixRoundRefusalSentence } from "@fx/core/src/work-items/baseSync.js";
import { createResumeModule } from "../src/resumeDecision.js";
import { createStageResume } from "../src/stageResume.js";
import { CHECK_FIX_PARK, PARKED_STAGE_REGISTRY } from "@fx/pipeline";
import { createRunActionFacade } from "../src/runActions.js";
import type { RunStarter } from "../src/preview.js";
import type { SeatRequest, SeatResult } from "../src/seat.js";
import { upToDateHeads, withIssuePr } from "./withIssuePr.js";

/**
 * [pg] A fix round the spend limit refuses asks the person once, waits without writing a refused run on every retry, and starts the same round
 * (the person's notes with it) once the limit has room. Real admission (`reserve`), real question, real answer.
 */
const INVOKER_LOGIN = "fx_fix_room_invoker_test";
const HEAD = "a".repeat(40);
let limits: { perSpawnCapUsd?: number; monthlyModelBudgetUsd?: number; estimateComputeUsd?: number } = {};
const SPEND = { plan: "starter", purpose: "run", trigger: "foreground", estimateModelUsd: 0.91, estimateComputeUsd: 0, monthlyModelBudgetUsd: 1000, perSpawnCapUsd: 0.91 } as const;

describe("a fix round refused by the spend limit [pg]", { timeout: 60_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let receiptPool: Pool;
  let runnerPool: Pool;
  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${INVOKER_LOGIN}') THEN CREATE ROLE ${INVOKER_LOGIN} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; END IF; END $$`);
    await admin.query(`GRANT app_user, receipt_writer_invoker TO ${INVOKER_LOGIN}`);
    const u = new URL(process.env.WORKER_DATABASE_URL_APP_USER!);
    u.username = INVOKER_LOGIN;
    u.password = "";
    receiptPool = createPool(u.toString());
    runnerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, receiptPool, runnerPool]) await p.end();
  });

  const seat = async (r: SeatRequest): Promise<SeatResult> => ({ ok: true, seat: { repoId: "unused", product: "team", roleCard: "card", model: "haiku-4.5", capUsd: 0.91, spend: { ...SPEND, ...limits, workItemId: (r as { workItemId?: string }).workItemId }, limits: {}, timeoutMs: 1, maxExtensions: 0 } as never });

  /** Two items under one 1.30 limit, each with a finished build that left a pull request; 0.52 of it is spent. */
  async function setup() {
    const a: SeedRefs = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [a.repoId]);
    const envelopeId = randomUUID();
    await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'item', 1.3, 1, $3)`, [envelopeId, a.accountId, a.userId]);
    const items: { id: string; number: number }[] = [];
    for (const number of [4201, 4202]) {
      const id = randomUUID();
      await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, envelope_id, gh_number) VALUES ($1, $2, $3, 'issue', 'internal', 'pr_opened', $4, $5)`, [id, a.accountId, a.repoId, envelopeId, number]);
      const { id: run } = await insertAgentRun(runnerPool, { id: randomUUID(), accountId: a.accountId, workItemId: id, role: "executor", runtime: "production", executionMode: "sandbox", dispatchRepoId: a.repoId, dispatchPrNumber: number });
      await writeRunStatus(runnerPool, { accountId: a.accountId, runId: run, from: "pending", to: "running" });
      await writeRunStatus(runnerPool, { accountId: a.accountId, runId: run, from: "running", to: "succeeded", result: { sessionId: "cc-session-1", envelope: { verdict: "done" } } });
      await admin.query(`INSERT INTO ledger (account_id, kind, source, usd, run_id, budget) VALUES ($1, 'model', 'customer_gateway', 0.26, $2, 'model')`, [a.accountId, run]);
      items.push({ id, number });
    }
    return { a, envelopeId, first: items[0]!, second: items[1]! };
  }

  /** `refuse`: the admit refuses every start for this reason, which is not about money. */
  function worker(refuse?: string) {
    const inputs: StartAgentRunInput[] = [];
    // The same, for the check fix round's resume.
    const resume = async (_pool: unknown, _registry: unknown, input: StartAgentRunInput) => {
      const out = await starter.start(input as never);
      return out.refused ? { id: out.runId, status: "refused_spend", reason: out.refused } : { id: out.runId, status: "running" };
    };
    // What startAgentRun does around the sandbox's admit: a keyed pending run, the real reserve(), and `refused_spend` when it denies.
    const starter: RunStarter = {
      async start(input) {
        const { id } = await insertAgentRun(runnerPool, { id: randomUUID(), accountId: input.accountId, workItemId: input.workItemId, parentRunId: input.parentRunId, role: "executor", runtime: "production", executionMode: "sandbox", dispatchRepoId: input.repoId, dispatchPrNumber: input.pr ?? null, idempotency: input.idempotency });
        const out = refuse ? { decision: "deny" as const, reason: refuse } : await reserve(runnerPool, { accountId: input.accountId, runId: id, workItemId: input.workItemId!, ...SPEND, ...limits } as never);
        if (out.decision === "deny") {
          await writeRunStatus(runnerPool, { accountId: input.accountId, runId: id, from: "pending", to: "refused_spend", failureReason: out.reason as never });
          return { runId: id, refused: out.reason as never };
        }
        inputs.push(input);
        await writeRunStatus(runnerPool, { accountId: input.accountId, runId: id, from: "pending", to: "running" });
        return { runId: id };
      },
    };
    const review = {
      load: vi.fn(async () => ({ ok: true as const, ctx: { workItemId: "x", stage: "pr_opened", repoId: "r", owner: "acme", name: "widgets", issue: 7, branch: "fx/issue-7", tier: "feature", specVersion: 1, debaterEnabled: false } })),
      recordRound: vi.fn(),
      resume,
      mergeGate: vi.fn(),
    } as unknown as AdvanceReviewDeps;
    const deps = { starter, resolveRunSeat: vi.fn(seat), startAdvance: async () => undefined, triage: null, review, fixHeads: upToDateHeads(HEAD), registry: {} as never, raiseEnvelopeAsk: createEnvelopeAsk(receiptPool) };
    return { module: withIssuePr(createAdvanceModule(runnerPool, deps), admin), inputs };
  }

  type Item = { id: string; number: number };
  const who = (a: SeedRefs, i: Item) => ({ accountId: a.accountId, userId: a.userId, workItemId: i.id, haltEpoch: 0 });
  const asks = async (i: Item) => (await admin.query(`SELECT id, state, options FROM decision_asks WHERE work_item_id = $1 AND decision_type = 'spend_past_envelope' ORDER BY raised_at`, [i.id])).rows;
  const runs = async (i: Item) => (await admin.query<{ status: string }>(`SELECT status FROM agent_runs WHERE work_item_id = $1 AND role = 'executor' ORDER BY created_at`, [i.id])).rows.map((r) => r.status);
  const request = (i: Item, actionId: string, spendAttempt?: number) => ({ issue: i.number, headSha: HEAD, prompt: "fix it", round: 1, actionId, reviewer: "code" as const, failingRunId: i.id, ...(spendAttempt ? { spendAttempt } : {}) });
  const raise = (a: SeedRefs, askId: string) => answerAsk({ pool: receiptPool, principal: { accountId: a.accountId, userId: a.userId }, envelopeRaise: raiseItemEnvelope }, { askId, choice: "raise_limit" });

  it("two items sharing one limit, both refused on a fix round: one question each, no further refused runs, and the raise starts the same round", async () => {
    const s = await setup();
    const w = worker();
    const [first, second] = [randomUUID(), randomUUID()];
    expect(await w.module.advanceStartFix(who(s.a, s.first), request(s.first, first))).toEqual({ ok: false, reason: "envelope_exceeded" });
    expect(await w.module.advanceStartFix(who(s.a, s.second), request(s.second, second))).toEqual({ ok: false, reason: "envelope_exceeded" });
    for (const i of [s.first, s.second]) expect((await asks(i)).map((r) => r.options[0].label)).toEqual(["Raise the limit to $1.43"]);

    // Unanswered, the driver keeps asking: the same answer, and nothing more is written.
    for (const n of [1, 2]) expect(await w.module.advanceStartFix(who(s.a, s.first), request(s.first, first, n))).toEqual({ ok: false, reason: "envelope_exceeded" });
    expect(await runs(s.first)).toEqual(["succeeded", "refused_spend"]);
    expect(await asks(s.first)).toHaveLength(1);

    await raise(s.a, (await asks(s.first))[0].id);
    expect(await w.module.advanceStartFix(who(s.a, s.first), request(s.first, first, 3))).toMatchObject({ ok: true });
    expect(await runs(s.first)).toEqual(["succeeded", "refused_spend", "running"]);
    // No round was counted for the refused asks.
    expect((await admin.query(`SELECT round FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'fix_round_started'`, [s.first.id])).rows).toEqual([{ round: 1 }]);

    // The other item is still short under the new limit (the first one's run holds the room): it is asked again, for the new figure.
    expect(await w.module.advanceStartFix(who(s.a, s.second), request(s.second, second, 1))).toEqual({ ok: false, reason: "envelope_exceeded" });
    expect((await asks(s.second)).at(-1)!.options[0].label).toBe("Raise the limit to $2.34");
    expect(await runs(s.second)).toEqual(["succeeded", "refused_spend"]);
    await raise(s.a, (await asks(s.second)).at(-1)!.id);
    expect(await w.module.advanceStartFix(who(s.a, s.second), request(s.second, second, 2))).toMatchObject({ ok: true });
  });

  it("a check fix round: one question, no further refused runs, and after the raise a new run of that round, not the refused one", async () => {
    const s = await setup();
    const w = worker();
    await admin.query("UPDATE work_items SET stage = 'in_progress' WHERE id = $1", [s.first.id]);
    const failed = (await admin.query("UPDATE agent_runs SET status = 'failed', execution_mode = 'sandbox' WHERE work_item_id = $1 RETURNING id", [s.first.id])).rows[0].id as string;
    await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 90, 'run.status_changed', '{\"from\":\"running\",\"to\":\"failed\",\"failureReason\":\"check_failed\"}')", [s.a.accountId, failed]);
    await admin.query("INSERT INTO run_checks (account_id, run_id, exit_code, duration_ms, timed_out, summary) VALUES ($1, $2, 1, 1, false, 'FAIL src/a.test.ts')", [s.a.accountId, failed]);
    const start = () => w.module.advanceStartCheckFix(who(s.a, s.first), failed);
    for (let i = 0; i < 3; i++) expect(await start()).toEqual({ ok: false, reason: "envelope_exceeded" });
    expect(await runs(s.first)).toEqual(["failed", "refused_spend"]);
    expect((await asks(s.first)).map((r) => r.options[0].label)).toEqual(["Raise the limit to $1.43"]);

    const [ask] = await asks(s.first);
    await raise(s.a, ask.id);
    const resumeAction = (await admin.query("SELECT id FROM run_action_requests WHERE kind = 'resume_decision' AND target_id = $1", [ask.id])).rows[0].id as string;
    await createRunActionFacade(runnerPool, {} as never).claimRunAction(resumeAction, 600);
    const startRun = vi.fn();
    expect(await createResumeModule(runnerPool, { startRun, startFix: vi.fn(), startAdvance: null }).performResumeDecision(resumeAction)).toMatchObject({ result: "done" });
    expect(startRun).not.toHaveBeenCalled();
    const started = await start();
    expect(started).toMatchObject({ ok: true });
    expect(await runs(s.first)).toEqual(["failed", "refused_spend", "running"]);
    expect(await start()).toEqual(started); // a replay finds the run that started
  });

  /** The item as a failed check leaves it: at In progress, with no pull request, and the check fix round asked about (what "a check fix is waiting" is read from). */
  async function checkFailed(a: SeedRefs, i: Item): Promise<string> {
    await admin.query("UPDATE work_items SET stage = 'in_progress' WHERE id = $1", [i.id]);
    const failed = (await admin.query("UPDATE agent_runs SET status = 'failed', execution_mode = 'sandbox' WHERE work_item_id = $1 RETURNING id", [i.id])).rows[0].id as string;
    await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 90, 'run.status_changed', '{\"from\":\"running\",\"to\":\"failed\",\"failureReason\":\"check_failed\"}')", [a.accountId, failed]);
    await admin.query("INSERT INTO run_checks (account_id, run_id, exit_code, duration_ms, timed_out, summary) VALUES ($1, $2, 1, 1, false, 'FAIL src/a.test.ts')", [a.accountId, failed]);
    await admin.query(
      `INSERT INTO decision_asks (account_id, repo_id, work_item_id, run_id, decision_type, options, proposed, rationale, input_trust_classes, answer_due_at, timeout_outcome, sub_item_key)
       VALUES ($1, $2, $3, $4, 'launch_sub_item', '[{"id":"a","label":"A"},{"id":"b","label":"B"}]', 'a', 'r', '[]', now() + interval '2 days', 'stop_and_flag', $5)`,
      [a.accountId, a.repoId, i.id, failed, `check-${failed.replaceAll("-", "").slice(0, 12)}`],
    );
    return failed;
  }

  it("a check fix round parked by the limit is still a check fix after the raise: the restart finds the failed check and starts that round", async () => {
    const s = await setup();
    const w = worker();
    const failed = await checkFailed(s.a, s.first);
    const found = async () => (await w.module.advanceLoadItem(s.a.accountId, s.first.id))?.checkFailedRunId;
    expect(await found()).toBe(failed);
    expect(await w.module.advanceStartCheckFix(who(s.a, s.first), failed)).toEqual({ ok: false, reason: "envelope_exceeded" });
    // The refused run is now the newest one; the item still waits on the failed check, not on a pull request it never had.
    expect(await found()).toBe(failed);
    const [ask] = await asks(s.first);
    await park(s.a, s.first);
    await raise(s.a, ask.id);
    const resumeAction = (await admin.query("SELECT id FROM run_action_requests WHERE kind = 'resume_decision' AND target_id = $1", [ask.id])).rows[0].id as string;
    await createRunActionFacade(runnerPool, {} as never).claimRunAction(resumeAction, 600);
    expect(await createResumeModule(runnerPool, { startRun: vi.fn(), startFix: vi.fn(), startAdvance: null }).performResumeDecision(resumeAction)).toMatchObject({ result: "done" });
    expect(await sweep(s.first, CHECK_FIX_PARK)).toBe(true);
    expect(await found()).toBe(failed);
    expect(await w.module.advanceStartCheckFix(who(s.a, s.first), failed)).toMatchObject({ ok: true });
    expect(w.inputs.at(-1)).toMatchObject({ parentRunId: failed, fixRoundKind: "check_fix" });
  });

  it.each([
    ["model_budget_exceeded", { monthlyModelBudgetUsd: 0.77 }],
    ["per_spawn_cap_exceeded", { perSpawnCapUsd: 0.47 }],
  ])("%s: one refused run, then the round waits without writing another, and starts when the limit has room", async (reason, low) => {
    const s = await setup();
    // The item's own limit has room, so the other limit is the one that refuses.
    await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'item', 500.17, 2, $3)`, [s.envelopeId, s.a.accountId, s.a.userId]);
    const w = worker();
    const failed = await checkFailed(s.a, s.first);
    await admin.query("UPDATE work_items SET stage = 'pr_opened' WHERE id = $1", [s.second.id]);
    const action = randomUUID();
    try {
      limits = low;
      for (let n = 0; n < 3; n++) {
        expect(await w.module.advanceStartCheckFix(who(s.a, s.first), failed)).toEqual({ ok: false, reason });
        expect(await w.module.advanceStartFix(who(s.a, s.second), request(s.second, action, n))).toEqual({ ok: false, reason });
      }
      expect(await runs(s.first)).toEqual(["failed", "refused_spend"]);
      expect(await runs(s.second)).toEqual(["succeeded", "refused_spend"]);
      expect(await asks(s.first)).toEqual([]);
      limits = {};
      expect(await w.module.advanceStartCheckFix(who(s.a, s.first), failed)).toMatchObject({ ok: true });
      expect(await w.module.advanceStartFix(who(s.a, s.second), request(s.second, action, 3))).toMatchObject({ ok: true });
    } finally {
      limits = {};
    }
  });

  it("a merge-queue round is not covered: it raises no question, is not held back, and keeps the codes its caller reads", async () => {
    const s = await setup();
    const conflict = (i: Item) => ({ issue: i.number, headSha: HEAD, prompt: "merge the base", round: 1, actionId: randomUUID(), kind: "conflict" as const });
    for (let n = 0; n < 2; n++) expect(await worker().module.advanceStartFix(who(s.a, s.first), conflict(s.first))).toEqual({ ok: false, reason: "envelope_exceeded" });
    // Not held back: each ask reaches the admit, as before.
    expect(await runs(s.first)).toEqual(["succeeded", "refused_spend", "refused_spend"]);
    expect(await asks(s.first)).toEqual([]);
    const other = worker("account_not_active");
    const request = conflict(s.second);
    for (let n = 0; n < 2; n++) expect(await other.module.advanceStartFix(who(s.a, s.second), request)).toEqual({ ok: false, reason: "refused_spend" });
  });

  it.each(["pr_opened", "review_passed", "changes_requested"])("a raise answered on an item at %s records no refused resume and starts no other run", async (stage) => {
    const s = await setup();
    expect(await createEnvelopeAsk(receiptPool)({ accountId: s.a.accountId, workItemId: s.first.id, runUsd: 0.91 })).toBe("raised");
    await admin.query("UPDATE work_items SET stage = $2 WHERE id = $1", [s.first.id, stage]);
    const [ask] = await asks(s.first);
    await raise(s.a, ask.id);
    const resumeAction = (await admin.query("SELECT id FROM run_action_requests WHERE kind = 'resume_decision' AND target_id = $1", [ask.id])).rows[0].id as string;
    await createRunActionFacade(runnerPool, {} as never).claimRunAction(resumeAction, 600);
    const [startRun, startFix] = [vi.fn(), vi.fn()];
    expect(await createResumeModule(runnerPool, { startRun, startFix, startAdvance: null }).performResumeDecision(resumeAction)).toMatchObject({ result: "done" });
    expect(startRun).not.toHaveBeenCalled();
    expect(startFix).not.toHaveBeenCalled();
    expect((await admin.query("SELECT 1 FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'resume_refused'", [s.first.id])).rows).toEqual([]);
  });

  /** The item as the workflow leaves its fix round when its four hours are up: a performed approval and an old waiting fact. */
  async function park(a: SeedRefs, i: Item) {
    await admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, 'spec', encode(sha256(convert_to('spec', 'UTF8')), 'hex'), 'system')", [a.accountId, i.id]);
    await admin.query("UPDATE spec_versions SET created_at = now() - interval '2 days' WHERE work_item_id = $1", [i.id]);
    await admin.query(
      `INSERT INTO run_action_requests (id, account_id, kind, target_id, requested_by, principal_kind, request_hash, state, finished_at, outcome)
       VALUES ($1, $2, 'advance_work_item', $3, $4, 'session', $5, 'done', now() - interval '1 day', $6::jsonb)`,
      [randomUUID(), a.accountId, i.id, `session:${a.userId}`, "h".repeat(64), JSON.stringify({ work_item_id: i.id, advance: "started" })],
    );
    await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, stage, code, attempt, head_sha, dedupe_key) VALUES ($1, $2, 'stage_waiting', 'fix_round', 'envelope_reached', 0, $3, $4)", [a.accountId, i.id, HEAD, randomUUID()]);
  }
  /** One sweep pass over the fix-round parks, the waiting facts aged first; answers whether this item's workflow was started again. */
  async function sweep(i: Item, entry = PARKED_STAGE_REGISTRY.fix_round!): Promise<boolean> {
    await admin.query("UPDATE work_item_driver_events SET created_at = now() - interval '3 hours' WHERE work_item_id = $1", [i.id]);
    const started: string[] = [];
    const sweeper = createStageResume(runnerPool, { resolveRunSeat: seat as never, raiseEnvelopeAsk: createEnvelopeAsk(receiptPool), startAdvance: async (args) => void started.push(args.workItemId), now: () => Date.now() + passes++ * 3_600_000, log: () => undefined });
    await sweeper.sweepParkedStages([entry]);
    return started.includes(i.id);
  }
  let passes = 1;

  it("a fix round already parked with no question (its workflow gone): the sweep asks, and starts it only once there is room", async () => {
    const s = await setup();
    await park(s.a, s.first);
    expect(await sweep(s.first)).toBe(false);
    expect((await asks(s.first)).map((r) => r.options[0].label)).toEqual(["Raise the limit to $1.43"]);
    expect(await runs(s.first)).toEqual(["succeeded"]);
    await raise(s.a, (await asks(s.first))[0].id);
    expect(await sweep(s.first)).toBe(true);
  });

  it("a shared limit moved on under another item's open question: that item still gets a question that works", async () => {
    const s = await setup();
    await park(s.a, s.second);
    expect(await createEnvelopeAsk(receiptPool)({ accountId: s.a.accountId, workItemId: s.second.id, runUsd: 0.91 })).toBe("raised");
    // What answering another item's covered question writes: the same amount as the next version.
    await admin.query(`INSERT INTO approval_envelopes (id, account_id, scope, amount_usd, version, created_by) VALUES ($1, $2, 'item', 1.3, 2, $3)`, [s.envelopeId, s.a.accountId, s.a.userId]);
    await expect(raise(s.a, (await asks(s.second))[0].id)).rejects.toMatchObject({ code: "raise_stale" });
    expect(await sweep(s.second)).toBe(false);
    const rows = await asks(s.second);
    expect(rows.map((r) => r.state)).toEqual(["withdrawn", "open"]); // the newer question replaces the old one
    await raise(s.a, rows[1].id);
    expect(await sweep(s.second)).toBe(true);
  });

  it("a refusal that is not about money keeps its own cause: no question, also on a replay, and the card does not name a spending limit", async () => {
    const s = await setup();
    const w = worker("model_connection_not_ok");
    const action = randomUUID();
    for (let i = 0; i < 2; i++) expect(await w.module.advanceStartFix(who(s.a, s.first), request(s.first, action))).toEqual({ ok: false, reason: "model_connection_not_ok" });
    expect(await asks(s.first)).toEqual([]);
    const recorded = (await admin.query("SELECT code FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'fix_round_refused'", [s.first.id])).rows.map((r) => r.code);
    expect(recorded).toEqual(["model_connection_not_ok"]);
    expect(fixRoundRefusalSentence("model_connection_not_ok")).not.toMatch(/spending limit/);
    // The check fix round, on an item whose limit is also full: the recorded refusal is not the limit's, so the start itself still decides.
    await admin.query("UPDATE work_items SET stage = 'in_progress' WHERE id = $1", [s.second.id]);
    const failed = (await admin.query("UPDATE agent_runs SET status = 'failed', execution_mode = 'sandbox' WHERE work_item_id = $1 RETURNING id", [s.second.id])).rows[0].id as string;
    await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 90, 'run.status_changed', '{\"from\":\"running\",\"to\":\"failed\",\"failureReason\":\"check_failed\"}')", [s.a.accountId, failed]);
    await admin.query("INSERT INTO run_checks (account_id, run_id, exit_code, duration_ms, timed_out, summary) VALUES ($1, $2, 1, 1, false, 'FAIL src/a.test.ts')", [s.a.accountId, failed]);
    for (let i = 0; i < 2; i++) expect(await w.module.advanceStartCheckFix(who(s.a, s.second), failed)).toEqual({ ok: false, reason: "model_connection_not_ok" });
    expect(await runs(s.second)).toEqual(["failed", "refused_spend", "refused_spend"]);
    expect(await asks(s.second)).toEqual([]);
  });

  it("a person's Request changes note survives the refusals and goes to the run the raise starts; the answer itself starts no other run", async () => {
    const s = await setup();
    const w = worker();
    const note = randomUUID();
    await admin.query("INSERT INTO work_item_corrections (id, account_id, work_item_id, kind, origin, body, content_hash, status, decided_via, decided_by, decided_at) VALUES ($1, $2, $3, 'run_note', 'person', 'keep the public names', encode(sha256(convert_to('keep the public names', 'UTF8')), 'hex'), 'accepted', 'workspace', $4, now())", [note, s.a.accountId, s.first.id, s.a.userId]);
    const action = randomUUID();
    const person = { ...request(s.first, action), person: true, reviewer: "acceptance" as const };
    expect(await w.module.advanceStartFix(who(s.a, s.first), person)).toEqual({ ok: false, reason: "envelope_exceeded" });
    const noteState = async () => (await admin.query("SELECT status FROM work_item_corrections WHERE id = $1", [note])).rows[0].status;
    expect(await noteState()).toBe("accepted");

    const [ask] = await asks(s.first);
    await raise(s.a, ask.id);
    const resumeAction = (await admin.query("SELECT id FROM run_action_requests WHERE kind = 'resume_decision' AND target_id = $1", [ask.id])).rows[0].id as string;
    expect(await createRunActionFacade(runnerPool, {} as never).claimRunAction(resumeAction, 600)).not.toBeNull();
    const startRun = vi.fn();
    const startFix = vi.fn();
    expect(await createResumeModule(runnerPool, { startRun, startFix, startAdvance: null }).performResumeDecision(resumeAction)).toMatchObject({ result: "done" });
    expect(startRun).not.toHaveBeenCalled();
    expect(startFix).not.toHaveBeenCalled();

    expect(await w.module.advanceStartFix(who(s.a, s.first), { ...person, spendAttempt: 1 })).toMatchObject({ ok: true });
    expect(w.inputs.at(-1)!.prompt).toContain("keep the public names");
    expect(await noteState()).toBe("applied");
  });
});
