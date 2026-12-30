import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PREVIEW_WORKDIR, insertAgentRun, recordBuildBranch, startAgentRun, writeRunStatus, type ExecutionRun, type ExecutionTarget, type ExecutionTargetRegistry } from "@fx/runner";
import { continuationStartInput } from "../src/continuation.js";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { createAdvanceModule } from "../src/advance.js";
import { getRun } from "@fx/core/src/runs/read.js";
import { createRunActionFacade, type PerformResult } from "../src/runActions.js";
import { createRunStarter } from "../src/starter.js";
import { createRetryModule, type RetrySeatConfig } from "../src/retry.js";
import { environmentRestartSpent } from "@fx/core/src/runActions/retryKind.js";
import { loadRunsOnSha, reviewerReasons } from "../../pipeline/src/build/mergeGate.js";
import { AUTO_CONTINUE_HASH, continuationKey } from "../../pipeline/src/build/continuation.js";

/**
 * [pg] A person's Retry of a pipeline run: the start it makes is the pipeline's own (checkout, head, placement), its result counts for the same head and
 * round only, and it is refused where it would be useless.
 */
describe("retry of a pipeline run [pg]", { timeout: 60_000 }, () => {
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
  const OTHER = "b".repeat(40);
  const ROLES = ["code-reviewer", "security-reviewer", "acceptance-tester"];
  let nextNumber = 9100;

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
    return { a, w, issue, admitted, advance, retry, who, listed, mode, github, registry };
  }
  type World = Awaited<ReturnType<typeof world>>;

  /** One start exactly as the review step asks for it, ended `failed`. */
  async function reviewed(t: World, role = "code-reviewer", step = `review:${HEAD}:${role}`, end: "failed" | "succeeded" = "failed"): Promise<string> {
    const out = await t.advance.advanceStartRun({ accountId: t.a.accountId, workItemId: t.w, haltEpoch: 0, step, role, prompt: `review it (${role})`, clone: true, headSha: HEAD, expectedExecutionMode: t.mode });
    if (!out.ok) throw new Error(out.reason);
    // A runner's run is still queued: the runner claims it before it can end.
    if (t.mode !== "sandbox") await writeRunStatus(writerPool, { accountId: t.a.accountId, runId: out.runId, from: "pending", to: "running" });
    await writeRunStatus(writerPool, { accountId: t.a.accountId, runId: out.runId, from: "running", to: end });
    return out.runId;
  }
  async function press(a: SeedRefs, runId: string): Promise<string> {
    const row = await withTenant(appPool, a.accountId, a.userId, undefined, async (c) => (await c.query("SELECT * FROM run_action_request('retry_run', $1, NULL, $2)", [runId, "h".repeat(64)])).rows[0]);
    expect(await createRunActionFacade(writerPool, {} as ExecutionTargetRegistry).claimRunAction(row.action_id, 600)).not.toBeNull();
    return row.action_id;
  }
  const retryOf = async (t: World, runId: string): Promise<PerformResult> => t.retry.performRetryRun(await press(t.a, runId));
  const idOf = (out: PerformResult): string => {
    if (out.result !== "done") throw new Error(JSON.stringify(out));
    return (out.outcome as { run_id: string }).run_id;
  };
  const children = async (runId: string) => (await admin.query("SELECT id FROM agent_runs WHERE parent_run_id = $1", [runId])).rows.length;
  const event = (t: World, kind: string, head: string, pr = 12) =>
    admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key) VALUES ($1, $2, $3, 'x', $4, $5, $6)", [t.a.accountId, t.w, kind, head, pr, randomUUID()]);

  it.each(ROLES)("a retried %s run is started with what the first start had: same checkout, head, limits and spend", async (role) => {
    const t = await world();
    const first = await reviewed(t, role);
    const second = idOf(await retryOf(t, first));
    const [a, b] = [t.admitted[0]!, t.admitted[1]!];
    expect(b.id).toBe(second);
    expect(b).toMatchObject({ workdir: PREVIEW_WORKDIR, cloneRepo: { owner: "acme", name: "widgets" }, headSha: HEAD, parentRunId: first });
    // Whatever the first start carried, the retry carries: only the new run's id, its parent and the escalated model differ.
    const differing = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => JSON.stringify(a[k as keyof ExecutionRun]) !== JSON.stringify(b[k as keyof ExecutionRun]));
    expect(differing.sort()).toEqual(["id", "model", "parentRunId"]);
    const rows = (await admin.query("SELECT head_sha, execution_mode, spec_version_id, dispatch_repo_id, dispatch_pr_number FROM agent_runs WHERE id = ANY($1::uuid[])", [[first, second]])).rows;
    expect(rows[0]).toEqual(rows[1]);
  });

  // Every way a reviewer is started. The change is stacked on `fx/issue-6`, and the prompt names no base (as a delta review's does), so only what is kept
  // with the run can carry it. A start that drops it would check the change against the default branch, or not at all.
  it.each(ROLES)("a stacked %s review keeps its base branch however it is started again", async (role) => {
    const t = await world();
    const STACK = "fx/issue-6";
    const start = async (step: string) => {
      const out = await t.advance.advanceStartRun({ accountId: t.a.accountId, workItemId: t.w, haltEpoch: 0, step, role, prompt: "review it", clone: true, headSha: HEAD, reviewBase: STACK, expectedExecutionMode: t.mode });
      if (!out.ok) throw new Error(out.reason);
      return out.runId;
    };
    const end = (runId: string) => writeRunStatus(writerPool, { accountId: t.a.accountId, runId, from: "running", to: "failed" });
    const continued = async (runId: string) => {
      const resolveRunSeat = async () => ({ ok: true as const, seat: seatFor(t.a.repoId) });
      const input = await continuationStartInput({ pool: writerPool, resolveRunSeat: resolveRunSeat as never }, t.a.accountId, runId, "reviewer");
      if ("refused" in input) throw new Error(input.refused);
      // What the pipeline's continue adds to the input: the account, the item, the role and the run it continues.
      return (await startAgentRun(writerPool, t.registry, { ...input, accountId: t.a.accountId, workItemId: t.w, role: role as never, parentRunId: runId })).id;
    };
    const again = async (runId: string) => idOf(await retryOf(t, runId));

    const paths: Array<[string, () => Promise<string>]> = [];
    const first = await start(`review:${HEAD}:${role}`);
    await end(first);
    let last = first;
    paths.push(
      ["first start", async () => first],
      ["retry", async () => again(first)],
      ["retry of a retry", async () => again(last)],
      ["continuation", async () => continued(last)],
      ["retry of a continuation", async () => again(last)],
      ["continuation of a continuation's retry", async () => continued(last)],
      ["re-review after a fix round", async () => start(`review:${HEAD}:${role}:rr1`)],
      ["delta review", async () => start(`delta:${HEAD}:${role}`)],
      // A person's Retry refuses a delta review (`retry_delta`); continuing one is the way it starts again.
      ["continuation of a delta review", async () => continued(last)],
    );
    for (const [name, path] of paths) {
      const id = await path();
      const run = t.admitted.find((r) => r.id === id);
      expect(run?.cloneRepo?.reviewBase, name).toBe(STACK);
      if (name !== "first start") await end(id);
      last = id;
    }
  });

  it("a failed build of an item with no issue is retried on its own fx/<work item id>-g1 branch: a run branch's shape that names no run", async () => {
    const t = await world();
    await admin.query("UPDATE work_items SET gh_number = NULL, stage = 'in_progress' WHERE id = $1", [t.w]);
    const branch = `fx/${t.w}-g1`;
    const out = await t.advance.advanceStartRun({ accountId: t.a.accountId, workItemId: t.w, haltEpoch: 0, step: "build:1", role: "executor", prompt: "build it", clone: true, buildBranch: branch, fixedBranch: branch, expectedExecutionMode: t.mode });
    if (!out.ok) throw new Error(out.reason);
    await writeRunStatus(writerPool, { accountId: t.a.accountId, runId: out.runId, from: "running", to: "failed" });
    const again = idOf(await retryOf(t, out.runId));
    expect(t.github.asked).toEqual([branch]);
    expect((await admin.query("SELECT payload->>'branch' AS b FROM run_events WHERE run_id = $1 AND kind = 'build.branch'", [again])).rows).toEqual([{ b: branch }]);
  });

  it("on the local runner the retried review is queued with what the first had, and counts the same way", async () => {
    const t = await world("runner_local");
    const first = await reviewed(t);
    const second = idOf(await retryOf(t, first));
    const [a, b] = [t.admitted[0]!, t.admitted[1]!];
    const differing = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => JSON.stringify(a[k as keyof ExecutionRun]) !== JSON.stringify(b[k as keyof ExecutionRun]));
    expect(differing.sort()).toEqual(["id", "model", "parentRunId"]);
    expect((await admin.query("SELECT execution_mode, head_sha FROM agent_runs WHERE id = $1", [second])).rows[0]).toEqual({ execution_mode: "runner_local", head_sha: HEAD });
    expect((await t.listed()).map((r) => r.runId)).toEqual([second]);
  });

  it("a retried review that had left a note gets it again, numbered, and cannot pass without answering it; the run is read as the review's last", async () => {
    const t = await world();
    const started = await t.advance.advanceStartRun({ accountId: t.a.accountId, workItemId: t.w, haltEpoch: 0, step: `review:${HEAD}:code-reviewer`, role: "code-reviewer", prompt: "review it", clone: true, headSha: HEAD, expectedExecutionMode: t.mode });
    if (!started.ok) throw new Error(started.reason);
    expect((await t.advance.advanceRunOutcome(t.a.accountId, started.runId)).lastRun).toBeUndefined();
    const note = { findings: ["the total is wrong"], open: ["migration not run"], checked: [] };
    await writeRunStatus(writerPool, { accountId: t.a.accountId, runId: started.runId, from: "running", to: "timed_out", result: { envelope: { verdict: "checkpoint", note } } });

    const second = idOf(await retryOf(t, started.runId));
    const input = (await admin.query<{ payload: { prompt: string; meta: Record<string, unknown> } }>("SELECT payload FROM run_events WHERE run_id = $1 AND kind = 'run.input'", [second])).rows[0]!.payload;
    expect(input.prompt).toContain("O1: migration not run");
    expect(input.prompt).toContain("F1: the total is wrong");
    expect(input.prompt).toContain("this is the last run of this review");
    expect(input.meta).toMatchObject({ continuation_base_run_id: started.runId, note_shown: ["O1", "F1"] });
    expect((await t.advance.advanceRunOutcome(t.a.accountId, second)).lastRun).toBe(true);

    await writeRunStatus(writerPool, { accountId: t.a.accountId, runId: second, from: "running", to: "succeeded", result: { envelope: { verdict: "pass", findings: [], summary: "fine", refuted: [{ id: "F1", reason: "it is right" }] } } });
    expect((await admin.query<{ v: string }>("SELECT envelope->>'verdict' AS v FROM agent_runs WHERE id = $1", [second])).rows[0]!.v).toBe("review_incomplete");
  });

  it("after the second run timed out too, Continue the review finds that run and starts nothing; after a Retry of it, the same press finds the retry, which counts", async () => {
    const t = await world();
    const role = "code-reviewer";
    const started = await t.advance.advanceStartRun({ accountId: t.a.accountId, workItemId: t.w, haltEpoch: 0, step: `review:${HEAD}:${role}`, role, prompt: "review it", clone: true, headSha: HEAD, expectedExecutionMode: t.mode });
    if (!started.ok) throw new Error(started.reason);
    const note = { findings: [], open: ["migration not run"], checked: [] };
    await writeRunStatus(writerPool, { accountId: t.a.accountId, runId: started.runId, from: "running", to: "timed_out", result: { envelope: { verdict: "checkpoint", note } } });
    // The pipeline's one continuation, under the key `continueAfterLimit` gives it.
    const resolveRunSeat = async () => ({ ok: true as const, seat: seatFor(t.a.repoId) });
    const input = await continuationStartInput({ pool: writerPool, resolveRunSeat: resolveRunSeat as never }, t.a.accountId, started.runId, "reviewer");
    if ("refused" in input) throw new Error(input.refused);
    const second = (await startAgentRun(writerPool, t.registry, { ...input, accountId: t.a.accountId, workItemId: t.w, role, parentRunId: started.runId, idempotency: { key: continuationKey(started.runId), requestHash: AUTO_CONTINUE_HASH } })).id;
    await writeRunStatus(writerPool, { accountId: t.a.accountId, runId: second, from: "running", to: "timed_out" });

    const before = t.admitted.length;
    await goOn(t);
    expect(await reviewStepFor(t, [role])).toEqual({ [role]: second });
    expect(t.admitted.length).toBe(before);

    const third = idOf(await retryOf(t, second));
    await goOn(t);
    expect(await reviewStepFor(t, [role])).toEqual({ [role]: third });
    expect(t.admitted.length).toBe(before + 1);
    await writeRunStatus(writerPool, { accountId: t.a.accountId, runId: third, from: "running", to: "succeeded", result: { envelope: { verdict: "pass", findings: [], summary: "ran it", answered: [{ id: "O1", checked: true, result: "ran" }] } } });
    expect(await reviewStepFor(t, [role])).toEqual({ [role]: third });
    // Stored by the writer with the note's answer read into it, and it is a pass. (The gate's own rules about a test run's install record are not this test's.)
    expect((await admin.query<{ v: string }>("SELECT envelope->>'verdict' AS v FROM agent_runs WHERE id = $1", [third])).rows[0]!.v).toBe("pass");
    await admin.query("DELETE FROM run_events WHERE run_id = $1 AND kind = 'run.stage' AND payload ->> 'stage' = 'pass_not_counted'", [third]);
    expect(await gate(t)).toEqual([]);
  });

  it("a run that replaced a lost one and was told it is the last is read so from the run itself", async () => {
    const t = await world();
    const out = await t.advance.advanceStartRun({ accountId: t.a.accountId, workItemId: t.w, haltEpoch: 0, step: `review:${HEAD}:code-reviewer:s1`, role: "code-reviewer", prompt: "review it", clone: true, headSha: HEAD, lastReviewRun: true, expectedExecutionMode: t.mode });
    if (!out.ok) throw new Error(out.reason);
    expect((await t.advance.advanceRunOutcome(t.a.accountId, out.runId)).lastRun).toBe(true);
    // Lost, and the person told: their press may start a new review. Out of time, or with something noted before it, it stays the last.
    const lastRun = async () => (await t.advance.advanceRunOutcome(t.a.accountId, out.runId)).lastRun;
    await admin.query("UPDATE agent_runs SET status = 'failed' WHERE id = $1", [out.runId]);
    expect(await lastRun()).toBe(true);
    await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'escalated', 'reviewer_no_verdict', $3, 41, $4)", [t.a.accountId, t.w, HEAD, randomUUID()]);
    expect(await lastRun()).toBeUndefined();
    await admin.query("UPDATE agent_runs SET status = 'timed_out' WHERE id = $1", [out.runId]);
    expect(await lastRun()).toBe(true);
    await admin.query("UPDATE agent_runs SET status = 'failed', envelope = $2::jsonb WHERE id = $1", [out.runId, JSON.stringify({ note: { findings: [], open: ["not run"], checked: [] } })]);
    expect(await lastRun()).toBeUndefined();
    const parent = randomUUID();
    await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, 'code-reviewer', 'production', 'timed_out', $4::jsonb, $5)", [parent, t.a.accountId, t.w, JSON.stringify({ note: { findings: [], open: ["not run"], checked: [] } }), HEAD]);
    await admin.query("UPDATE agent_runs SET parent_run_id = $2 WHERE id = $1", [out.runId, parent]);
    expect(await lastRun()).toBe(true);
  });

  it("the review listing counts the retry under the run it retried: that head and round only", async () => {
    const t = await world();
    const first = await reviewed(t);
    const second = idOf(await retryOf(t, first));
    expect(await t.listed()).toEqual([{ role: "code-reviewer", runId: second, attempt: 0, noVerdictEnds: 1 }]);
    expect(await t.listed(OTHER)).toEqual([]);
    expect(await t.listed(HEAD, 1)).toEqual([]);
    // A retry of the retry still belongs to the same review.
    await writeRunStatus(writerPool, { accountId: t.a.accountId, runId: second, from: "running", to: "failed" });
    const third = idOf(await retryOf(t, second));
    expect((await t.listed())[0]!.runId).toBe(third);
    expect(t.admitted[2]).toMatchObject({ workdir: PREVIEW_WORKDIR, headSha: HEAD });
  });

  it("a later round's retry counts in that round, not the first", async () => {
    const t = await world();
    const first = await reviewed(t, "code-reviewer", `review:${HEAD}:code-reviewer:rr1`);
    const second = idOf(await retryOf(t, first));
    expect((await t.listed(HEAD, 1)).map((r) => r.runId)).toEqual([second]);
    expect(await t.listed(HEAD, 0)).toEqual([]);
  });

  it.each([
    ["the pull request's head moved", async (t: World) => void (await event(t, "pr_head_pushed", OTHER))],
    ["a review of a newer head started", async (t: World) => void (await insertKeyed(t, `review:${OTHER}:code-reviewer`, "code-reviewer", OTHER))],
    ["a later review round started", async (t: World) => void (await insertKeyed(t, `review:${HEAD}:security-reviewer:rr1`, "security-reviewer", HEAD))],
    ["a fix round started on the head", async (t: World) => void (await insertKeyed(t, `fix:${HEAD}:${randomUUID()}`, "executor", HEAD))],
    ["the change merged", async (t: World) => void (await event(t, "merged_by_gate", HEAD))],
  ])("refused retry_moved_on once %s: nothing starts", async (_name, move) => {
    const t = await world();
    const first = await reviewed(t);
    await move(t);
    const before = t.admitted.length;
    expect(await retryOf(t, first)).toEqual({ result: "refused", errorCode: "retry_moved_on" });
    expect(t.admitted.length).toBe(before);
    expect(await children(first)).toBe(0);
  });

  it("a retry never replaces a newer answer of the same role on the head", async () => {
    const t = await world();
    const first = await reviewed(t);
    const newer = await reviewed(t, "code-reviewer", `review:${HEAD}:code-reviewer:s1`, "succeeded");
    expect(await retryOf(t, first)).toEqual({ result: "refused", errorCode: "retry_newer_run" });
    expect((await t.listed())[0]!.runId).toBe(newer);
  });

  it("two presses at once start one run", async () => {
    const t = await world();
    const first = await reviewed(t);
    // One live action per run, so two presses are one action; its two performers (the kick and the sweep) answer with the same run.
    const [one, two] = [await press(t.a, first), await withTenant(appPool, t.a.accountId, t.a.userId, undefined, async (c) => (await c.query("SELECT * FROM run_action_request('retry_run', $1, NULL, $2)", [first, "h".repeat(64)])).rows[0].action_id as string)];
    expect(two).toBe(one);
    const out = await Promise.all([t.retry.performRetryRun(one), t.retry.performRetryRun(two)]);
    expect(idOf(out[0])).toBe(idOf(out[1]));
    expect(await children(first)).toBe(1);
  });

  /** The run succeeded and stored this as its answer (null: none). */
  async function answered(runId: string, envelope: unknown): Promise<void> {
    await admin.query("UPDATE agent_runs SET status = 'succeeded', envelope = $2::jsonb WHERE id = $1", [runId, envelope === null ? null : JSON.stringify(envelope)]);
  }
  /** Why the merge gate would not clear this head on the code reviewer. */
  const gate = async (t: World) => reviewerReasons(["code-reviewer"], await loadRunsOnSha(writerPool, t.a.accountId, t.w, HEAD));

  const GATED = [...ROLES, "debater"];
  it.each(GATED.flatMap((role) => [[role, "needs-fix"], [role, "pass"]]))("a %s run that answered %s is never retried", async (role, verdict) => {
    const t = await world();
    const first = await reviewed(t, role, `review:${HEAD}:${role}`, "succeeded");
    await answered(first, { verdict });
    const before = t.admitted.length;
    expect(await retryOf(t, first)).toEqual({ result: "refused", errorCode: "retry_has_verdict" });
    expect([t.admitted.length, await children(first)]).toEqual([before, 0]);
    expect(await read(t, first)).toMatchObject({ retry_offered: false });
  });

  /** Every form a finished review's answer can take that is not the three words. */
  const ANSWERS: Array<[string, unknown]> = [
    ["fail", { verdict: "fail" }],
    ["unverifiable", { verdict: "unverifiable" }],
    ["needs_fix", { verdict: "needs_fix" }],
    ["NEEDS-FIX", { verdict: "NEEDS-FIX" }],
    ["Fail", { verdict: "Fail" }],
    ["changes-requested", { verdict: "changes-requested" }],
    ["looks good", { verdict: "looks good" }],
    ["a number", { verdict: 0 }],
    ["an empty word with findings", { verdict: "", findings: ["a.ts:1 - wrong"] }],
    ["findings and no word", { findings: ["a.ts:1 - wrong"] }],
    ["findings as one text", { findings: "a.ts:1 - wrong" }],
    ["findings as an object", { findings: { "a.ts": "wrong" } }],
  ];
  it.each(GATED.flatMap((role) => ANSWERS.map(([name, envelope]) => [role, name, envelope] as const)))("a %s answer of %s is an answer: never retried", async (role, _name, envelope) => {
    const t = await world();
    const first = await reviewed(t, role, `review:${HEAD}:${role}`, "succeeded");
    await answered(first, envelope);
    expect(await retryOf(t, first)).toEqual({ result: "refused", errorCode: "retry_has_verdict" });
    expect(await read(t, first)).toMatchObject({ retry_offered: false });
    expect(await children(first)).toBe(0);
  });

  it.each([
    ["nothing", null],
    ["no verdict and no findings", { summary: "x" }],
    ["an empty word", { verdict: "" }],
    ["a blank word and an empty list", { verdict: "  ", findings: [] }],
    ["a null word and empty findings", { verdict: null, findings: "" }],
    ["not an object", "I think it is fine"],
  ])("a succeeded review that answered %s gave nothing, so it is retried", async (_name, envelope) => {
    const t = await world();
    const first = await reviewed(t, "code-reviewer", `review:${HEAD}:code-reviewer`, "succeeded");
    await answered(first, envelope);
    expect(idOf(await retryOf(t, first))).toBeTruthy();
  });

  // Both orders: the broken answer lands before the retry's pass, and after it.
  it.each(GATED.flatMap((role) => ANSWERS.flatMap(([name, envelope]) => [[role, name, envelope, "before"] as const, [role, name, envelope, "after"] as const])))(
    "a %s answer of %s that lands %s the retry passes holds in the gate and the listing",
    async (role, _name, envelope, order) => {
      const t = await world();
      const first = await reviewed(t, role);
      const second = idOf(await retryOf(t, first));
      await writeRunStatus(writerPool, { accountId: t.a.accountId, runId: second, from: "running", to: "succeeded" });
      const pass = () => answered(second, { verdict: "pass" });
      const late = () => answered(first, envelope);
      for (const land of order === "before" ? [late, pass] : [pass, late]) await land();
      expect(reviewerReasons([role as "code-reviewer"], await loadRunsOnSha(writerPool, t.a.accountId, t.w, HEAD))).toEqual([`verdict_not_pass_${role.replace("-", "_")}`]);
      expect((await t.listed())[0]!.runId).toBe(first);
    },
  );

  /** A person presses Approve and review / Continue the review on the item. */
  async function goOn(t: World): Promise<void> {
    await withTenant(appPool, t.a.accountId, t.a.userId, undefined, (c) => c.query("SELECT * FROM run_action_request('advance_work_item', $1, NULL, $2)", [t.w, "h".repeat(64)]));
  }
  /** The review step of the workflow that press starts: adopt what the listing names, start the reviewers it does not. */
  async function reviewStepFor(t: World, roles: readonly string[], attempt = 0): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const r of await t.listed()) if (roles.includes(r.role)) out[r.role] = r.runId;
    for (const role of roles.filter((r) => !(r in out))) {
      const s = await t.advance.advanceStartRun({ accountId: t.a.accountId, workItemId: t.w, haltEpoch: 0, step: `review:${HEAD}:${role}${attempt > 0 ? `:s${attempt}` : ""}`, role, prompt: "again", clone: true, headSha: HEAD, expectedExecutionMode: t.mode });
      if (!s.ok) throw new Error(s.reason);
      out[role] = s.runId;
    }
    return out;
  }
  const ENVIRONMENT = { verdict: "fail", environment_failure: true, summary: "the test command did not start" };
  async function ends(runId: string, envelope: unknown): Promise<void> {
    await writeRunStatus(writerPool, { accountId: (await admin.query("SELECT account_id FROM agent_runs WHERE id = $1", [runId])).rows[0].account_id, runId, from: "running", to: "succeeded" });
    await answered(runId, envelope);
  }
  const runsOf = async (t: World, role: string) => (await admin.query("SELECT id FROM agent_runs WHERE work_item_id = $1 AND role = $2", [t.w, role])).rows.length;

  it.each(GATED)("a %s that could not run the tests is refused Retry, stays listed until a person goes on, and is then started afresh: one new run, the others kept", async (role) => {
    const t = await world();
    const other = role === "code-reviewer" ? "security-reviewer" : "code-reviewer";
    const kept = await reviewed(t, other, `review:${HEAD}:${other}`, "succeeded");
    await answered(kept, { verdict: "pass" });
    const first = await reviewed(t, role, `review:${HEAD}:${role}`, "succeeded");
    await answered(first, ENVIRONMENT);
    expect(await retryOf(t, first)).toEqual({ result: "refused", errorCode: "retry_environment" });
    expect(await read(t, first)).toMatchObject({ retry_offered: false });
    // Nothing restarts by itself: with no press, the run is adopted again as it is.
    const before = t.admitted.length;
    expect(await reviewStepFor(t, [role, other])).toEqual({ [role]: first, [other]: kept });
    expect(t.admitted.length).toBe(before);
    await goOn(t);
    const again = await reviewStepFor(t, [role, other]);
    expect(again[other]).toBe(kept);
    expect(again[role]).not.toBe(first);
    expect(t.admitted.length).toBe(before + 1);
    expect(t.admitted.at(-1)).toMatchObject({ workdir: PREVIEW_WORKDIR, headSha: HEAD, cloneRepo: { owner: "acme", name: "widgets" } });
    // The step again (a replay, or a second look) starts nothing more.
    expect(await reviewStepFor(t, [role, other])).toEqual(again);
    expect(t.admitted.length).toBe(before + 1);
    // The new run is not a pass until it says so.
    const reasons = async () => reviewerReasons([role as "code-reviewer"], await loadRunsOnSha(writerPool, t.a.accountId, t.w, HEAD));
    expect(await reasons()).not.toEqual([]);
    await ends(again[role]!, { verdict: "pass" });
    expect(await reasons()).toEqual([]);
    // A caller still asking the first attempt (a step replayed after the new run ended) gets the new run, not the older one, and starts nothing.
    const replay = await t.advance.advanceStartRun({ accountId: t.a.accountId, workItemId: t.w, haltEpoch: 0, step: `review:${HEAD}:${role}`, role, prompt: "again", clone: true, headSha: HEAD, expectedExecutionMode: t.mode });
    expect(replay).toEqual({ ok: true, runId: again[role] });
    expect(t.admitted.length).toBe(before + 1);
  });

  it("a reviewer that still cannot run is started at most 3 times on one head, and only once per press", async () => {
    const t = await world();
    let run = await reviewed(t, "code-reviewer", `review:${HEAD}:code-reviewer`, "succeeded");
    await answered(run, ENVIRONMENT);
    for (let n = 2; n <= 3; n++) {
      await goOn(t);
      await admin.query("UPDATE run_action_requests SET state = 'done', finished_at = now() WHERE target_id = $1", [t.w]);
      const next = (await reviewStepFor(t, ["code-reviewer"]))["code-reviewer"]!;
      expect(next).not.toBe(run);
      await ends(next, ENVIRONMENT);
      run = next;
      // The press that started it does not start another.
      expect((await reviewStepFor(t, ["code-reviewer"]))["code-reviewer"]).toBe(run);
    }
    await goOn(t);
    expect((await reviewStepFor(t, ["code-reviewer"]))["code-reviewer"]).toBe(run);
    expect(await runsOf(t, "code-reviewer")).toBe(3);
    expect(await gate(t)).toEqual(["verdict_not_pass_code_reviewer"]);
  });

  it("after a run that gave nothing, the restart is found at the next attempt too", async () => {
    const t = await world();
    await reviewed(t);
    const second = await reviewed(t, "code-reviewer", `review:${HEAD}:code-reviewer:s1`, "succeeded");
    await answered(second, ENVIRONMENT);
    await goOn(t);
    expect(await t.listed()).toEqual([]);
    const third = (await reviewStepFor(t, ["code-reviewer"], 1))["code-reviewer"]!;
    expect(third).not.toBe(second);
    expect((await t.listed())[0]!.runId).toBe(third);
  });

  it.each(["needs-fix", "pass", "", undefined])("findings from a reviewer that could not run (word %s) still count: no restart, and no later pass hides them", async (verdict) => {
    const t = await world();
    const first = await reviewed(t, "code-reviewer", `review:${HEAD}:code-reviewer`, "succeeded");
    await answered(first, { ...ENVIRONMENT, verdict, findings: ["a.ts:1 - wrong"] });
    expect(await gate(t)).toEqual(["verdict_not_pass_code_reviewer"]);
    await goOn(t);
    expect((await reviewStepFor(t, ["code-reviewer"]))["code-reviewer"]).toBe(first);
    expect(await runsOf(t, "code-reviewer")).toBe(1);
    const later = await reviewed(t, "code-reviewer", `review:${HEAD}:code-reviewer:s1`, "succeeded");
    await answered(later, { verdict: "pass" });
    expect(await gate(t)).toEqual(["verdict_not_pass_code_reviewer"]);
    expect((await t.listed())[0]!.runId).toBe(first);
  });

  it.each([[{ findings: ["a.ts:1 - wrong"] }, 0], [{ environment_failure: true }, 0], [{ summary: "x" }, 1]])("the automatic second look counts %o as %i ends without a verdict", async (envelope, ends) => {
    const t = await world();
    await answered(await reviewed(t, "code-reviewer", `review:${HEAD}:code-reviewer`, "succeeded"), envelope);
    expect((await t.listed())[0]!.noVerdictEnds).toBe(ends);
  });

  const PASSES = ["PASS", "Pass ", "pass\n", "\t pAsS \r\n"];
  it.each(PASSES)("%j is a pass to the gate, the listing and the retry, like the exact word", async (word) => {
    const t = await world();
    const first = await reviewed(t, "code-reviewer", `review:${HEAD}:code-reviewer`, "succeeded");
    await answered(first, { verdict: word });
    expect(await gate(t)).toEqual([]);
    expect(await retryOf(t, first)).toEqual({ result: "refused", errorCode: "retry_has_verdict" });
    // A later pass does not stand in for it, and it does not hide an earlier rejection.
    const other = await world();
    const run = await reviewed(other);
    const second = idOf(await retryOf(other, run));
    await writeRunStatus(writerPool, { accountId: other.a.accountId, runId: second, from: "running", to: "succeeded" });
    await answered(second, { verdict: word });
    expect((await other.listed())[0]!.runId).toBe(second);
    await answered(run, { verdict: "needs-fix" });
    expect(await gate(other)).toEqual(["verdict_not_pass_code_reviewer"]);
    expect((await other.listed())[0]!.runId).toBe(run);
  });

  it.each(["approved", "passed", "pass.", "pass with changes", "not pass", "PA\u017fS", "pass\u00a0"])("%j is still not a pass", async (word) => {
    const t = await world();
    await answered(await reviewed(t, "code-reviewer", `review:${HEAD}:code-reviewer`, "succeeded"), { verdict: word });
    expect(await gate(t)).toEqual(["verdict_not_pass_code_reviewer"]);
  });

  it("an environment failure that wrote PASS is still no pass, and a failed run that wrote it is none either", async () => {
    const t = await world();
    await answered(await reviewed(t, "code-reviewer", `review:${HEAD}:code-reviewer`, "succeeded"), { ...ENVIRONMENT, verdict: "PASS " });
    expect(await gate(t)).toEqual(["verdict_not_pass_code_reviewer"]);
    const u = await world();
    const run = await reviewed(u);
    await admin.query("UPDATE agent_runs SET envelope = '{\"verdict\":\"PASS\"}'::jsonb WHERE id = $1", [run]);
    expect(await gate(u)).not.toEqual([]);
  });

  const spent = (t: World) => withTenant(appPool, t.a.accountId, t.a.userId, undefined, (c) => environmentRestartSpent(c, t.w));
  const stop = (t: World) => event2(t, "stopped", "reviewer_environment", HEAD);
  const event2 = (t: World, kind: string, code: string, head: string) =>
    admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key) VALUES ($1, $2, $3, $4, $5, 12, $6)", [t.a.accountId, t.w, kind, code, head, randomUUID()]);

  it("a press is spent once the reviewer that could not run has had 3 runs, until a newer commit is seen", async () => {
    const t = await world();
    for (let n = 0; n < 3; n++) {
      expect(await spent(t)).toBe(false);
      await answered(await reviewed(t, "code-reviewer", `review:${HEAD}:code-reviewer${n ? `:s${n}` : ""}`, "succeeded"), ENVIRONMENT);
      await stop(t);
    }
    expect(await spent(t)).toBe(true);
    await event2(t, "pr_head_pushed", "x", OTHER);
    expect(await spent(t)).toBe(false);
  });

  it("a press is spent when the reviewer that could not run reported findings, and not without a stop", async () => {
    const t = await world();
    await answered(await reviewed(t, "code-reviewer", `review:${HEAD}:code-reviewer`, "succeeded"), { ...ENVIRONMENT, findings: ["a.ts:1 - wrong"] });
    expect(await spent(t)).toBe(false);
    await stop(t);
    expect(await spent(t)).toBe(true);
  });

  it("in a later round, round 0 still lists its needs-fix, so a fix round comes before the reviewer starts again (what the card says)", async () => {
    const t = await world();
    const first = await reviewed(t, "code-reviewer", `review:${HEAD}:code-reviewer`, "succeeded");
    await answered(first, { verdict: "needs-fix" });
    const later = await reviewed(t, "code-reviewer", `review:${HEAD}:code-reviewer:rr1`, "succeeded");
    await answered(later, ENVIRONMENT);
    await goOn(t);
    expect((await t.listed(HEAD, 0)).map((r) => r.runId)).toEqual([first]);
    expect(await t.listed(HEAD, 1)).toEqual([]);
  });

  it("an environment failure that wrote pass is still no pass", async () => {
    const t = await world();
    const first = await reviewed(t, "code-reviewer", `review:${HEAD}:code-reviewer`, "succeeded");
    await answered(first, { ...ENVIRONMENT, verdict: "pass" });
    expect(await gate(t)).toEqual(["verdict_not_pass_code_reviewer"]);
  });

  it("a verdict that arrives between the press and the start stops the start", async () => {
    const t = await world();
    const first = await reviewed(t);
    t.github.beforeSeat = () => answered(first, { verdict: "needs-fix" });
    expect(await retryOf(t, first)).toEqual({ result: "refused", errorCode: "retry_has_verdict" });
    expect(await children(first)).toBe(0);
  });

  it("the first run's verdict landing after the retry started: the gate and the listing keep the rejection, whatever the retry says", async () => {
    const t = await world();
    const first = await reviewed(t);
    const second = idOf(await retryOf(t, first));
    await answered(second, { verdict: "pass" });
    expect(await gate(t)).toEqual([]);
    await answered(first, { verdict: "needs-fix" });
    expect(await gate(t)).toEqual(["verdict_not_pass_code_reviewer"]);
    expect((await t.listed())[0]!.runId).toBe(first);
  });

  it("the late verdict holds through a retry of a retry, and no further retry starts", async () => {
    const t = await world();
    const first = await reviewed(t);
    const second = idOf(await retryOf(t, first));
    await writeRunStatus(writerPool, { accountId: t.a.accountId, runId: second, from: "running", to: "failed" });
    const third = idOf(await retryOf(t, second));
    await answered(first, { verdict: "needs-fix" });
    await writeRunStatus(writerPool, { accountId: t.a.accountId, runId: third, from: "running", to: "failed" });
    expect(await retryOf(t, third)).toEqual({ result: "refused", errorCode: "retry_has_verdict" });
    await answered(third, { verdict: "pass" });
    expect(await gate(t)).toEqual(["verdict_not_pass_code_reviewer"]);
    expect((await t.listed())[0]!.runId).toBe(first);
  });

  it("a later round the pipeline starts itself is a new line: its pass clears the earlier rejection", async () => {
    const t = await world();
    const first = await reviewed(t, "code-reviewer", `review:${HEAD}:code-reviewer`, "succeeded");
    await answered(first, { verdict: "needs-fix" });
    const next = await reviewed(t, "code-reviewer", `review:${HEAD}:code-reviewer:rr1`, "succeeded");
    await answered(next, { verdict: "pass" });
    expect(await gate(t)).toEqual([]);
  });

  it("the pipeline's own second start waits on the retried reviewer of its round, and is refused for another round, without throwing", async () => {
    const t = await world();
    const first = await reviewed(t);
    const second = idOf(await retryOf(t, first));
    const ask = (step: string) => t.advance.advanceStartRun({ accountId: t.a.accountId, workItemId: t.w, haltEpoch: 0, step, role: "code-reviewer", prompt: "review it", clone: true, headSha: HEAD, expectedExecutionMode: t.mode });
    expect(await ask(`review:${HEAD}:code-reviewer:s1`)).toEqual({ ok: true, runId: second });
    expect(await ask(`review:${HEAD}:code-reviewer:rr1`)).toEqual({ ok: false, reason: "already_running" });
    expect(await children(first)).toBe(1);
  });

  it("a later round's retry on an item stopped for a person is refused: nothing would read it", async () => {
    const t = await world();
    const first = await reviewed(t, "code-reviewer", `review:${HEAD}:code-reviewer:rr1`);
    await admin.query("UPDATE work_items SET stage = 'needs_human' WHERE id = $1", [t.w]);
    expect(await retryOf(t, first)).toEqual({ result: "refused", errorCode: "retry_moved_on" });
  });

  /** A first build that ended failed, its branch recorded as the pipeline records it. */
  async function failedBuild(t: World, mode = "sandbox"): Promise<string> {
    const id = await insertKeyed(t, "build:v1:act", "executor", null, mode);
    await withTenant(writerPool, t.a.accountId, (c) => recordBuildBranch(c, t.a.accountId, id, `fx/issue-${t.issue}`, `fx/issue-${t.issue}`));
    return id;
  }

  it("a build that pushed nothing is retried from the base, even with another item's branch on the repository", async () => {
    const t = await world();
    const id = await failedBuild(t);
    t.github.branches.set("fx/issue-1", OTHER);
    idOf(await retryOf(t, id));
    expect(t.github.asked).toEqual([`fx/issue-${t.issue}`]);
    expect(t.admitted.at(-1)).toMatchObject({ cloneRepo: { owner: "acme", name: "widgets" } });
  });

  it("a build whose branch is on GitHub, pushed by it or by anyone else, is not retried: nothing starts", async () => {
    const t = await world();
    const id = await failedBuild(t);
    t.github.branches.set(`fx/issue-${t.issue}`, OTHER);
    expect(await retryOf(t, id)).toEqual({ result: "refused", errorCode: "retry_branch_exists" });
    expect([t.admitted.length, await children(id)]).toEqual([0, 0]);
  });

  it("a build whose branch cannot be read is not retried", async () => {
    const t = await world();
    const id = await failedBuild(t);
    t.github.down = true;
    expect(await retryOf(t, id)).toEqual({ result: "refused", errorCode: "retry_branch_unread" });
    expect(t.admitted).toEqual([]);
  });

  /** A run row under a pipeline key, ended `failed` after really running. */
  async function insertKeyed(t: World, step: string, role: string, head: string | null = null, mode = "sandbox"): Promise<string> {
    const { id } = await insertAgentRun(writerPool, {
      id: randomUUID(), accountId: t.a.accountId, workItemId: t.w, role, runtime: mode === "sandbox" ? "production" : "runner", executionMode: mode, dispatchRepoId: t.a.repoId,
      dispatchPrNumber: t.issue, ...(head === null ? {} : { headSha: head }), startPrompt: "do it", idempotency: { key: `advance:${t.w}:${step}`, requestHash: "f".repeat(64) },
    });
    await writeRunStatus(writerPool, { accountId: t.a.accountId, runId: id, from: "pending", to: "running" });
    await writeRunStatus(writerPool, { accountId: t.a.accountId, runId: id, from: "running", to: "failed" });
    return id;
  }

  it.each([
    ["executor", `fix:${HEAD}:act`, "retry_fix_round"],
    ["executor", `checkfix:${randomUUID()}`, "retry_fix_round"],
    ["project-manager", "light_spec:act", "retry_stage"],
    ["technical-architect", "panel:d:r1:technical-architect", "retry_stage"],
    ["deploy-verifier", null, "retry_stage"],
    ["check-runner", null, "retry_stage"],
    ["code-reviewer", `delta:${HEAD}:code-reviewer`, "retry_delta"],
  ])("a %s run started as %s is not retried: %s", async (role, step, code) => {
    const t = await world();
    const id = step === null ? await insertKeyed(t, "other", role) : await insertKeyed(t, step, role);
    expect(await retryOf(t, id)).toEqual({ result: "refused", errorCode: code });
    expect(t.admitted).toEqual([]);
    // The run list says so too, so the button is not drawn.
    expect((await read(t, id)).retry_offered).toBe(false);
  });

  const read = (t: World, id: string) => getRun({ pool: appPool, principal: { accountId: t.a.accountId, userId: t.a.userId, kind: "session" } } as never, id);

  it("the run list leaves the button for a review, a retry of one, and a build", async () => {
    const t = await world();
    const first = await reviewed(t);
    const second = idOf(await retryOf(t, first));
    const build = await insertKeyed(t, "build:v1:act", "executor");
    for (const id of [first, second, build]) expect(await read(t, id)).not.toHaveProperty("retry_offered");
  });

  it("a retried build clones, keeps its issue number and records the branch it pushes", async () => {
    const t = await world();
    const id = await insertKeyed(t, "build:v1:act", "executor");
    await withTenant(writerPool, t.a.accountId, (c) => recordBuildBranch(c, t.a.accountId, id, `fx/issue-${t.issue}`));
    const second = idOf(await retryOf(t, id));
    expect(t.admitted[0]).toMatchObject({ workdir: PREVIEW_WORKDIR, cloneRepo: { owner: "acme", name: "widgets" }, pr: t.issue });
    expect((await admin.query("SELECT payload->>'branch' AS b FROM run_events WHERE run_id = $1 AND kind = 'build.branch'", [second])).rows).toEqual([{ b: `fx/issue-${t.issue}` }]);
  });

  it("a build whose branch is named after its own run is not retried", async () => {
    const t = await world();
    const id = await insertKeyed(t, "build:v1:act", "executor");
    await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) SELECT $1, $2, max(seq) + 1, 'build.branch', jsonb_build_object('branch', $3::text) FROM run_events WHERE run_id = $2", [t.a.accountId, id, `fx/${id}-g1`]);
    expect(await retryOf(t, id)).toEqual({ result: "refused", errorCode: "retry_build_again" });
  });

  it("a run whose repository has since moved to the runner is not retried on the other side", async () => {
    const t = await world();
    const first = await insertKeyed(t, `review:${HEAD}:code-reviewer`, "code-reviewer", HEAD, "runner_local");
    expect(await retryOf(t, first)).toEqual({ result: "refused", errorCode: "execution_mode_changed" });
    expect(await children(first)).toBe(0);
  });
});
