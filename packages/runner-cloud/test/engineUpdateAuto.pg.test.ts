import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { claimEngineUpdate, completeEngineUpdatePr, ENGINE_MERGE_REASONS, mergeEngineUpdate, readEngineUpdateAuto, readEngineUpdateMerge,runAutoEngineUpdateMerge, setEngineUpdateAuto, type EngineUpdateClaim } from "../src/index.js";
import { createRunPullRequestPort, type SetupInstallPort } from "../src/runPullRequest.js";
import { harness, newKey, registerKey, type Harness } from "./helpers.js";
import { FAKE_APP_LOGIN, FakeGithub, openInstallationKinds, type FakePullRequest, type FakeRepo } from "./helpers/githubFake.js";

const BASE = "a".repeat(40);
const HEAD = "c".repeat(40);
const OTHER = "d".repeat(40);
const BRANCH = "fx/engine-update-1.2.0";

/**
 * [pg] D#587 B: "Apply engine updates automatically". Same real cloud side and strict GitHub fake as the card's button (engineUpdateMerge.pg.test.ts); the automatic merge is the same code path, so these tests pin what is different:
 * off by default, the setting's own transaction and audit, and every way the merge must not happen (setting off, turned off mid-update, the person who set it no longer an owner or admin, red or pending checks, a moved head).
 * What the fake cannot do: deliver a real webhook (the wake is the function the webhook calls), and GitHub's own branch protection beyond the merge state it is told to answer.
 */
