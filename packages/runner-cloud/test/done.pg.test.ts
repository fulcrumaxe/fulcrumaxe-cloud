import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CHECK_NOT_RUN_REASONS, DoneReply, DoneRetryReply, StopReply, sha256Text, signJob, type Check, type DoneCheck, type Job } from "@fulcrumaxe/runner-protocol";
import { RUNNER_PUSHING_ROLES } from "@fx/gh-policy";
import { RUNNER_REPLACE_ROUND_KIND } from "@fx/runner";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import {
  DISPATCH_BASE_KIND,
  MAX_BODY_BYTES,
  createRunPullRequestPort, RunPullRequestError,
  donePath,
  doneRun,
  toResponse,
  type RunnerCloudDeps,
  type RunnerDoneStored,
  type RunnerHttpRequest,
  type RunnerLeaseOps,
} from "../src/index.js";
import { FAKE_APP_LOGIN, FakeGithub, type FakeChangeType, type FakeRepo } from "./helpers/githubFake.js";
import { harness, newKey, registerKey, signed, type Harness, type TestKey } from "./helpers.js";

/**
 * [pg] D#6 R2b-3f: the `done` route's judgement of a run, against the real tables for everything it reads (the run, its signed job, the
 * repository, the Spec's scope, the work item, the dispatch record) and the real GitHub port over a strict fake of GitHub. The lease
 * facade is a recording stand-in here (the worker's own suite drives the real one); what is proved is which verdict the route reaches, and
 * which calls it makes, for every outcome and every failure reason.
 */
