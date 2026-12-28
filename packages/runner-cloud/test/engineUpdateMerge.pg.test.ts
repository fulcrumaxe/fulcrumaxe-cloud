import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { claimEngineUpdate, completeEngineUpdatePr, ENGINE_MERGE_REASONS, mergeEngineUpdate, readEngineUpdateMerge, type EngineUpdateClaim } from "../src/index.js";
import { createRunPullRequestPort } from "../src/runPullRequest.js";
import { harness, newKey, registerKey, type Harness } from "./helpers.js";
import { FAKE_APP_LOGIN, FakeGithub, openInstallationKinds, type FakePullRequest, type FakeRepo } from "./helpers/githubFake.js";

const BASE = "a".repeat(40);
const HEAD = "c".repeat(40);
const OTHER = "d".repeat(40);
const BRANCH = "fx/engine-update-1.2.0";

/**
 * [pg] D#587: the Team card's "Merge update". The cloud side is real (row security forced, the update's rows written by the real pull request step and watch definers, the audit function); GitHub is the real run port over
 * the strict fake, whose merge call refuses what GitHub refuses (a head that is not the one named, a method the repository does not allow, a merge state that is not clean). What the fake cannot do: GitHub's own branch
 * protection and required-review rules beyond the merge state it is told to answer, rate limits, and the permissions of the App's token (a token that cannot read checks answers a null rollup, tested as such).
 */