describe("applying engine updates automatically [pg]", () => {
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
    pr.requiredChecks = ["ci"]; // its base branch requires that check; the no-required-check cases change it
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
  const audits = async (accountId: string) => (await h.admin.query<{ actor: string; payload: Record<string, unknown> }>("SELECT actor, payload FROM audit_log WHERE account_id = $1 AND action = 'engine_command.issued' AND payload->>'kind' = 'auto_update_merge' ORDER BY created_at", [accountId])).rows;
  const mergeCalls = (r: Rig) => r.fake.calls.filter((c) => c.label === "A10").length;
  const update = async (id: string) => (await h.admin.query("SELECT phase, sub_step, state, pr, head_sha FROM engine_updates WHERE id = $1", [id])).rows[0];
  /** What the webhook does for a merged pull request of the update branch, on a tenant session. */
  const webhookMerged = (r: Rig) => withTenant(h.appPool, r.who.accountId, r.who.userId, async (c) => (await c.query<{ r: string }>("SELECT engine_update_pr_closed($1::uuid, $2::int, true, $3) AS r", [r.who.repoId, r.number, BRANCH])).rows[0]!.r);

  const set = (r: Rig, enabled: boolean, userId = r.who.userId) => setEngineUpdateAuto(r.deps, as(r, userId), r.who.repoId, { enabled });
  const readAuto = async (r: Rig, userId = r.who.userId) => (await readEngineUpdateAuto(r.deps, as(r, userId), r.who.repoId)).body;
  const settingsAudits = async (accountId: string) => (await h.admin.query<{ actor: string; payload: Record<string, unknown> }>("SELECT actor, payload FROM audit_log WHERE account_id = $1 AND action = 'engine_bridge.settings_changed' AND payload->>'kind' LIKE 'auto_update_%' ORDER BY created_at", [accountId])).rows;
  const wake = (r: Rig, port: SetupInstallPort = r.deps.setupInstall!, headSha: string | null = null) => runAutoEngineUpdateMerge({ pool: h.appPool, port: () => port, sleep: async () => undefined }, r.who.accountId, r.who.repoId, headSha);

  describe("a default branch that requires no check of the repository's own", () => {
    it.each([
      ["no required check at all", []],
      ["only the platform's two statuses", ["fulcrumaxe/review", "fx-gate1"]],
      ["only an empty name", ["  "]],
    ])("with %s: never merged by itself, the card's read says so, and the button still merges", async (_case, required) => {
      const r = await rig();
      r.pr.requiredChecks = required;
      await set(r, true);
      r.fake.calls.length = 0;
      expect(await wake(r)).toEqual({ done: "refused", reason: "no_required_checks" });
      expect(mergeCalls(r)).toBe(0);
      expect(await audits(r.who.accountId)).toEqual([]);
      expect((await readEngineUpdateMerge(r.deps, as(r), r.who.repoId)).body).toEqual({ pr: r.number, can_merge: true, reason: null, auto_held: true });
      expect((await mergeEngineUpdate(r.deps, as(r), r.who.repoId)).status).toBe(200);
      expect(mergeCalls(r)).toBe(1);
    });

    const refused = { type: "FORBIDDEN", path: ["repository", "pullRequest", "commits", "nodes", 0, "commit", "statusCheckRollup"], message: "Resource not accessible by integration" };
    it.each([
      ["refused outright", { data: null, errors: [refused] }],
      // GitHub answers what it may and names what it may not beside it: a required check in the filled part is still not taken.
      ["refused with partly filled data", { data: { repository: { pullRequest: { headRefOid: HEAD, commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: { contexts: { nodes: [{ name: "ci", isRequired: true }, null] } } } }] } } } }, errors: [refused] }],
    ])("the checks read is %s: nothing merges, the card says the checks could not be read, and the next read can merge", async (_case, body) => {
      const r = await rig();
      await set(r, true);
      const inject = () => (r.fake.inject = { label: /A1 EngineUpdateRequiredChecks/, reply: { status: 200, body } });
      inject();
      expect(await wake(r)).toEqual({ done: "refused", reason: "checks_unread" });
      inject();
      expect((await readEngineUpdateMerge(r.deps, as(r), r.who.repoId)).body).toEqual({ pr: r.number, can_merge: false, reason: "checks_unread" });
      inject();
      await expect(mergeEngineUpdate(r.deps, as(r), r.who.repoId)).rejects.toMatchObject({ status: 409, code: "checks_unread" });
      expect(mergeCalls(r)).toBe(0);
      expect((await mergeEngineUpdate(r.deps, as(r), r.who.repoId)).status).toBe(200);
      expect(mergeCalls(r)).toBe(1);
    });

    it("asked on the pull request token, which holds no checks or statuses, the read is refused and nothing merges by itself", async () => {
      const r = await rig();
      await set(r, true);
      const narrow = createRunPullRequestPort({ open: (repo) => openInstallationKinds(r.fake)(repo), appLogin: async () => FAKE_APP_LOGIN, sleep: async () => undefined });
      expect(await narrow.engineUpdateOwnRequiredCheck({ repo: { id: r.who.repoId, owner: "acme", name: "widgets" }, number: r.number, head: HEAD })).toBe(false);
      expect(await r.deps.setupInstall!.engineUpdateOwnRequiredCheck({ repo: { id: r.who.repoId, owner: "acme", name: "widgets" }, number: r.number, head: HEAD })).toBe(true);
    });

    it("closes the client of the required-checks read, which revokes its token, after an answer and after a refusal; a failed close changes no answer", async () => {
      const r = await rig();
      const closed: string[] = [];
      const port = (purposeAs?: "runner_pr", closeFails = false) =>
        createRunPullRequestPort({
          open: async (repo, purpose) => {
            const inner = await openInstallationKinds(r.fake)(repo, purposeAs === "runner_pr" ? undefined : purpose);
            return { request: (req) => inner.request(req), close: async () => { closed.push(String(purpose)); if (closeFails) throw new Error("revoke failed"); } };
          },
          appLogin: async () => FAKE_APP_LOGIN,
          sleep: async () => undefined,
        });
      const ask = { repo: { id: r.who.repoId, owner: "acme", name: "widgets" }, number: r.number, head: HEAD };
      expect(await port().engineUpdateOwnRequiredCheck(ask)).toBe(true);
      expect(await port("runner_pr").engineUpdateOwnRequiredCheck(ask)).toBe(false);
      expect(await port(undefined, true).engineUpdateOwnRequiredCheck(ask)).toBe(true);
      expect(closed).toEqual(["engine_checks", "engine_checks", "engine_checks"]);
    });

    it("says nothing about it while the setting is off, or where a check is required", async () => {
      const off = await rig();
      off.pr.requiredChecks = [];
      expect((await readEngineUpdateMerge(off.deps, as(off), off.who.repoId)).body).toEqual({ pr: off.number, can_merge: true, reason: null });
      const on = await rig();
      await set(on, true);
      expect((await readEngineUpdateMerge(on.deps, as(on), on.who.repoId)).body).toEqual({ pr: on.number, can_merge: true, reason: null });
    });
  });

  describe("the setting", () => {
    it("is off until someone turns it on, and a project nobody touched has no row", async () => {
      const r = await rig();
      expect(await readAuto(r)).toEqual({ enabled: false, can_edit: true });
      expect((await h.admin.query("SELECT 1 FROM engine_update_auto_apply WHERE account_id = $1", [r.who.accountId])).rows).toHaveLength(0);
      expect(await wake(r)).toEqual({ done: "off" });
      expect(r.fake.calls).toHaveLength(0); // not one call to GitHub for a project with the setting off
      expect(await audits(r.who.accountId)).toEqual([]);
    });

    it("an owner turns it on and off; each change is one audit row naming the person, and saving the same value again writes nothing", async () => {
      const r = await rig();
      expect(await set(r, true)).toMatchObject({ status: 200, body: { enabled: true, can_edit: true } });
      expect(await readAuto(r)).toEqual({ enabled: true, can_edit: true });
      await set(r, true);
      expect(await settingsAudits(r.who.accountId)).toEqual([{ actor: r.who.userId, payload: { kind: "auto_update_on", repo_id: r.who.repoId } }]);
      await set(r, false);
      expect(await readAuto(r)).toEqual({ enabled: false, can_edit: true });
      expect((await settingsAudits(r.who.accountId)).map((a) => a.payload.kind)).toEqual(["auto_update_on", "auto_update_off"]);
    });

    it("an admin may change it; a member may read it but not change it (403, nothing written); a bad body is 400; another account's repository is 404", async () => {
      const r = await rig();
      const admin = await person(r.who.accountId, "admin");
      const member = await person(r.who.accountId, "member");
      expect(await set(r, true, admin)).toMatchObject({ status: 200 });
      expect(await readAuto(r, member)).toEqual({ enabled: true, can_edit: false });
      expect(await refusal(set(r, false, member))).toEqual({ status: 403, code: "forbidden" });
      expect(await readAuto(r)).toMatchObject({ enabled: true });
      expect(await refusal(setEngineUpdateAuto(r.deps, as(r), r.who.repoId, { enabled: "yes" }))).toEqual({ status: 400, code: "invalid_body" });
      expect(await refusal(setEngineUpdateAuto(r.deps, as(r), r.who.repoId, { enabled: true, extra: 1 }))).toEqual({ status: 400, code: "invalid_body" });
      expect(await refusal(setEngineUpdateAuto(r.deps, as(r), r.who.repoId, null))).toEqual({ status: 400, code: "invalid_body" });
      const other = await seedAccount(h.admin, randomUUID());
      expect(await refusal(setEngineUpdateAuto(r.deps, { accountId: other.accountId, userId: other.userId }, r.who.repoId, { enabled: true }))).toEqual({ status: 404, code: "not_found" });
      expect(await refusal(readEngineUpdateAuto(r.deps, { accountId: other.accountId, userId: other.userId }, r.who.repoId))).toEqual({ status: 404, code: "not_found" });
      expect(await refusal(setEngineUpdateAuto(r.deps, as(r), "not-a-uuid", { enabled: true }))).toEqual({ status: 404, code: "not_found" });
    });

    it("one project's setting does not turn on another's", async () => {
      const r = await rig();
      await set(r, true);
      const r2 = await rig();
      expect(await readAuto(r2)).toEqual({ enabled: false, can_edit: true });
      expect(await wake(r2)).toEqual({ done: "off" });
    });
  });

  describe("the automatic merge", () => {
    it("on, with the checks passed: merges that pull request at that head by the same call as the button, writes one audit row as the person who turned it on, and leaves the update for the webhook", async () => {
      const r = await rig();
      await set(r, true);
      expect(await wake(r)).toEqual({ done: "merged", number: r.number });
      expect(r.fake.calls.map((c) => c.label).slice(-4)).toEqual(["A1 EngineUpdateMerge", "A1 EngineUpdateRequiredChecks", "A1 EngineUpdateRequiredChecks", "A10"]);
      expect(mergeCalls(r)).toBe(1);
      expect(r.pr).toMatchObject({ merged: true, state: "closed", mergedWith: "squash" });
      expect(r.fake.denied).toBe(0);
      expect(await audits(r.who.accountId)).toEqual([{ actor: r.who.userId, payload: { repo_id: r.who.repoId, kind: "auto_update_merge", head_sha: HEAD, pr_number: r.number, outcome: "attempted" } }, { actor: r.who.userId, payload: { repo_id: r.who.repoId, kind: "auto_update_merge", head_sha: HEAD, pr_number: r.number, outcome: "merged" } }]);
      expect(await update(r.updateId)).toMatchObject({ phase: "await_merge", pr: r.number });
      expect(await webhookMerged(r)).toBe("finished");
      expect(await update(r.updateId)).toMatchObject({ phase: "restart", sub_step: "pr_merged" });
    });

    it("a second delivery after the merge adds no second merge call and no second audit row", async () => {
      const r = await rig();
      await set(r, true);
      await wake(r);
      expect(await wake(r)).toEqual({ done: "merged", number: r.number });
      expect(mergeCalls(r)).toBe(1);
      expect(await audits(r.who.accountId)).toHaveLength(2); // the attempt and its outcome, nothing for the second delivery
      await webhookMerged(r);
      expect(await wake(r)).toEqual({ done: "refused", reason: "not_waiting" });
      expect(mergeCalls(r)).toBe(1);
    });

    const refused: Array<[string, (r: Rig) => void, string]> = [
      ["a check failed", (r) => { r.pr.checks = "FAILURE"; r.pr.mergeState = "BLOCKED"; }, "checks_failed"],
      ["a check errored", (r) => { r.pr.checks = "ERROR"; }, "checks_failed"],
      ["a check that is not required fails", (r) => { r.pr.mergeState = "UNSTABLE"; }, "checks_failed"],
      ["a check is still running", (r) => { r.pr.checks = "PENDING"; r.pr.mergeState = "BLOCKED"; }, "checks_pending"],
      ["a check is expected and has not started", (r) => { r.pr.checks = "EXPECTED"; }, "checks_pending"],
      ["checks pending though GitHub calls it clean", (r) => { r.pr.checks = "PENDING"; r.pr.mergeState = "CLEAN"; }, "checks_pending"],
      ["a draft", (r) => { r.pr.draft = true; }, "draft"],
      ["conflicts", (r) => { r.pr.mergeable = "CONFLICTING"; r.pr.mergeState = "DIRTY"; }, "conflicts"],
      ["behind the base", (r) => { r.pr.mergeState = "BEHIND"; }, "behind"],
      ["a review or rule blocks it", (r) => { r.pr.mergeState = "BLOCKED"; }, "blocked"],
      ["closed without merging", (r) => { r.pr.state = "closed"; }, "pr_changed"],
      ["somebody pushed to the update's branch", (r) => { r.repo.branches.get(BRANCH)!.oid = OTHER; }, "pr_changed"],
      ["a fork's branch", (r) => { r.pr.fork = true; }, "pr_changed"],
      ["no merge method allowed", (r) => { r.repo.mergeMethods = { squash: false, merge: false, rebase: false }; }, "merge_method"],
    ];
    it.each(refused)("never merges when %s (%s), and writes nothing", async (_n, arrange, reason) => {
      const r = await rig();
      await set(r, true);
      arrange(r);
      expect(await wake(r)).toEqual({ done: "refused", reason });
      expect(mergeCalls(r)).toBe(0);
      expect(await audits(r.who.accountId)).toEqual([]);
      expect(r.fake.denied).toBe(0);
      expect(ENGINE_MERGE_REASONS).toContain(reason);
    });

    it("GitHub is still working out mergeability: tries again shortly, and merges once it says clean", async () => {
      const r = await rig();
      await set(r, true);
      r.pr.mergeable = "UNKNOWN";
      r.pr.mergeState = "UNKNOWN";
      const slept: number[] = [];
      const out = await runAutoEngineUpdateMerge({ pool: h.appPool, port: () => r.deps.setupInstall!, retryMs: 7, sleep: async (ms) => { slept.push(ms); r.pr.mergeable = "MERGEABLE"; r.pr.mergeState = "CLEAN"; } }, r.who.accountId, r.who.repoId);
      expect(out).toEqual({ done: "merged", number: r.number });
      expect(slept).toEqual([7]);
    });

    it("still unknown after the retries: refused as computing, never merged", async () => {
      const r = await rig();
      await set(r, true);
      r.pr.mergeable = "UNKNOWN";
      r.pr.mergeState = "UNKNOWN";
      const slept: number[] = [];
      expect(await runAutoEngineUpdateMerge({ pool: h.appPool, port: () => r.deps.setupInstall!, sleep: async (ms) => { slept.push(ms); } }, r.who.accountId, r.who.repoId)).toEqual({ done: "refused", reason: "computing" });
      expect(slept).toHaveLength(2);
      expect(mergeCalls(r)).toBe(0);
    });

    it("the head moves between the read and the merge: GitHub refuses the head that was named, nothing merges, and the record is the attempt and its refusal", async () => {
      const r = await rig();
      await set(r, true);
      r.fake.before = (req) => {
        if (req.method === "PUT") r.repo.branches.get(BRANCH)!.oid = OTHER;
      };
      expect(await wake(r)).toEqual({ done: "refused", reason: "pr_changed" });
      expect(r.pr.merged).toBeUndefined();
      expect((await audits(r.who.accountId)).map((a) => a.payload.outcome)).toEqual(["attempted", "pr_changed"]);
    });

    it("GitHub's own rule refuses at the merge call (branch protection the read did not show): blocked, never bypassed, recorded as attempted then blocked", async () => {
      const r = await rig();
      await set(r, true);
      r.repo.mergeBlocked = true;
      expect(await wake(r)).toEqual({ done: "refused", reason: "blocked" });
      expect(r.pr.merged).toBeUndefined();
      expect((await audits(r.who.accountId)).map((a) => a.payload.outcome)).toEqual(["attempted", "blocked"]);
    });

    it("a head commit with no checks is never merged by the automatic path: not when the pull request was just opened (young), not 10 minutes later, not with the pull request CLEAN, not when the wake names the head", async () => {
      const r = await rig();
      await set(r, true);
      r.pr.checks = undefined; // no check suite has registered; GitHub still calls it CLEAN (no required checks)
      r.pr.committedAt = new Date(Date.now() - 30 * 1000).toISOString();
      expect(await wake(r)).toEqual({ done: "refused", reason: "checks_pending" });
      expect(await wake(r, undefined, HEAD)).toEqual({ done: "refused", reason: "checks_pending" });
      for (const minutes of [10, 11, 600]) {
        r.pr.committedAt = new Date(Date.now() - minutes * 60 * 1000 - 1000).toISOString();
        expect(await wake(r)).toEqual({ done: "refused", reason: "no_checks" });
        expect(await wake(r, undefined, HEAD)).toEqual({ done: "refused", reason: "no_checks" });
      }
      expect(mergeCalls(r)).toBe(0);
      expect(r.pr.merged).toBeUndefined();
      expect(await audits(r.who.accountId)).toEqual([]);
      expect(r.fake.denied).toBe(0);
    });

    it("a check event for some other commit starts nothing, with no GitHub call", async () => {
      const r = await rig();
      await set(r, true);
      expect(await wake(r, undefined, OTHER)).toEqual({ done: "other_head" });
      expect(r.fake.calls).toHaveLength(0);
      expect(mergeCalls(r)).toBe(0);
      expect(await wake(r, undefined, HEAD)).toEqual({ done: "merged", number: r.number });
    });

    it("nothing waiting (no update at await_merge): refused as not_waiting without a GitHub call", async () => {
      const r = await rig();
      await set(r, true);
      await h.admin.query("UPDATE engine_updates SET phase = 'restart', sub_step = 'pr_merged' WHERE id = $1", [r.updateId]);
      expect(await wake(r)).toEqual({ done: "refused", reason: "not_waiting" });
      expect(r.fake.calls).toHaveLength(0);
    });
  });

  describe("turning it off, and the person behind it", () => {
    it("turned off before the wake: nothing is merged", async () => {
      const r = await rig();
      await set(r, true);
      await set(r, false);
      expect(await wake(r)).toEqual({ done: "off" });
      expect(r.fake.calls).toHaveLength(0);
      expect(r.pr.merged).toBeUndefined();
    });

    it("turned off mid-update, after the pull request was already read as mergeable but before the merge is sent: nothing is merged and nothing is written", async () => {
      const r = await rig();
      await set(r, true);
      const real = r.deps.setupInstall!;
      const port = new Proxy(real, {
        get: (t, prop, rcv) => {
          const v = Reflect.get(t, prop, rcv);
          if (prop !== "engineUpdateMergeState") return v;
          return async (...a: unknown[]) => {
            const seen = await (v as (...x: unknown[]) => Promise<unknown>).apply(t, a);
            await h.admin.query("UPDATE engine_update_auto_apply SET enabled = false WHERE account_id = $1", [r.who.accountId]);
            return seen;
          };
        },
      });
      expect(await wake(r, port)).toEqual({ done: "off" });
      expect(mergeCalls(r)).toBe(0);
      expect(r.pr.merged).toBeUndefined();
      expect(await audits(r.who.accountId)).toEqual([]);
    });

    it("the person who turned it on is no longer an owner or admin: nothing merges (the setting stays on record, but it has no authority)", async () => {
      const r = await rig();
      const admin = await person(r.who.accountId, "admin");
      await set(r, true, admin);
      await h.admin.query("UPDATE account_members SET role = 'member' WHERE account_id = $1 AND user_id = $2", [r.who.accountId, admin]);
      expect(await wake(r)).toEqual({ done: "off" });
      expect(mergeCalls(r)).toBe(0);
      await h.admin.query("DELETE FROM account_members WHERE account_id = $1 AND user_id = $2", [r.who.accountId, admin]);
      expect(await wake(r)).toEqual({ done: "off" });
      expect(r.fake.calls.filter((c) => c.label === "A10")).toHaveLength(0);
      expect(await audits(r.who.accountId)).toEqual([]);
    });

    it("the audit actor is the person who last set it, not whoever else is an owner", async () => {
      const r = await rig();
      const admin = await person(r.who.accountId, "admin");
      await set(r, true);
      await set(r, false);
      await set(r, true, admin);
      await wake(r);
      expect((await audits(r.who.accountId)).map((a) => a.actor)).toEqual([admin, admin]);
    });
  });

  describe("row security on the setting", () => {
    it("set_by is pinned to the signed-in person at the database: an owner cannot write another person's id as the actor, on insert or on update", async () => {
      const r = await rig();
      const admin = await person(r.who.accountId, "admin");
      await expect(withTenant(h.appPool, r.who.accountId, r.who.userId, (c) => c.query("INSERT INTO engine_update_auto_apply (account_id, repo_id, enabled, set_by) VALUES ($1, $2, true, $3)", [r.who.accountId, r.who.repoId, admin]))).rejects.toThrow(/row-level security/);
      await set(r, true);
      await expect(withTenant(h.appPool, r.who.accountId, r.who.userId, (c) => c.query("UPDATE engine_update_auto_apply SET set_by = $1 WHERE repo_id = $2", [admin, r.who.repoId]))).rejects.toThrow(/row-level security/);
      await expect(withTenant(h.appPool, r.who.accountId, r.who.userId, (c) => c.query("UPDATE engine_update_auto_apply SET set_by = NULL WHERE repo_id = $1", [r.who.repoId]))).rejects.toThrow(/row-level security/);
      expect((await h.admin.query("SELECT set_by FROM engine_update_auto_apply WHERE repo_id = $1", [r.who.repoId])).rows[0]!.set_by).toBe(r.who.userId);
    });

    it("a member cannot write the row directly, and another account cannot read or write it", async () => {
      const r = await rig();
      await set(r, true);
      const member = await person(r.who.accountId, "member");
      await expect(withTenant(h.appPool, r.who.accountId, member, (c) => c.query("UPDATE engine_update_auto_apply SET enabled = false WHERE repo_id = $1", [r.who.repoId]))).resolves.toMatchObject({ rowCount: 0 });
      const other = await seedAccount(h.admin, randomUUID());
      const seen = await withTenant(h.appPool, other.accountId, other.userId, (c) => c.query("SELECT 1 FROM engine_update_auto_apply WHERE repo_id = $1", [r.who.repoId]));
      expect(seen.rowCount).toBe(0);
      expect(await readAuto(r)).toMatchObject({ enabled: true });
    });
  });
});
