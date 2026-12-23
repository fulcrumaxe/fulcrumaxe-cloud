import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PREVIEW_WORKDIR, insertAgentRun, recordBuildBranch, startAgentRun, writeRunStatus, type ExecutionRun, type ExecutionTarget, type ExecutionTargetRegistry, type StartAgentRunInput } from "@fx/runner";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { createAdvanceModule } from "../src/advance.js";
import { getRun } from "@fx/core/src/runs/read.js";
import { createRunActionFacade, type PerformResult } from "../src/runActions.js";
import { createRetryModule, type RetrySeatConfig } from "../src/retry.js";
import { loadRunsOnSha, reviewerReasons } from "../../pipeline/src/build/mergeGate.js";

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
      starter: { start: async (input: StartAgentRunInput) => ({ runId: (await startAgentRun(writerPool, registry, input)).id }) },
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

  it.each([
    ["fail", { verdict: "fail" }],
    ["unverifiable", { verdict: "unverifiable" }],
    // The gate counts a reviewer that could not run the tests as the `fail` it wrote, so it is an answer.
    ["could not run the tests", { verdict: "fail", environment_failure: true }],
  ])("an answer of %s is a verdict too", async (_name, envelope) => {
    const t = await world();
    const first = await reviewed(t, "code-reviewer", `review:${HEAD}:code-reviewer`, "succeeded");
    await answered(first, envelope);
    expect(await retryOf(t, first)).toEqual({ result: "refused", errorCode: "retry_has_verdict" });
  });

  it.each([
    ["no answer", null],
    ["no verdict in it", { summary: "x" }],
    ["an empty verdict", { verdict: "" }],
    ["an unreadable verdict", { verdict: "looks good" }],
  ])("a succeeded review with %s gave none, so it is retried", async (_name, envelope) => {
    const t = await world();
    const first = await reviewed(t, "code-reviewer", `review:${HEAD}:code-reviewer`, "succeeded");
    await answered(first, envelope);
    idOf(await retryOf(t, first));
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