describe("merging the engine update's pull request from the card [pg]", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.admin.query("UPDATE engine_updates SET phase = 'failed', state = 'failed', failure_code = 'parked', failure_at = now() WHERE phase = 'push' AND sub_step = 'push' AND state = 'ok' AND head_sha IS NOT NULL AND pr IS NULL");
  });

  interface Rig { who: SeedRefs; updateId: string; fake: FakeGithub; repo: FakeRepo; pr: FakePullRequest; number: number; deps: ReturnType<Harness["deps"]> }
  /** An installed repo with an update taken through the real pull request step to `await_merge`: the pull request is open, ready, at HEAD, on the update's branch. */
  async function rig(): Promise<Rig> {
    const who = await seedAccount(h.admin, randomUUID());
    await h.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [who.repoId]);
    const runnerId = await registerKey(h.admin, who.accountId, who.userId, newKey());
    await h.admin.query("INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'auto')", [who.repoId, who.accountId, runnerId]);
    const setupId = (await h.admin.query<{ id: string }>("INSERT INTO project_setups (account_id, repo_id, kind, created_by, phase, engine_version) VALUES ($1, $2, 'existing', $3, 'done', '1.0.0') RETURNING id", [who.accountId, who.repoId, who.userId])).rows[0]!.id;
    const updateId = (await h.admin.query<{ id: string }>(
      "INSERT INTO engine_updates (account_id, repo_id, setup_id, from_version, to_version, phase, sub_step, state, attempt, head_sha, created_by) VALUES ($1, $2, $3, '1.0.0', '1.2.0', 'push', 'push', 'ok', 1, $4, $5) RETURNING id",
      [who.accountId, who.repoId, setupId, HEAD, who.userId])).rows[0]!.id;
    const fake = new FakeGithub();
    const repo = fake.addRepo("acme", "widgets");
    fake.pushBranch(repo, BRANCH, { oid: HEAD, files: [{ path: ".fulcrumaxe/engine.json", changeType: "MODIFIED" }, { path: "scripts/start.sh", changeType: "MODIFIED" }] });
    repo.commits.set(HEAD, [BASE]);
    const port = createRunPullRequestPort({ open: openInstallationKinds(fake), appLogin: async () => FAKE_APP_LOGIN, sleep: async () => undefined });
    const claim = (await claimEngineUpdate(h.opsPool)) as EngineUpdateClaim;
    expect(claim.updateId).toBe(updateId);
    expect(await completeEngineUpdatePr({ pool: h.opsPool, port }, claim)).toBe("opened");
    const pr = repo.pulls[0]!;
    pr.checks = "SUCCESS"; // a repository whose CI has passed; the no-checks cases set it back to none
    fake.calls.length = 0;
    return { who, updateId, fake, repo, pr, number: pr.number, deps: h.deps({ setupInstall: port }) };
  }
  const as = (r: Rig, userId = r.who.userId) => ({ accountId: r.who.accountId, userId });
  const person = async (accountId: string, role: "owner" | "admin" | "member") => {
    const id = randomUUID();
    await h.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [id, `${id}@example.test`]);
    await h.admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)", [accountId, id, role]);
    return id;
  };
  const refusal = async (p: Promise<unknown>) => p.then(() => ({ status: 0, code: "none" }), (e: { status: number; code: string }) => ({ status: e.status, code: e.code }));
  const read = async (r: Rig) => (await readEngineUpdateMerge(r.deps, as(r), r.who.repoId)).body;
  const audits = async (accountId: string) => (await h.admin.query<{ actor: string; payload: Record<string, unknown> }>("SELECT actor, payload FROM audit_log WHERE account_id = $1 AND action = 'engine_command.issued' AND payload->>'kind' = 'update_merge' ORDER BY created_at", [accountId])).rows;
  const mergeCalls = (r: Rig) => r.fake.calls.filter((c) => c.label === "A10").length;
  const update = async (id: string) => (await h.admin.query("SELECT phase, sub_step, state, pr, head_sha FROM engine_updates WHERE id = $1", [id])).rows[0];
  /** What the webhook does for a merged pull request of the update branch, on a tenant session. */
  const webhookMerged = (r: Rig) => withTenant(h.appPool, r.who.accountId, r.who.userId, async (c) => (await c.query<{ r: string }>("SELECT engine_update_pr_closed($1::uuid, $2::int, true, $3) AS r", [r.who.repoId, r.number, BRANCH])).rows[0]!.r);

  describe("the merge", () => {
    it("merges the exact pull request at the exact head with the squash method, writes one audit row for the person, and leaves the update at await_merge for the webhook to move on", async () => {
      const r = await rig();
      expect(await read(r)).toEqual({ pr: r.number, can_merge: true, reason: null });
      const res = await mergeEngineUpdate(r.deps, as(r), r.who.repoId);
      expect(res).toMatchObject({ status: 200, body: { pr: r.number, merged: true, already: false } });
      expect(r.fake.calls.map((c) => c.label).slice(-3)).toEqual(["A1 EngineUpdateMerge", "A1 EngineUpdateRequiredChecks", "A10"]);
      expect(mergeCalls(r)).toBe(1);
      expect(r.pr).toMatchObject({ merged: true, state: "closed", mergedWith: "squash" });
      expect(r.fake.denied).toBe(0);
      expect(await audits(r.who.accountId)).toEqual([{ actor: r.who.userId, payload: { repo_id: r.who.repoId, kind: "update_merge", head_sha: HEAD, pr_number: r.number, outcome: "attempted" } }, { actor: r.who.userId, payload: { repo_id: r.who.repoId, kind: "update_merge", head_sha: HEAD, pr_number: r.number, outcome: "merged" } }]);
      // the cloud does not move the update itself: the same pull request event a person's merge makes does
      expect(await update(r.updateId)).toMatchObject({ phase: "await_merge", pr: r.number });
      expect(await webhookMerged(r)).toBe("finished");
      expect(await update(r.updateId)).toMatchObject({ phase: "restart", sub_step: "pr_merged" });
    });

    it("a second click after the merge changes nothing (merged at the recorded head answers already, no second merge call, no second audit row); the next read finds it merged and moves the update on, once", async () => {
      const r = await rig();
      await mergeEngineUpdate(r.deps, as(r), r.who.repoId);
      expect(await mergeEngineUpdate(r.deps, as(r), r.who.repoId)).toMatchObject({ status: 200, body: { merged: true, already: true } });
      expect(mergeCalls(r)).toBe(1);
      expect(await audits(r.who.accountId)).toHaveLength(2); // the attempt and its outcome, and nothing for the second click
      expect(await read(r)).toEqual({ pr: r.number, can_merge: false, reason: "merged", advanced: "merged" });
      expect((await update(r.updateId)).phase).toBe("restart");
      // and once the update moved on, there is nothing waiting, and the webhook that comes after finds nothing to do
      expect(await webhookMerged(r)).toBe("none");
      expect(await read(r)).toEqual({ pr: null, can_merge: false, reason: "not_waiting" });
      expect(await refusal(mergeEngineUpdate(r.deps, as(r), r.who.repoId))).toEqual({ status: 409, code: "not_waiting" });
      expect(mergeCalls(r)).toBe(1);
    });

    it("a pull request a person merged on GitHub is not recorded as the click, and not merged again", async () => {
      const r = await rig();
      r.pr.state = "closed";
      r.pr.merged = true;
      r.pr.mergedBy = { login: "someone", type: "User" };
      expect(await mergeEngineUpdate(r.deps, as(r), r.who.repoId)).toMatchObject({ status: 200, body: { already: true } });
      expect(mergeCalls(r)).toBe(0);
      expect(await audits(r.who.accountId)).toEqual([]);
    });

    it.each([
      ["squash", { squash: true, merge: true, rebase: true }],
      ["merge", { squash: false, merge: true, rebase: true }],
      ["rebase", { squash: false, merge: false, rebase: true }],
    ] as const)("uses the first method the repository allows: %s", async (method, allowed) => {
      const r = await rig();
      r.repo.mergeMethods = { ...allowed };
      expect((await mergeEngineUpdate(r.deps, as(r), r.who.repoId)).status).toBe(200);
      expect(r.pr.mergedWith).toBe(method);
      expect(r.fake.denied).toBe(0);
    });

    it("a repository that allows no method the cloud may use is refused, and nothing is sent or written", async () => {
      const r = await rig();
      r.repo.mergeMethods = { squash: false, merge: false, rebase: false };
      expect(await read(r)).toEqual({ pr: r.number, can_merge: false, reason: "merge_method" });
      expect(await refusal(mergeEngineUpdate(r.deps, as(r), r.who.repoId))).toEqual({ status: 409, code: "merge_method" });
      expect(mergeCalls(r)).toBe(0);
      expect(await audits(r.who.accountId)).toEqual([]);
    });
  });

  describe("every refusal reason, on the read and on the click: nothing is merged, nothing is written", () => {
    const cases: Array<[string, (r: Rig) => void, string]> = [
      ["the pull request is a draft", (r) => { r.pr.draft = true; }, "draft"],
      ["it has conflicts", (r) => { r.pr.mergeable = "CONFLICTING"; r.pr.mergeState = "DIRTY"; }, "conflicts"],
      ["a check failed", (r) => { r.pr.checks = "FAILURE"; r.pr.mergeState = "BLOCKED"; }, "checks_failed"],
      ["a check errored", (r) => { r.pr.checks = "ERROR"; }, "checks_failed"],
      ["a check is still running", (r) => { r.pr.checks = "PENDING"; r.pr.mergeState = "BLOCKED"; }, "checks_pending"],
      ["a check is expected and has not started", (r) => { r.pr.checks = "EXPECTED"; }, "checks_pending"],
      ["checks pending even though GitHub calls the state clean (no required checks)", (r) => { r.pr.checks = "PENDING"; r.pr.mergeState = "CLEAN"; }, "checks_pending"],
      ["a check that is not required fails (unstable)", (r) => { r.pr.mergeState = "UNSTABLE"; }, "checks_failed"],
      ["GitHub is still working out the answer", (r) => { r.pr.mergeable = "UNKNOWN"; r.pr.mergeState = "UNKNOWN"; }, "computing"],
      ["the branch is behind the base", (r) => { r.pr.mergeState = "BEHIND"; }, "behind"],
      ["a review or rule blocks it", (r) => { r.pr.mergeState = "BLOCKED"; }, "blocked"],
      ["a hook gate is on (HAS_HOOKS)", (r) => { r.pr.mergeState = "HAS_HOOKS"; }, "blocked"],
      ["somebody pushed to the update's branch", (r) => { r.repo.branches.get(BRANCH)!.oid = OTHER; }, "pr_changed"],
      ["its head is a fork's branch", (r) => { r.pr.fork = true; }, "pr_changed"],
      ["its base was changed to another branch", (r) => { r.pr.base = "release"; }, "pr_changed"],
    ];
    it.each(cases)("%s -> %s", async (_name, arrange, reason) => {
      const r = await rig();
      arrange(r);
      expect(await read(r)).toEqual({ pr: r.number, can_merge: false, reason });
      expect(await refusal(mergeEngineUpdate(r.deps, as(r), r.who.repoId))).toEqual({ status: 409, code: reason });
      expect(mergeCalls(r)).toBe(0);
      expect(await audits(r.who.accountId)).toEqual([]);
      expect(r.fake.denied).toBe(0);
      expect(ENGINE_MERGE_REASONS).toContain(reason);
    });

    it("the stored pull request number now names another pull request (a different branch): refused as changed", async () => {
      const r = await rig();
      r.pr.head = "feature/other";
      r.repo.branches.set("feature/other", { oid: HEAD, aheadBy: 1, files: [] });
      expect(await read(r)).toEqual({ pr: r.number, can_merge: false, reason: "pr_changed" });
      expect(mergeCalls(r)).toBe(0);
    });

    it("a pull request GitHub no longer has under the stored number is refused as changed", async () => {
      const r = await rig();
      r.repo.pulls.length = 0;
      expect(await refusal(mergeEngineUpdate(r.deps, as(r), r.who.repoId))).toEqual({ status: 409, code: "pr_changed" });
    });

    it("an App token that cannot see checks answers no rollup: GitHub's own merge state still decides (blocked stays refused)", async () => {
      const r = await rig();
      r.pr.mergeState = "BLOCKED";
      expect(await read(r)).toEqual({ pr: r.number, can_merge: false, reason: "blocked" });
    });

    it("GitHub says no at the merge call (a branch protection the read did not show): blocked, and the record is the attempt and its refusal", async () => {
      const r = await rig();
      r.repo.mergeBlocked = true;
      expect(await read(r)).toEqual({ pr: r.number, can_merge: true, reason: null });
      expect(await refusal(mergeEngineUpdate(r.deps, as(r), r.who.repoId))).toEqual({ status: 409, code: "blocked" });
      expect(mergeCalls(r)).toBe(1);
      expect(r.pr.merged).toBeUndefined();
      expect((await audits(r.who.accountId)).map((a) => a.payload.outcome)).toEqual(["attempted", "blocked"]);
    });

    it("the head moves between the read and the merge: the call names the head that was assessed, GitHub refuses it (409), nothing merges, and the record is the attempt and its refusal", async () => {
      const r = await rig();
      r.fake.before = (req) => {
        if (req.method === "PUT") r.repo.branches.get(BRANCH)!.oid = OTHER;
      };
      expect(await refusal(mergeEngineUpdate(r.deps, as(r), r.who.repoId))).toEqual({ status: 409, code: "pr_changed" });
      const sent = r.fake.calls.filter((c) => c.label === "A10");
      expect(sent).toHaveLength(1);
      expect(r.pr.merged).toBeUndefined();
      expect((await audits(r.who.accountId)).map((a) => a.payload.outcome)).toEqual(["attempted", "pr_changed"]);
    });

    it("GitHub merged but the answer was lost (the call throws): the attempt row was committed before the call and stays, so the merge is never unrecorded", async () => {
      const r = await rig();
      r.fake.before = (req) => {
        if (req.method === "PUT") throw new Error("connection reset");
      };
      await expect(mergeEngineUpdate(r.deps, as(r), r.who.repoId)).rejects.toBeTruthy();
      expect((await audits(r.who.accountId)).map((a) => a.payload.outcome)).toEqual(["attempted"]);
    });
  });

  describe("a head commit with no checks at all", () => {
    const old = () => new Date(Date.now() - 11 * 60 * 1000).toISOString();
    const young = () => new Date(Date.now() - 9 * 60 * 1000).toISOString();
    const noChecks = (r: Rig, committedAt: string) => { r.pr.checks = undefined; r.pr.committedAt = committedAt; };

    it("(a) pushed less than 10 minutes ago: pending, on the read and on the click, even with the confirmation; nothing is sent or written", async () => {
      const r = await rig();
      noChecks(r, young());
      expect(await read(r)).toEqual({ pr: r.number, can_merge: false, reason: "checks_pending" });
      expect(await refusal(mergeEngineUpdate(r.deps, as(r), r.who.repoId))).toEqual({ status: 409, code: "checks_pending" });
      expect(await refusal(mergeEngineUpdate(r.deps, as(r), r.who.repoId, { confirm_no_checks: true }))).toEqual({ status: 409, code: "checks_pending" });
      expect(mergeCalls(r)).toBe(0);
      expect(await audits(r.who.accountId)).toEqual([]);
    });

    it("(b) 10 minutes or more after the head commit: refused as no_checks without the confirmation (read and click), merged with it", async () => {
      const r = await rig();
      noChecks(r, old());
      expect(await read(r)).toEqual({ pr: r.number, can_merge: false, reason: "no_checks" });
      expect(await refusal(mergeEngineUpdate(r.deps, as(r), r.who.repoId))).toEqual({ status: 409, code: "no_checks" });
      expect(await refusal(mergeEngineUpdate(r.deps, as(r), r.who.repoId, { confirm_no_checks: false }))).toEqual({ status: 409, code: "no_checks" });
      expect(mergeCalls(r)).toBe(0);
      expect(await audits(r.who.accountId)).toEqual([]);
      expect(await mergeEngineUpdate(r.deps, as(r), r.who.repoId, { confirm_no_checks: true })).toMatchObject({ status: 200, body: { merged: true, already: false } });
      expect(mergeCalls(r)).toBe(1);
      expect((await audits(r.who.accountId)).map((a) => a.payload.outcome)).toEqual(["attempted", "merged"]);
    });

    it("an old commit whose pull request was just opened is still young: it waits, confirmed or not", async () => {
      const r = await rig();
      noChecks(r, "2026-01-01T00:00:00Z");
      r.pr.createdAt = young();
      expect(await refusal(mergeEngineUpdate(r.deps, as(r), r.who.repoId, { confirm_no_checks: true }))).toEqual({ status: 409, code: "checks_pending" });
      expect(mergeCalls(r)).toBe(0);
      r.pr.createdAt = old();
      expect(await refusal(mergeEngineUpdate(r.deps, as(r), r.who.repoId))).toEqual({ status: 409, code: "no_checks" });
    });

    it("the confirmation does not override a failing or pending check, a conflict or a rule, and only a known body is accepted", async () => {
      const r = await rig();
      r.pr.checks = "FAILURE";
      expect(await refusal(mergeEngineUpdate(r.deps, as(r), r.who.repoId, { confirm_no_checks: true }))).toEqual({ status: 409, code: "checks_failed" });
      noChecks(r, old());
      r.pr.mergeState = "BLOCKED";
      expect(await refusal(mergeEngineUpdate(r.deps, as(r), r.who.repoId, { confirm_no_checks: true }))).toEqual({ status: 409, code: "blocked" });
      expect(await refusal(mergeEngineUpdate(r.deps, as(r), r.who.repoId, { confirm_no_checks: "yes" }))).toEqual({ status: 400, code: "invalid_body" });
      expect(await refusal(mergeEngineUpdate(r.deps, as(r), r.who.repoId, { confirm_no_checks: true, other: 1 }))).toEqual({ status: 400, code: "invalid_body" });
      expect(await refusal(mergeEngineUpdate(r.deps, as(r), r.who.repoId, [true]))).toEqual({ status: 400, code: "invalid_body" });
      expect(mergeCalls(r)).toBe(0);
    });

    it("a member cannot confirm either", async () => {
      const r = await rig();
      noChecks(r, old());
      const member = await person(r.who.accountId, "member");
      expect(await refusal(mergeEngineUpdate(r.deps, as(r, member), r.who.repoId, { confirm_no_checks: true }))).toEqual({ status: 403, code: "forbidden" });
      expect(mergeCalls(r)).toBe(0);
    });
  });

  describe("who may, and what the update must be", () => {
    it("an owner or admin may; a member is refused on both verbs before GitHub is asked", async () => {
      const r = await rig();
      const member = await person(r.who.accountId, "member");
      expect(await refusal(readEngineUpdateMerge(r.deps, as(r, member), r.who.repoId))).toEqual({ status: 403, code: "forbidden" });
      expect(await refusal(mergeEngineUpdate(r.deps, as(r, member), r.who.repoId))).toEqual({ status: 403, code: "forbidden" });
      expect(r.fake.calls).toHaveLength(0);
      const admin = await person(r.who.accountId, "admin");
      expect((await mergeEngineUpdate(r.deps, as(r, admin), r.who.repoId)).status).toBe(200);
      expect((await audits(r.who.accountId))[0]!.actor).toBe(admin);
    });

    it("another account's person, and a malformed id, find nothing (404 or not waiting) and merge nothing", async () => {
      const r = await rig();
      const other = await seedAccount(h.admin, randomUUID());
      expect(await refusal(mergeEngineUpdate(r.deps, { accountId: other.accountId, userId: other.userId }, r.who.repoId))).toEqual({ status: 409, code: "not_waiting" });
      expect(await refusal(mergeEngineUpdate(r.deps, as(r), "not-a-uuid"))).toEqual({ status: 404, code: "not_found" });
      expect(mergeCalls(r)).toBe(0);
    });

    it.each(["push", "pr", "restart", "done", "failed"])("an update at phase %s is not waiting for a merge", async (phase) => {
      const r = await rig();
      await h.admin.query("UPDATE engine_updates SET phase = $2, state = $3 WHERE id = $1", [r.updateId, phase, phase === "failed" ? "failed" : "ok"]);
      expect(await read(r)).toEqual({ pr: null, can_merge: false, reason: "not_waiting" });
      expect(await refusal(mergeEngineUpdate(r.deps, as(r), r.who.repoId))).toEqual({ status: 409, code: "not_waiting" });
      expect(r.fake.calls).toHaveLength(0);
    });

    it("a cloud without a GitHub port answers 503, and a GitHub that cannot be asked answers 503 without merging", async () => {
      const r = await rig();
      expect(await refusal(mergeEngineUpdate(h.deps({ setupInstall: null }), as(r), r.who.repoId))).toEqual({ status: 503, code: "not_configured" });
      r.fake.inject = { label: /A1 EngineUpdateMerge/, reply: { status: 502, body: { message: "Bad Gateway" } } };
      expect(await refusal(mergeEngineUpdate(r.deps, as(r), r.who.repoId))).toEqual({ status: 503, code: "github_unavailable" });
      expect(mergeCalls(r)).toBe(0);
      expect(await audits(r.who.accountId)).toEqual([]);
    });
  });

  /**
   * Bug 79 (live): the pull request was merged while the project was paused, so GitHub's webhook was lost, and nothing else looks at the pull request (no cron, by ruling). The card's own read is the way out.
   *
   * State table of the engine update card (phase, the card's words, every way out):
   *   push        "Step 1 of 4"   in: person's Update click. out: the runner's push report (to pr), the runner's failed report or the job lapsing (failed). Nobody acts: machine_job_expire fails it, never stuck.
   *   pr          "Step 2 of 4"   in: the runner recorded the pushed commit. out: the reconcile pass opens the pull request (to await_merge), or fails it (pr_open_failed, update_head_changed, pr_scope_refused). Nobody acts: the pass retries on each tick.
   *   await_merge "Step 3 of 4"   in: the pull request is open and ready. out: (a) the webhook, pull_request closed (merged to restart, closed unmerged to failed pr_closed); (b) THE CARD'S READ (this describe): GitHub says merged or
   *                               closed, through the same function; (c) the same read, the machine's own engine reporting the update's version (merged and updated by hand on the machine), to restart; (d) the Merge button (the merge lands, then (a) or (b)).
   *                               Nobody acts: it waits, shown with the pull request link; a person opening the card settles it by (b) or (c).
   *   restart     "Step 4 of 4"   in: (a), (b) or (c). out: the system start (reconcile tick, or at once after (a) or (b)) sets restarted_at and phase done; or the engine's own session at the new version (derived `applied`). Nobody acts: the tick issues it.
   *   done        nothing shown   terminal.
   *   failed      "didn't finish" in: any of the above failing. out: a new Update click, while the project is still behind. Nobody acts: it stays shown with its reason.
   */
  describe("bug 79: the webhook was lost, so the card's read moves the update on", () => {
    const hooks = () => {
      const calls: Array<[string, string]> = [];
      return { calls, deps: (r: Rig, over: Record<string, unknown> = {}) => h.deps({ setupInstall: r.deps.setupInstall ?? null, afterEngineUpdateMerged: (a: string, p: string) => { calls.push([a, p]); }, ...over }) };
    };
    const setup = async (r: Rig) => (await h.admin.query<{ engine_version: string }>("SELECT engine_version FROM project_setups WHERE account_id = $1 AND repo_id = $2", [r.who.accountId, r.who.repoId])).rows[0]!.engine_version;
    const touched = async (r: Rig) => (await h.admin.query<{ updated_at: Date }>("SELECT updated_at FROM engine_updates WHERE id = $1", [r.updateId])).rows[0]!.updated_at.toISOString();
    const gh = (r: Rig) => r.fake.calls.filter((c) => c.label === "A1 EngineUpdateMerge").length;
    const merge = (r: Rig) => { r.pr.state = "closed"; r.pr.merged = true; r.pr.mergedBy = { login: "someone", type: "User" }; };
    const placedRunner = async (r: Rig) => (await h.admin.query<{ runner_id: string }>("SELECT runner_id FROM project_placements WHERE account_id = $1 AND repo_id = $2", [r.who.accountId, r.who.repoId])).rows[0]!.runner_id;
    const session = async (r: Rig, version: string, over: { runner?: string; at?: string } = {}) =>
      h.admin.query("INSERT INTO engine_sessions (account_id, runner_id, repo_id, engine_instance_id, engine_version, session_kind, created_at) VALUES ($1, $2, $3, $4, $5, 'engine', COALESCE($6::timestamptz, now() + interval '1 minute'))",
        [r.who.accountId, over.runner ?? (await placedRunner(r)), r.who.repoId, randomUUID(), version, over.at ?? null]);

    it("merged on GitHub with no webhook: one read moves the update to its restart, the installed version to the update's, and issues the restart once", async () => {
      const r = await rig();
      const k = hooks();
      const deps = k.deps(r);
      merge(r);
      expect(await setup(r)).toBe("1.0.0");
      const res = await readEngineUpdateMerge(deps, as(r), r.who.repoId);
      expect(res.body).toEqual({ pr: r.number, can_merge: false, reason: "merged", advanced: "merged" });
      expect(await update(r.updateId)).toMatchObject({ phase: "restart", sub_step: "pr_merged", state: "ok" });
      expect(await setup(r)).toBe("1.2.0");
      expect(gh(r)).toBe(1);
      expect(k.calls).toEqual([[r.who.accountId, r.who.repoId]]);
      // the card read right after shows nothing waiting, asks GitHub nothing and issues nothing
      expect((await readEngineUpdateMerge(deps, as(r), r.who.repoId)).body).toEqual({ pr: null, can_merge: false, reason: "not_waiting" });
      expect(gh(r)).toBe(1);
      expect(k.calls).toHaveLength(1);
    });

    it("a late webhook after the read is a no-op (merged or closed), and a read after the webhook is the same", async () => {
      const r = await rig();
      const k = hooks();
      merge(r);
      await readEngineUpdateMerge(k.deps(r), as(r), r.who.repoId);
      const at = await touched(r);
      expect(await webhookMerged(r)).toBe("none");
      expect(await withTenant(h.appPool, r.who.accountId, r.who.userId, async (c) => (await c.query<{ r: string }>("SELECT engine_update_pr_closed($1::uuid, $2::int, false, $3) AS r", [r.who.repoId, r.number, BRANCH])).rows[0]!.r)).toBe("none"); // a late "closed" must not fail it
      expect(await update(r.updateId)).toMatchObject({ phase: "restart", state: "ok" });
      expect(await touched(r)).toBe(at);
      expect(k.calls).toHaveLength(1);
      // the other order: the webhook first, then a read
      const r2 = await rig();
      const k2 = hooks();
      merge(r2);
      expect(await webhookMerged(r2)).toBe("finished");
      expect((await readEngineUpdateMerge(k2.deps(r2), as(r2), r2.who.repoId)).body).toEqual({ pr: null, can_merge: false, reason: "not_waiting" });
      expect(gh(r2)).toBe(0);
      expect(k2.calls).toEqual([]);
    });

    it("rate: a read adds no GitHub call to the one it already made, and a read of a pull request that is still open writes nothing and issues nothing", async () => {
      const r = await rig();
      const k = hooks();
      const at = await touched(r);
      for (let i = 1; i <= 3; i++) {
        expect((await readEngineUpdateMerge(k.deps(r), as(r), r.who.repoId)).body).toEqual({ pr: r.number, can_merge: true, reason: null });
        expect(gh(r)).toBe(i); // exactly one GitHub read per request, the same one that decides the button
      }
      expect(await touched(r)).toBe(at);
      expect(await update(r.updateId)).toMatchObject({ phase: "await_merge" });
      expect(k.calls).toEqual([]);
      expect(r.fake.denied).toBe(0);
    });

    it("closed without merging: the update fails pr_closed (the webhook's own outcome), the installed version stays, nothing restarts, and a late merged delivery cannot revive it", async () => {
      const r = await rig();
      const k = hooks();
      r.pr.state = "closed";
      const res = await readEngineUpdateMerge(k.deps(r), as(r), r.who.repoId);
      expect(res.body).toEqual({ pr: r.number, can_merge: false, reason: "pr_changed", advanced: "closed" });
      expect((await h.admin.query("SELECT phase, state, failure_code FROM engine_updates WHERE id = $1", [r.updateId])).rows[0]).toEqual({ phase: "failed", state: "failed", failure_code: "pr_closed" });
      expect(await setup(r)).toBe("1.0.0");
      expect(k.calls).toEqual([]);
      expect(await webhookMerged(r)).toBe("none");
      expect(await update(r.updateId)).toMatchObject({ phase: "failed" });
    });

    it("the same fences as the webhook: another branch, a base that is not the default branch, a fork, or a pull request GitHub no longer has moves nothing", async () => {
      for (const make of [(r: Rig) => { r.pr.head = "feature/other"; }, (r: Rig) => { r.pr.base = "release"; }, (r: Rig) => { r.pr.fork = true; }, (r: Rig) => { r.repo.pulls.length = 0; }]) {
        const r = await rig();
        const k = hooks();
        merge(r);
        make(r);
        const res = await readEngineUpdateMerge(k.deps(r), as(r), r.who.repoId);
        expect(res.body).toMatchObject({ pr: r.number, can_merge: false });
        expect(["pr_changed", "merged"]).toContain((res.body as { reason: string }).reason); // never `advanced`: the update is not moved
        expect((res.body as { advanced?: string }).advanced).toBeUndefined();
        expect(await update(r.updateId)).toMatchObject({ phase: "await_merge" });
        expect(k.calls).toEqual([]);
      }
    });

    it("a GitHub that cannot be asked is a 503 and the update stays at await_merge for the next read; a restart hook that throws does not fail the read", async () => {
      const r = await rig();
      const k = hooks();
      merge(r);
      r.fake.inject = { label: /A1 EngineUpdateMerge/, reply: { status: 502, body: { message: "Bad Gateway" } } };
      expect(await refusal(readEngineUpdateMerge(k.deps(r), as(r), r.who.repoId))).toEqual({ status: 503, code: "github_unavailable" });
      expect(await update(r.updateId)).toMatchObject({ phase: "await_merge" });
      const lines: string[] = [];
      const res = await readEngineUpdateMerge(k.deps(r, { afterEngineUpdateMerged: () => { throw new Error("boom"); }, log: (l: string) => lines.push(l) }), as(r), r.who.repoId);
      expect(res.body).toMatchObject({ advanced: "merged" });
      expect(lines.map((l) => JSON.parse(l))).toEqual([{ event: "engine_update.after_merged_failed", code: "Error" }]);
      expect(await update(r.updateId)).toMatchObject({ phase: "restart" });
    });

    it("a member is refused before anything is read or moved, and another account's person finds nothing waiting", async () => {
      const r = await rig();
      const k = hooks();
      merge(r);
      const member = await person(r.who.accountId, "member");
      expect(await refusal(readEngineUpdateMerge(k.deps(r), as(r, member), r.who.repoId))).toEqual({ status: 403, code: "forbidden" });
      const other = await seedAccount(h.admin, randomUUID());
      expect((await readEngineUpdateMerge(k.deps(r), { accountId: other.accountId, userId: other.userId }, r.who.repoId)).body).toEqual({ pr: null, can_merge: false, reason: "not_waiting" });
      expect(r.fake.calls).toHaveLength(0);
      expect(await update(r.updateId)).toMatchObject({ phase: "await_merge" });
    });

    describe("the machine's own engine says the update is in", () => {
      it("a session of the placed machine at the update's version (or newer, numerically) moves the update on with no GitHub call", async () => {
        for (const version of ["1.2.0", "1.10.0", "2.0.0"]) {
          const r = await rig();
          const k = hooks();
          await session(r, version);
          const res = await readEngineUpdateMerge(k.deps(r), as(r), r.who.repoId);
          expect(res.body, version).toEqual({ pr: r.number, can_merge: false, reason: "merged", advanced: "merged" });
          expect(r.fake.calls).toHaveLength(0);
          expect(await update(r.updateId)).toMatchObject({ phase: "restart" });
          expect(await setup(r)).toBe("1.2.0");
          expect(k.calls).toHaveLength(1);
        }
      });

      it("an older version, a session from before the update began, a session of a machine the project is not placed on, and a detail session do not", async () => {
        const r = await rig();
        const k = hooks();
        const otherRunner = await registerKey(h.admin, r.who.accountId, r.who.userId, newKey());
        await session(r, "1.1.9");
        await session(r, "1.2.0", { at: "2020-01-01T00:00:00Z" });
        await session(r, "1.2.0", { runner: otherRunner });
        await h.admin.query("INSERT INTO engine_sessions (account_id, runner_id, repo_id, engine_instance_id, engine_version, session_kind, created_at) VALUES ($1, $2, $3, $4, '1.2.0', 'detail', now() + interval '1 minute')", [r.who.accountId, await placedRunner(r), r.who.repoId, randomUUID()]);
        const res = await readEngineUpdateMerge(k.deps(r), as(r), r.who.repoId);
        expect(res.body).toEqual({ pr: r.number, can_merge: true, reason: null });
        expect(gh(r)).toBe(1);
        expect(await update(r.updateId)).toMatchObject({ phase: "await_merge" });
        expect(k.calls).toEqual([]);
      });
    });

    describe("the fake answers as GitHub does (recorded gh 2.101.0 answers of the same document)", () => {
      const recorded = JSON.parse(readFileSync(new URL("./fixtures/github-engine-update-merge-gh-2.101.0.json", import.meta.url), "utf8")) as Record<string, { data: { repository: Record<string, unknown> } }>;
      /** Every key path of a JSON value with the type of each leaf. */
      const shape = (v: unknown, path = ""): string[] => (v === null ? [`${path}:null`] : Array.isArray(v) ? v.flatMap((x) => shape(x, `${path}[]`)) : typeof v === "object" ? Object.entries(v as object).flatMap(([k, x]) => shape(x, `${path}.${k}`)) : [`${path}:${typeof v}`]);

      it.each([["merged", "merged"], ["closed_unmerged", "closed"]] as const)("a %s pull request: the fake's raw answer has the recorded answer's keys, types and enum values", async (key, how) => {
        const r = await rig();
        if (how === "merged") merge(r); else r.pr.state = "closed";
        const answer = (r.fake as unknown as { gqlEngineUpdateMerge(v: Record<string, unknown>): { body: unknown } }).gqlEngineUpdateMerge({ owner: "acme", name: "widgets", number: r.number }).body as { data: { repository: { pullRequest: Record<string, unknown> } } };
        const real = recorded[key]!;
        // The recording was made when this document also asked for the head's check state and date; it asks for neither now (the checks are A41's).
        expect(shape(answer).sort()).toEqual(shape(real).filter((k) => !/statusCheckRollup|committedDate/.test(k)).sort());
        const [fp, rp] = [answer.data.repository.pullRequest, real.data.repository.pullRequest as Record<string, unknown>];
        for (const k of ["state", "merged", "isDraft"]) expect(fp[k], k).toEqual(rp[k]);
        if (key === "merged") for (const k of ["mergeable", "mergeStateStatus"]) expect(fp[k], k).toEqual(rp[k]);
      });

      it.each([["merged", "merged"], ["closed_unmerged", "closed"]] as const)("the recorded %s answer, through the real port, is read as GitHub's own words", async (key, how) => {
        const r = await rig();
        const k = hooks();
        const body = structuredClone(recorded[key]!) as { data: { repository: { pullRequest: { number: number } } } };
        body.data.repository.pullRequest.number = r.number; // the only value changed: the number of the pull request the rig opened
        r.fake.inject = { label: /A1 EngineUpdateMerge/, reply: { status: 200, body } };
        const res = await readEngineUpdateMerge(k.deps(r), as(r), r.who.repoId);
        // the recorded closed pull request was into a stacked parent, not the default branch: the fences leave it alone; the merged one is into the default branch
        if (how === "merged") expect(res.body).toMatchObject({ advanced: "merged" });
        else expect((res.body as { advanced?: string }).advanced).toBeUndefined();
      });
    });
  });
});
