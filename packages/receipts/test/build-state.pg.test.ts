import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BuildStateUnreadableError, createBuildStatePort, createReversalPlanner } from "../src/index.js";
import { OWN_BRANCH, pools, seedAccount, seedItem, seedPairedBuild, seedRun, type Pool } from "./pgSeed.js";

const HEAD = "b".repeat(40);

describe("BuildStatePort against real rows (D#7 DP7-2c, criterion 5)", () => {
  let admin: Pool;
  let app: Pool;
  beforeAll(() => ({ admin, app } = pools()));
  afterAll(async () => {
    await admin.end();
    await app.end();
  });

  const state = (acct: string, item: string) => createBuildStatePort(app).stateOf(acct, item);

  it.each([
    ["triaged", false, "not_started"],
    ["discussing", false, "not_started"],
    ["spec_ready", false, "not_started"],
    ["in_progress", false, "building"],
    ["pr_opened", true, "built"],
    ["changes_requested", true, "built"],
    ["review_passed", true, "built"],
    ["merged", true, "merged"],
  ] as const)("stage %s (pull request recorded: %s) reads as %s", async (stage, withPr, expected) => {
    const acct = await seedAccount(admin);
    const item = await seedItem(admin, acct, stage);
    if (withPr) await seedPairedBuild(admin, acct, item, { pr: 41, head: HEAD });
    const got = await state(acct, item);
    expect(got.stage).toBe(expected);
    expect(got.pr).toEqual(withPr ? { number: 41, headSha: HEAD, branch: OWN_BRANCH } : null);
  });

  it("an item that merged after being built reads as merged with the same pull request, and the newest run's number wins", async () => {
    const acct = await seedAccount(admin);
    const item = await seedItem(admin, acct, "pr_opened");
    await seedPairedBuild(admin, acct, item, { pr: 40, head: "c".repeat(40), ageMinutes: 30 });
    await seedPairedBuild(admin, acct, item, { pr: 41, head: HEAD, ageMinutes: 5 });
    expect(await state(acct, item)).toEqual({ stage: "built", pr: { number: 41, headSha: HEAD, branch: OWN_BRANCH } });
    await admin.query("UPDATE work_items SET stage = 'merged' WHERE id = $1", [item]);
    expect(await state(acct, item)).toEqual({ stage: "merged", pr: { number: 41, headSha: HEAD, branch: OWN_BRANCH } });
  });

  it("a runner run's recorded pull request and head come from its done event, ahead of the envelope", async () => {
    const acct = await seedAccount(admin);
    const item = await seedItem(admin, acct, "pr_opened");
    const run = await seedRun(admin, acct, item, { envelope: { pr_number: "1", publish: { private_head: "c".repeat(40) } }, runtime: "runner" });
    await admin.query(
      `INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'run.status_changed', $3::jsonb)`,
      [acct, run, JSON.stringify({ viaRunnerDone: "true", prNumber: "52", headOid: HEAD })],
    );
    expect(await state(acct, item)).toEqual({ stage: "built", pr: { number: 52, headSha: HEAD, branch: OWN_BRANCH } });
  });

  it("needs_human, closed_unmerged and closed read the runs: a pull request means built, a run without one building, no run not started", async () => {
    for (const stage of ["needs_human", "closed_unmerged", "closed"]) {
      const acct = await seedAccount(admin);
      const none = await seedItem(admin, acct, stage);
      expect(await state(acct, none), stage).toEqual({ stage: "not_started", pr: null });
      const running = await seedItem(admin, acct, stage);
      await seedRun(admin, acct, running, { envelope: {} });
      expect(await state(acct, running), stage).toEqual({ stage: "building", pr: null });
      const built = await seedItem(admin, acct, stage);
      await seedPairedBuild(admin, acct, built, { pr: 9, head: HEAD });
      expect(await state(acct, built), stage).toEqual({ stage: "built", pr: { number: 9, headSha: HEAD, branch: OWN_BRANCH } });
    }
  });

  const event = (acct: string, run: string, kind: string, payload: unknown, seq = 1) =>
    admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, $3, $4, $5::jsonb)", [acct, run, seq, kind, JSON.stringify(payload)]);

  it("a paired build's number is the private pull request the platform opened and its head is the publish run's, over anything the agent reported", async () => {
    const acct = await seedAccount(admin);
    const item = await seedItem(admin, acct, "pr_opened");
    await seedPairedBuild(admin, acct, item, { pr: 61, head: HEAD, claim: 3 });
    expect(await state(acct, item)).toEqual({ stage: "built", pr: { number: 61, headSha: HEAD, branch: OWN_BRANCH } });
  });

  it("the number and the branch are of one attempt: after a rebuild on a new branch, the earlier attempt's pull request is never named", async () => {
    const acct = await seedAccount(admin);
    const item = await seedItem(admin, acct, "in_progress");
    await seedPairedBuild(admin, acct, item, { pr: 40, head: HEAD, ageMinutes: 30, branch: "fx/first" });
    await seedRun(admin, acct, item, { envelope: {}, ageMinutes: 5, branch: "fx/second" });
    expect(await state(acct, item)).toEqual({ stage: "building", pr: null });
    await admin.query("UPDATE work_items SET stage = 'merged' WHERE id = $1", [item]);
    await expect(state(acct, item)).rejects.toBeInstanceOf(BuildStateUnreadableError);
  });

  it("a build with no branch on record and no name to derive names no pull request", async () => {
    const acct = await seedAccount(admin);
    const item = await seedItem(admin, acct, "pr_opened");
    await seedPairedBuild(admin, acct, item, { pr: 41, head: HEAD, branch: null });
    await expect(state(acct, item)).rejects.toThrow(/no pull request is recorded/);
  });

  it("a reversal asked for when the pull request cannot be named is refused as no_own_pull_request, not as a fault", async () => {
    const acct = await seedAccount(admin);
    const item = await seedItem(admin, acct, "merged");
    const ask = createReversalPlanner(app)({ accountId: acct, workItemId: item, original: { decisionType: "test_strategy_choice", createdAt: new Date(), reversalFreeUntil: null } });
    await expect(ask).rejects.toMatchObject({ name: "ReversalRequestError", status: 409, code: "no_own_pull_request" });
  });

  it("refuses rather than guesses: an unknown item, another account's item, a built item with no pull request, a pull request with no head, a malformed id", async () => {
    const acct = await seedAccount(admin);
    const other = await seedAccount(admin);
    const item = await seedItem(admin, acct, "pr_opened");
    await expect(state(acct, randomUUID())).rejects.toThrow(/not found/);
    await expect(state(other, item)).rejects.toThrow(/not found/);
    await expect(state(acct, item)).rejects.toThrow(/no pull request is recorded/);
    await seedPairedBuild(admin, acct, item, { pr: 5, head: null });
    await expect(state(acct, item)).rejects.toThrow(/no recorded head/);
    await expect(state("nope", item)).rejects.toThrow(/UUID/);
  });

  // The four kinds of built item, each with the rows its own writers leave, asked inside and past the free window.
  const KINDS = {
    paired: { pr: 7, seed: (acct: string, item: string) => seedPairedBuild(admin, acct, item, { pr: 7, head: HEAD }) },
    // runnerDone.ts: the run.status_changed event of a runner's `done` carries the number and the head.
    runner: {
      pr: 7,
      seed: async (acct: string, item: string) => {
        const run = await seedRun(admin, acct, item, { runtime: "runner" });
        await event(acct, run, "run.status_changed", { viaRunnerDone: true, to: "succeeded", branch: OWN_BRANCH, prNumber: "7", headOid: HEAD });
      },
    },
    // An ordinary sandbox build records the branch; the number is only in the agent's report, and no head is recorded anywhere.
    "ordinary sandbox": { pr: null, seed: (acct: string, item: string) => seedRun(admin, acct, item, { runtime: "production", envelope: { pr_number: "7" } }) },
    // childBinding.ts: `child.binding` at the start, `child.binding_pr` {branch, prNumber} once the platform finds the pull request; no head.
    "split piece": {
      pr: null,
      seed: async (acct: string, item: string) => {
        const run = await seedRun(admin, acct, item, { runtime: "production", branch: null });
        await event(acct, run, "child.binding", { branch: OWN_BRANCH });
        await event(acct, run, "child.binding_pr", { branch: OWN_BRANCH, prNumber: 7 }, 2);
      },
    },
  };

  const plan = (acct: string, item: string, decisionType: string, reversalFreeUntil: Date | null) =>
    createReversalPlanner(app)({ accountId: acct, workItemId: item, original: { decisionType, createdAt: new Date(), reversalFreeUntil } });

  describe.each(Object.entries(KINDS))("the %s kind of item", (_kind, k) => {
    it.each(["in_progress", "pr_opened", "needs_human", "closed_unmerged", "merged"])("at %s: free inside the window; a type that cannot be undone says its own reason", async (stage) => {
      const acct = await seedAccount(admin);
      const item = await seedItem(admin, acct, stage);
      await k.seed(acct, item);
      expect(await plan(acct, item, "test_strategy_choice", new Date(Date.now() + 3_600_000))).toMatchObject({ kind: "none_before_build", state: "done" });
      expect(await plan(acct, item, "retry_transient_step_failure", null)).toMatchObject({ kind: "refused", reasonCode: "not_reversible" });
      expect(await plan(acct, item, "memory_auto_approve", null)).toMatchObject({ kind: "unavailable", reasonCode: "retraction_unavailable" });
    });

    it.each(["pr_opened", "needs_human", "closed_unmerged", "merged"])("at %s past the window: acts on its pull request when the head is on record, else is refused", async (stage) => {
      const acct = await seedAccount(admin);
      const item = await seedItem(admin, acct, stage);
      await k.seed(acct, item);
      const got = plan(acct, item, "test_strategy_choice", new Date(Date.now() - 1000));
      if (k.pr === null) return void (await expect(got).rejects.toMatchObject({ status: 409, code: "no_own_pull_request" }));
      expect(await got).toMatchObject({ kind: stage === "merged" ? "revert_pr" : "rerun" });
      expect((await state(acct, item)).pr).toEqual({ number: 7, headSha: HEAD, branch: OWN_BRANCH });
    });
  });
});