describe("done route [pg]", () => {
  let h: Harness;
  let A: SeedRefs;
  let key: TestKey;
  let runnerId: string;
  const signing = generateKeyPairSync("ed25519").privateKey;

  const begun: Array<Record<string, unknown>> = [];
  const finished: Array<Record<string, unknown>> = [];
  let begin: Awaited<ReturnType<RunnerLeaseOps["beginRunnerDone"]>> = { kind: "proceed" };
  let finish: "echo" | Awaited<ReturnType<RunnerLeaseOps["finishRunnerDone"]>> = "echo";
  const handed: Array<Record<string, unknown>> = [];
  // D#6 CHECKFIX-SUCCESS-AS-FAILED: the stand-in for the worker's refusal record; `onNote` runs at the moment the route calls it (before the private pull request is closed).
  const noted: Array<Record<string, unknown>> = [];
  let note: Awaited<ReturnType<NonNullable<RunnerLeaseOps["noteScopeRefusal"]>>> = { kind: "noted", publicPr: null };
  let onNote: (() => void) | null = null;
  // D#6 SCOPE-REFUSAL-FOLLOWUPS: the stand-in for the worker's record of a close the cloud makes for another cause (a pull request whose files it could not read).
  const cloudNoted: Array<Record<string, unknown>> = [];
  let cloudNote: Awaited<ReturnType<NonNullable<RunnerLeaseOps["noteCloudClose"]>>> = { kind: "noted", publicPr: null };
  let onCloudNote: (() => void) | null = null;
  let withNote = true;
  let handoff: Awaited<ReturnType<NonNullable<RunnerLeaseOps["completeHandoffOnDone"]>>> = { kind: "none" };
  const never = async () => {
    throw new Error("not used by these tests");
  };
  const leases: RunnerLeaseOps = {
    claimRunnerRun: never,
    heartbeatRunnerRun: never,
    ingestRunnerEvents: never,
    gitTicketContext: never,
    signGitTicket: never,
    beginRunnerDone: async (input) => (begun.push({ ...input }), begin),
    finishRunnerDone: async (input) => (finished.push({ ...input }), finish === "echo" ? { kind: "recorded", verdict: input.verdict } : finish),
    completeHandoffOnDone: async (input) => (handed.push({ ...input }), handoff),
    noteScopeRefusal: async (input) => (onNote?.(), noted.push({ ...input }), note),
    noteCloudClose: async (input) => (onCloudNote?.(), cloudNoted.push({ ...input }), cloudNote),
  };
  const leasesWithoutNote = (): RunnerLeaseOps => {
    const rest: RunnerLeaseOps = { ...leases };
    delete rest.noteScopeRefusal;
    delete rest.noteCloudClose;
    return rest;
  };

  beforeAll(async () => {
    h = await harness();
    A = await seedAccount(h.admin, randomUUID());
    key = newKey();
    runnerId = await registerKey(h.admin, A.accountId, A.userId, key);
    await h.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets', execution_mode = 'runner_local' WHERE id = $1", [A.repoId]);
    await h.admin.query("UPDATE work_items SET title = 'Add the footer' WHERE id = $1", [A.workItemId]);
  });
  afterAll(() => h.close());
  beforeEach(() => {
    begun.length = 0;
    finished.length = 0;
    begin = { kind: "proceed" };
    finish = "echo";
    handed.length = 0;
    handoff = { kind: "none" };
    noted.length = 0;
    note = { kind: "noted", publicPr: null };
    onNote = null;
    cloudNoted.length = 0;
    cloudNote = { kind: "noted", publicPr: null };
    onCloudNote = null;
    withNote = true;
  });

  interface Scene {
    runId: string;
    gen: number;
    branch: string;
    fake: FakeGithub;
    repo: FakeRepo;
    call: (over?: { body?: object; deps?: Partial<RunnerCloudDeps> }) => Promise<{ status: number; body: unknown; headers?: Record<string, string> }>;
  }
  interface SceneOptions {
    /** D#598 P1g-3a-3: the cloud's own marker of the round a person's confirmed Replace started (written in its create transaction). */
    replaceRound?: boolean;
    /** D#598 P1g-3a-3: the run's own plane-push attempt, as the report left it: finished `updated`, finished with another outcome, or not finished. None by default. */
    attempt?: "updated" | "refused" | "open";
    role?: string;
    runtime?: string;
    runMode?: string;
    repoMode?: string;
    gen?: number;
    files?: Array<{ path: string; changeType: FakeChangeType }>;
    aheadBy?: number;
    /** false: the run's branch is not pushed at all. */
    pushed?: boolean;
    drafts?: boolean;
    /** The Spec's `acceptance_files`; `false` attaches no spec version at all. */
    scope?: unknown;
    /** The Spec's `private_files`; absent writes none. */
    privateFiles?: unknown;
    continues?: { branch: string } | null;
    /** The job's task kind; a continuation is `fix` unless this says otherwise. */
    taskKind?: Job["task"]["kind"];
    /** The head recorded at dispatch: a hash, null (branch absent then), or "unrecorded" (no row). */
    dispatchBase?: string | null | "unrecorded";
    branchOid?: string;
    port?: "real" | "none";
    /** false: the run has no work item. */
    workItem?: false;
    /** D#6 R-CHK-3: the approved check the run's signed job carries. */
    check?: Check;
    /** D#6 CHECK-FIX-SCOPE: the signed job's `scope` and round kind (a check-fix round carries the Spec's patterns plus the added files). */
    jobScope?: string[];
    fixKind?: "check_fix" | "review_fix";
    /** A check-only run: the row's role is `check-runner`, the signed job an executor fix job naming this commit. */
    checkOnly?: string;
    /** The signed job's role, when it differs from the row's. */
    jobRole?: string;
  }

  const file = (path: string, changeType: FakeChangeType = "MODIFIED") => ({ path, changeType });

  async function scene(o: SceneOptions = {}): Promise<Scene> {
    const runId = randomUUID();
    const gen = o.gen ?? 1;
    const fake = new FakeGithub();
    const repo = fake.addRepo("acme", "widgets", { supportsDrafts: o.drafts ?? true });
    const branch = o.continues ? o.continues.branch : `fx/${runId}-g${gen}`;
    if (o.pushed !== false) fake.pushBranch(repo, branch, { files: o.files ?? [file("src/app.ts")], aheadBy: o.aheadBy ?? 1, ...(o.branchOid ? { oid: o.branchOid } : {}) });

    let specId: string | null = null;
    if (o.scope !== false) {
      specId = randomUUID();
      await h.admin.query(
        `INSERT INTO spec_versions (id, account_id, work_item_id, version, body, body_sha256, frontmatter, created_by_kind)
         VALUES ($1, $2, $3, (SELECT COALESCE(max(version), 0) + 1 FROM spec_versions WHERE work_item_id = $3), 'spec', $4, $5::jsonb, 'system')`,
        [specId, A.accountId, A.workItemId, sha256Text("spec"), JSON.stringify({ acceptance_files: o.scope === undefined ? ["src/**"] : o.scope, ...(o.privateFiles === undefined ? {} : { private_files: o.privateFiles }) })],
      );
    }
    const job: Job = {
      schema_version: 1,
      job_id: randomUUID(),
      run_id: runId,
      repo: { id: A.repoId, owner: "acme", name: "widgets", private: true },
      role: (o.jobRole ?? (o.checkOnly ? "executor" : o.role ?? "executor")) as Job["role"],
      mode: "local",
      spec: null,
      task: { kind: o.taskKind ?? (o.continues ? "fix" : "implement"), prompt: "p", prompt_sha256: sha256Text("p") },
      role_card: { text: "c", sha256: sha256Text("c") },
      role_tools_sha256: "a".repeat(64),
      continues: o.continues ? { parent_run_id: randomUUID(), session_id: "sess-1", branch: o.continues.branch } : null,
      branch_prefix: "fx/",
      model_hint: null,
      issued_at: "2026-10-10T12:00:00.000Z",
      expires_at: "2026-10-13T12:00:00.000Z",
      key_id: "k1",
      ...(o.check ? { check: o.check } : {}),
      ...(o.jobScope ? { scope: o.jobScope } : {}),
      ...(o.fixKind ? { fix_round_kind: o.fixKind } : {}),
      ...(o.checkOnly ? { check_only: { head_sha: o.checkOnly } } : {}),
    };
    await h.admin.query(
      `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, execution_mode, dispatch_repo_id, job_signed, runner_id, lease_generation, lease_expires_at, started_at, spec_version_id)
       VALUES ($1, $2, $3, $4, $5, 'running', $6, $7, $8::jsonb, $9, $10, now() + interval '90 seconds', now(), $11)`,
      [runId, A.accountId, o.workItem === false ? null : A.workItemId, o.role ?? "executor", o.runtime ?? "runner", o.runMode ?? "runner_local", A.repoId, JSON.stringify(signJob(job, signing)), runnerId, gen, specId],
    );
    if (o.repoMode) await h.admin.query("UPDATE repos SET execution_mode = $2 WHERE id = $1", [A.repoId, o.repoMode]);
    else await h.admin.query("UPDATE repos SET execution_mode = 'runner_local' WHERE id = $1", [A.repoId]);
    if (o.dispatchBase !== undefined && o.dispatchBase !== "unrecorded") {
      await h.admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, $3, $4::jsonb)", [A.accountId, runId, DISPATCH_BASE_KIND, JSON.stringify({ head_oid: o.dispatchBase })]);
    }
    if (o.replaceRound) await h.admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 3, $3, '{}'::jsonb)", [A.accountId, runId, RUNNER_REPLACE_ROUND_KIND]);
    if (o.attempt !== undefined) {
      await h.admin.query("DELETE FROM plane_pushes WHERE work_item_id = $1", [A.workItemId]);
      const { rows } = await h.admin.query<{ id: string }>(
        "INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest) VALUES ($1, $2, $3, 'acme/widgets-public', $4) RETURNING id",
        [A.accountId, A.workItemId, A.repoId, "f".repeat(64)],
      );
      await h.admin.query(
        `INSERT INTO plane_push_attempts (account_id, plane_push_id, run_id, lease_generation, runtime, kind, attempt_no, token_issued_at, finished_at, outcome)
         VALUES ($1, $2, $3, $4, 'runner', 'fix_round', 1, now(), ${o.attempt === "open" ? "NULL" : "now()"}, $5)`,
        [A.accountId, rows[0]!.id, runId, gen, o.attempt === "open" ? null : o.attempt],
      );
    }
    const port = createRunPullRequestPort({ open: async () => fake, appLogin: async () => FAKE_APP_LOGIN, sleep: async () => undefined });
    return {
      runId,
      gen,
      branch,
      fake,
      repo,
      call: ({ body, deps } = {}) =>
        toResponse(() => {
          const payload = body ?? { run_id: runId, lease_generation: gen };
          const req: RunnerHttpRequest = signed(key, donePath(runId), payload);
          return doneRun(h.deps({ leases: withNote ? leases : leasesWithoutNote(), pullRequests: o.port === "none" ? null : port, ...deps }), req, runId);
        }),
    };
  }

  const labels = (f: FakeGithub) => f.calls.map((c) => c.label);
  const verdictOf = (): RunnerDoneStored => finished[0]!.verdict as RunnerDoneStored;
  const parsedDone = (res: { body: unknown }) => DoneReply.parse(res.body);

  describe("an executor with a commit inside the Spec's scope", () => {
    it("opens a DRAFT first, reads the paths, marks it ready, and succeeds with the pull request number: A1 to A5 only, zero refusals", async () => {
      const s = await scene({ files: [file("src/app.ts"), file("src/lib/x.ts", "ADDED")] });
      const res = await s.call();
      expect(res.status).toBe(200);
      expect(parsedDone(res)).toEqual({ continue: false, outcome: "succeeded", failure_reason: null, pr_number: 1 });
      expect(labels(s.fake)).toEqual(["A2", "A1 RunBranchState", "A1 RunBranchCommits", "A3", "A4", "A1 PullRequestFiles", "A1 MarkReady"]);
      expect(s.fake.denied).toBe(0);
      expect(s.repo.pulls).toHaveLength(1);
      expect(s.repo.pulls[0]).toMatchObject({ draft: false, state: "open", head: s.branch, title: "Add the footer" });
      expect(s.repo.pulls[0]!.body).toContain(s.runId);
      // The branch the verdict was judged on is recorded next to the pull request number (C25 section 1.2).
      expect(verdictOf()).toEqual({ outcome: "succeeded", failureReason: null, prNumber: 1, branch: s.branch, headOid: "b".repeat(40) });
    });

    it("the pull request body names the work item's issue (Closes #N) from our own row, so the webhook moves the item at once; an item with no issue gets today's body", async () => {
      await h.admin.query("UPDATE work_items SET gh_number = 595 WHERE id = $1", [A.workItemId]);
      try {
        const s = await scene({ files: [file("src/app.ts")] });
        expect((await s.call()).status).toBe(200);
        expect(s.repo.pulls[0]!.body.split("\n")).toContain("Closes #595");
      } finally {
        await h.admin.query("UPDATE work_items SET gh_number = NULL WHERE id = $1", [A.workItemId]);
      }
      const bare = await scene({ files: [file("src/app.ts")] });
      await bare.call();
      expect(bare.repo.pulls[0]!.body).not.toMatch(/Closes #/);
    });

    it("the body of a run on the customer's machine says so, even when the repo was switched to the sandbox while it ran", async () => {
      const s = await scene({ files: [file("src/app.ts")], repoMode: "sandbox" });
      expect((await s.call()).status).toBe(200);
      expect(s.repo.pulls[0]!.body).toContain("The agent ran on your own machine;");
    });

    it("records the fresh run's branch fx/<run>-g<generation> with the pull request number, on a violation too, and no branch where there is no pull request", async () => {
      const g2 = await scene({ gen: 2 });
      await g2.call();
      expect(verdictOf().branch).toBe(`fx/${g2.runId}-g2`);
      finished.length = 0;
      const violation = await scene({ files: [file("outside/x.ts", "ADDED")] });
      await violation.call();
      expect(verdictOf()).toMatchObject({ failureReason: "scope_violation", prNumber: 1, branch: violation.branch });
      // Only a run that succeeded has a head recorded: a refused run's branch is never cleaned up on the strength of one.
      expect(verdictOf()).not.toHaveProperty("headOid");
      finished.length = 0;
      const none = await scene({ aheadBy: 0 });
      await none.call();
      expect(verdictOf()).toEqual({ outcome: "failed", failureReason: "no_commit", prNumber: null, detail: "no_file_change" });
    });

    it("passes the runner's session id and agentOutput on to be recorded, and nothing else of its body", async () => {
      const s = await scene();
      await s.call({ body: { run_id: s.runId, lease_generation: s.gen, session_id: "7f0c1d2e-aaaa", agentOutput: { verdict: "pass", note: "ok" } } });
      expect(finished[0]).toMatchObject({ accountId: A.accountId, runnerId, runId: s.runId, leaseGeneration: s.gen, sessionId: "7f0c1d2e-aaaa", agentOutput: { verdict: "pass", note: "ok" } });
    });

    it("every change type that deletes nothing passes when its path is in scope: ADDED, MODIFIED, CHANGED, DELETED and COPIED", async () => {
      const s = await scene({ files: (["ADDED", "MODIFIED", "CHANGED", "DELETED", "COPIED"] as const).map((t, i) => file(`src/f${i}.ts`, t)) });
      expect(parsedDone(await s.call())).toMatchObject({ outcome: "succeeded", pr_number: 1 });
    });

    it("scope entries with brace groups and Next.js segments are held to (C23)", async () => {
      const s = await scene({ scope: ["apps/web/app/api/runner/runs/[id]/{events,done}/route.ts"], files: [file("apps/web/app/api/runner/runs/[id]/done/route.ts")] });
      expect(parsedDone(await s.call())).toMatchObject({ outcome: "succeeded" });
    });
  });

  // D#6 R-CHK-3 (C47). Ids in this block are prefixed `chk3-` in the comments only: the scene makes its own random run ids.
  describe("a check-only run (stored as check-runner, signed as an executor fix job)", () => {
    const APPROVED: Check = { argv: ["bash", "scripts/check.sh"], dev_shell: true, timeout_s: 5400 };
    const HEAD = "d".repeat(40);
    const DIGEST = createHash("sha256").update(JSON.stringify([APPROVED.argv, APPROVED.dev_shell])).digest("hex");
    const report = (over: Partial<DoneCheck> = {}): DoneCheck => ({ exit_code: 0, duration_ms: 1000, timed_out: false, skipped_tests: 0, summary: "ok", commit: HEAD, ...over });
    const run = async (check: DoneCheck | undefined, o: SceneOptions = {}, extra: object = {}) => {
      const s = await scene({ role: "check-runner", checkOnly: HEAD, check: APPROVED, continues: { branch: `fx/${randomUUID()}-g1` }, ...o });
      const res = await s.call({ body: { run_id: s.runId, lease_generation: s.gen, ...(check ? { check } : {}), ...extra } });
      return { s, res };
    };

    it.each([
      ["passes", {}, "succeeded", null],
      ["fails", { exit_code: 1, summary: "1 test failed" }, "failed", "check_failed"],
    ])("a check that %s is all that is recorded: a commit, a session and a result beside it open, read and store nothing", async (_n, over, outcome, reason) => {
      const { s, res } = await run(report(over as Partial<DoneCheck>), {}, { session_id: "sess-9", agentOutput: { verdict: "pass", summary: "built it" }, context_ledger: { basis: "partial", sections: [], tool_output_bytes: {}, compactions: 0 } });
      expect(parsedDone(res)).toEqual({ continue: false, outcome, failure_reason: reason, pr_number: null });
      expect(labels(s.fake)).toEqual([]);
      expect(finished[0]).not.toHaveProperty("agentOutput");
      expect(finished[0]).not.toHaveProperty("sessionId");
      // No agent ran, so there are no context figures to keep, whatever the runner sends.
      expect(finished[0]).not.toHaveProperty("contextLedger");
      expect(finished[0]!.verdict).not.toHaveProperty("branch");
      const { commit: _named, ...stored } = report(over as Partial<DoneCheck>);
      expect(finished[0]!.check).toEqual(stored);
      expect(finished[0]!.checkedOn).toEqual({ headSha: HEAD, commandSha256: DIGEST });
    });

    it.each([["no dev shell could be built", { reason: "not_set_up" }], ["the runner gave no reason", {}]])("a check that never started (%s) is not run, not failed", async (_n, over) => {
      const { res } = await run(report({ exit_code: null, summary: "", ...over }));
      expect(parsedDone(res)).toMatchObject({ outcome: "failed", failure_reason: "check_not_run", pr_number: null });
      expect(finished[0]!.check).toMatchObject({ exit_code: null, timed_out: false });
    });

    it("a check stopped at its time limit failed", async () => {
      const { res } = await run(report({ exit_code: null, timed_out: true }));
      expect(parsedDone(res)).toMatchObject({ failure_reason: "check_failed" });
    });

    it("a run its owner took over sends no result and ends taken_over, with no check recorded", async () => {
      const s = await scene({ role: "check-runner", checkOnly: HEAD, check: APPROVED, continues: { branch: `fx/${randomUUID()}-g1` } });
      await h.admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 5, 'runner.event', $3::jsonb)", [A.accountId, s.runId, JSON.stringify({ type: "taken_over" })]);
      const res = await s.call();
      expect(parsedDone(res)).toMatchObject({ outcome: "failed", failure_reason: "taken_over" });
      expect(finished[0]).not.toHaveProperty("check");
      expect(labels(s.fake)).toEqual([]);
    });

    it.each([["another commit", { commit: "e".repeat(40) }], ["no commit", { commit: undefined }]])("a result naming %s is stored against no commit, so it clears nothing", async (_n, over) => {
      await run(report(over));
      expect(finished[0]!.checkedOn).toEqual({ headSha: null, commandSha256: DIGEST });
    });

    it.each([
      ["no check result", undefined, {}],
      ["a row under the other role", report(), { role: "executor" }],
      ["a job that is not check-only", report(), { checkOnly: undefined, jobRole: "executor" }],
    ])("with %s nothing is judged: internal_error, and GitHub is not asked", async (_n, check, o) => {
      // What an agent would report beside it is not passed on either: a check-only run had none.
      const { s, res } = await run(check as DoneCheck | undefined, o as SceneOptions, { session_id: "sess-9", agentOutput: { verdict: "pass", summary: "x", pr_number: 99 } });
      expect(parsedDone(res)).toMatchObject({ outcome: "failed", failure_reason: "internal_error", pr_number: null });
      expect(finished[0]).not.toHaveProperty("agentOutput");
      expect(finished[0]).not.toHaveProperty("sessionId");
      expect(labels(s.fake)).toEqual([]);
    });
  });

  describe("the approved check (R-CHK-3)", () => {
    const APPROVED: Check = { argv: ["bash", "scripts/check.sh"], dev_shell: true, timeout_s: 5400 };
    const report = (over: Partial<DoneCheck> = {}): DoneCheck => ({ exit_code: 0, duration_ms: 41 * 60_000, timed_out: false, skipped_tests: 3, summary: "ok", ...over });

    it("a passing check goes on to the commit and scope tests, and its result is passed on to be recorded with the verdict", async () => {
      const s = await scene({ check: APPROVED });
      const res = await s.call({ body: { run_id: s.runId, lease_generation: s.gen, check: report() } });
      expect(parsedDone(res)).toMatchObject({ outcome: "succeeded", pr_number: 1 });
      expect(finished[0]!.check).toEqual(report());
    });

    describe("the commit a result belongs to", () => {
      const TIP = "c".repeat(40);
      const DIGEST = createHash("sha256").update(JSON.stringify([APPROVED.argv, APPROVED.dev_shell])).digest("hex");
      const recorded = async (o: SceneOptions, check: DoneCheck) => {
        const s = await scene({ check: APPROVED, branchOid: TIP, ...o });
        await s.call({ body: { run_id: s.runId, lease_generation: s.gen, check } });
        return finished.at(-1)!.checkedOn;
      };

      it("the commit the runner names is recorded when the run's branch stands on it, for a pass and for a failure, with the command's digest", async () => {
        expect(await recorded({}, report({ commit: TIP }))).toEqual({ headSha: TIP, commandSha256: DIGEST });
        expect(await recorded({}, report({ commit: TIP, exit_code: 1 }))).toEqual({ headSha: TIP, commandSha256: DIGEST });
      });

      it("a fix round that added nothing and passed records the head it was judged on, though the runner published nothing", async () => {
        const branch = `fx/${randomUUID()}-g1`;
        expect(await recorded({ continues: { branch }, dispatchBase: TIP }, report())).toEqual({ headSha: TIP, commandSha256: DIGEST });
        expect(finished.at(-1)!.verdict).toMatchObject({ outcome: "succeeded" });
      });

      it("GitHub not answering for a moment asks a failed check's report again, and records its commit the next time", async () => {
        const s = await scene({ check: APPROVED, branchOid: TIP });
        const real = createRunPullRequestPort({ open: async () => s.fake, appLogin: async () => FAKE_APP_LOGIN, sleep: async () => undefined });
        let failures = 1;
        const flaky: typeof real = { ...real, branchState: async (input) => { if (failures-- > 0) throw new RunPullRequestError("unavailable", 502); return real.branchState(input); } };
        const send = () => s.call({ body: { run_id: s.runId, lease_generation: s.gen, check: report({ commit: TIP, exit_code: 1 }) }, deps: { pullRequests: flaky } });
        const before = finished.length;
        expect((await send()).body).toMatchObject({ retry_after: expect.any(Number) });
        expect(finished).toHaveLength(before);
        await send();
        expect(finished.at(-1)!.checkedOn).toEqual({ headSha: TIP, commandSha256: DIGEST });
      });

      it.each([
        ["no commit is named", {}, undefined],
        ["the branch stands on another commit", {}, "d".repeat(40)],
        ["the commit is where the run started", { dispatchBase: TIP }, TIP],
        ["the branch was never pushed", { pushed: false }, TIP],
        ["the branch is not ahead of its base", { aheadBy: 0 }, TIP],
      ] as Array<[string, SceneOptions, string | undefined]>)("no commit is recorded when %s", async (_name, o, commit) => {
        expect(await recorded(o, report(commit === undefined ? {} : { commit }))).toEqual({ headSha: null, commandSha256: DIGEST });
      });
    });

    // #751: a generated file beside a route in the Spec's list is in scope only when the runner's passing check vouched that it equals a fresh generator run.
    describe("generated files beside a listed route (#751)", () => {
      const ROUTE = "packages/api/src/routes/runs.ts";
      const OPENAPI = "packages/api/openapi.json";
      const CLIENT = "packages/api-client/src/generated.ts";
      const withRoute = { scope: [ROUTE], check: APPROVED, files: [file(ROUTE), file(OPENAPI), file(CLIENT)] };
      const vouch = (s: Scene, derived_fresh: unknown, over: Partial<DoneCheck> = {}) => ({ body: { run_id: s.runId, lease_generation: s.gen, check: { ...report(over), derived_fresh } } });

      it("a regenerated file the runner vouched for is in scope: the run succeeds and the pull request is marked ready", async () => {
        const s = await scene(withRoute);
        expect(parsedDone(await s.call(vouch(s, [OPENAPI, CLIENT])))).toMatchObject({ outcome: "succeeded", pr_number: 1 });
      });

      it("a generated file nobody vouched for stays out of scope: scope_violation naming both, and the pull request is closed", async () => {
        const s = await scene(withRoute);
        expect(parsedDone(await s.call({ body: { run_id: s.runId, lease_generation: s.gen, check: report() } }))).toEqual({ continue: false, outcome: "failed", failure_reason: "scope_violation", pr_number: 1 });
        expect(noted[0]).toMatchObject({ refusal: { reason: "scope_violation", paths: [OPENAPI, CLIENT] } });
      });

      it("only the file vouched for is lifted: a hand-edited sibling still ends scope_violation", async () => {
        const s = await scene(withRoute);
        expect(parsedDone(await s.call(vouch(s, [CLIENT])))).toMatchObject({ outcome: "failed", failure_reason: "scope_violation" });
        expect(noted[0]).toMatchObject({ refusal: { paths: [OPENAPI] } });
      });

      it("a vouching for a path that is not a generated output is no vouching at all", async () => {
        const s = await scene({ ...withRoute, files: [file(ROUTE), file(OPENAPI), file("packages/api/src/openapi.ts")] });
        expect(parsedDone(await s.call(vouch(s, [OPENAPI, "packages/api/src/openapi.ts"])))).toMatchObject({ outcome: "failed", failure_reason: "scope_violation" });
        expect(noted[0]).toMatchObject({ refusal: { paths: [OPENAPI, "packages/api/src/openapi.ts"] } });
      });

      it("a job that carried no check cannot have a generated file vouched for: its done is refused scope_violation", async () => {
        const s = await scene({ scope: [ROUTE], files: [file(ROUTE), file(OPENAPI), file(CLIENT)] });
        expect(parsedDone(await s.call(vouch(s, [OPENAPI, CLIENT])))).toMatchObject({ outcome: "failed", failure_reason: "scope_violation" });
        expect(noted[0]).toMatchObject({ refusal: { paths: [OPENAPI, CLIENT] } });
      });

      it("a vouching is not lifted when the route itself is not in the Spec's list", async () => {
        const s = await scene({ ...withRoute, scope: ["packages/api/test/runs.test.ts"], files: [file("packages/api/test/runs.test.ts"), file(OPENAPI)] });
        expect(parsedDone(await s.call(vouch(s, [OPENAPI])))).toMatchObject({ outcome: "failed", failure_reason: "scope_violation" });
      });

      it("a vouching on a check that did not pass is dropped from what is recorded", async () => {
        const s = await scene(withRoute);
        expect(parsedDone(await s.call(vouch(s, [OPENAPI, CLIENT], { exit_code: 1 })))).toMatchObject({ failure_reason: "check_failed" });
        expect(finished[0]!.check).not.toHaveProperty("derived_fresh");
      });
    });

    it.each([
      ["exit status 1", report({ exit_code: 1, summary: "FAIL src/a.test.ts" })],
      ["a kill at the cap", report({ exit_code: null, timed_out: true, duration_ms: 5_400_000 })],
      ["never started (no exit status)", report({ exit_code: null, duration_ms: 0, skipped_tests: null, summary: "" })],
    ])("a check that ends with %s ends the run failed check_failed BEFORE GitHub is asked anything: no pull request, no commit or scope test, the run branch recorded", async (_name, failing) => {
      const s = await scene({ check: APPROVED, files: [file("outside/x.ts", "ADDED")] });
      const res = await s.call({ body: { run_id: s.runId, lease_generation: s.gen, check: failing } });
      expect(parsedDone(res)).toEqual({ continue: false, outcome: "failed", failure_reason: "check_failed", pr_number: null });
      expect(labels(s.fake)).toEqual([]);
      expect(s.repo.pulls).toHaveLength(0);
      expect(verdictOf()).toEqual({ outcome: "failed", failureReason: "check_failed", prNumber: null, branch: s.branch });
      expect(finished[0]!.check).toEqual(failing);
    });

    it("the outcome comes from the check, never from agentOutput: a runner claiming success in its envelope still ends check_failed", async () => {
      const s = await scene({ check: APPROVED });
      const res = await s.call({ body: { run_id: s.runId, lease_generation: s.gen, agentOutput: { verdict: "pass", summary: "all green" }, check: report({ exit_code: 2 }) } });
      expect(parsedDone(res).failure_reason).toBe("check_failed");
    });

    it("a job that carried a check and a done with no result is not judged either way: internal_error, GitHub never asked, no result recorded", async () => {
      const s = await scene({ check: APPROVED });
      const res = await s.call();
      expect(parsedDone(res)).toEqual({ continue: false, outcome: "failed", failure_reason: "internal_error", pr_number: null });
      expect(labels(s.fake)).toEqual([]);
      expect(finished[0]).not.toHaveProperty("check");
    });

    it("a result for a job that carried no check is not the cloud's to record: it is ignored and the run is judged as before", async () => {
      const s = await scene();
      const res = await s.call({ body: { run_id: s.runId, lease_generation: s.gen, check: report({ exit_code: 9 }) } });
      expect(parsedDone(res)).toMatchObject({ outcome: "succeeded", pr_number: 1 });
      expect(finished[0]).not.toHaveProperty("check");
    });

    it("a passing check does not hide a missing commit: no_commit, with the result still recorded", async () => {
      const s = await scene({ check: APPROVED, aheadBy: 0 });
      const res = await s.call({ body: { run_id: s.runId, lease_generation: s.gen, check: report() } });
      expect(parsedDone(res).failure_reason).toBe("no_commit");
      expect(finished[0]!.check).toEqual(report());
    });

    // Whatever the schema lets through, a result outside what the table can hold never counts as a pass and is handed on in its storable form; where the schema refuses it, nothing is judged.
    it.each([
      ["a NUL in the summary", { summary: "a\u0000b" }],
      ["an exit status after a kill", { timed_out: true, exit_code: 0 }],
      ["an exit status out of range", { exit_code: 5_000_000 }],
      ["a negative duration", { duration_ms: -1 }],
      ["a skipped count out of range", { skipped_tests: 999_999_999 }],
    ] as Array<[string, Partial<DoneCheck>]>)("%s is never a pass", async (_name, bad) => {
      const s = await scene({ check: APPROVED });
      const res = await s.call({ body: { run_id: s.runId, lease_generation: s.gen, check: report(bad) } });
      if (res.status === 400) {
        expect(finished).toHaveLength(0);
        return;
      }
      expect(parsedDone(res)).toMatchObject({ outcome: "failed", failure_reason: "check_failed", pr_number: null });
      expect(labels(s.fake)).toEqual([]);
      const stored = finished[0]!.check as DoneCheck;
      expect(stored.summary).toContain("check result out of range");
      expect(stored.summary).not.toContain("\u0000");
      expect(stored.timed_out && stored.exit_code !== null).toBe(false);
    });

    it("the body is strict: an unknown key inside check, a string exit code and a summary over 4096 characters are all refused", async () => {
      const s = await scene({ check: APPROVED });
      for (const bad of [{ ...report(), extra: 1 }, { ...report(), exit_code: "0" }, report({ summary: "x".repeat(4097) })]) {
        expect((await s.call({ body: { run_id: s.runId, lease_generation: s.gen, check: bad } })).status).toBe(400);
      }
      expect(finished).toHaveLength(0);
    });

    // D#6 R-CHK-3d: the optional reason code. Fail closed: any reason means the check was not run safely, whatever the exit status said.
    it.each(CHECK_NOT_RUN_REASONS)("a result with the reason %s never passes, even with exit status 0, and the code is handed on as it is", async (reason) => {
      const s = await scene({ check: APPROVED });
      const res = await s.call({ body: { run_id: s.runId, lease_generation: s.gen, check: report({ reason }) } });
      expect(parsedDone(res)).toMatchObject({ outcome: "failed", failure_reason: "check_failed", pr_number: null });
      expect(labels(s.fake)).toEqual([]);
      expect(finished[0]!.check).toEqual(report({ reason }));
    });

    it("a reason word this build does not know is stored as the generic code, never as the word", async () => {
      const s = await scene({ check: APPROVED });
      const res = await s.call({ body: { run_id: s.runId, lease_generation: s.gen, check: report({ exit_code: null, summary: "", reason: "a_newer_reason" }) } });
      expect(parsedDone(res)).toMatchObject({ outcome: "failed", failure_reason: "check_failed" });
      expect((finished[0]!.check as DoneCheck).reason).toBe("other");
    });

    it("a reason that is not a short lowercase word (text, markup, a number) is refused with the body", async () => {
      const s = await scene({ check: APPROVED });
      for (const bad of ["Click here to fix", "<b>x</b>", "x".repeat(40), "", 5, null]) {
        expect((await s.call({ body: { run_id: s.runId, lease_generation: s.gen, check: { ...report(), reason: bad } } })).status, JSON.stringify(bad)).toBe(400);
      }
      expect(finished).toHaveLength(0);
    });

    // D#6 SCOPE-IN-JOB: the reason `out_of_scope` (a result with no exit status and no cap kill) is a hint that the runner found files outside its job's list and did not run the check. The cloud skips
    // the early check_failed return and judges the pull request from its own rows; the hint never softens a verdict and never turns into a pass.
    describe("a scope hint from the runner (out_of_scope)", () => {
      const hint = (over: Partial<DoneCheck> = {}): DoneCheck => ({ exit_code: null, duration_ms: 0, timed_out: false, skipped_tests: null, summary: "the check was not run: 2 changed files are outside the Spec's file list", reason: "out_of_scope", ...over });
      const callWith = (s: Scene, check: DoneCheck, lines?: string[]) => s.call({ body: { run_id: s.runId, lease_generation: s.gen, check }, ...(lines === undefined ? {} : { deps: { log: (l: string) => lines.push(l) } }) });

      it("the run never succeeds without its check: check_failed, and NO pull request is opened or closed (nothing for the webhook to see), the hint stored as the check, the branch recorded", async () => {
        const s = await scene({ check: APPROVED, files: [file("src/app.ts")] });
        const lines: string[] = [];
        const res = await callWith(s, hint(), lines);
        expect(parsedDone(res)).toEqual({ continue: false, outcome: "failed", failure_reason: "check_failed", pr_number: null });
        expect(s.repo.pulls).toHaveLength(0);
        expect(labels(s.fake)).toEqual(["A2", "A1 RunBranchState", "A1 RunBranchCommits"]);
        expect(verdictOf()).toEqual({ outcome: "failed", failureReason: "check_failed", prNumber: null, branch: s.branch });
        expect(finished[0]!.check).toEqual(hint());
        expect(lines.map((l) => JSON.parse(l)).filter((l) => l.event === "runner.done.scope_hint")).toEqual([{ event: "runner.done.scope_hint", run_id: s.runId }]);
        expect(noted).toEqual([]);
      });

      it("a file really outside the list ends the same way (check_failed, no pull request, no refusal record): the check-fix round meets it", async () => {
        const s = await scene({ check: APPROVED, files: [file("src/app.ts"), file("secrets/key.pem", "ADDED")] });
        expect(parsedDone(await callWith(s, hint()))).toEqual({ continue: false, outcome: "failed", failure_reason: "check_failed", pr_number: null });
        expect(s.repo.pulls).toHaveLength(0);
        expect(noted).toEqual([]);
        expect(finished[0]!.check).toEqual(hint());
      });

      it("a Spec whose list cannot be read is scope_unknown, and a branch with no commit is no_commit: the hint changes neither", async () => {
        const unreadable = await scene({ check: APPROVED, scope: ["a?b"] });
        expect(parsedDone(await callWith(unreadable, hint())).failure_reason).toBe("scope_unknown");
        expect(unreadable.repo.pulls).toHaveLength(0);
        finished.length = 0;
        const none = await scene({ check: APPROVED, aheadBy: 0 });
        expect(parsedDone(await callWith(none, hint())).failure_reason).toBe("no_commit");
        expect(none.repo.pulls).toHaveLength(0);
      });

      it("it is not read as a hint when anything else is off: an exit status or a cap kill keeps the early check_failed with GitHub never asked", async () => {
        for (const bad of [hint({ exit_code: 0 }), hint({ exit_code: 1 }), hint({ timed_out: true, duration_ms: 5_400_000 }), hint({ duration_ms: -1 })]) {
          const s = await scene({ check: APPROVED, files: [file("src/app.ts")] });
          const res = await callWith(s, bad);
          if (res.status === 400) continue;
          expect(parsedDone(res), JSON.stringify(bad)).toEqual({ continue: false, outcome: "failed", failure_reason: "check_failed", pr_number: null });
          expect(labels(s.fake), JSON.stringify(bad)).toEqual([]);
        }
      });

      it("a job that carried no check ignores it: the result is not the cloud's to record and the run is judged as before", async () => {
        const s = await scene({ files: [file("src/app.ts")] });
        expect(parsedDone(await callWith(s, hint()))).toMatchObject({ outcome: "succeeded", pr_number: 1 });
        expect(finished[0]).not.toHaveProperty("check");
      });

      it("a hint never lends a fix round the passing-check exception: a continuation whose head did not move stays no_commit", async () => {
        const BR = "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g1";
        const s = await scene({ continues: { branch: BR }, dispatchBase: "c".repeat(40), branchOid: "c".repeat(40), aheadBy: 1, check: APPROVED });
        expect(parsedDone(await callWith(s, hint())).failure_reason).toBe("no_commit");
        expect(s.repo.pulls).toHaveLength(0);
      });

      it("a pull request already open for the branch is left exactly as it was", async () => {
        const s = await scene({ check: APPROVED, files: [file("src/app.ts")] });
        expect(parsedDone(await s.call({ body: { run_id: s.runId, lease_generation: s.gen, check: report() } }))).toMatchObject({ outcome: "succeeded", pr_number: 1 });
        expect(parsedDone(await callWith(s, hint()))).toEqual({ continue: false, outcome: "failed", failure_reason: "check_failed", pr_number: null });
        expect(s.repo.pulls).toHaveLength(1);
        expect(s.repo.pulls[0]!.state).toBe("open");
      });
    });

    // D#6 RUNNER-CHECK-SKIP-NO-COMMIT: the reason `no_change` (no exit status, no cap kill) says the runner skipped the check because the round's branch tip is still its start commit. The cloud reads the branch itself:
    // no new commit takes the ordinary no_commit path; a commit it finds anyway never succeeds without its check. It is never a pass.
    describe("a no-change hint from the runner (no_change)", () => {
      const BR = "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g1";
      const hint = (over: Partial<DoneCheck> = {}): DoneCheck => ({ exit_code: null, duration_ms: 0, timed_out: false, skipped_tests: null, summary: "the check was not run: the agent made no commit on this round", reason: "no_change", ...over });
      const callWith = (s: Scene, check: DoneCheck) => s.call({ body: { run_id: s.runId, lease_generation: s.gen, check } });

      it("a fix round whose head did not move takes the existing no_commit path, with no pull request, the hint stored as the check", async () => {
        const s = await scene({ continues: { branch: BR }, dispatchBase: "c".repeat(40), branchOid: "c".repeat(40), aheadBy: 1, check: APPROVED });
        expect(parsedDone(await callWith(s, hint()))).toEqual({ continue: false, outcome: "failed", failure_reason: "no_commit", pr_number: null });
        expect(s.repo.pulls).toHaveLength(0);
        expect(finished[0]!.check).toEqual(hint());
      });

      it("a branch with no commit ahead of the base is no_commit as well", async () => {
        const s = await scene({ check: APPROVED, aheadBy: 0 });
        expect(parsedDone(await callWith(s, hint())).failure_reason).toBe("no_commit");
        expect(s.repo.pulls).toHaveLength(0);
      });

      it("a branch that does show a commit is never succeeded on a check that did not run: check_failed, no pull request, the branch recorded", async () => {
        const s = await scene({ check: APPROVED, files: [file("src/app.ts")] });
        expect(parsedDone(await callWith(s, hint()))).toEqual({ continue: false, outcome: "failed", failure_reason: "check_failed", pr_number: null });
        expect(s.repo.pulls).toHaveLength(0);
        expect(verdictOf()).toEqual({ outcome: "failed", failureReason: "check_failed", prNumber: null, branch: s.branch });
        expect(finished[0]!.check).toEqual(hint());
      });

      it("it is not read as a hint when anything else is off: an exit status or a cap kill keeps the early check_failed with GitHub never asked", async () => {
        for (const bad of [hint({ exit_code: 0 }), hint({ exit_code: 1 }), hint({ timed_out: true, duration_ms: 5_400_000 })]) {
          const s = await scene({ check: APPROVED, files: [file("src/app.ts")] });
          const res = await callWith(s, bad);
          if (res.status === 400) continue;
          expect(parsedDone(res), JSON.stringify(bad)).toEqual({ continue: false, outcome: "failed", failure_reason: "check_failed", pr_number: null });
          expect(labels(s.fake), JSON.stringify(bad)).toEqual([]);
        }
      });
    });

    it("a runner that sends no reason is judged as before: a failing exit records no reason, a pass still passes", async () => {
      const failing = await scene({ check: APPROVED });
      await failing.call({ body: { run_id: failing.runId, lease_generation: failing.gen, check: report({ exit_code: 1 }) } });
      expect(finished[0]!.check).not.toHaveProperty("reason");
      const passing = await scene({ check: APPROVED });
      expect(parsedDone(await passing.call({ body: { run_id: passing.runId, lease_generation: passing.gen, check: report() } }))).toMatchObject({ outcome: "succeeded" });
    });
  });

  describe("no commit (C21 section 5.4, the first test; C23 section 5)", () => {
    it("a missing branch ends the run failed no_commit and opens no pull request", async () => {
      const s = await scene({ pushed: false });
      const res = await s.call();
      expect(parsedDone(res)).toEqual({ continue: false, outcome: "failed", failure_reason: "no_commit", pr_number: null });
      expect(labels(s.fake)).toEqual(["A2", "A1 RunBranchState"]);
      expect(s.repo.pulls).toHaveLength(0);
    });

    it("a branch with no commits ahead of the base is no_commit", async () => {
      const s = await scene({ aheadBy: 0 });
      expect(parsedDone(await s.call()).failure_reason).toBe("no_commit");
      expect(labels(s.fake)).not.toContain("A4");
      expect(verdictOf()).toMatchObject({ failureReason: "no_commit", detail: "no_file_change" });
    });

    it("a branch of empty commits gets no pull request: no_commit, and the run's record says no file changed", async () => {
      const s = await scene({ files: [], aheadBy: 1 });
      expect(parsedDone(await s.call()).failure_reason).toBe("no_commit");
      expect(labels(s.fake)).toEqual(["A2", "A1 RunBranchState", "A1 RunBranchCommits"]);
      expect(s.repo.pulls).toHaveLength(0);
      expect(verdictOf()).toEqual({ outcome: "failed", failureReason: "no_commit", prNumber: null, detail: "no_file_change" });
    });

    it("when only the extra read of the commits keeps failing, the branch counts as changed and the build goes on", async () => {
      const s = await scene({ aheadBy: 1 });
      // An injected answer is used once, so it is set again before every request.
      s.fake.before = () => {
        s.fake.inject = { label: /^A1 RunBranchCommits$/, reply: { status: 503, body: {} } };
      };
      await s.call();
      expect(labels(s.fake).filter((l) => l === "A1 RunBranchCommits").length).toBeGreaterThanOrEqual(3);
      expect(s.repo.pulls).toHaveLength(1);
    });

    it("nothing pushed is recorded as no_branch, which is not yet proof that nothing needed changing", async () => {
      const s = await scene({ pushed: false });
      await s.call();
      expect(verdictOf()).toMatchObject({ failureReason: "no_commit", detail: "no_branch" });
    });

    it("an aheadBy of null (the base cannot be compared) is no_commit, and no pull request call is made", async () => {
      const s = await scene();
      s.fake.inject = { label: /^A1 RunBranchState$/, reply: { status: 200, body: { data: { repository: { defaultBranchRef: { name: "main" }, ref: { name: s.branch, target: { oid: "b".repeat(40) } }, baseRef: null } } } } };
      const res = await s.call();
      expect(parsedDone(res)).toEqual({ continue: false, outcome: "failed", failure_reason: "no_commit", pr_number: null });
      expect(labels(s.fake)).toEqual(["A2", "A1 RunBranchState"]);
      s.fake.inject = { label: /^A1 RunBranchState$/, reply: { status: 200, body: { data: { repository: { defaultBranchRef: { name: "main" }, ref: { name: s.branch, target: { oid: "b".repeat(40) } }, baseRef: { compare: null } } } } } };
      const again = await s.call();
      expect(parsedDone(again).failure_reason).toBe("no_commit");
      expect(s.repo.pulls).toHaveLength(0);
    });

    // C25 section 4 / the review's blocker: "no commit" is judged BEFORE "the scope cannot be read". Swapping the two checks in done.ts must turn these red.
    it("a missing branch whose scope is also unreadable ends no_commit, never scope_unknown, and the pull request port is never called", async () => {
      const s = await scene({ pushed: false, scope: false });
      expect(parsedDone(await s.call())).toEqual({ continue: false, outcome: "failed", failure_reason: "no_commit", pr_number: null });
      expect(labels(s.fake)).toEqual(["A2", "A1 RunBranchState"]);
      expect(labels(s.fake)).not.toContain("A3");
      expect(labels(s.fake)).not.toContain("A4");
    });

    it("a branch with no commit ahead whose scope is also unreadable ends no_commit, never scope_unknown, and the pull request port is never called", async () => {
      const s = await scene({ aheadBy: 0, scope: [] });
      expect(parsedDone(await s.call())).toEqual({ continue: false, outcome: "failed", failure_reason: "no_commit", pr_number: null });
      expect(labels(s.fake)).toEqual(["A2", "A1 RunBranchState"]);
    });

    it("checks the CURRENT generation's branch: a commit on another generation's branch does not count", async () => {
      const s = await scene({ gen: 2, pushed: false });
      s.fake.pushBranch(s.repo, `fx/${s.runId}-g1`, { files: [file("src/app.ts")], aheadBy: 3 });
      expect(parsedDone(await s.call()).failure_reason).toBe("no_commit");
      expect(s.repo.pulls).toHaveLength(0);
      expect(s.fake.calls.every((c) => !JSON.stringify(c).includes("-g1"))).toBe(true);
    });
  });

  describe("a continuation (a fix round) works on exactly its own branch and must add a commit of its own", () => {
    const BRANCH = "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g1";
    it("succeeds when the head differs from the head recorded at dispatch, on the continuation's branch", async () => {
      const s = await scene({ continues: { branch: BRANCH }, dispatchBase: "c".repeat(40), branchOid: "d".repeat(40) });
      expect(parsedDone(await s.call())).toMatchObject({ outcome: "succeeded" });
      expect(s.repo.pulls[0]!.head).toBe(BRANCH);
    });

    it("is no_commit when the head is the one recorded at dispatch, even though the branch is ahead of the base", async () => {
      const s = await scene({ continues: { branch: BRANCH }, dispatchBase: "c".repeat(40), branchOid: "c".repeat(40), aheadBy: 4 });
      expect(parsedDone(await s.call()).failure_reason).toBe("no_commit");
      expect(s.repo.pulls).toHaveLength(0);
    });

    it("a continuation with NO recorded dispatch head ends internal_error, not no_commit, and GitHub is not asked (C25 section 4 a)", async () => {
      const s = await scene({ continues: { branch: BRANCH }, dispatchBase: "unrecorded", branchOid: "d".repeat(40) });
      expect(parsedDone(await s.call())).toEqual({ continue: false, outcome: "failed", failure_reason: "internal_error", pr_number: null });
      expect(s.fake.calls).toEqual([]);
      expect(s.repo.pulls).toHaveLength(0);
    });

    it("done for a continuation records the continuation's own branch next to the pull request number, and a two-round chain keeps the first run's branch", async () => {
      const s = await scene({ continues: { branch: BRANCH }, dispatchBase: "c".repeat(40), branchOid: "d".repeat(40) });
      await s.call();
      expect(verdictOf()).toEqual({ outcome: "succeeded", failureReason: null, prNumber: 1, branch: BRANCH, headOid: "d".repeat(40) });
    });

    it("a branch that did not exist at dispatch (recorded null) passes once it exists and is ahead", async () => {
      const s = await scene({ continues: { branch: BRANCH }, dispatchBase: null, branchOid: "d".repeat(40) });
      expect(parsedDone(await s.call())).toMatchObject({ outcome: "succeeded" });
    });

    it("reads the newest dispatch record, not the first", async () => {
      const s = await scene({ continues: { branch: BRANCH }, dispatchBase: "c".repeat(40), branchOid: "e".repeat(40) });
      await h.admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 2, $3, $4::jsonb)", [A.accountId, s.runId, DISPATCH_BASE_KIND, JSON.stringify({ head_oid: "e".repeat(40) })]);
      expect(parsedDone(await s.call()).failure_reason).toBe("no_commit");
    });
  });

  // FIXROUND-NOCOMMIT-CHECK-PASSED: a check-fix round that rightly changed nothing, because the earlier commit was right and the failure was unrelated.
  describe("a fix round with no new commit whose check passed", () => {
    const BRANCH = "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g1";
    const CHK: Check = { argv: ["bash", "scripts/check.sh"], dev_shell: true, timeout_s: 5400 };
    const ok: DoneCheck = { exit_code: 0, duration_ms: 1000, timed_out: false, skipped_tests: 0, summary: "ok" };
    const unmoved = { continues: { branch: BRANCH }, dispatchBase: "c".repeat(40), branchOid: "c".repeat(40), aheadBy: 1, check: CHK } as const;
    const withCheck = (s: Scene, check: DoneCheck) => ({ body: { run_id: s.runId, lease_generation: s.gen, check } });

    it("opens the pull request for the existing head and succeeds, recording the branch and head and the passing check", async () => {
      const s = await scene(unmoved);
      expect(parsedDone(await s.call(withCheck(s, ok)))).toEqual({ continue: false, outcome: "succeeded", failure_reason: null, pr_number: 1 });
      expect(s.repo.pulls[0]!.head).toBe(BRANCH);
      expect(verdictOf()).toEqual({ outcome: "succeeded", failureReason: null, prNumber: 1, branch: BRANCH, headOid: "c".repeat(40) });
      expect(finished[0]!.check).toEqual(ok);
    });

    it("reuses the pull request our App already opened on that branch", async () => {
      const s = await scene(unmoved);
      await s.call(withCheck(s, ok));
      expect(s.repo.pulls).toHaveLength(1);
    });

    it("still runs the scope test on the pull request's files: an out-of-scope file ends scope_violation and closes it", async () => {
      const s = await scene({ ...unmoved, files: [file("outside/x.ts", "ADDED")] });
      expect(parsedDone(await s.call(withCheck(s, ok)))).toEqual({ continue: false, outcome: "failed", failure_reason: "scope_violation", pr_number: 1 });
    });

    it("a failed check is check_failed as before, never a pull request", async () => {
      const s = await scene(unmoved);
      expect(parsedDone(await s.call(withCheck(s, { ...ok, exit_code: 1 }))).failure_reason).toBe("check_failed");
      expect(s.repo.pulls).toHaveLength(0);
    });

    it("a continuation whose job carried no check stays no_commit", async () => {
      const s = await scene({ ...unmoved, check: undefined });
      expect(parsedDone(await s.call(withCheck(s, ok))).failure_reason).toBe("no_commit");
      expect(s.repo.pulls).toHaveLength(0);
    });

    it("a continuation that is not a fix round stays no_commit even with a passing check", async () => {
      const s = await scene({ ...unmoved, taskKind: "implement" });
      expect(parsedDone(await s.call(withCheck(s, ok))).failure_reason).toBe("no_commit");
      expect(s.repo.pulls).toHaveLength(0);
    });

    it("a branch that is not ahead of the base stays no_commit", async () => {
      const s = await scene({ ...unmoved, aheadBy: 0 });
      expect(parsedDone(await s.call(withCheck(s, ok))).failure_reason).toBe("no_commit");
    });
  });

  // D#598 P1g-3a-3: the round a person's confirmed Replace started adds nothing (the refused round's change is already on the branch) and publishes the branch tip. Only the cloud's marker makes that a success.
  describe("the fix round a confirmed Replace started, with no new commit", () => {
    const BRANCH = "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g1";
    const unmoved = { continues: { branch: BRANCH }, dispatchBase: "c".repeat(40), branchOid: "c".repeat(40), aheadBy: 1 } as const;

    // D#6 RUNNER-CHECK-SKIP-NO-COMMIT: a Replace round's job names no round kind, so its runner runs the check and a pass still succeeds; a no_change hint on it (which a runner never sends for it) is never read as a pass.
    it("with a check in its job: a passing check on the unchanged head still succeeds, and a no_change hint is check_failed, never a success", async () => {
      const APPROVED: Check = { argv: ["bash", "scripts/check.sh"], dev_shell: true, timeout_s: 5400 };
      const report = (): DoneCheck => ({ exit_code: 0, duration_ms: 41 * 60_000, timed_out: false, skipped_tests: 3, summary: "ok" });
      const passing = await scene({ ...unmoved, replaceRound: true, attempt: "updated", check: APPROVED });
      expect(parsedDone(await passing.call({ body: { run_id: passing.runId, lease_generation: passing.gen, check: report() } }))).toEqual({ continue: false, outcome: "succeeded", failure_reason: null, pr_number: 1 });
      const hinted = await scene({ ...unmoved, replaceRound: true, attempt: "updated", check: APPROVED });
      const noChange: DoneCheck = { exit_code: null, duration_ms: 0, timed_out: false, skipped_tests: null, summary: "the check was not run: the agent made no commit on this round", reason: "no_change" };
      expect(parsedDone(await hinted.call({ body: { run_id: hinted.runId, lease_generation: hinted.gen, check: noChange } }))).toMatchObject({ outcome: "failed", failure_reason: "check_failed", pr_number: null });
    });

    it("ends succeeded with the pull request for the existing head, recording the branch and head", async () => {
      const s = await scene({ ...unmoved, replaceRound: true, attempt: "updated" });
      expect(parsedDone(await s.call())).toEqual({ continue: false, outcome: "succeeded", failure_reason: null, pr_number: 1 });
      expect(s.repo.pulls[0]!.head).toBe(BRANCH);
      expect(verdictOf()).toEqual({ outcome: "succeeded", failureReason: null, prNumber: 1, branch: BRANCH, headOid: "c".repeat(40) });
    });

    it("still runs the scope test on the pull request's files: an out-of-scope file ends scope_violation and closes it", async () => {
      const s = await scene({ ...unmoved, replaceRound: true, files: [file("outside/x.ts", "ADDED")], attempt: "updated" });
      expect(parsedDone(await s.call())).toEqual({ continue: false, outcome: "failed", failure_reason: "scope_violation", pr_number: 1 });
    });

    // Success follows a landed update: the marked round with an unmoved head and nothing published stays no_commit, as it always was.
    it("marked, unmoved and nothing published ends no_commit, with no pull request: no attempt, an attempt that ended another way, and one not finished", async () => {
      for (const attempt of [undefined, "refused", "open"] as const) {
        const s = await scene({ ...unmoved, replaceRound: true, ...(attempt === undefined ? {} : { attempt }) });
        expect(parsedDone(await s.call()).failure_reason, String(attempt)).toBe("no_commit");
        expect(s.repo.pulls, String(attempt)).toHaveLength(0);
      }
    });

    it("an updated attempt of another run is not this run's update", async () => {
      await scene({ ...unmoved, replaceRound: true, attempt: "updated" });
      const s = await scene({ ...unmoved, replaceRound: true });
      expect(parsedDone(await s.call()).failure_reason).toBe("no_commit");
    });

    it("an ordinary round that added nothing stays no_commit, with no pull request", async () => {
      const s = await scene({ ...unmoved });
      expect(parsedDone(await s.call()).failure_reason).toBe("no_commit");
      expect(s.repo.pulls).toHaveLength(0);
    });

    it("nothing a runner sends makes a round the marked one: a key in the done message is a strict-parse 400, and a runner event that names the marker is only a runner event", async () => {
      const s = await scene({ ...unmoved });
      for (const extra of [{ replace_round: true }, { marker: "plane.replace_round" }, { publish_tip: true }]) {
        expect((await s.call({ body: { run_id: s.runId, lease_generation: s.gen, ...extra } })).status, JSON.stringify(extra)).toBe(400);
      }
      await h.admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 3, 'runner.event', $3::jsonb)", [A.accountId, s.runId, JSON.stringify({ type: "replace_round", kind: RUNNER_REPLACE_ROUND_KIND })]);
      expect(parsedDone(await s.call()).failure_reason).toBe("no_commit");
    });

    it("the marker is not a pass for anything else: a branch that is not ahead of the base, a missing branch, a round that is not a fix round and a continuation with no recorded dispatch all keep their verdicts", async () => {
      expect(parsedDone(await (await scene({ ...unmoved, replaceRound: true, attempt: "updated", aheadBy: 0 })).call()).failure_reason).toBe("no_commit");
      expect(parsedDone(await (await scene({ ...unmoved, replaceRound: true, attempt: "updated", pushed: false })).call()).failure_reason).toBe("no_commit");
      expect(parsedDone(await (await scene({ ...unmoved, replaceRound: true, attempt: "updated", taskKind: "implement" })).call()).failure_reason).toBe("no_commit");
      expect(parsedDone(await (await scene({ ...unmoved, replaceRound: true, attempt: "updated", dispatchBase: "unrecorded" })).call()).failure_reason).toBe("internal_error");
    });

    it("a round that did add a commit is judged as any round is, marker or not", async () => {
      const s = await scene({ continues: { branch: BRANCH }, dispatchBase: "c".repeat(40), branchOid: "e".repeat(40), aheadBy: 2, replaceRound: true });
      expect(parsedDone(await s.call())).toEqual({ continue: false, outcome: "succeeded", failure_reason: null, pr_number: 1 });
    });
  });

  describe("the scope cannot be checked (C21 section 5.4)", () => {
    // D#6 R4d-5a (C34 section 2.2, F7): a Spec with no list (an empty one, or none stored) names the cause; an unreadable list keeps the detail-less answer.
    for (const [label, scope, detail] of [
      ["no Spec version on the run", false, undefined],
      ["a Spec with an empty list", [], "no_file_list"],
      ["a Spec whose stored list is null", null, "no_file_list"],
      ["a list the matcher cannot read", ["src/[ab].ts"], undefined],
      ["a brace group with one alternative", ["a/{b}"], undefined],
      ["a list that is not a list", "src/**", undefined],
    ] as const) {
      it(`${label} ends failed scope_unknown, with no pull request and the branch kept`, async () => {
        const s = await scene({ scope });
        const res = await s.call();
        expect(parsedDone(res)).toEqual({ continue: false, outcome: "failed", failure_reason: "scope_unknown", pr_number: null });
        expect(s.repo.pulls).toHaveLength(0);
        expect(s.repo.branches.has(s.branch)).toBe(true);
        expect(labels(s.fake)).not.toContain("A4");
        expect(verdictOf().detail).toBe(detail);
      });
    }
  });

  describe("a path outside the scope (C21 section 5.4)", () => {
    it("closes the pull request and ends failed scope_violation, with the pull request number and the branch kept", async () => {
      const s = await scene({ files: [file("src/app.ts"), file("secrets/key.pem", "ADDED")] });
      const res = await s.call();
      expect(parsedDone(res)).toEqual({ continue: false, outcome: "failed", failure_reason: "scope_violation", pr_number: 1 });
      expect(s.repo.pulls[0]!.state).toBe("closed");
      expect(s.repo.branches.has(s.branch)).toBe(true);
      expect(labels(s.fake)).toEqual(["A2", "A1 RunBranchState", "A1 RunBranchCommits", "A3", "A4", "A1 PullRequestFiles", "A5"]);
      expect(labels(s.fake)).not.toContain("A1 MarkReady");
    });

    describe("D#6 CHECK-FIX-SCOPE: a check-fix round is held to the Spec's list plus the files its own signed job names", () => {
      const BR = "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g1";
      const A_TEST = "packages/worker/test/a.test.ts";
      const B_TEST = "packages/worker/test/b.test.ts";
      const round = (o: SceneOptions) => scene({ continues: { branch: BR }, dispatchBase: "c".repeat(40), branchOid: "d".repeat(40), aheadBy: 1, scope: ["src/**"], ...o });

      it("a round whose job names the failed test file passes the scope test with that file in the pull request", async () => {
        const s = await round({ fixKind: "check_fix", jobScope: ["src/**", B_TEST], files: [file("src/app.ts"), file(B_TEST)] });
        expect(parsedDone(await s.call())).toMatchObject({ outcome: "succeeded", pr_number: 1 });
      });

      it("round 2 is not closed for round 1's test edit: the pull request holds test A and test B, and the job carries both", async () => {
        const s = await round({ fixKind: "check_fix", jobScope: ["src/**", A_TEST, B_TEST], files: [file(A_TEST), file(B_TEST)] });
        expect(parsedDone(await s.call())).toMatchObject({ outcome: "succeeded", pr_number: 1 });
        // the same pull request under a job that lacks round 1's file is the refusal this guards against
        const lacking = await round({ fixKind: "check_fix", jobScope: ["src/**", B_TEST], files: [file(A_TEST), file(B_TEST)] });
        expect(parsedDone(await lacking.call())).toMatchObject({ outcome: "failed", failure_reason: "scope_violation" });
      });

      it.each([
        ["a review fix round", { fixKind: "review_fix" as const }],
        ["a round with no kind", {}],
      ])("%s is held to the Spec's list alone, whatever its job's scope says", async (_n, o) => {
        const s = await round({ ...o, jobScope: ["src/**", B_TEST], files: [file(B_TEST)] });
        expect(parsedDone(await s.call())).toMatchObject({ outcome: "failed", failure_reason: "scope_violation" });
      });

      it("a source file or a config file named by the job is not lifted", async () => {
        const s = await round({ fixKind: "check_fix", jobScope: ["src/**", "packages/worker/src/charge.ts", "packages/worker/test/vitest.config.ts"], files: [file("packages/worker/src/charge.ts")] });
        expect(parsedDone(await s.call())).toMatchObject({ outcome: "failed", failure_reason: "scope_violation" });
      });
    });

    describe("a paired repository's private-only paths", () => {
      const pair = (globs: string[]) =>
        h.admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', $3::text[])", [A.repoId, A.accountId, globs]);
      const unpair = () => h.admin.query("DELETE FROM repo_pairing WHERE repo_id = $1", [A.repoId]);

      it("a file on the private list is out of scope even when the Spec's file list names it: the pull request is closed with scope_violation", async () => {
        await pair(["docs/ops/"]);
        try {
          const s = await scene({ scope: ["src/**", "docs/ops/plan.md"], files: [file("src/app.ts"), file("docs/ops/plan.md", "ADDED")] });
          expect(parsedDone(await s.call())).toEqual({ continue: false, outcome: "failed", failure_reason: "scope_violation", pr_number: 1 });
          expect(s.repo.pulls[0]!.state).toBe("closed");
          expect(noted[0]).toMatchObject({ refusal: { reason: "scope_violation", paths: ["docs/ops/plan.md"] } });
        } finally {
          await unpair();
        }
      });

      it("the Spec's private_files allows exactly the private path it lists, and no other", async () => {
        await pair(["docs/ops/"]);
        try {
          const allowed = await scene({ scope: ["src/**", "docs/ops/**"], privateFiles: ["docs/ops/plan.md"], files: [file("src/app.ts"), file("docs/ops/plan.md")] });
          expect(parsedDone(await allowed.call())).toEqual({ continue: false, outcome: "succeeded", failure_reason: null, pr_number: 1 });
          const other = await scene({ scope: ["src/**", "docs/ops/**"], privateFiles: ["docs/ops/plan.md"], files: [file("docs/ops/other.md")] });
          expect(parsedDone(await other.call())).toMatchObject({ failure_reason: "scope_violation" });
        } finally {
          await unpair();
        }
      });

      it("an unreadable private_files allows nothing", async () => {
        await pair(["docs/ops/"]);
        try {
          const s = await scene({ scope: ["src/**", "docs/ops/**"], privateFiles: "docs/ops/plan.md", files: [file("docs/ops/plan.md")] });
          expect(parsedDone(await s.call())).toMatchObject({ failure_reason: "scope_violation" });
        } finally {
          await unpair();
        }
      });

      it("a repository that is not paired is unchanged: the same file in the file list succeeds", async () => {
        const s = await scene({ scope: ["src/**", "docs/ops/plan.md"], files: [file("src/app.ts"), file("docs/ops/plan.md", "ADDED")] });
        expect(parsedDone(await s.call())).toEqual({ continue: false, outcome: "succeeded", failure_reason: null, pr_number: 1 });
      });
    });

    it("a lockfile change next to a manifest the Spec names succeeds: the lockfile is derived from the manifest", async () => {
      const s = await scene({ scope: ["packages/a/package.json", "src/**"], files: [file("packages/a/package.json"), file("pnpm-lock.yaml"), file("src/app.ts")] });
      expect(parsedDone(await s.call())).toEqual({ continue: false, outcome: "succeeded", failure_reason: null, pr_number: 1 });
      expect(labels(s.fake)).toContain("A1 MarkReady");
    });

    it("a lockfile change with no manifest in the scope is still a scope_violation", async () => {
      const s = await scene({ scope: ["src/**"], files: [file("src/app.ts"), file("pnpm-lock.yaml")] });
      expect(parsedDone(await s.call())).toEqual({ continue: false, outcome: "failed", failure_reason: "scope_violation", pr_number: 1 });
      expect(s.repo.pulls[0]!.state).toBe("closed");
    });

    it("a DELETED path outside the scope is a violation: a deletion reports its own path", async () => {
      const s = await scene({ files: [file("src/app.ts"), file("docs/old.md", "DELETED")] });
      expect(parsedDone(await s.call())).toMatchObject({ failure_reason: "scope_violation", pr_number: 1 });
      expect(s.repo.pulls[0]!.state).toBe("closed");
    });

    it("a listing with fewer paths than its total (an incomplete count) is a violation, even if every path read is in scope", async () => {
      const s = await scene();
      s.fake.before = () => {
        s.fake.inject = null;
      };
      const original = s.fake.request.bind(s.fake);
      s.fake.request = async (req) => {
        const res = await original(req);
        const body = res.body as { data?: { repository?: { pullRequest?: { files?: { totalCount: number } } } } };
        if (body.data?.repository?.pullRequest?.files) body.data.repository.pullRequest.files.totalCount = 5;
        return res;
      };
      const res = await s.call();
      expect(parsedDone(res)).toMatchObject({ failure_reason: "scope_violation", pr_number: 1 });
      expect(s.repo.pulls[0]!.state).toBe("closed");
    });
  });

  // D#6 CHECKFIX-SUCCESS-AS-FAILED: the cloud's own close of a refused run's pull request is recorded BEFORE it happens (so the webhook can tell it from a person's), and the
  // run's public pull request, when the platform opened one, is closed too.
  describe("a run the scope check refused records the refusal before it closes anything", () => {
    const publicCalls: Array<Record<string, unknown>> = [];
    let publicAnswer: () => Promise<{ result: "closed"; commented: boolean } | { result: "not_open" } | { result: "not_ours" }> = async () => ({ result: "closed", commented: true });
    const planePush = {
      mintToken: async () => ({ token: "t", expiresAt: new Date() }),
      verifyPushed: async () => true,
      verifyPullRequest: async () => null,
      revokeToken: async () => true,
      closeRefusedPullRequest: async (input: Record<string, unknown>) => (publicCalls.push({ ...input }), publicAnswer()),
    };
    beforeEach(() => {
      publicCalls.length = 0;
      publicAnswer = async () => ({ result: "closed", commented: true });
    });

    it("records the paths outside the list (count and each path) while the private pull request is still open, then closes it and ends scope_violation", async () => {
      const s = await scene({ files: [file("src/app.ts"), file("tests/a.ts", "ADDED"), file("tests/b.ts")] });
      let openAtNote: string | undefined;
      onNote = () => (openAtNote = s.repo.pulls[0]?.state);
      const res = await s.call();
      expect(parsedDone(res)).toEqual({ continue: false, outcome: "failed", failure_reason: "scope_violation", pr_number: 1 });
      expect(openAtNote).toBe("open");
      expect(s.repo.pulls[0]!.state).toBe("closed");
      expect(noted).toHaveLength(1);
      expect(noted[0]).toMatchObject({ runId: s.runId, leaseGeneration: 1, refusal: { reason: "scope_violation", prNumber: 1, total: 2, paths: ["tests/a.ts", "tests/b.ts"] } });
    });

    it("a rename is recorded as scope_unknown with the renamed path; an incomplete file listing has no count", async () => {
      const renamed = await scene({ files: [file("src/new.ts", "RENAMED")] });
      await renamed.call();
      expect(noted[0]).toMatchObject({ refusal: { reason: "scope_unknown", detail: "renamed", total: 1, paths: ["src/new.ts"] } });
      noted.length = 0;
      const big = await scene({ files: [file("src/app.ts")] });
      const original = big.fake.request.bind(big.fake);
      big.fake.request = async (req) => {
        const res = await original(req);
        const body = res.body as { data?: { repository?: { pullRequest?: { files?: { totalCount: number } } } } };
        if (body.data?.repository?.pullRequest?.files) body.data.repository.pullRequest.files.totalCount = 9;
        return res;
      };
      await big.call();
      expect(noted[0]).toMatchObject({ refusal: { reason: "scope_violation", total: null, paths: [] } });
    });

    it("closes the run's public pull request with one plain comment BEFORE the private one, and never when there is none to close", async () => {
      note = { kind: "noted", publicPr: { codeRepo: "acme/widgets-public", number: 41, branch: "fx/p-11111111-1111-4111-8111-111111111111" } };
      const s = await scene({ files: [file("outside/x.ts", "ADDED")] });
      let privateStateAtPublicClose: string | undefined;
      publicAnswer = async () => ((privateStateAtPublicClose = s.repo.pulls[0]?.state), { result: "closed", commented: true });
      expect(parsedDone(await s.call({ deps: { planePush: planePush as never } }))).toMatchObject({ outcome: "failed", failure_reason: "scope_violation" });
      expect(publicCalls).toHaveLength(1);
      expect(publicCalls[0]).toMatchObject({ accountId: A.accountId, codeRepo: "acme/widgets-public", number: 41, branch: "fx/p-11111111-1111-4111-8111-111111111111" });
      expect(String(publicCalls[0]!.comment)).toMatch(/refused by the scope check/);
      // The comment is public: no path, no count, nothing from the Spec.
      expect(String(publicCalls[0]!.comment)).not.toMatch(/outside\/x\.ts|\d/);
      expect(privateStateAtPublicClose).toBe("open");
      expect(s.repo.pulls[0]!.state).toBe("closed");
      publicCalls.length = 0;
      note = { kind: "noted", publicPr: null };
      const none = await scene({ files: [file("outside/x.ts", "ADDED")] });
      await none.call({ deps: { planePush: planePush as never } });
      expect(publicCalls).toEqual([]);
    });

    it("a GitHub blip on the public close answers 503 so the runner sends done again; the private pull request stays open and no verdict is recorded", async () => {
      note = { kind: "noted", publicPr: { codeRepo: "acme/widgets-public", number: 41, branch: "fx/p-11111111-1111-4111-8111-111111111111" } };
      publicAnswer = async () => {
        throw Object.assign(new Error("public_unavailable"), { code: "public_unavailable", transient: true });
      };
      const s = await scene({ files: [file("outside/x.ts", "ADDED")] });
      const res = await s.call({ deps: { planePush: planePush as never } });
      expect(res.status).toBe(503);
      expect(DoneRetryReply.parse(res.body).retry_after).toBeGreaterThan(0);
      expect(s.repo.pulls[0]!.state).toBe("open");
      expect(finished).toEqual([]);
    });

    it("any other failure of the public close is one log line with the code and no error text, and the verdict is recorded all the same", async () => {
      note = { kind: "noted", publicPr: { codeRepo: "acme/widgets-public", number: 41, branch: "fx/p-11111111-1111-4111-8111-111111111111" } };
      publicAnswer = async () => {
        throw Object.assign(new Error("secret text ghs_abc"), { code: "app_not_installed" });
      };
      const lines: string[] = [];
      const s = await scene({ files: [file("outside/x.ts", "ADDED")] });
      const res = await s.call({ deps: { planePush: planePush as never, log: (l: string) => lines.push(l) } });
      expect(parsedDone(res)).toMatchObject({ outcome: "failed", failure_reason: "scope_violation" });
      expect(s.repo.pulls[0]!.state).toBe("closed");
      const logged = lines.find((l) => l.includes("public_pr_close_failed"));
      expect(JSON.parse(logged!)).toMatchObject({ event: "runner.done.public_pr_close_failed", code: "app_not_installed" });
      expect(lines.join("\n")).not.toMatch(/ghs_|secret/);
    });

    it("a public pull request that is not the recorded branch's is left open: the close answers not_ours, one fixed log line, and the verdict is recorded", async () => {
      note = { kind: "noted", publicPr: { codeRepo: "acme/widgets-public", number: 41, branch: "fx/p-11111111-1111-4111-8111-111111111111" } };
      publicAnswer = async () => ({ result: "not_ours" });
      const lines: string[] = [];
      const s = await scene({ files: [file("outside/x.ts", "ADDED")] });
      expect(parsedDone(await s.call({ deps: { planePush: planePush as never, log: (l: string) => lines.push(l) } }))).toMatchObject({ outcome: "failed", failure_reason: "scope_violation" });
      expect(JSON.parse(lines.find((l) => l.includes("public_pr_closed"))!)).toMatchObject({ event: "runner.done.public_pr_closed", result: "not_ours", commented: null });
    });

    it("a pairing that no longer names the public repository skips the public close with one fixed log line, and the private close and verdict go on", async () => {
      note = { kind: "noted", publicPr: null, publicSkipped: "pairing_changed" };
      const lines: string[] = [];
      const s = await scene({ files: [file("outside/x.ts", "ADDED")] });
      expect(parsedDone(await s.call({ deps: { planePush: planePush as never, log: (l: string) => lines.push(l) } }))).toMatchObject({ outcome: "failed", failure_reason: "scope_violation" });
      expect(publicCalls).toEqual([]);
      expect(JSON.parse(lines.find((l) => l.includes("public_pr_close_skipped"))!)).toMatchObject({ event: "runner.done.public_pr_close_skipped", code: "pairing_changed" });
      expect(s.repo.pulls[0]!.state).toBe("closed");
    });

    it("a lease that no longer holds when the refusal is recorded stops the run: nothing is closed and no verdict is recorded", async () => {
      note = { kind: "fenced", reason: "stale_generation" };
      const s = await scene({ files: [file("outside/x.ts", "ADDED")] });
      const res = await s.call({ deps: { planePush: planePush as never } });
      expect(res.status).toBe(409);
      expect(StopReply.parse(res.body)).toMatchObject({ continue: false, reason: "stale_generation" });
      expect(s.repo.pulls[0]!.state).toBe("open");
      expect(publicCalls).toEqual([]);
      expect(finished).toEqual([]);
    });

    it("a worker without the record keeps today's behaviour (the pull request is closed, the verdict is recorded)", async () => {
      withNote = false;
      const s = await scene({ files: [file("outside/x.ts", "ADDED")] });
      expect(parsedDone(await s.call())).toMatchObject({ outcome: "failed", failure_reason: "scope_violation" });
      expect(noted).toEqual([]);
      expect(s.repo.pulls[0]!.state).toBe("closed");
    });

    it("a run inside the list records nothing and closes nothing", async () => {
      note = { kind: "noted", publicPr: { codeRepo: "acme/widgets-public", number: 41, branch: "fx/p-11111111-1111-4111-8111-111111111111" } };
      const s = await scene({ files: [file("src/app.ts")] });
      expect(parsedDone(await s.call({ deps: { planePush: planePush as never } }))).toMatchObject({ outcome: "succeeded" });
      expect(noted).toEqual([]);
      expect(publicCalls).toEqual([]);
    });
  });

  // D#6 SCOPE-REFUSAL-FOLLOWUPS: the only other close of the cloud's own private pull request is the one after a permanent refusal reading its files (internal_error). It is recorded first,
  // exactly as a scope refusal is, and the public copy is closed with it. Every other failed verdict leaves the private pull request as it was, so the public copy stays open on purpose.
  describe("a pull request the cloud closes unjudged (internal_error) is recorded before it is closed", () => {
    const publicCalls: Array<Record<string, unknown>> = [];
    let publicAnswer: () => Promise<{ result: "closed"; commented: boolean } | { result: "not_open" } | { result: "not_ours" }> = async () => ({ result: "closed", commented: true });
    const planePush = {
      mintToken: async () => ({ token: "t", expiresAt: new Date() }),
      verifyPushed: async () => true,
      verifyPullRequest: async () => null,
      revokeToken: async () => true,
      closeRefusedPullRequest: async (input: Record<string, unknown>) => (publicCalls.push({ ...input }), publicAnswer()),
    };
    const PUBLIC = { codeRepo: "acme/widgets-public", number: 41, branch: "fx/p-11111111-1111-4111-8111-111111111111" };
    beforeEach(() => {
      publicCalls.length = 0;
      publicAnswer = async () => ({ result: "closed", commented: true });
      cloudNote = { kind: "noted", publicPr: PUBLIC };
    });
    const filesRefused = (s: Scene) => {
      s.fake.inject = { label: /^A1 PullRequestFiles$/, reply: { status: 200, body: { data: { repository: { pullRequest: null } }, errors: [{ type: "FORBIDDEN", message: "gone" }] } } };
    };

    it("records the close while the private pull request is still open, then closes it and ends internal_error with its number; no scope record is written", async () => {
      const s = await scene();
      let openAtNote: string | undefined;
      onCloudNote = () => (openAtNote = s.repo.pulls[0]?.state);
      filesRefused(s);
      expect(parsedDone(await s.call({ deps: { planePush: planePush as never } }))).toEqual({ continue: false, outcome: "failed", failure_reason: "internal_error", pr_number: 1 });
      expect(openAtNote).toBe("open");
      expect(s.repo.pulls[0]!.state).toBe("closed");
      expect(cloudNoted).toEqual([expect.objectContaining({ runId: s.runId, leaseGeneration: 1, close: { cause: "internal_error", prNumber: 1 } })]);
      expect(noted).toEqual([]);
    });

    it("closes the public copy with one plain comment BEFORE the private pull request", async () => {
      const s = await scene();
      let privateStateAtPublicClose: string | undefined;
      publicAnswer = async () => ((privateStateAtPublicClose = s.repo.pulls[0]?.state), { result: "closed", commented: true });
      filesRefused(s);
      expect(parsedDone(await s.call({ deps: { planePush: planePush as never } }))).toMatchObject({ outcome: "failed", failure_reason: "internal_error", pr_number: 1 });
      expect(publicCalls).toEqual([expect.objectContaining({ accountId: A.accountId, codeRepo: PUBLIC.codeRepo, number: 41, branch: PUBLIC.branch })]);
      // Public words: fixed, no path, no number, no error text.
      expect(String(publicCalls[0]!.comment)).toMatch(/could not finish checking/);
      expect(String(publicCalls[0]!.comment)).not.toMatch(/\d|gone|FORBIDDEN/);
      expect(privateStateAtPublicClose).toBe("open");
    });

    it("the READY fallback pull request is recorded and closed the same way", async () => {
      const s = await scene({ drafts: false });
      filesRefused(s);
      expect(parsedDone(await s.call({ deps: { planePush: planePush as never } }))).toMatchObject({ failure_reason: "internal_error", pr_number: 1 });
      expect(cloudNoted).toHaveLength(1);
      expect(s.repo.pulls[0]).toMatchObject({ draft: false, state: "closed" });
    });

    it("a GitHub blip on the public close answers 503 so the runner sends done again; the private pull request stays open and no verdict is recorded", async () => {
      publicAnswer = async () => {
        throw Object.assign(new Error("public_unavailable"), { code: "public_unavailable", transient: true });
      };
      const s = await scene();
      filesRefused(s);
      const res = await s.call({ deps: { planePush: planePush as never } });
      expect(res.status).toBe(503);
      expect(s.repo.pulls[0]!.state).toBe("open");
      expect(finished).toEqual([]);
    });

    it("a private close GitHub cannot reach is 503 after the record: the record repeats safely on the runner's next done", async () => {
      const s = await scene();
      filesRefused(s);
      s.fake.before = (req) => {
        if (req.method === "PATCH") s.fake.inject = { label: /^A5$/, reply: { status: 502, body: {} } };
      };
      expect((await s.call({ deps: { planePush: planePush as never } })).status).toBe(503);
      expect(cloudNoted).toHaveLength(1);
      expect(finished).toEqual([]);
    });

    it("any other failure of the public close is one log line with the code, and the private close and verdict go on", async () => {
      publicAnswer = async () => {
        throw Object.assign(new Error("secret text ghs_abc"), { code: "app_not_installed" });
      };
      const lines: string[] = [];
      const s = await scene();
      filesRefused(s);
      expect(parsedDone(await s.call({ deps: { planePush: planePush as never, log: (l: string) => lines.push(l) } }))).toMatchObject({ failure_reason: "internal_error", pr_number: 1 });
      expect(s.repo.pulls[0]!.state).toBe("closed");
      expect(JSON.parse(lines.find((l) => l.includes("public_pr_close_failed"))!)).toMatchObject({ code: "app_not_installed" });
      expect(lines.join("\n")).not.toMatch(/ghs_|secret/);
    });

    it("a public copy that is not the recorded branch's is left open (not_ours)", async () => {
      publicAnswer = async () => ({ result: "not_ours" });
      const s = await scene();
      filesRefused(s);
      expect(parsedDone(await s.call({ deps: { planePush: planePush as never } }))).toMatchObject({ failure_reason: "internal_error" });
    });

    it("a lease that no longer holds when the close is recorded stops the run: nothing is closed and no verdict is recorded", async () => {
      cloudNote = { kind: "fenced", reason: "stale_generation" };
      const s = await scene();
      filesRefused(s);
      const res = await s.call({ deps: { planePush: planePush as never } });
      expect(res.status).toBe(409);
      expect(s.repo.pulls[0]!.state).toBe("open");
      expect(publicCalls).toEqual([]);
      expect(finished).toEqual([]);
    });

    it("a worker without the record keeps today's behaviour (the pull request is closed, the verdict is recorded)", async () => {
      withNote = false;
      const s = await scene();
      filesRefused(s);
      expect(parsedDone(await s.call({ deps: { planePush: planePush as never } }))).toMatchObject({ failure_reason: "internal_error", pr_number: 1 });
      expect(cloudNoted).toEqual([]);
      expect(publicCalls).toEqual([]);
      expect(s.repo.pulls[0]!.state).toBe("closed");
    });

    // The verdicts below leave the private pull request exactly as it was, so the public copy mirrors it and stays open on purpose: nothing is recorded and nothing is closed.
    describe("the other failed verdicts leave the private and the public pull request open", () => {
      const BRANCH = "fx/5b0e6c1a-2f4d-4a7e-9c31-8d6f0a1b2c3d-g1";
      const untouched = (): void => {
        expect(cloudNoted).toEqual([]);
        expect(noted).toEqual([]);
        expect(publicCalls).toEqual([]);
      };
      const run = (s: Scene, body?: object) => s.call({ deps: { planePush: planePush as never }, ...(body ? { body } : {}) });

      it("no_commit on a republish (a fix round whose head did not move)", async () => {
        const s = await scene({ continues: { branch: BRANCH }, dispatchBase: "c".repeat(40), branchOid: "c".repeat(40), aheadBy: 4 });
        expect(parsedDone(await run(s)).failure_reason).toBe("no_commit");
        untouched();
      });

      it("no_commit on a first build (nothing was pushed)", async () => {
        const s = await scene({ pushed: false });
        expect(parsedDone(await run(s)).failure_reason).toBe("no_commit");
        untouched();
      });

      it("check_failed", async () => {
        const s = await scene({ check: { argv: ["bash", "scripts/check.sh"], dev_shell: true, timeout_s: 5400 } });
        const res = await run(s, { run_id: s.runId, lease_generation: s.gen, check: { exit_code: 1, duration_ms: 5, timed_out: false, skipped_tests: 0, summary: "FAIL" } });
        expect(parsedDone(res).failure_reason).toBe("check_failed");
        untouched();
      });

      it("pr_rejected (GitHub refused to open one, or a foreign pull request holds the branch)", async () => {
        const refused = await scene();
        refused.fake.inject = { label: /^A4$/, reply: { status: 422, body: { message: "Validation Failed", errors: [{ message: "No commits between main and x" }] } } };
        expect(parsedDone(await run(refused)).failure_reason).toBe("pr_rejected");
        const foreign = await scene();
        foreign.fake.addForeignPull(foreign.repo, { head: foreign.branch, author: { login: "octocat", type: "User" } });
        expect(parsedDone(await run(foreign)).failure_reason).toBe("pr_rejected");
        expect(foreign.repo.pulls[0]!.state).toBe("open");
        untouched();
      });

      it("internal_error where no pull request exists to close (a refusal at the read step, a continuation with no recorded head)", async () => {
        const read = await scene();
        read.fake.inject = { label: /^A2$/, reply: { status: 404, body: { message: "Not Found" } } };
        expect(parsedDone(await run(read))).toMatchObject({ failure_reason: "internal_error", pr_number: null });
        const unrecorded = await scene({ continues: { branch: BRANCH }, dispatchBase: "unrecorded", branchOid: "d".repeat(40) });
        expect(parsedDone(await run(unrecorded))).toMatchObject({ failure_reason: "internal_error", pr_number: null });
        untouched();
      });

      it("scope_unknown for a Spec with no file list (no pull request is opened)", async () => {
        const s = await scene({ scope: [] });
        expect(parsedDone(await run(s)).failure_reason).toBe("scope_unknown");
        untouched();
      });

      it("a refusal to mark ready (the run succeeds and the pull request stays open as a draft)", async () => {
        const s = await scene();
        s.fake.inject = { label: /^A1 MarkReady$/, reply: { status: 200, body: { data: { markPullRequestReadyForReview: null }, errors: [{ type: "FORBIDDEN", path: ["markPullRequestReadyForReview"], message: "Resource not accessible by integration" }] } } };
        expect(parsedDone(await run(s))).toMatchObject({ outcome: "succeeded", pr_number: 1 });
        expect(s.repo.pulls[0]).toMatchObject({ draft: true, state: "open" });
        untouched();
      });

      it("taken_over", async () => {
        const s = await scene();
        await h.admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 5, 'runner.event', $3::jsonb)", [A.accountId, s.runId, JSON.stringify({ seq: 3, ts: "2026-10-10T12:00:00.000Z", type: "taken_over" })]);
        expect(parsedDone(await run(s)).failure_reason).toBe("taken_over");
        untouched();
      });
    });
  });

  describe("renames end the run scope_unknown (C23 section 3)", () => {
    it("a RENAMED entry whose new path is in scope: the draft is closed, the run fails scope_unknown, the branch stays", async () => {
      const s = await scene({ files: [file("src/new-name.ts", "RENAMED")] });
      const res = await s.call();
      expect(parsedDone(res)).toEqual({ continue: false, outcome: "failed", failure_reason: "scope_unknown", pr_number: 1 });
      expect(verdictOf().detail).toBe("renamed");
      expect(s.repo.pulls[0]!.state).toBe("closed");
      expect(s.repo.branches.has(s.branch)).toBe(true);
      expect(labels(s.fake)).not.toContain("A1 MarkReady");
    });

    it("an unknown change type ends it the same way", async () => {
      const s = await scene({ files: [file("src/a.ts", "SYMLINKED")] });
      expect(parsedDone(await s.call())).toMatchObject({ failure_reason: "scope_unknown", pr_number: 1 });
      expect(verdictOf().detail).toBe("unknown_change_type");
      expect(s.repo.pulls[0]!.state).toBe("closed");
    });

    it("the rename check runs BEFORE path matching: a rename next to an out-of-scope path is scope_unknown, not scope_violation", async () => {
      const s = await scene({ files: [file("src/new.ts", "RENAMED"), file("elsewhere/x.ts", "ADDED")] });
      expect(parsedDone(await s.call()).failure_reason).toBe("scope_unknown");
    });

    it("the count check runs BEFORE the rename check: an incomplete listing holding a rename is a scope_violation", async () => {
      const s = await scene({ files: [file("src/new.ts", "RENAMED")] });
      const original = s.fake.request.bind(s.fake);
      s.fake.request = async (req) => {
        const res = await original(req);
        const body = res.body as { data?: { repository?: { pullRequest?: { files?: { totalCount: number } } } } };
        if (body.data?.repository?.pullRequest?.files) body.data.repository.pullRequest.files.totalCount = 9;
        return res;
      };
      expect(parsedDone(await s.call()).failure_reason).toBe("scope_violation");
    });
  });

  describe("a repository without draft pull requests (C23 section 4)", () => {
    it("opens ONE ready pull request after the draft is refused, skips MarkReady, and succeeds", async () => {
      const s = await scene({ drafts: false });
      const res = await s.call();
      expect(parsedDone(res)).toEqual({ continue: false, outcome: "succeeded", failure_reason: null, pr_number: 1 });
      expect(labels(s.fake)).toEqual(["A2", "A1 RunBranchState", "A1 RunBranchCommits", "A3", "A4", "A3", "A4", "A1 PullRequestFiles"]);
      expect(labels(s.fake)).not.toContain("A1 MarkReady");
      expect(s.repo.pulls[0]!.draft).toBe(false);
      expect(s.repo.pulls[0]!.body).toContain("Opened as ready because this repository does not support draft pull requests.");
    });

    it("a violation after the fallback still closes the (ready) pull request", async () => {
      const s = await scene({ drafts: false, files: [file("outside/x.ts", "ADDED")] });
      expect(parsedDone(await s.call())).toMatchObject({ failure_reason: "scope_violation", pr_number: 1 });
      expect(s.repo.pulls[0]!.state).toBe("closed");
      expect(labels(s.fake)).not.toContain("A1 MarkReady");
    });

    it("a pull request that is already ready (reused after an earlier attempt marked it) is not marked again", async () => {
      const s = await scene();
      s.fake.addForeignPull(s.repo, { head: s.branch, author: { login: FAKE_APP_LOGIN, type: "Bot" }, draft: false });
      expect(parsedDone(await s.call())).toMatchObject({ outcome: "succeeded", pr_number: 1 });
      expect(labels(s.fake)).not.toContain("A1 MarkReady");
      expect(labels(s.fake)).not.toContain("A4");
    });
  });

  describe("GitHub refuses the pull request for good: pr_rejected (C23 section 4, and the author rule)", () => {
    it("a 422 on create that is not the draft refusal ends failed pr_rejected with the status, no pull request, branch kept, and no 503", async () => {
      const s = await scene();
      s.fake.inject = { label: /^A4$/, reply: { status: 422, body: { message: "Validation Failed", errors: [{ resource: "PullRequest", code: "custom", message: "A pull request already exists for acme:other." }] } } };
      const res = await s.call();
      expect(res.status).toBe(200);
      expect(parsedDone(res)).toEqual({ continue: false, outcome: "failed", failure_reason: "pr_rejected", pr_number: null });
      expect(verdictOf()).toEqual({ outcome: "failed", failureReason: "pr_rejected", prNumber: null, prHttpStatus: 422 });
      expect(s.repo.pulls).toHaveLength(0);
      expect(s.repo.branches.has(s.branch)).toBe(true);
    });

    it("a 422 on the ready retry is final too", async () => {
      const s = await scene({ drafts: false });
      let creates = 0;
      s.fake.before = (req) => {
        // The pull request creations only: the reads are POSTs to /graphql.
        if (req.method === "POST" && req.path.endsWith("/pulls")) creates++;
        if (req.method === "POST" && creates === 2) s.fake.inject = { label: /^A4$/, reply: { status: 422, body: { message: "Validation Failed", errors: [{ message: "No commits between main and x" }] } } };
      };
      const res = await s.call();
      expect(parsedDone(res).failure_reason).toBe("pr_rejected");
      expect(verdictOf().prHttpStatus).toBe(422);
      expect(creates).toBe(2);
    });

    it("an open pull request on the run's branch that our App did not open is left alone and ends the run pr_rejected, with no status", async () => {
      const s = await scene();
      s.fake.addForeignPull(s.repo, { head: s.branch, author: { login: "octocat", type: "User" } });
      const res = await s.call();
      expect(parsedDone(res)).toEqual({ continue: false, outcome: "failed", failure_reason: "pr_rejected", pr_number: null });
      expect(verdictOf().prHttpStatus).toBeUndefined();
      expect(s.repo.pulls).toHaveLength(1);
      expect(s.repo.pulls[0]!.state).toBe("open");
      expect(labels(s.fake)).toEqual(["A2", "A1 RunBranchState", "A1 RunBranchCommits", "A3"]);
    });

    it("an open pull request our App opened is reused: no second one, same number", async () => {
      const s = await scene();
      s.fake.addForeignPull(s.repo, { head: s.branch, author: { login: FAKE_APP_LOGIN, type: "Bot" }, draft: true });
      expect(parsedDone(await s.call())).toMatchObject({ outcome: "succeeded", pr_number: 1 });
      expect(s.repo.pulls).toHaveLength(1);
      expect(labels(s.fake)).not.toContain("A4");
    });

    it("a permanent refusal at the read step has no reason of its own in the Spec: internal_error and no pull request", async () => {
      const read = await scene();
      read.fake.inject = { label: /^A2$/, reply: { status: 404, body: { message: "Not Found" } } };
      expect(parsedDone(await read.call())).toEqual({ continue: false, outcome: "failed", failure_reason: "internal_error", pr_number: null });
    });

    // GitHub's real answer when the runner's pull request token (pull_requests:write, no contents:write) calls markPullRequestReadyForReview:
    // HTTP 200, data null, one FORBIDDEN error. The scope check has already passed, so the pull request stays open as a draft (C37).
    const FORBIDDEN_READY: { status: number; body: unknown } = {
      status: 200,
      body: { data: { markPullRequestReadyForReview: null }, errors: [{ type: "FORBIDDEN", path: ["markPullRequestReadyForReview"], locations: [{ line: 2, column: 3 }], message: "Resource not accessible by integration" }] },
    };

    it("a FORBIDDEN refusal to mark ready (after the scope check passed) succeeds the run, leaves the pull request open as a draft, closes nothing and logs one line", async () => {
      const ready = await scene();
      const lines: string[] = [];
      ready.fake.inject = { label: /^A1 MarkReady$/, reply: FORBIDDEN_READY };
      expect(parsedDone(await ready.call({ deps: { log: (l) => void lines.push(l) } }))).toEqual({ continue: false, outcome: "succeeded", failure_reason: null, pr_number: 1 });
      expect(ready.repo.pulls[0]).toMatchObject({ draft: true, state: "open" });
      expect(labels(ready.fake)).not.toContain("A5");
      // The branch the run was judged on is still recorded with the pull request number.
      expect(verdictOf()).toEqual({ outcome: "succeeded", failureReason: null, prNumber: 1, branch: ready.branch, headOid: "b".repeat(40) });
      expect(lines.map((l) => JSON.parse(l))).toEqual([{ event: "runner.done.pr_failure", run_id: ready.runId, stage: "ready", op: "MarkReady", reason: "rejected", status: 200, graphql_types: ["FORBIDDEN"] }]);
    });

    it("a refusal at the files step still closes the pull request, while a scope violation is still judged before any mark-ready", async () => {
      const files = await scene();
      files.fake.inject = { label: /^A1 PullRequestFiles$/, reply: { status: 200, body: { data: { repository: { pullRequest: null } }, errors: [{ type: "FORBIDDEN", message: "gone" }] } } };
      expect(parsedDone(await files.call())).toMatchObject({ outcome: "failed", failure_reason: "internal_error", pr_number: 1 });
      expect(files.repo.pulls[0]).toMatchObject({ draft: true, state: "closed" });
      expect(labels(files.fake)).toContain("A5");
      expect(labels(files.fake)).not.toContain("A1 MarkReady");
    });

    it("a permanent refusal reading the changed files closes the draft and ends internal_error with its number", async () => {
      const s = await scene();
      s.fake.inject = { label: /^A1 PullRequestFiles$/, reply: { status: 200, body: { data: { repository: { pullRequest: null } }, errors: [{ type: "FORBIDDEN", message: "gone" }] } } };
      expect(parsedDone(await s.call())).toEqual({ continue: false, outcome: "failed", failure_reason: "internal_error", pr_number: 1 });
      expect(s.repo.pulls[0]!.state).toBe("closed");
      expect(labels(s.fake)).not.toContain("A1 MarkReady");
    });

    it("a permanent refusal after the READY fallback closes that ready pull request too", async () => {
      const s = await scene({ drafts: false });
      s.fake.inject = { label: /^A1 PullRequestFiles$/, reply: { status: 200, body: { data: { repository: { pullRequest: null } }, errors: [{ type: "FORBIDDEN", message: "gone" }] } } };
      expect(parsedDone(await s.call())).toMatchObject({ failure_reason: "internal_error", pr_number: 1 });
      expect(s.repo.pulls[0]).toMatchObject({ draft: false, state: "closed" });
    });

    it("if closing the unchecked pull request cannot reach GitHub, the answer is 503 with no write (the retry finds it again)", async () => {
      const s = await scene();
      s.fake.inject = { label: /^A1 PullRequestFiles$/, reply: { status: 200, body: { data: { repository: { pullRequest: null } }, errors: [{ type: "FORBIDDEN", message: "gone" }] } } };
      s.fake.before = (req) => {
        if (req.method === "PATCH") s.fake.inject = { label: /^A5$/, reply: { status: 502, body: {} } };
      };
      const res = await s.call();
      expect(res.status).toBe(503);
      expect(finished).toEqual([]);
    });

    // The live failure: the pull request was opened a second before, and GraphQL answered NOT_FOUND for it.
    const notFound = { status: 200, body: { data: { repository: { pullRequest: null } }, errors: [{ type: "NOT_FOUND", path: ["repository", "pullRequest"], message: "Could not resolve to a PullRequest with the number of 1." }] } };
    const lagFor = (s: Scene, reads: number) => {
      const real = s.fake.request.bind(s.fake);
      let seen = 0;
      s.fake.request = async (req) => (req.path === "/graphql" && (req.body as { query: string }).query.includes("PullRequestFiles") && ++seen <= reads ? notFound : real(req));
    };

    it("a new pull request GraphQL cannot show for a moment is waited for: the run succeeds, no log line", async () => {
      const s = await scene();
      const lines: string[] = [];
      lagFor(s, 2);
      expect(parsedDone(await s.call({ deps: { log: (l) => void lines.push(l) } }))).toEqual({ continue: false, outcome: "succeeded", failure_reason: null, pr_number: 1 });
      expect(s.repo.pulls[0]).toMatchObject({ draft: false, state: "open" });
      expect(lines).toEqual([]);
    });

    it("one that stays invisible is 503 with no write and the pull request left open (the runner's next done finds it again)", async () => {
      const s = await scene();
      lagFor(s, 1000);
      const res = await s.call();
      expect(res.status).toBe(503);
      expect(finished).toEqual([]);
      expect(s.repo.pulls[0]!.state).toBe("open");
    });

    it("every permanent failure after the pull request exists logs one structured line: run, stage, call, status, GraphQL types, nothing GitHub wrote", async () => {
      const files = await scene();
      const lines: string[] = [];
      files.fake.inject = { label: /^A1 PullRequestFiles$/, reply: { status: 200, body: { data: { repository: { pullRequest: null } }, errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration acme/widgets" }] } } };
      expect(parsedDone(await files.call({ deps: { log: (l) => void lines.push(l) } }))).toMatchObject({ failure_reason: "internal_error", pr_number: 1 });
      expect(lines.map((l) => JSON.parse(l))).toEqual([{ event: "runner.done.pr_failure", run_id: files.runId, stage: "files", op: "PullRequestFiles", reason: "rejected", status: 200, graphql_types: ["FORBIDDEN"] }]);
      expect(lines.join("")).not.toMatch(/acme|widgets|accessible/);

      const ready = await scene();
      const readyLines: string[] = [];
      ready.fake.inject = { label: /^A1 MarkReady$/, reply: { status: 200, body: { data: { markPullRequestReadyForReview: null }, errors: [{ type: "UNPROCESSABLE", message: "nope" }] } } };
      await ready.call({ deps: { log: (l) => void readyLines.push(l) } });
      expect(readyLines.map((l) => JSON.parse(l))).toEqual([{ event: "runner.done.pr_failure", run_id: ready.runId, stage: "ready", op: "MarkReady", reason: "rejected", status: 200, graphql_types: ["UNPROCESSABLE"] }]);

      const rest = await scene();
      const restLines: string[] = [];
      rest.fake.inject = { label: /^A2$/, reply: { status: 404, body: { message: "Not Found" } } };
      await rest.call({ deps: { log: (l) => void restLines.push(l) } });
      expect(restLines.map((l) => JSON.parse(l))).toEqual([{ event: "runner.done.pr_failure", run_id: rest.runId, stage: "read", op: "defaultBranch", reason: "rejected", status: 404, graphql_types: [] }]);
    });
  });

  describe("GitHub cannot be asked: 503 { retry_after } and nothing is written (C21 section 1)", () => {
    const failures: Array<[string, RegExp, GithubReply]> = [
      ["the default branch read", /^A2$/, { status: 502, body: { message: "Bad Gateway" } }],
      ["the branch state", /^A1 RunBranchState$/, { status: 503, body: {} }],
      ["the pull request lookup", /^A3$/, { status: 500, body: {} }],
      ["the create", /^A4$/, { status: 502, body: {} }],
      ["the file listing", /^A1 PullRequestFiles$/, { status: 200, body: { errors: [{ type: "RATE_LIMITED", message: "slow down" }] } }],
      ["marking ready", /^A1 MarkReady$/, { status: 429, body: {} }],
    ];
    type GithubReply = { status: number; body: unknown };
    for (const [label, match, reply] of failures) {
      it(`${label}: 503, retry_after 15, no write`, async () => {
        const s = await scene();
        s.fake.inject = { label: match, reply };
        const res = await s.call();
        expect(res.status).toBe(503);
        expect(DoneRetryReply.parse(res.body)).toEqual({ retry_after: 15 });
        expect(res.headers).toMatchObject({ "retry-after": "15" });
        expect(finished).toEqual([]);
      });
    }

    it("a transport error (a thrown request) is 503 as well, with no write", async () => {
      const s = await scene();
      s.fake.inject = { label: /^A1 RunBranchState$/, reply: new Error("ECONNRESET 10.0.0.1:443") };
      const res = await s.call();
      expect(res.status).toBe(503);
      expect(JSON.stringify(res.body)).not.toContain("ECONNRESET");
      expect(finished).toEqual([]);
    });

    it("closing a violating pull request that GitHub cannot reach is a 503 too, with no write; the retry then finds it and finishes", async () => {
      const s = await scene({ files: [file("outside/x.ts", "ADDED")] });
      s.fake.inject = { label: /^A5$/, reply: { status: 502, body: {} } };
      expect((await s.call()).status).toBe(503);
      expect(finished).toEqual([]);
      expect(parsedDone(await s.call())).toMatchObject({ failure_reason: "scope_violation", pr_number: 1 });
      expect(s.repo.pulls).toHaveLength(1);
    });

    it("after a 503 the retry reuses the pull request the first attempt opened (our App's) and succeeds", async () => {
      const s = await scene();
      s.fake.inject = { label: /^A1 PullRequestFiles$/, reply: { status: 502, body: {} } };
      expect((await s.call()).status).toBe(503);
      expect(parsedDone(await s.call())).toMatchObject({ outcome: "succeeded", pr_number: 1 });
      expect(s.repo.pulls).toHaveLength(1);
    });
  });

  describe("the run's OWN execution mode decides, never the repository's current one (C24 section 2)", () => {
    it("a run claimed as runner_local keeps the local-only path through done after its repository was switched away", async () => {
      const s = await scene({ repoMode: "sandbox" });
      const res = await s.call();
      expect(parsedDone(res)).toMatchObject({ outcome: "succeeded", pr_number: 1 });
      expect(s.fake.denied).toBe(0);
      expect(labels(s.fake)).toEqual(["A2", "A1 RunBranchState", "A1 RunBranchCommits", "A3", "A4", "A1 PullRequestFiles", "A1 MarkReady"]);
    });

    // D#6 R5b-1 (C38): `done` takes both runner modes. The run keeps its own mode through the verdict (C24 section 2).
    it("a runner_verified executor run that pushed through path A is recorded exactly as a runner_local one is, even after its repository moved to runner_local", async () => {
      for (const repoMode of ["runner_verified", "runner_local"]) {
        const s = await scene({ runMode: "runner_verified", repoMode, files: [file("src/app.ts")] });
        const res = await s.call();
        expect(parsedDone(res), repoMode).toEqual({ continue: false, outcome: "succeeded", failure_reason: null, pr_number: 1 });
        expect(s.fake.denied).toBe(0);
        expect(finished.at(-1)!.verdict).toEqual({ outcome: "succeeded", failureReason: null, prNumber: 1, branch: s.branch, headOid: "b".repeat(40) });
      }
    });

    it("a runner_verified run is held to the Spec's file list as a runner_local run is: no readable list is scope_unknown, a path outside it a violation", async () => {
      const unknown = await scene({ runMode: "runner_verified", repoMode: "runner_verified", scope: false });
      expect(parsedDone(await unknown.call())).toMatchObject({ outcome: "failed", failure_reason: "scope_unknown" });
      const outside = await scene({ runMode: "runner_verified", repoMode: "runner_verified", files: [file("docs/readme.md")] });
      expect(parsedDone(await outside.call())).toMatchObject({ outcome: "failed", failure_reason: "scope_violation" });
    });

    it("a run that is not a runner_local runner run is failed internal_error with no GitHub call, whatever its repository says", async () => {
      const s = await scene({ runtime: "production", runMode: "sandbox", repoMode: "runner_local" });
      expect(parsedDone(await s.call())).toEqual({ continue: false, outcome: "failed", failure_reason: "internal_error", pr_number: null });
      expect(s.fake.calls).toEqual([]);
    });

    it("a runner run whose OWN mode is not runner_local gets no GitHub call even while its repository is runner_local", async () => {
      const s = await scene({ runMode: "sandbox", repoMode: "runner_local" });
      expect(parsedDone(await s.call())).toMatchObject({ outcome: "failed", failure_reason: "internal_error" });
      expect(s.fake.calls).toEqual([]);
    });
  });

  describe("a run its owner took over (D#6 R4a-7)", () => {
    /** The `taken_over` event the runner sent, stored the way the events route stores a runner's event. */
    async function storeTakenOver(runId: string): Promise<void> {
      await h.admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 5, 'runner.event', $3::jsonb)", [
        A.accountId,
        runId,
        JSON.stringify({ seq: 3, ts: "2026-10-10T12:00:00.000Z", type: "taken_over" }),
      ]);
    }

    it("an executor with a commit inside the scope still ends failed taken_over: no GitHub call, no pull request, no number", async () => {
      const s = await scene();
      await storeTakenOver(s.runId);
      const res = await s.call();
      expect(parsedDone(res)).toEqual({ continue: false, outcome: "failed", failure_reason: "taken_over", pr_number: null });
      expect(s.fake.calls).toEqual([]);
      expect(s.repo.pulls).toHaveLength(0);
      expect(verdictOf()).toEqual({ outcome: "failed", failureReason: "taken_over", prNumber: null });
    });

    it("a reviewer's run that was taken over fails too, so it can never count toward a merge gate", async () => {
      for (const role of ["code-reviewer", "security-reviewer", "acceptance-tester", "debater"]) {
        finished.length = 0;
        const s = await scene({ role, port: "none", pushed: false });
        await storeTakenOver(s.runId);
        const res = await s.call({ body: { run_id: s.runId, lease_generation: s.gen, agentOutput: { verdict: "pass" } } });
        expect(parsedDone(res), role).toEqual({ continue: false, outcome: "failed", failure_reason: "taken_over", pr_number: null });
        expect(s.fake.calls, role).toEqual([]);
      }
    });

    it("only that run: another run's taken_over event changes nothing here, and a stored event of another kind does not count", async () => {
      const other = await scene({ role: "code-reviewer", port: "none", pushed: false });
      await storeTakenOver(other.runId);
      const s = await scene({ role: "code-reviewer", port: "none", pushed: false });
      await h.admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 5, 'runner.event', $3::jsonb)", [A.accountId, s.runId, JSON.stringify({ seq: 3, type: "tool_use" })]);
      expect(parsedDone(await s.call())).toMatchObject({ outcome: "succeeded", failure_reason: null });
    });
  });

  describe("other roles", () => {
    for (const role of ["code-reviewer", "security-reviewer", "acceptance-tester", "debater", "project-manager"]) {
      it(`${role}: makes no commit, succeeds, and needs neither GitHub nor a configured port`, async () => {
        const s = await scene({ role, port: "none", pushed: false });
        const res = await s.call({ body: { run_id: s.runId, lease_generation: s.gen, agentOutput: { verdict: "pass" } } });
        expect(parsedDone(res)).toEqual({ continue: false, outcome: "succeeded", failure_reason: null, pr_number: null });
        expect(s.fake.calls).toEqual([]);
        expect(finished[0]).toMatchObject({ agentOutput: { verdict: "pass" } });
      });
    }

    describe("a docs-writer goes through the executor's done path (C25 section 3.1)", () => {
      it("a commit inside the scope: a draft pull request on its own branch, marked ready, succeeded with the number and the branch", async () => {
        const s = await scene({ role: "docs-writer", files: [file("src/readme.md")] });
        expect(parsedDone(await s.call())).toEqual({ continue: false, outcome: "succeeded", failure_reason: null, pr_number: 1 });
        expect(labels(s.fake)).toEqual(["A2", "A1 RunBranchState", "A3", "A4", "A1 PullRequestFiles", "A1 MarkReady"]);
        expect(s.repo.pulls[0]).toMatchObject({ head: s.branch, draft: false });
        expect(verdictOf().branch).toBe(s.branch);
      });

      it("a missing branch and a branch with nothing ahead both succeed with no pull request, no pull request call and no branch recorded", async () => {
        for (const o of [{ pushed: false }, { aheadBy: 0 }]) {
          finished.length = 0;
          const s = await scene({ role: "docs-writer", ...o });
          expect(parsedDone(await s.call())).toEqual({ continue: false, outcome: "succeeded", failure_reason: null, pr_number: null });
          expect(labels(s.fake)).toEqual(["A2", "A1 RunBranchState"]);
          expect(verdictOf()).toEqual({ outcome: "succeeded", failureReason: null, prNumber: null });
        }
      });

      it("a no-commit docs-writer whose scope is unreadable still succeeds (no commit is judged before the scope)", async () => {
        const s = await scene({ role: "docs-writer", aheadBy: 0, scope: false });
        expect(parsedDone(await s.call())).toMatchObject({ outcome: "succeeded", pr_number: null });
      });

      it("a comparison that cannot be read (aheadBy null) is internal_error: the cloud is not allowed to call it a success", async () => {
        const s = await scene({ role: "docs-writer" });
        s.fake.inject = { label: /^A1 RunBranchState$/, reply: { status: 200, body: { data: { repository: { defaultBranchRef: { name: "main" }, ref: { name: s.branch, target: { oid: "b".repeat(40) } }, baseRef: null } } } } };
        expect(parsedDone(await s.call())).toEqual({ continue: false, outcome: "failed", failure_reason: "internal_error", pr_number: null });
        expect(s.repo.pulls).toHaveLength(0);
      });

      it("a path outside the scope closes the pull request and ends scope_violation; a rename ends scope_unknown", async () => {
        const out = await scene({ role: "docs-writer", files: [file("secrets/x.pem", "ADDED")] });
        expect(parsedDone(await out.call())).toMatchObject({ failure_reason: "scope_violation", pr_number: 1 });
        expect(out.repo.pulls[0]!.state).toBe("closed");
        const renamed = await scene({ role: "docs-writer", files: [file("src/b.md", "RENAMED")] });
        expect(parsedDone(await renamed.call())).toMatchObject({ failure_reason: "scope_unknown", pr_number: 1 });
        expect(renamed.repo.pulls[0]!.state).toBe("closed");
      });

      it("a commit with an unreadable scope ends scope_unknown with no pull request (a run with no Spec version always does)", async () => {
        const s = await scene({ role: "docs-writer", scope: false });
        expect(parsedDone(await s.call())).toMatchObject({ failure_reason: "scope_unknown", pr_number: null });
        expect(s.repo.pulls).toHaveLength(0);
      });

      it("a commit on a run with no work item cannot be given a pull request text: internal_error, no pull request", async () => {
        const s = await scene({ role: "docs-writer", workItem: false });
        expect(parsedDone(await s.call())).toMatchObject({ failure_reason: "internal_error", pr_number: null });
        expect(s.repo.pulls).toHaveLength(0);
      });

      it("needs a configured GitHub port, like the executor", async () => {
        const s = await scene({ role: "docs-writer", port: "none" });
        expect((await s.call()).status).toBe(503);
      });
    });

    describe("RUNNER_PUSHING_ROLES determines which roles push commits", () => {
      for (const role of Array.from(RUNNER_PUSHING_ROLES)) {
        it(`${role} is in RUNNER_PUSHING_ROLES and reaches the commit/scope/pull-request logic`, async () => {
          const s = await scene({ role });
          const res = await s.call();
          expect(parsedDone(res)).toMatchObject({ outcome: "succeeded", pr_number: 1 });
          expect(labels(s.fake)).toContain("A1 RunBranchState");
          expect(s.repo.pulls).toHaveLength(1);
        });
      }

      it("a role outside RUNNER_PUSHING_ROLES (e.g., code-reviewer) ends with the no-push shortcut: succeeded with no pull request and no GitHub call", async () => {
        const s = await scene({ role: "code-reviewer", port: "none", pushed: false });
        const res = await s.call();
        expect(parsedDone(res)).toEqual({ continue: false, outcome: "succeeded", failure_reason: null, pr_number: null });
        expect(s.fake.calls).toEqual([]);
        expect(s.repo.pulls).toHaveLength(0);
      });
    });

    it("an executor with no GitHub access configured is 503 not_configured and writes nothing", async () => {
      const s = await scene({ port: "none" });
      const res = await s.call();
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ error: { code: "not_configured" } });
      expect(finished).toEqual([]);
    });
  });

  describe("the fence and the replay", () => {
    it("a fenced done is 409 { continue:false, reason }, and GitHub is not asked and nothing is finished", async () => {
      for (const reason of ["stale_generation", "lease_expired", "run_terminal", "wall_clock_limit"] as const) {
        const s = await scene();
        begin = { kind: "fenced", reason };
        const res = await s.call();
        expect(res.status).toBe(409);
        expect(StopReply.parse(res.body)).toEqual({ continue: false, reason });
        expect(s.fake.calls).toEqual([]);
      }
      expect(finished).toEqual([]);
    });

    it("a repeat done answers the stored verdict, byte for byte, with no GitHub call and no second write", async () => {
      const s = await scene();
      begin = { kind: "replay", verdict: { outcome: "failed", failureReason: "scope_violation", prNumber: 7 } };
      const res = await s.call();
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ continue: false, outcome: "failed", failure_reason: "scope_violation", pr_number: 7 });
      expect(s.fake.calls).toEqual([]);
      expect(finished).toEqual([]);
    });

    it("a lease that ended while GitHub was asked is a stop at the second fence: 409, and the reply is not 200", async () => {
      const s = await scene();
      finish = { kind: "fenced", reason: "lease_expired" };
      const res = await s.call();
      expect(res.status).toBe(409);
      expect(StopReply.parse(res.body)).toEqual({ continue: false, reason: "lease_expired" });
    });

    it("two done attempts that race: the one that finishes second is told the first one's verdict", async () => {
      const s = await scene();
      finish = { kind: "replay", verdict: { outcome: "succeeded", failureReason: null, prNumber: 1 } };
      expect(parsedDone(await s.call())).toEqual({ continue: false, outcome: "succeeded", failure_reason: null, pr_number: 1 });
    });

    it("the worker is told the verified runner's account and id and the body's run and generation, whatever a header says", async () => {
      const s = await scene({ gen: 3 });
      const body = { run_id: s.runId, lease_generation: 3 };
      const req = signed(key, donePath(s.runId), body);
      req.headers = { ...req.headers, "x-fx-account-id": randomUUID() };
      await toResponse(() => doneRun(h.deps({ leases, pullRequests: createRunPullRequestPort({ open: async () => s.fake, appLogin: async () => FAKE_APP_LOGIN }) }), req, s.runId));
      expect(begun[0]).toEqual({ accountId: A.accountId, runnerId, runId: s.runId, leaseGeneration: 3 });
    });
  });

  describe("the request", () => {
    it("is refused 401 when unsigned, signed by another key, or tampered, and reaches nothing", async () => {
      const s = await scene();
      const good = signed(key, donePath(s.runId), { run_id: s.runId, lease_generation: 1 });
      const { signature: _s, "signature-input": _i, ...unsigned } = good.headers;
      const run = (r: RunnerHttpRequest) => toResponse(() => doneRun(h.deps({ leases }), r, s.runId));
      expect((await run({ ...good, headers: unsigned })).status).toBe(401);
      expect((await run(signed(newKey(), donePath(s.runId), { run_id: s.runId, lease_generation: 1 }))).status).toBe(401);
      expect((await run({ ...good, body: Buffer.from(JSON.stringify({ run_id: s.runId, lease_generation: 2 })) })).status).toBe(401);
      expect(begun).toEqual([]);
    });

    it("must name the path's run, be a valid message, and fit the byte cap", async () => {
      const s = await scene();
      expect((await s.call({ body: { run_id: randomUUID(), lease_generation: 1 } })).status).toBe(400);
      expect((await s.call({ body: { run_id: s.runId, lease_generation: 1, extra: true } })).status).toBe(400);
      expect((await s.call({ body: { run_id: s.runId, lease_generation: -1 } })).status).toBe(400);
      expect((await s.call({ body: { run_id: s.runId, lease_generation: 1, session_id: "bad session!" } })).status).toBe(400);
      // D#600 CX-1b: a context_ledger with a free-text field or a key outside its schema is refused before the fence is touched.
      const ledger = { basis: "partial", sections: [], tool_output_bytes: {}, compactions: 0 };
      expect((await s.call({ body: { run_id: s.runId, lease_generation: 1, context_ledger: { ...ledger, note: "free text" } } })).status).toBe(400);
      expect((await s.call({ body: { run_id: s.runId, lease_generation: 1, context_ledger: { ...ledger, tool_output_bytes: { "/etc/passwd": 1 } } } })).status).toBe(400);
      const huge = signed(key, donePath(s.runId), {}, { rawBody: Buffer.alloc(MAX_BODY_BYTES + 1, 0x20) });
      expect((await toResponse(() => doneRun(h.deps({ leases }), huge, s.runId))).status).toBe(413);
      const badId = signed(key, donePath("not-a-uuid"), { run_id: s.runId, lease_generation: 1 });
      expect((await toResponse(() => doneRun(h.deps({ leases }), badId, "not-a-uuid"))).status).toBe(404);
      expect(begun).toEqual([]);
    });

    it("checks the signature before it looks at the run id: an unsigned or wrongly signed caller gets 401, never a 404 that sorts ids", async () => {
      const body = { run_id: randomUUID(), lease_generation: 1 };
      const good = signed(key, donePath("not-a-uuid"), body);
      const { signature: _s, "signature-input": _i, ...unsigned } = good.headers;
      const run = (r: RunnerHttpRequest) => toResponse(() => doneRun(h.deps({ leases }), r, "not-a-uuid"));
      expect((await run({ ...good, headers: unsigned })).status).toBe(401);
      expect((await run(signed(newKey(), donePath("not-a-uuid"), body))).status).toBe(401);
      expect(begun).toEqual([]);
    });

    it("a run with a live handoff is finished by the handoff and not judged (D#599 HO-2b): no GitHub call, no verdict stored, and a reply the runner reads only as stop", async () => {
      const s = await scene();
      handoff = { kind: "completed" };
      const res = await s.call();
      expect(res.status).toBe(200);
      expect(parsedDone(res)).toEqual({ continue: false, outcome: "succeeded", failure_reason: null, pr_number: null });
      expect(handed).toEqual([{ accountId: A.accountId, runnerId, runId: s.runId, leaseGeneration: s.gen }]);
      expect(s.fake.calls).toEqual([]);
      expect(finished).toEqual([]);
      expect(s.repo.pulls).toEqual([]);
    });

    it("a handoff that could not read the branch head from GitHub answers 503 with a retry and writes nothing; a run that is no longer the runner's is stopped", async () => {
      const s = await scene();
      handoff = { kind: "retry" };
      const retry = await s.call();
      expect(retry.status).toBe(503);
      expect(DoneRetryReply.parse(retry.body).retry_after).toBeGreaterThan(0);
      expect(finished).toEqual([]);
      handoff = { kind: "fenced", reason: "stale_generation" };
      const fenced = await s.call();
      expect(fenced.status).toBe(409);
      expect(StopReply.parse(fenced.body)).toMatchObject({ continue: false, reason: "stale_generation" });
      expect(s.fake.calls).toEqual([]);
    });

    it("is not asked at all when the fence already stopped the run or answered its stored verdict", async () => {
      const s = await scene();
      begin = { kind: "fenced", reason: "run_terminal" };
      expect((await s.call()).status).toBe(409);
      begin = { kind: "replay", verdict: { outcome: "succeeded", failureReason: null, prNumber: 3 } };
      expect((await s.call()).status).toBe(200);
      expect(handed).toEqual([]);
    });

    it("answers a worker that is not configured with 503", async () => {
      const s = await scene();
      expect((await s.call({ deps: { leases: null } })).status).toBe(503);
    });
  });
});
