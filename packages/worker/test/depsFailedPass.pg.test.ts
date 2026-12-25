import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { insertAgentRun, projectRunnerProgress, recordRunStage, writeRunStatus, type ExecutionRun, type ExecutionTarget, type ExecutionTargetRegistry } from "@fx/runner";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { createAdvanceModule } from "../src/advance.js";
import { createRunActionFacade } from "../src/runActions.js";
import { createRunStarter } from "../src/starter.js";
import { RUNNER_DEPS_CAUSES, RunnerStage } from "@fulcrumaxe/runner-protocol";
import { DEPS_CAUSE_WORDS, afterModelCause, type DepsCause } from "@fx/core/src/runActions/depsCause.js";
import { installUnrecordedSql, runDepsCauseSql } from "@fx/core/src/runActions/retryKind.js";
import { createRetryModule, type RetrySeatConfig } from "../src/retry.js";
import { loadRunsOnSha, reviewerReasons } from "../../pipeline/src/build/mergeGate.js";

/**
 * [pg] A reviewer's `pass` from a run whose dependency install failed does not count: the platform decides from its own `run.stage` rows, not from the agent's
 * word. Rows are written by the production writers (the stage recorder or the runner's projection, then the status writer).
 */
describe("a pass from a run whose install failed [pg]", { timeout: 60_000 }, () => {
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

  const HEAD = "a".repeat(40);
  let nextNumber = 9700;

  const seatFor = (repoId: string): RetrySeatConfig => ({
    repoId,
    product: "team",
    roleCard: "card",
    model: "haiku-4.5",
    capUsd: 5,
    spend: { plan: "starter", purpose: "run", trigger: "foreground", estimateModelUsd: 5, estimateComputeUsd: 0.5, monthlyModelBudgetUsd: 1000, perSpawnCapUsd: 5 },
    limits: { maxRunMs: 30 * 60_000, maxTurns: 100, maxModelCalls: 300, meteringSilenceMs: 15 * 60_000 },
    timeoutMs: 40 * 60_000,
    maxExtensions: 3,
  });

  async function world(mode: "sandbox" | "runner_local" = "sandbox") {
    const a = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [a.repoId]);
    if (mode !== "sandbox") await admin.query("UPDATE repos SET execution_mode = $2 WHERE id = $1", [a.repoId, mode]);
    const w = randomUUID();
    const issue = nextNumber++;
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number) VALUES ($1, $2, $3, 'issue', 'internal', 'pr_opened', $4)", [w, a.accountId, a.repoId, issue]);
    const admitted: ExecutionRun[] = [];
    const target = {
      runtime: mode === "sandbox" ? "production" : "runner",
      admit: async (run: ExecutionRun) => (admitted.push(run), { admitted: true }),
      cancel: async () => ({ settled_usd: 0, released_usd: 0 }),
      finalize: async () => {},
      dispatch: async () => (mode === "sandbox" ? { hookToken: "t" } : { queued: true }),
      resume: async () => ({ hookToken: "t" }),
    } as unknown as ExecutionTarget;
    const registry = { [mode]: target } as ExecutionTargetRegistry;
    const resolveRunSeat = async () => ({ ok: true as const, seat: seatFor(a.repoId) });
    const advance = createAdvanceModule(writerPool, {
      // The production starter: a key that already has a run answers with that run.
      starter: createRunStarter({ pool: writerPool, registry, follow: async () => {}, queued: "accept" }),
      resolveRunSeat,
      startAdvance: async () => undefined,
      triage: null,
      registry,
      review: null,
    } as never);
    // The repository's branches as GitHub has them (name to head); `asked` is what the retry looked up. `beforeSeat` runs between the pre-check and the start.
    const github = { branches: new Map<string, string>(), asked: [] as string[], down: false, beforeSeat: async () => {} };
    const retry = createRetryModule(writerPool, registry, {
      seats: { retrySeat: async () => (await github.beforeSeat(), resolveRunSeat()) },
      authorCheck: () => null,
      follow: async () => {},
      branchHead: async ({ branch }) => {
        github.asked.push(branch);
        if (github.down) throw new Error("GitHub 503");
        return github.branches.get(branch) ?? null;
      },
    });
    const who = { accountId: a.accountId, userId: a.userId, workItemId: w, haltEpoch: 0 };
    const listed = (head = HEAD, rereview = 0) => advance.advanceReviewRuns(who, { headSha: head, rereview });
    return { a, w, issue, admitted, advance, retry, who, listed, mode, github };
  }
  type World = Awaited<ReturnType<typeof world>>;

  async function press(a: SeedRefs, runId: string): Promise<string> {
    const row = await withTenant(appPool, a.accountId, a.userId, undefined, async (c) => (await c.query("SELECT * FROM run_action_request('retry_run', $1, NULL, $2)", [runId, "h".repeat(64)])).rows[0]);
    expect(await createRunActionFacade(writerPool, {} as ExecutionTargetRegistry).claimRunAction(row.action_id, 600)).not.toBeNull();
    return row.action_id;
  }
  type Stage = "deps_installed" | "deps_none" | "deps_install_failed" | "deps_install_unknown" | DepsCause | null;
  interface Ended {
    role?: string;
    attempt?: number;
    stage: Stage;
    verdict?: string;
  }

  /** One review run started as the review step starts it, its install mark recorded as the run's mode records it, then ended by the status writer. */
  async function ended(t: World, o: Ended): Promise<string> {
    const role = o.role ?? "code-reviewer";
    const step = `review:${HEAD}:${role}${o.attempt ? `:s${o.attempt}` : ""}`;
    const out = await t.advance.advanceStartRun({ accountId: t.a.accountId, workItemId: t.w, haltEpoch: 0, step, role, prompt: "review it", clone: true, headSha: HEAD, expectedExecutionMode: t.mode });
    if (!out.ok) throw new Error(out.reason);
    const at = { accountId: t.a.accountId, runId: out.runId };
    if (t.mode !== "sandbox") await writeRunStatus(writerPool, { ...at, from: "pending", to: "running" });
    if (o.stage !== null) await mark(t, out.runId, o.stage);
    await writeRunStatus(writerPool, { ...at, from: "running", to: "succeeded", result: { envelope: { verdict: o.verdict ?? "pass", findings: [], summary: "s" } } });
    return out.runId;
  }
  async function mark(t: World, runId: string, stage: Exclude<Stage, null>): Promise<void> {
    if (t.mode === "sandbox") return recordRunStage(writerPool, { accountId: t.a.accountId, runId, stage });
    // A local runner sends a stage event (it has no "unknown", having no detect command); the platform projects it.
    if (stage === "deps_install_unknown") throw new Error("a runner never marks this");
    await withTenant(writerPool, t.a.accountId, async (c) => projectRunnerProgress(c, { accountId: t.a.accountId, runId, stored: [{ type: "stage", stage, seq: 1, ts: new Date().toISOString() } as never] }));
  }
  const unrecorded = async (runId: string): Promise<boolean> => (await admin.query(`SELECT ${installUnrecordedSql("a")} AS u FROM agent_runs a WHERE a.id = $1`, [runId])).rows[0]!.u as boolean;
  const stages = async (runId: string): Promise<string[]> => (await admin.query("SELECT payload->>'stage' AS s FROM run_events WHERE run_id = $1 AND kind = 'run.stage' ORDER BY seq", [runId])).rows.map((r) => r.s as string);
  // Only the verdict's own reason: a local runner's run also carries the gate's runner reasons, which are not about this.
  const gate = async (t: World, role = "code-reviewer") => reviewerReasons([role as "code-reviewer"], await loadRunsOnSha(writerPool, t.a.accountId, t.w, HEAD)).filter((r) => r.startsWith("verdict_"));
  const read = (t: World, runId: string) => t.advance.advanceRunOutcome(t.a.accountId, runId);
  const ROLES = ["code-reviewer", "security-reviewer", "acceptance-tester", "debater"];

  describe.each(["sandbox", "runner_local"] as const)("in %s mode", (mode) => {
    it.each(ROLES)("a %s pass is not counted: no verdict to the driver, not a pass at the gate, one stored no-verdict end", async (role) => {
      const t = await world(mode);
      const run = await ended(t, { role, stage: "deps_install_failed" });
      expect(await stages(run)).toEqual(["deps_install_failed", "pass_not_counted"]);
      expect(await read(t, run)).toMatchObject({ status: "succeeded", done: true, envelope: null, failureReason: "deps_install_failed" });
      expect(await t.listed()).toEqual([{ role, runId: run, attempt: 0, noVerdictEnds: 1 }]);
      expect(await gate(t, role)).toEqual([`verdict_not_pass_${role.replace("-", "_")}`]);
    });

    it("the re-run in a fresh sandbox counts when its install worked; a second failed one is the second end", async () => {
      const good = await world(mode);
      await ended(good, { stage: "deps_install_failed" });
      const again = await ended(good, { attempt: 1, stage: "deps_installed" });
      expect(await good.listed()).toEqual([{ role: "code-reviewer", runId: again, attempt: 1, noVerdictEnds: 1 }]);
      expect((await read(good, again)).envelope).toMatchObject({ verdict: "pass" });
      expect(await gate(good)).toEqual([]);

      const bad = await world(mode);
      await ended(bad, { stage: "deps_install_failed" });
      const second = await ended(bad, { attempt: 1, stage: "deps_install_failed" });
      expect(await bad.listed()).toEqual([{ role: "code-reviewer", runId: second, attempt: 1, noVerdictEnds: 2 }]);
      expect(await gate(bad)).toEqual(["verdict_not_pass_code_reviewer"]);
    });

    it("needs-fix from such a run still counts", async () => {
      const t = await world(mode);
      const run = await ended(t, { stage: "deps_install_failed", verdict: "needs-fix" });
      expect(await stages(run)).toEqual(["deps_install_failed"]);
      expect((await read(t, run)).envelope).toMatchObject({ verdict: "needs-fix" });
      expect((await t.listed())[0]!.noVerdictEnds).toBe(0);
    });
  });

  it.each([
    ["nothing to install", "deps_none"],
    ["an install that worked", "deps_installed"],
  ] as const)("a cloud pass counts after %s", async (_name, stage) => {
    const t = await world();
    const run = await ended(t, { stage });
    expect(await stages(run)).toEqual([stage]);
    expect((await read(t, run)).envelope).toMatchObject({ verdict: "pass" });
    expect(await gate(t)).toEqual([]);
  });

  it("the causes a runner may send are the platform's own that are found before a model runs", () => {
    expect([...RUNNER_DEPS_CAUSES].sort()).toEqual(Object.keys(DEPS_CAUSE_WORDS).filter((c) => !afterModelCause(c)).sort());
    // The one cause found after the model ran is the platform's own reading of the sandbox: a runner cannot send it.
    expect(Object.keys(DEPS_CAUSE_WORDS).filter(afterModelCause)).toEqual(["review_commit_unconfirmed"]);
    expect(RunnerStage.safeParse("review_commit_unconfirmed").success).toBe(false);
  });

  it("a local runner's pass counts after nothing to install, and the merge gate has its mark", async () => {
    const t = await world("runner_local");
    const run = await ended(t, { stage: "deps_none" });
    expect(await stages(run)).toEqual(["deps_none"]);
    expect((await read(t, run)).envelope).toMatchObject({ verdict: "pass" });
    expect(await unrecorded(run)).toBe(false);
  });

  it("a local runner's run with no mark is what the merge gate holds", async () => {
    const t = await world("runner_local");
    expect(await unrecorded(await ended(t, { stage: null }))).toBe(true);
  });

  it("a local runner's pass with a fixed install cause does not count, and is read with the cause, so it is not run again", async () => {
    const t = await world("runner_local");
    const run = await ended(t, { stage: "deps_yarn" });
    expect(await stages(run)).toEqual(["deps_install_failed", "deps_yarn", "pass_not_counted"]);
    expect(await read(t, run)).toMatchObject({ status: "succeeded", done: true, envelope: null, failureReason: "deps_yarn" });
    expect(await gate(t)).toEqual(["verdict_not_pass_code_reviewer"]);
    const stored = (await admin.query(`SELECT ${runDepsCauseSql("a.id", "a.account_id")} AS cause FROM agent_runs a WHERE a.id = $1`, [run])).rows[0]!.cause;
    expect(stored).toBe("deps_yarn");
  });

  it("a cloud run that ended for a fixed install cause is read with that cause, so it is not run again", async () => {
    const t = await world();
    const out = await t.advance.advanceStartRun({ accountId: t.a.accountId, workItemId: t.w, haltEpoch: 0, step: `review:${HEAD}:code-reviewer`, role: "code-reviewer", prompt: "review it", clone: true, headSha: HEAD, expectedExecutionMode: t.mode });
    if (!out.ok) throw new Error(out.reason);
    await writeRunStatus(writerPool, { accountId: t.a.accountId, runId: out.runId, from: "pending", to: "running" });
    await writeRunStatus(writerPool, { accountId: t.a.accountId, runId: out.runId, from: "running", to: "failed", failureReason: "deps_yarn" });
    expect(await read(t, out.runId)).toMatchObject({ status: "failed", done: true, envelope: null, failureReason: "deps_yarn" });
  });

  it("a cloud pass with no install mark at all does not count, and the reason says it could not be told", async () => {
    const t = await world();
    const run = await ended(t, { stage: null });
    expect(await stages(run)).toEqual(["pass_not_counted"]);
    expect(await read(t, run)).toMatchObject({ envelope: null, failureReason: "deps_install_unknown" });
    expect(await gate(t)).toEqual(["verdict_not_pass_code_reviewer"]);
  });

  it("a local runner's pass with no mark still counts as a verdict: only the merge gate holds the automatic merge", async () => {
    const t = await world("runner_local");
    const run = await ended(t, { stage: null });
    expect(await stages(run)).toEqual([]);
    expect((await read(t, run)).envelope).toMatchObject({ verdict: "pass" });
    expect(await gate(t)).toEqual([]);
  });

  it("an install check that never answered: the pass does not count either, and the reason says it could not be told", async () => {
    const t = await world("sandbox");
    const run = await ended(t, { stage: "deps_install_unknown" });
    expect(await stages(run)).toEqual(["deps_install_unknown", "pass_not_counted"]);
    expect(await read(t, run)).toMatchObject({ envelope: null, failureReason: "deps_install_unknown" });
    expect(await gate(t)).toEqual(["verdict_not_pass_code_reviewer"]);
    expect((await t.listed())[0]!.noVerdictEnds).toBe(1);
  });

  it("a run that ended before this rule (a failed install, a pass, no mark) keeps its pass everywhere", async () => {
    const t = await world();
    // What the earlier writer left: the install mark, the status move and the envelope, and nothing else. The first mark stands in for that writer, which marked nothing on the pass.
    const run = await ended(t, { stage: "deps_installed" });
    await recordRunStage(writerPool, { accountId: t.a.accountId, runId: run, stage: "deps_install_failed" });
    expect(await stages(run)).toEqual(["deps_installed", "deps_install_failed"]);
    expect((await read(t, run)).envelope).toMatchObject({ verdict: "pass" });
    expect(await t.listed()).toEqual([{ role: "code-reviewer", runId: run, attempt: 0, noVerdictEnds: 0 }]);
    expect(await gate(t)).toEqual([]);
  });

  it("only a reviewer is marked: an executor's run is left as it is", async () => {
    const t = await world();
    const run = randomUUID();
    await insertAgentRun(writerPool, { id: run, accountId: t.a.accountId, workItemId: t.w, role: "executor", runtime: "production", headSha: HEAD });
    await writeRunStatus(writerPool, { accountId: t.a.accountId, runId: run, from: "pending", to: "running" });
    await recordRunStage(writerPool, { accountId: t.a.accountId, runId: run, stage: "deps_install_failed" });
    await writeRunStatus(writerPool, { accountId: t.a.accountId, runId: run, from: "running", to: "succeeded", result: { envelope: { verdict: "pass" } } });
    expect(await stages(run)).toEqual(["deps_install_failed"]);
  });

  it("a person's Retry of an uncounted review is allowed (it is not an answer)", async () => {
    const t = await world();
    const run = await ended(t, { stage: "deps_install_failed" });
    const out = await t.retry.performRetryRun(await press(t.a, run));
    expect(out).toMatchObject({ result: "done" });
    const counted = await world();
    const answered = await ended(counted, { stage: "deps_installed" });
    expect(await counted.retry.performRetryRun(await press(counted.a, answered))).toEqual({ result: "refused", errorCode: "retry_has_verdict" });
  });
});
