import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ExecutionTargetRegistry } from "@fx/runner";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { recordStage } from "@fx/core/src/work-items/recordStage.js";
import { listDriverEvents, recordDriverEvent } from "@fx/core/src/work-items/driverEvents.js";
import type { CiGate } from "../../src/review/ciWait.js";
type CiReading = Awaited<ReturnType<CiGate["read"]>>;
import { fixRoundsStarted, maxFixRounds, recordRound } from "../../src/review/roundDecision.js";
import type { GatheredVerdict } from "../../src/review/verdicts.js";
import { createFakeExecutionTarget } from "../build/helpers/fakeExecutionTarget.js";
import { seedAccount, seedRepo, seedWorkItem } from "../build/helpers/seed.js";
import { pgHarness } from "../helpers/pgHarness.js";

/**
 * D#483 P3: one review round recorded against real Postgres. The point of the file is the live bug: an item showed
 * "ready to merge" with a needs-fix pending, because the verdicts were recorded one at a time in the order they finished
 * and a pass recorded last won. Every verdict is gathered first and recorded passes first.
 */
describe("recordRound [pg]", () => {
  const db = pgHarness();
  const HEAD = "a".repeat(40);
  /** D#598 P7b: CI has finished. The wait itself is tested in ciWait.pg.test.ts. */
  const SETTLED: CiGate = { read: async () => ({ state: "settled", reasons: [] }) };

  async function seed(): Promise<{ accountId: string; workItemId: string; registry: ExecutionTargetRegistry }> {
    const accountId = randomUUID();
    const repoId = randomUUID();
    const workItemId = randomUUID();
    await seedAccount(db.admin, accountId);
    await seedRepo(db.admin, accountId, repoId);
    await seedWorkItem(db.admin, accountId, workItemId, repoId, { ghNumber: 7 });
    for (const toStage of ["spec_ready", "in_progress", "pr_opened"] as const) {
      await withTenant(db.runWriterPool, accountId, (c) => recordStage(c, { workItemId, toStage, at: new Date(), source: "control_plane", sourceRef: `seed-${toStage}` }));
    }
    return { accountId, workItemId, registry: { sandbox: createFakeExecutionTarget().target } };
  }

  async function reviewerRun(accountId: string, workItemId: string, role: string, verdict: string): Promise<string> {
    const id = randomUUID();
    await db.admin.query(
      `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, $4, 'production', 'succeeded', $5::jsonb, $6)`,
      [id, accountId, workItemId, role, JSON.stringify({ verdict }), HEAD],
    );
    return id;
  }

  const stageOf = async (accountId: string, workItemId: string) => (await db.admin.query<{ stage: string }>("SELECT stage FROM work_items WHERE account_id = $1 AND id = $2", [accountId, workItemId])).rows[0]!.stage;
  const transitions = async (workItemId: string) =>
    (await db.admin.query<{ to_stage: string; reviewer: string | null }>("SELECT to_stage, reviewer FROM work_item_transitions WHERE work_item_id = $1 AND to_stage IN ('changes_requested', 'review_passed') ORDER BY created_at, id", [workItemId])).rows;
  const events = (accountId: string, workItemId: string) => withTenant(db.runWriterPool, accountId, (c) => listDriverEvents(c, workItemId));

  const gatherEnv = async (accountId: string, workItemId: string, spec: Array<[GatheredVerdict["role"], "pass" | "needs-fix" | "fail", boolean]>): Promise<GatheredVerdict[]> =>
    Promise.all(spec.map(async ([role, verdict, environmentFailure]) => ({ role, verdict, runId: await reviewerRun(accountId, workItemId, role, verdict), ...(environmentFailure ? { environmentFailure } : {}) })));

  const gather = async (accountId: string, workItemId: string, spec: Array<[GatheredVerdict["role"], "pass" | "needs-fix" | "fail"]>): Promise<GatheredVerdict[]> =>
    Promise.all(spec.map(async ([role, verdict]) => ({ role, verdict, runId: await reviewerRun(accountId, workItemId, role, verdict) })));

  const REQUIRED = ["code-reviewer", "acceptance-tester"] as const;

  it("every required role passed: all_passed, the item is at review_passed, and the verdicts are one driver event", async () => {
    const { accountId, workItemId, registry } = await seed();
    const verdicts = await gather(accountId, workItemId, [["code-reviewer", "pass"], ["acceptance-tester", "pass"]]);
    const out = await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, SETTLED);
    expect(out.decision).toBe("all_passed");
    expect(await stageOf(accountId, workItemId)).toBe("review_passed");
    const ev = (await events(accountId, workItemId)).filter((e) => e.kind === "review_verdicts");
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ head_sha: HEAD, pr_number: 41, reasons: ["code_reviewer_pass", "acceptance_tester_pass"] });
  });

  it.each([
    ["the needs-fix finishes first", [["code-reviewer", "needs-fix"], ["acceptance-tester", "pass"]]],
    ["the pass finishes first", [["acceptance-tester", "pass"], ["code-reviewer", "needs-fix"]]],
  ] as const)("a needs-fix and a pass on one head (%s): the item ends at changes_requested, never review_passed (the live bug)", async (_n, spec) => {
    const { accountId, workItemId, registry } = await seed();
    const verdicts = await gather(accountId, workItemId, spec.map(([r, v]) => [r, v]) as never);
    const out = await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, SETTLED);
    expect(out.decision).toBe("fix");
    expect(out.nextRound).toBe(1);
    expect(await stageOf(accountId, workItemId)).toBe("changes_requested");
    // The pass was recorded first and the needs-fix last.
    expect((await transitions(workItemId)).map((t) => t.to_stage)).toEqual(["review_passed", "changes_requested"]);
    expect(out.recorded.map((r) => `${r.role}:${r.outcome}`)).toEqual(["acceptance-tester:passed", "code-reviewer:fix_needed"]);
  });

  it("two reviewers asking for changes on one head are ONE round (the transitions are two, the rounds are counted by fix rounds started)", async () => {
    const { accountId, workItemId, registry } = await seed();
    const verdicts = await gather(accountId, workItemId, [["code-reviewer", "needs-fix"], ["acceptance-tester", "fail"]]);
    // a fail beside a needs-fix is a reviewer_fail; use two needs-fix for the round count
    const two = await gather(accountId, workItemId, [["code-reviewer", "needs-fix"], ["acceptance-tester", "needs-fix"]]);
    const out = await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: "b".repeat(40), prNumber: 41, requiredRoles: REQUIRED, verdicts: two }, SETTLED);
    expect(out.decision).toBe("fix");
    expect(out.round).toBe(0);
    expect((await transitions(workItemId)).filter((t) => t.to_stage === "changes_requested")).toHaveLength(2);
    void verdicts;
  });

  it("the round after the limit is escalated: needs_human, the escalation event, and a driver event; rounds are the fix rounds that STARTED", async () => {
    const { accountId, workItemId, registry } = await seed();
    await withTenant(db.runWriterPool, accountId, async (c) => {
      for (let i = 1; i <= maxFixRounds(); i++) await recordDriverEvent(c, accountId, { workItemId, kind: "fix_round_started", dedupeKey: `r${i}`, round: i });
    });
    expect(await fixRoundsStarted(db.runWriterPool, accountId, workItemId)).toBe(maxFixRounds());
    const verdicts = await gather(accountId, workItemId, [["code-reviewer", "needs-fix"], ["acceptance-tester", "pass"]]);
    const out = await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, SETTLED);
    expect(out.decision).toBe("escalated");
    expect(out.round).toBe(maxFixRounds());
    expect(await stageOf(accountId, workItemId)).toBe("needs_human");
    const esc = (await events(accountId, workItemId)).filter((e) => e.kind === "escalated");
    expect(esc).toHaveLength(1);
    expect(esc[0]).toMatchObject({ code: "max_fix_rounds", head_sha: HEAD });
    const domain = await db.admin.query("SELECT 1 FROM domain_events WHERE account_id = $1 AND subject_id = $2 AND type = 'work_item.needs_human'", [accountId, workItemId]);
    expect(domain.rowCount).toBe(1);
  });

  it("the third round is still allowed", async () => {
    const { accountId, workItemId, registry } = await seed();
    await withTenant(db.runWriterPool, accountId, async (c) => {
      for (const i of [1, 2]) await recordDriverEvent(c, accountId, { workItemId, kind: "fix_round_started", dedupeKey: `r${i}`, round: i });
    });
    const verdicts = await gather(accountId, workItemId, [["code-reviewer", "needs-fix"], ["acceptance-tester", "pass"]]);
    const out = await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, SETTLED);
    expect(out).toMatchObject({ decision: "fix", round: 2, nextRound: 3 });
    expect(await stageOf(accountId, workItemId)).toBe("changes_requested");
  });

  describe("a second reader of one head's verdicts", () => {
    const started = async (accountId: string, workItemId: string, rounds: number) =>
      withTenant(db.runWriterPool, accountId, async (c) => {
        for (let i = 1; i <= rounds; i++) await recordDriverEvent(c, accountId, { workItemId, kind: "fix_round_started", dedupeKey: `r${i}`, round: i });
      });
    const builder = async (accountId: string, workItemId: string, status: string): Promise<string> => {
      const id = randomUUID();
      await db.admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'executor', 'production', $4)", [id, accountId, workItemId, status]);
      return id;
    };
    const stops = async (accountId: string, workItemId: string) => (await events(accountId, workItemId)).filter((e) => e.kind === "escalated");

    it.each([["the last allowed round", maxFixRounds() - 1], ["rounds left", 0]])("%s: while its builder runs the second reader is told it is running, and nothing is escalated or counted", async (_name, before) => {
      const { accountId, workItemId, registry } = await seed();
      await started(accountId, workItemId, before);
      const verdicts = await gather(accountId, workItemId, [["code-reviewer", "needs-fix"], ["acceptance-tester", "pass"]]);
      const input = { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts };
      expect((await recordRound(db.runWriterPool, registry, input, SETTLED)).decision).toBe("fix");
      // The builder's run is on record before the fact that counts its round: both moments answer the same.
      const run = await builder(accountId, workItemId, "pending");
      expect((await recordRound(db.runWriterPool, registry, input, SETTLED)).decision).toBe("fix_running");
      await db.admin.query("UPDATE agent_runs SET status = 'running' WHERE id = $1", [run]);
      await withTenant(db.runWriterPool, accountId, (c) => recordDriverEvent(c, accountId, { workItemId, kind: "fix_round_started", dedupeKey: "this-head", round: before + 1, headSha: HEAD, runId: run }));
      expect(await recordRound(db.runWriterPool, registry, input, SETTLED)).toEqual({ decision: "fix_running", round: before + 1, recorded: [] });
      expect(await stageOf(accountId, workItemId)).toBe("changes_requested");
      expect(await stops(accountId, workItemId)).toEqual([]);
      expect(await fixRoundsStarted(db.runWriterPool, accountId, workItemId)).toBe(before + 1);
    });

    it("the look that follows a fix round which changed nothing is running: a reader of the older verdicts ends too", async () => {
      const { accountId, workItemId, registry } = await seed();
      await started(accountId, workItemId, maxFixRounds());
      const verdicts = await gather(accountId, workItemId, [["code-reviewer", "needs-fix"], ["acceptance-tester", "pass"]]);
      // A later run of the same reviewer on the same head, still at work.
      await db.admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, head_sha, created_at) VALUES ($1, $2, $3, 'code-reviewer', 'production', 'running', $4, now() + interval '1 minute')", [randomUUID(), accountId, workItemId, HEAD]);
      expect((await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, SETTLED)).decision).toBe("fix_running");
      expect(await stops(accountId, workItemId)).toEqual([]);
    });

    it("a check ordered again while the only reader decides does not take the needs-fix from it", async () => {
      const { accountId, workItemId, registry } = await seed();
      const verdicts = await gather(accountId, workItemId, [["code-reviewer", "needs-fix"], ["acceptance-tester", "pass"]]);
      await db.admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, head_sha) VALUES ($1, $2, $3, 'check-runner', 'production', 'running', $4)", [randomUUID(), accountId, workItemId, HEAD]);
      expect((await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, SETTLED)).decision).toBe("fix");
      expect(await stageOf(accountId, workItemId)).toBe("changes_requested");
    });

    it("the limit still stops at the next head that needs one round more, once the builder has finished", async () => {
      const { accountId, workItemId, registry } = await seed();
      await started(accountId, workItemId, maxFixRounds());
      await builder(accountId, workItemId, "succeeded");
      const verdicts = await gather(accountId, workItemId, [["code-reviewer", "needs-fix"], ["acceptance-tester", "pass"]]);
      expect((await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: "b".repeat(40), prNumber: 41, requiredRoles: REQUIRED, verdicts }, SETTLED)).decision).toBe("escalated");
      expect(await stageOf(accountId, workItemId)).toBe("needs_human");
    });

    it("an item already taken to a person while its builder ran is not left there when the new head passes", async () => {
      const { accountId, workItemId, registry } = await seed();
      await started(accountId, workItemId, maxFixRounds());
      const first = await gather(accountId, workItemId, [["code-reviewer", "needs-fix"], ["acceptance-tester", "pass"]]);
      await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts: first }, SETTLED);
      expect(await stageOf(accountId, workItemId)).toBe("needs_human");
      const next = await gather(accountId, workItemId, [["code-reviewer", "pass"], ["acceptance-tester", "pass"]]);
      expect((await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: "b".repeat(40), prNumber: 41, requiredRoles: REQUIRED, verdicts: next }, SETTLED)).decision).toBe("all_passed");
      expect(await stageOf(accountId, workItemId)).toBe("review_passed");
    });
  });

  // D#598 P7d. Two accounts, same input, no setting anywhere: the decision cannot depend on the account or its repo.
  it.each([["first account"], ["second account"]])("a reviewer that could not run the tests (%s): an environment failure is recorded, no code verdict, no fix round", async () => {
    const { accountId, workItemId, registry } = await seed();
    const verdicts = await gatherEnv(accountId, workItemId, [["code-reviewer", "needs-fix", false], ["acceptance-tester", "fail", true]]);
    const out = await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, SETTLED);
    expect(out.decision).toBe("environment_failure");
    expect(out.recorded).toEqual([]);
    expect(out.nextRound).toBeUndefined();
    // No verdict reached the stage: the item is where the pull request put it, and nothing says changes were requested or the review passed.
    expect(await stageOf(accountId, workItemId)).toBe("pr_opened");
    expect(await transitions(workItemId)).toEqual([]);
    const ev = await events(accountId, workItemId);
    expect(ev.filter((e) => e.kind === "fix_round_started")).toEqual([]);
    expect(ev.filter((e) => e.kind === "review_verdicts")).toEqual([]);
    expect(ev.filter((e) => e.kind === "escalated")).toEqual([]);
    const stopped = ev.filter((e) => e.kind === "stopped");
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).toMatchObject({ code: "reviewer_environment", head_sha: HEAD, pr_number: 41, reasons: ["acceptance_tester"], run_id: verdicts[1]!.runId });
    expect(await fixRoundsStarted(db.runWriterPool, accountId, workItemId)).toBe(0);
    // A replay writes nothing twice.
    const again = await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, SETTLED);
    expect(again.decision).toBe("environment_failure");
    expect((await events(accountId, workItemId)).filter((e) => e.kind === "stopped")).toHaveLength(1);
    // The reviewer a person started again on the same head still cannot run: that stop is written too.
    const more = await gatherEnv(accountId, workItemId, [["code-reviewer", "needs-fix", false], ["acceptance-tester", "fail", true]]);
    await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts: more }, SETTLED);
    expect((await events(accountId, workItemId)).filter((e) => e.kind === "stopped")).toHaveLength(2);
  });

  it("a normal needs-fix without the flag still starts a fix round (P7d changes nothing for it)", async () => {
    const { accountId, workItemId, registry } = await seed();
    const verdicts = await gatherEnv(accountId, workItemId, [["code-reviewer", "pass", false], ["acceptance-tester", "needs-fix", false]]);
    const out = await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, SETTLED);
    expect(out.decision).toBe("fix");
    expect(out.nextRound).toBe(1);
    expect(await stageOf(accountId, workItemId)).toBe("changes_requested");
  });

  it("a reviewer's fail stops the driver: changes_requested stays, no needs_human, and the stop is a driver event", async () => {
    const { accountId, workItemId, registry } = await seed();
    const verdicts = await gather(accountId, workItemId, [["code-reviewer", "pass"], ["acceptance-tester", "fail"]]);
    const out = await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, SETTLED);
    expect(out.decision).toBe("reviewer_fail");
    expect(await stageOf(accountId, workItemId)).toBe("changes_requested");
    const esc = (await events(accountId, workItemId)).filter((e) => e.kind === "escalated");
    expect(esc).toHaveLength(1);
    expect(esc[0]).toMatchObject({ code: "reviewer_fail" });
  });

  /** A reviewer run that ended without a verdict, as the runner leaves one: failed (or cancelled), no envelope. */
  async function endedRun(accountId: string, workItemId: string, role: string, status: "failed" | "cancelled"): Promise<string> {
    const id = randomUUID();
    await db.admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, $4, 'production', $5, NULL, $6)`, [id, accountId, workItemId, role, status, HEAD]);
    return id;
  }

  it("a reviewer whose runs kept ending without a verdict: nothing is recorded for it, no changes requested, and the item goes to Needs a person by name", async () => {
    const { accountId, workItemId, registry } = await seed();
    const pass = await reviewerRun(accountId, workItemId, "acceptance-tester", "pass");
    const ended = await endedRun(accountId, workItemId, "code-reviewer", "failed");
    const verdicts: GatheredVerdict[] = [
      { role: "acceptance-tester", runId: pass, verdict: "pass" },
      { role: "code-reviewer", runId: ended, verdict: "fail", noVerdict: true, endCode: "resource_limit" },
    ];
    const out = await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, SETTLED);
    expect(out.decision).toBe("reviewer_no_verdict");
    // Neither the missing verdict nor (the round being incomplete) the pass reaches the stage: never "changes requested", never "passed".
    expect(out.recorded).toEqual([]);
    expect(await transitions(workItemId)).toEqual([]);
    expect(await stageOf(accountId, workItemId)).toBe("needs_human");
    const ev = await events(accountId, workItemId);
    expect(ev.filter((e) => e.kind === "fix_round_started")).toEqual([]);
    expect(ev.filter((e) => e.kind === "escalated")).toEqual([expect.objectContaining({ code: "reviewer_no_verdict", reasons: ["code_reviewer", "resource_limit"], head_sha: HEAD, run_id: ended })]);
    expect(ev.find((e) => e.kind === "review_verdicts")!.reasons).toEqual(["acceptance_tester_pass", "code_reviewer_no_verdict"]);
    const domain = await db.admin.query("SELECT 1 FROM domain_events WHERE account_id = $1 AND subject_id = $2 AND type = 'work_item.needs_human'", [accountId, workItemId]);
    expect(domain.rowCount).toBe(1);
    // A replay writes nothing twice.
    expect((await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, SETTLED)).decision).toBe("reviewer_no_verdict");
    expect((await events(accountId, workItemId)).filter((e) => e.kind === "escalated")).toHaveLength(1);
  });

  /** An acceptance-tester run that says it could not verify two criteria here, as the live item #663 ended: a succeeded run, the word `unverifiable`, the list. */
  async function unverifiableRun(accountId: string, workItemId: string, role = "acceptance-tester"): Promise<string> {
    const id = randomUUID();
    const envelope = { verdict: "unverifiable", findings: [], summary: "4 of 5 criteria verified", unverifiable: [{ criterion: "bwrap check refuses a missing binary", reason: "nested bwrap cannot create namespaces inside this sandbox, so the test is skipped" }, { criterion: "bwrap check passes the mounts through", reason: "same: skipped" }] };
    await db.admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, $6, 'production', 'succeeded', $4::jsonb, $5)`, [id, accountId, workItemId, JSON.stringify(envelope), HEAD, role]);
    return id;
  }

  it("a reviewer that could not verify here: no verdict recorded, NO fix round, no changes requested; the item goes to Needs a person by name", async () => {
    const { accountId, workItemId, registry } = await seed();
    const pass = await reviewerRun(accountId, workItemId, "code-reviewer", "pass");
    const unverifiable = await unverifiableRun(accountId, workItemId);
    const verdicts: GatheredVerdict[] = [
      { role: "code-reviewer", runId: pass, verdict: "pass" },
      { role: "acceptance-tester", runId: unverifiable, verdict: "fail", unverifiable: true },
    ];
    const out = await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, SETTLED);
    expect(out.decision).toBe("unverifiable");
    expect(out.nextRound).toBeUndefined();
    // Neither its `fail` nor (the round being incomplete) the other reviewer's pass reaches the stage: never "changes requested", never "passed".
    expect(out.recorded).toEqual([]);
    expect(await transitions(workItemId)).toEqual([]);
    expect(await stageOf(accountId, workItemId)).toBe("needs_human");
    const ev = await events(accountId, workItemId);
    expect(ev.filter((e) => e.kind === "fix_round_started")).toEqual([]);
    expect(ev.filter((e) => e.kind === "escalated")).toEqual([expect.objectContaining({ code: "reviewer_unverifiable", reasons: ["acceptance_tester"], head_sha: HEAD, pr_number: 41, run_id: unverifiable })]);
    expect(ev.find((e) => e.kind === "review_verdicts")!.reasons).toEqual(["code_reviewer_pass", "acceptance_tester_unverifiable"]);
    expect(await fixRoundsStarted(db.runWriterPool, accountId, workItemId)).toBe(0);
    const domain = await db.admin.query("SELECT 1 FROM domain_events WHERE account_id = $1 AND subject_id = $2 AND type = 'work_item.needs_human'", [accountId, workItemId]);
    expect(domain.rowCount).toBe(1);
    // A replay writes nothing twice.
    expect((await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, SETTLED)).decision).toBe("unverifiable");
    expect((await events(accountId, workItemId)).filter((e) => e.kind === "escalated")).toHaveLength(1);
  });

  it("an `unverifiable` reviewer beside a needs-fix from the other one: the real problem still gets its fix round, and the unverifiable run's `fail` is not recorded", async () => {
    const { accountId, workItemId, registry } = await seed();
    const needsFix = await reviewerRun(accountId, workItemId, "code-reviewer", "needs-fix");
    const unverifiable = await unverifiableRun(accountId, workItemId);
    const out = await recordRound(db.runWriterPool, registry, {
      accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED,
      verdicts: [{ role: "code-reviewer", runId: needsFix, verdict: "needs-fix" }, { role: "acceptance-tester", runId: unverifiable, verdict: "fail", unverifiable: true }],
    }, SETTLED);
    expect(out).toMatchObject({ decision: "fix", nextRound: 1 });
    expect(out.recorded.map((r) => `${r.role}:${r.verdict}`)).toEqual(["code-reviewer:needs-fix"]);
    expect(await stageOf(accountId, workItemId)).toBe("changes_requested");
    expect((await events(accountId, workItemId)).filter((e) => e.kind === "escalated")).toEqual([]);
  });

  it("the same acceptance tester word without the flag (an old driver, or a list with nothing usable) is a plain fail, as it always was", async () => {
    const { accountId, workItemId, registry } = await seed();
    const verdicts = await gather(accountId, workItemId, [["code-reviewer", "pass"], ["acceptance-tester", "fail"]]);
    const out = await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, SETTLED);
    expect(out.decision).toBe("reviewer_fail");
    expect((await events(accountId, workItemId)).filter((e) => e.kind === "escalated").map((e) => e.code)).toEqual(["reviewer_fail"]);
  });

  it.each([
    ["a red check", { state: "settled", reasons: [], failed: ["unit"] } as CiReading, "fix"],
    ["green checks", { state: "settled", reasons: [], suitesRan: true, allGreen: true } as CiReading, "unverifiable"],
  ])("the code reviewer's `unverifiable` with no finding and %s: %s", async (_name, ci, decision) => {
    const { accountId, workItemId, registry } = await seed();
    const unverifiable = await unverifiableRun(accountId, workItemId, "code-reviewer");
    const tester = await reviewerRun(accountId, workItemId, "acceptance-tester", "pass");
    const verdicts: GatheredVerdict[] = [
      { role: "code-reviewer", runId: unverifiable, verdict: "fail", unverifiable: true },
      { role: "acceptance-tester", runId: tester, verdict: "pass" },
    ];
    const out = await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, { read: async () => ci });
    expect(out.decision).toBe(decision);
    if (decision === "fix") {
      expect(out).toMatchObject({ nextRound: 1, ciFailed: ["unit"] });
      expect(await stageOf(accountId, workItemId)).toBe("changes_requested");
    } else {
      expect(out.recorded).toEqual([]);
      expect(await stageOf(accountId, workItemId)).toBe("needs_human");
    }
  });

  describe("an `unverifiable` whose list cannot be read", () => {
    async function unreadRun(accountId: string, workItemId: string, role: string, list: unknown): Promise<string> {
      const id = randomUUID();
      const envelope = { verdict: "unverifiable", findings: [], summary: "s", ...(list === undefined ? {} : { unverifiable: list }) };
      await db.admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, head_sha) VALUES ($1, $2, $3, $6, 'production', 'succeeded', $4::jsonb, $5)`, [id, accountId, workItemId, JSON.stringify(envelope), HEAD, role]);
      return id;
    }

    it.each([
      ["code-reviewer", undefined],
      ["code-reviewer", ["the browser test"]],
      ["acceptance-tester", "AC4"],
    ])("from the %s (%j), with CI entirely green: a person, never changes requested and never a pass", async (role, list) => {
      const { accountId, workItemId, registry } = await seed();
      const other = role === "code-reviewer" ? "acceptance-tester" : "code-reviewer";
      const pass = await reviewerRun(accountId, workItemId, other, "pass");
      const unread = await unreadRun(accountId, workItemId, role, list);
      const verdicts = [{ role: other, runId: pass, verdict: "pass" }, { role, runId: unread, verdict: "fail", unverifiable: true }] as GatheredVerdict[];
      const out = await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, { read: async () => ({ state: "settled", reasons: [], allGreen: true, suitesRan: true }) });
      expect(out.decision).toBe("unverifiable");
      expect(out.recorded).toEqual([]);
      expect(await transitions(workItemId)).toEqual([]);
      expect(await stageOf(accountId, workItemId)).toBe("needs_human");
      expect((await events(accountId, workItemId)).filter((e) => e.kind === "escalated")).toEqual([expect.objectContaining({ code: "reviewer_unverifiable", reasons: [role.replace("-", "_"), "list_unread"], run_id: unread })]);
    });
  });

  describe("the acceptance tester's `unverifiable` and CI that finished", () => {
    const ciOf = (reading: Awaited<ReturnType<CiGate["read"]>>): CiGate => ({ read: async () => reading });
    const roundWith = async (gate: CiGate) => {
      const { accountId, workItemId, registry } = await seed();
      const pass = await reviewerRun(accountId, workItemId, "code-reviewer", "pass");
      const unverifiable = await unverifiableRun(accountId, workItemId);
      const verdicts: GatheredVerdict[] = [{ role: "code-reviewer", runId: pass, verdict: "pass" }, { role: "acceptance-tester", runId: unverifiable, verdict: "fail", unverifiable: true }];
      const out = await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, gate);
      return { out, accountId, workItemId };
    };

    it("CI entirely green on the head: the unverifiable counts as a pass, the item is at review_passed and no person is asked", async () => {
      const { out, accountId, workItemId } = await roundWith(ciOf({ state: "settled", reasons: [], allGreen: true, suitesRan: true }));
      expect(out.decision).toBe("all_passed");
      expect(await stageOf(accountId, workItemId)).toBe("review_passed");
      expect((await events(accountId, workItemId)).filter((e) => e.kind === "escalated")).toEqual([]);
    });

    it("a code reviewer's `unverifiable` is never covered, even with CI entirely green: today's stop for a person stays", async () => {
      const { accountId, workItemId, registry } = await seed();
      const unverifiable = await reviewerRun(accountId, workItemId, "code-reviewer", "fail");
      const pass = await reviewerRun(accountId, workItemId, "acceptance-tester", "pass");
      const verdicts: GatheredVerdict[] = [{ role: "code-reviewer", runId: unverifiable, verdict: "fail", unverifiable: true }, { role: "acceptance-tester", runId: pass, verdict: "pass" }];
      const out = await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, ciOf({ state: "settled", reasons: [], allGreen: true, suitesRan: true }));
      expect(out.decision).toBe("unverifiable");
      expect(await stageOf(accountId, workItemId)).toBe("needs_human");
    });

    it("a red check: no cover (the red head goes to a fix round for its failed checks, never to a pass)", async () => {
      const { out, accountId, workItemId } = await roundWith(ciOf({ state: "settled", reasons: [], failed: ["build"] }));
      expect(out).toMatchObject({ decision: "fix", ciFailed: ["build"] });
      expect(await stageOf(accountId, workItemId)).toBe("changes_requested");
    });

    it("a cancelled or otherwise not-green check (settled, not all green): today's stop for a person stays", async () => {
      const { out, accountId, workItemId } = await roundWith(ciOf({ state: "settled", reasons: [] }));
      expect(out.decision).toBe("unverifiable");
      expect(await stageOf(accountId, workItemId)).toBe("needs_human");
    });

    it("a check still pending: nothing is recorded, ci_pending", async () => {
      const { out, accountId, workItemId } = await roundWith(ciOf({ state: "pending", reasons: ["check_running"] }));
      expect(out.decision).toBe("ci_pending");
      expect(await stageOf(accountId, workItemId)).toBe("pr_opened");
    });
  });

  it("CI that finished red while the code reviewer passed: recorded as the code reviewer's needs-fix, a fix round, and the failed checks come back", async () => {
    const { accountId, workItemId, registry } = await seed();
    const verdicts = await gather(accountId, workItemId, [["code-reviewer", "pass"], ["acceptance-tester", "pass"]]);
    const out = await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, { read: async () => ({ state: "settled", reasons: [], failed: ["workspace-e2e (phone)"] }) });
    expect(out).toMatchObject({ decision: "fix", nextRound: 1, ciFailed: ["workspace-e2e (phone)"] });
    expect(await stageOf(accountId, workItemId)).toBe("changes_requested");
    expect((await transitions(workItemId)).map((t) => t.to_stage)).toContain("changes_requested");
  });

  it("red CI at the fix-round cap escalates with ci_red as the reason; a reviewer's own needs-fix at the cap does not carry it", async () => {
    for (const red of [true, false]) {
      const { accountId, workItemId, registry } = await seed();
      await withTenant(db.runWriterPool, accountId, async (c) => {
        for (let i = 1; i <= maxFixRounds(); i++) await recordDriverEvent(c, accountId, { workItemId, kind: "fix_round_started", dedupeKey: `r${i}`, round: i });
      });
      const verdicts = await gather(accountId, workItemId, [["code-reviewer", red ? "pass" : "needs-fix"], ["acceptance-tester", "pass"]]);
      const out = await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, { read: async () => ({ state: "settled", reasons: [], ...(red ? { failed: ["build"] } : {}) }) });
      expect(out.decision).toBe("escalated");
      const esc = (await events(accountId, workItemId)).filter((e) => e.kind === "escalated");
      expect(esc).toHaveLength(1);
      expect(esc[0]).toMatchObject({ code: "max_fix_rounds" });
      expect(esc[0]!.reasons ?? []).toEqual(red ? ["ci_red"] : []);
    }
  });

  it("red CI beside a reviewer's own needs-fix carries the failed checks too, and rewrites nothing", async () => {
    const { accountId, workItemId, registry } = await seed();
    const verdicts = await gather(accountId, workItemId, [["code-reviewer", "needs-fix"], ["acceptance-tester", "pass"]]);
    const out = await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, { read: async () => ({ state: "settled", reasons: [], failed: ["build"] }) });
    expect(out.decision).toBe("fix");
    expect(out.ciFailed).toEqual(["build"]);
    expect(out.recorded.map((r) => `${r.role}:${r.verdict}`).sort()).toEqual(["acceptance-tester:pass", "code-reviewer:needs-fix"]);
  });

  it("a person's Approve at Needs a person reviews again; a reviewer that gives up again records a new escalation without moving the stage (Needs a person has no edge to itself)", async () => {
    const { accountId, workItemId, registry } = await seed();
    const first = await endedRun(accountId, workItemId, "code-reviewer", "failed");
    const round = (runId: string) =>
      recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts: [{ role: "code-reviewer", runId, verdict: "fail", noVerdict: true, endCode: "resource_limit" }] }, SETTLED);
    expect((await round(first)).decision).toBe("reviewer_no_verdict");
    expect(await stageOf(accountId, workItemId)).toBe("needs_human");
    const again = await endedRun(accountId, workItemId, "code-reviewer", "failed");
    expect((await round(again)).decision).toBe("reviewer_no_verdict");
    expect(await stageOf(accountId, workItemId)).toBe("needs_human");
    expect((await events(accountId, workItemId)).filter((e) => e.kind === "escalated").map((e) => [e.code, e.run_id])).toEqual([["reviewer_no_verdict", first], ["reviewer_no_verdict", again]]);
  });

  it("a missing verdict beside a genuine fail is still no reviewer_fail: the genuine fail is recorded, the item goes to a person for the missing one", async () => {
    const { accountId, workItemId, registry } = await seed();
    const fail = await reviewerRun(accountId, workItemId, "code-reviewer", "fail");
    const ended = await endedRun(accountId, workItemId, "acceptance-tester", "cancelled");
    const out = await recordRound(db.runWriterPool, registry, {
      accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED,
      verdicts: [{ role: "code-reviewer", runId: fail, verdict: "fail" }, { role: "acceptance-tester", runId: ended, verdict: "fail", noVerdict: true, endCode: "cancelled" }],
    }, SETTLED);
    expect(out.decision).toBe("reviewer_no_verdict");
    expect(out.recorded.map((r) => `${r.role}:${r.verdict}`)).toEqual(["code-reviewer:fail"]);
    expect((await events(accountId, workItemId)).filter((e) => e.kind === "escalated").map((e) => e.code)).toEqual(["reviewer_no_verdict"]);
  });

  it("an incomplete round (a required reviewer has no verdict) records no pass, so the card never says passed with a reviewer missing", async () => {
    const { accountId, workItemId, registry } = await seed();
    const verdicts = await gather(accountId, workItemId, [["code-reviewer", "pass"]]);
    const out = await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, SETTLED);
    expect(out.decision).toBe("incomplete");
    expect(out.recorded).toEqual([]);
    expect(await stageOf(accountId, workItemId)).toBe("pr_opened");
    // ... but the verdict is still a recorded fact.
    expect((await events(accountId, workItemId)).filter((e) => e.kind === "review_verdicts")).toHaveLength(1);
  });

  it("an incomplete round still records a non-pass it has", async () => {
    const { accountId, workItemId, registry } = await seed();
    const verdicts = await gather(accountId, workItemId, [["code-reviewer", "needs-fix"]]);
    const out = await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, SETTLED);
    expect(out.decision).toBe("incomplete");
    expect(await stageOf(accountId, workItemId)).toBe("changes_requested");
  });

  it("a replay of the same round writes nothing twice and answers the same decision", async () => {
    const { accountId, workItemId, registry } = await seed();
    const verdicts = await gather(accountId, workItemId, [["code-reviewer", "needs-fix"], ["acceptance-tester", "pass"]]);
    const input = { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts };
    const first = await recordRound(db.runWriterPool, registry, input, SETTLED);
    const again = await recordRound(db.runWriterPool, registry, input, SETTLED);
    expect(again.decision).toBe(first.decision);
    expect(again.recorded.map((r) => r.outcome)).toEqual(["duplicate", "duplicate"]);
    expect((await transitions(workItemId)).filter((t) => t.to_stage === "changes_requested")).toHaveLength(1);
    expect((await events(accountId, workItemId)).filter((e) => e.kind === "review_verdicts")).toHaveLength(1);
  });

  it("recording never dispatches a resume and never throws for a missing resume input: the driver starts the fix round itself", async () => {
    const { accountId, workItemId } = await seed();
    const { target, calls } = createFakeExecutionTarget();
    const verdicts = await gather(accountId, workItemId, [["code-reviewer", "needs-fix"], ["acceptance-tester", "needs-fix"]]);
    const out = await recordRound(db.runWriterPool, { sandbox: target }, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: REQUIRED, verdicts }, SETTLED);
    expect(out.decision).toBe("fix");
    expect(calls).toEqual([]);
  });

  it("a debater's needs-fix is recorded as the code review it debated", async () => {
    const { accountId, workItemId, registry } = await seed();
    const verdicts = await gather(accountId, workItemId, [["code-reviewer", "pass"], ["acceptance-tester", "pass"], ["debater", "needs-fix"]]);
    const out = await recordRound(db.runWriterPool, registry, { accountId, workItemId, headSha: HEAD, prNumber: 41, requiredRoles: [...REQUIRED, "debater"], verdicts }, SETTLED);
    expect(out.decision).toBe("fix");
    expect(await stageOf(accountId, workItemId)).toBe("changes_requested");
    expect((await transitions(workItemId)).at(-1)).toEqual({ to_stage: "changes_requested", reviewer: "code" });
  });
});
