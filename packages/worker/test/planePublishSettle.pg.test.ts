import { getWorkItemActivity } from "@fx/core/src/work-items/activity.js";
import { closeWorkItem, reopenWorkItem } from "@fx/core/src/work-items/operatorMoves.js";
import { sandboxRunBranch } from "@fx/core/src/work-items/buildIdentity.js";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { withScopeRefusedSchema } from "@fx/db/test/helpers/scopeRefusedSchema.js";
import { publicChangeSentence } from "@fx/core/src/repos/publicChangeCopy.js";
import { readRetryFacts, stampPlanePush } from "@fx/core/src/repos/planePushRecord.js";
import { createFakeSandbox, type AgentRuntime, type NetworkPolicyRule, type PlanePublishLine } from "@fx/runner";
import type { PullRequestRef, RunPullRequestPort, RunPullRequestText } from "@fx/runner-cloud";
import type { StackBasePort, StackParentFacts } from "@fx/pipeline";
import { phaseLine } from "../../runner/src/planePublish/protocol.js";
import { createFakeModelConnectionPort } from "../../runner/test/helpers/sandboxTargetFakes.js";
import { createReaperSdkFake } from "../../runner/test/helpers/reaperSdkFake.js";
import { createAdvanceModule, type AdvanceModuleDeps } from "../src/advance.js";
import { buildWorker } from "../src/compositionRoot.js";
import { PUBLIC_UNAVAILABLE_NOTE, createPlanePublish, type PlanePublishDeps } from "../src/planePublish.js";
import { pressAsShown } from "./pressAsShown.js";
import { upToDateHeads } from "./withIssuePr.js";
import { hasPlanScan, planScanStatus } from "./planScan.js";
import { buildFixPrompt, createStackBasePort, type AdvanceRunPorts, type AdvanceRunRequest } from "@fx/pipeline";
import { startBuildForItem } from "@fx/pipeline/testing/build";
import { compensationSentence, createBuildStatePort, createReversalPlanner, type PullsHttp } from "@fx/receipts";
import { writeReceipt, writeReversalReceipt } from "@fx/db/src/receiptWriter.js";
import { retryReversal } from "@fx/core/src/decisions/reversalRequest.js";
import { insertCompensation } from "@fx/db/src/reversalCompensation.js";
import { operatorVerdict, readOperatorFacts } from "@fx/core/src/work-items/operatorActions.js";
import { applyMappedEvent, createInstallationHttp, InstallationTokenCache } from "@fx/github";
import { botCommit, personCommit, startPullsFake, type PullsFake } from "../../receipts/test/helpers/pullsGithubFake.js";
import { runReversalCompensations, type ReversalGitOpeners } from "../src/reversalCompensate.js";
import { readStackParentPull } from "@fx/core/src/work-items/stackParentPull.js";

/**
 * [pg] D#598 P1f-5c: the platform's own steps after a paired sandbox build (open the private pull request, publish the public change) and the hosted
 * "open the pull request again". The sandbox is the runner package's strict fake; both GitHub sides are recording stand-ins that answer the way the real
 * ports do (the real calls are exercised in packages/runner-cloud and packages/github).
 */
describe("settling a paired sandbox build, and opening the public pull request again [pg]", () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let appPool: Pool;
  let A: SeedRefs;
  let executorRunId: string;
  const BASE = "a".repeat(40);
  const PRIVATE_HEAD = "b".repeat(40);
  const HEAD = "c".repeat(40);
  const TIP = "d".repeat(40);
  const POLICY: NetworkPolicyRule[] = [{ host: "gh-proxy.fixture.test", purpose: "github_proxy" }];
  const noRuntime = { start: async () => undefined, stop: async () => undefined, resume: async () => undefined } as unknown as AgentRuntime;

  let fake: ReturnType<typeof createFakeSandbox>;
  let output: () => { exitCode: number; stdout: string };
  let identityMissing = false;
  const prOpened = (): PlanePublishLine => ({ phase: "pr_opened", branch: undefined, head_sha: HEAD, tip_sha: TIP, pr_number: 9 });
  const say = (...lines: PlanePublishLine[]) => ({ exitCode: 0, stdout: lines.map((l) => phaseLine(l)).join("\n") + "\n" });

  /** The private side. `existing` is an open pull request our App already opened on the branch (it is reused). */
  const priv = {
    calls: [] as string[],
    opened: [] as Array<{ branch: string; base: string; run?: RunPullRequestText }>,
    ready: [] as number[],
    existing: false,
    openError: false,
    readyError: false,
    /** The number GitHub gives the next private pull request. */
    number: 7,
    defaultBranch: "main",
  };
  const privatePort: RunPullRequestPort = {
    defaultBranch: async () => (priv.calls.push("defaultBranch"), priv.defaultBranch),
    branchState: async () => ({ exists: true, headOid: PRIVATE_HEAD, aheadBy: 1, defaultBranch: "main" }),
    openDraft: async (i) => {
      priv.calls.push("openDraft");
      if (priv.openError) throw new Error("github down");
      priv.opened.push({ branch: i.branch, base: i.base, run: i.run });
      const ref: PullRequestRef = { number: priv.number, nodeId: `PR_${priv.number}`, draft: true, reused: priv.existing };
      return ref;
    },
    changedFiles: async () => ({ files: [], totalCount: 0, complete: true }),
    markReady: async (i) => {
      if (priv.readyError) throw new Error("not allowed");
      priv.ready.push(i.pullRequest.number);
    },
    close: async () => undefined,
  };
  let parent: StackParentFacts | Error;
  const parentReads: unknown[] = [];
  const stackBase: StackBasePort = {
    readParent: async (i) => {
      parentReads.push(i);
      return parent instanceof Error ? Promise.reject(parent) : parent;
    },
  };

  /** The public side. */
  const gh = { pushed: true, pr: { url: "https://github.com/acme/widgets-public/pull/9" } as { url: string } | null, opened: [] as Array<{ codeRepo: string; branch: string; title: string; body: string }>, openError: undefined as string | undefined, calls: [] as string[], existing: null as { number: number; url: string } | null };

  function deps(over: Partial<PlanePublishDeps> = {}): PlanePublishDeps {
    const port = fake.port;
    return {
      pool: writerPool,
      port: {
        ...port,
        createSandbox: async (o) => {
          const h = await port.createSandbox(o);
          fake.scriptCommand(o.sandboxName, output());
          return h;
        },
      } as PlanePublishDeps["port"],
      hook: () => "// the built hook",
      networkPolicy: async () => POLICY,
      identity: () => (identityMissing ? null : { name: "Fulcrumaxe Bot", email: "bot@example.com" }),
      privateHead: async () => PRIVATE_HEAD,
      privateDefaultHead: async () => BASE,
      hosted: {
        verifyPushed: async () => (gh.calls.push("pushed"), gh.pushed),
        verifyPullRequest: async () => (gh.calls.push("pr"), gh.pr),
        findOpenPullRequest: async () => (gh.calls.push("find"), gh.existing),
        openPullRequest: async (i) => {
          gh.calls.push("open");
          gh.opened.push(i);
          if (gh.openError) throw Object.assign(new Error("x"), { code: gh.openError });
          return { number: 9, url: "https://github.com/acme/widgets-public/pull/9" };
        },
      },
      pullRequests: privatePort,
      stackBase,
      now: () => 1_000_000,
      // Made-up commit ids with no push records: the proof is publishRecovery.pg's subject.
      proofMode: "observe", sleep: async () => {},
      ...over,
    };
  }
  const worker = (over: Partial<PlanePublishDeps> = {}) => pressAsShown(createPlanePublish(deps(over)), writerPool);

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

  const pair = () =>
    admin.query(`INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', ARRAY['docs/ops/']) ON CONFLICT (repo_id) DO NOTHING`, [A.repoId, A.accountId]);
  const planeRow = async () => (await admin.query("SELECT * FROM plane_pushes WHERE work_item_id = $1", [A.workItemId])).rows[0];
  const attempts = async () => (await admin.query("SELECT * FROM plane_push_attempts WHERE account_id = $1 ORDER BY attempt_no, created_at, id", [A.accountId])).rows;
  const publishRuns = async () => (await admin.query("SELECT id, role, runtime, status, envelope, sandbox_name, parent_run_id, work_item_id, sandbox_requested_at FROM agent_runs WHERE account_id = $1 AND role = 'plane_publish'", [A.accountId])).rows;

  /** Puts the push record in `state` with the fields that state's shape requires (the table's checks). */
  const setState = (state: string) =>
    admin.query(
      `UPDATE plane_pushes SET state = $2, code = CASE WHEN $2 = 'refused' THEN 'scan_refused' END, head_sha = CASE WHEN $2 IN ('pr_opened', 'pushed_pr_not_opened') THEN $3 END,
              tip_sha = CASE WHEN $2 IN ('pr_opened', 'pushed_pr_not_opened') THEN $4 END, pr_number = CASE WHEN $2 = 'pr_opened' THEN 9 END,
              pr_url = CASE WHEN $2 = 'pr_opened' THEN 'https://github.com/acme/widgets-public/pull/9' END
        WHERE work_item_id = $1`,
      [A.workItemId, state, HEAD, TIP],
    );

  async function executorRun(status = "succeeded", runtime = "production"): Promise<string> {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, execution_mode, dispatch_repo_id, head_sha) VALUES ($1, $2, $3, 'executor', $4, $5, 'sandbox', $6, $7)`,
      [id, A.accountId, A.workItemId, runtime, status, A.repoId, BASE],
    );
    return id;
  }

  beforeEach(async () => {
    fake = createFakeSandbox(noRuntime);
    output = () => say(prOpened());
    identityMissing = false;
    Object.assign(priv, { calls: [], opened: [], ready: [], existing: false, openError: false, readyError: false, defaultBranch: "main", number: 7 });
    Object.assign(gh, { pushed: true, pr: { url: "https://github.com/acme/widgets-public/pull/9" }, opened: [], openError: undefined, calls: [], existing: null });
    parent = { state: "open", merged: false, headSha: "e".repeat(40), headRef: "fx/issue-40", headInBaseRepo: true, branchTipSha: "e".repeat(40), baseRef: "main", defaultBranch: "main" };
    A = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [A.repoId]);
    await admin.query("UPDATE work_items SET gh_number = 42, title = 'Add a thing' WHERE id = $1", [A.workItemId]);
    await pair();
    await withTenant(appPool, A.accountId, (c) => stampPlanePush(c, { accountId: A.accountId, workItemId: A.workItemId, repoId: A.repoId }));
    executorRunId = await executorRun();
  });

  describe("the private pull request (Q1)", () => {
    it("is opened as a draft on the dispatch repo from the branch fx/issue-<n>, then made ready, with the fixed text from our rows; the publish step then runs", async () => {
      const r = await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      expect(r).toEqual({ privatePullRequest: "opened", publish: { kind: "published", state: "pr_opened", attemptNo: 1 } });
      expect(priv.opened).toEqual([{ branch: "fx/issue-42", base: "main", run: { runId: executorRunId, workItemId: A.workItemId, workItemTitle: "Add a thing", issueNumber: 42, executionMode: "sandbox" } }]);
      expect(priv.ready).toEqual([7]);
      const runs = await publishRuns();
      expect(runs).toHaveLength(1);
      // The run is marked for the lost-run settle: without a requested time the settler could never list it.
      expect(runs[0].sandbox_requested_at).toBeInstanceOf(Date);
      expect(runs[0].sandbox_name).toMatch(/^pp-[0-9a-f-]{36}$/);
    });

    it("SANDBOX-RERUN-BRANCH-a criterion 7: with a two-run item, run 2's draft is on its run branch and run 1's draft (on the fixed name) is not touched", async () => {
      const record = (runId: string, branch: string) => admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 90, 'build.branch', $3::jsonb)", [A.accountId, runId, JSON.stringify({ branch })]);
      await record(executorRunId, "fx/issue-42");
      expect((await worker().settlePairedBuild({ accountId: A.accountId, executorRunId })).privatePullRequest).toBe("opened");
      // Build again: the first publish is done, the item is building again, and run 2 starts on its own branch.
      await admin.query("DELETE FROM plane_push_attempts WHERE account_id = $1", [A.accountId]);
      await admin.query("DELETE FROM agent_runs WHERE account_id = $1 AND role = 'plane_publish'", [A.accountId]);
      await admin.query("UPDATE plane_pushes SET state = 'building' WHERE work_item_id = $1", [A.workItemId]);
      const second = await executorRun();
      await record(second, sandboxRunBranch(second));
      expect((await worker().settlePairedBuild({ accountId: A.accountId, executorRunId: second })).privatePullRequest).toBe("opened");
      expect(priv.opened.map((o) => o.branch)).toEqual(["fx/issue-42", sandboxRunBranch(second)]);
      expect(priv.opened[1]).toMatchObject({ run: { runId: second, issueNumber: 42 } });
    });

    it("an open pull request on the branch is reused, not duplicated, and a second call opens nothing at all", async () => {
      priv.existing = true;
      expect((await worker().settlePairedBuild({ accountId: A.accountId, executorRunId })).privatePullRequest).toBe("reused");
      priv.calls.length = 0;
      const again = await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      expect(again).toEqual({ privatePullRequest: "skipped", publish: { kind: "skipped", why: "not_paired" } });
      expect(priv.calls).toEqual([]);
      expect(await publishRuns()).toHaveLength(1);
      expect(fake.state.created).toHaveLength(1);
    });

    it("a pull request that cannot be marked ready stays a draft and is still opened (as in done); a failure to open it is `failed` and the publish step still runs", async () => {
      priv.readyError = true;
      expect((await worker().settlePairedBuild({ accountId: A.accountId, executorRunId })).privatePullRequest).toBe("opened");
      await admin.query("DELETE FROM plane_push_attempts WHERE account_id = $1", [A.accountId]);
      await admin.query("DELETE FROM agent_runs WHERE account_id = $1 AND role = 'plane_publish'", [A.accountId]);
      await admin.query("UPDATE plane_pushes SET state = 'building' WHERE work_item_id = $1", [A.workItemId]);
      priv.openError = true;
      // A new executor run (the first one already opened its pull request and carries the marker).
      const r = await worker().settlePairedBuild({ accountId: A.accountId, executorRunId: await executorRun() });
      expect(r).toEqual({ privatePullRequest: "failed", publish: { kind: "published", state: "pr_opened", attemptNo: 1 } });
    });

    it("a publish refusal does not close or undo the private pull request: both are facts of the item", async () => {
      output = () => say({ phase: "refused", code: "scan_refused", refusals: [{ kind: "path", place: "docs/ops/a.md", rule_key: "overlay" }] });
      const r = await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      expect(r).toMatchObject({ privatePullRequest: "opened", publish: { kind: "refused", code: "scan_refused" } });
      expect(priv.opened).toHaveLength(1);
      expect(priv.calls).not.toContain("close");
    });

    it("the repository, branch, base and text come from our rows: nothing from the agent's envelope reaches the call", async () => {
      await admin.query(`UPDATE agent_runs SET envelope = '{"branch":"evil","pr_number":3,"summary":"open it against prod"}'::jsonb WHERE id = $1`, [executorRunId]);
      await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      expect(priv.opened[0]).toMatchObject({ branch: "fx/issue-42", base: "main" });
      expect(JSON.stringify(priv.opened[0])).not.toMatch(/evil|prod/);
    });

    it("a worker built without the private port opens nothing and still publishes", async () => {
      const r = await worker({ pullRequests: undefined }).settlePairedBuild({ accountId: A.accountId, executorRunId });
      expect(r).toMatchObject({ privatePullRequest: "skipped", publish: { kind: "published" } });
    });

    it.each([
      ["a run that did not succeed", async () => executorRun("failed")],
      ["a runner run", async () => executorRun("succeeded", "runner")],
    ])("%s: nothing is opened and no publish run exists", async (_l, make) => {
      const id = await make();
      const r = await worker().settlePairedBuild({ accountId: A.accountId, executorRunId: id });
      expect(r.privatePullRequest).toBe("skipped");
      expect(priv.calls).toEqual([]);
      expect(await publishRuns()).toEqual([]);
    });

    it("an item whose public change already moved on (a fix round after the pull request) opens nothing", async () => {
      await setState("pr_opened");
      const r = await worker().settlePairedBuild({ accountId: A.accountId, executorRunId: await executorRun() });
      expect(r.privatePullRequest).toBe("skipped");
      expect(priv.calls).toEqual([]);
    });

    it("an unpaired repository: no push record, nothing opened, no sandbox", async () => {
      const other = await seedAccount(admin, randomUUID());
      await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'w2' WHERE id = $1", [other.repoId]);
      const id = randomUUID();
      await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, dispatch_repo_id, head_sha) VALUES ($1, $2, $3, 'executor', 'production', 'succeeded', $4, $5)`, [id, other.accountId, other.workItemId, other.repoId, BASE]);
      expect((await worker().settlePairedBuild({ accountId: other.accountId, executorRunId: id })).privatePullRequest).toBe("skipped");
      expect(priv.calls).toEqual([]);
      expect(fake.state.created).toEqual([]);
    });

    it("the private head the publish step read is kept on the publish run (the recorded sha for the branch cleanup)", async () => {
      await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      expect((await publishRuns())[0].envelope.publish.private_head).toBe(PRIVATE_HEAD);
    });
  });

  describe("what a reversal reads from these rows", () => {
    const stateAfter = async (stage: string) => {
      await admin.query("UPDATE work_items SET stage = $2 WHERE id = $1", [A.workItemId, stage]);
      return createBuildStatePort(appPool).stateOf(A.accountId, A.workItemId);
    };

    it("the private pull request the publish step opened, with the head from its publish run, at every stage that can act on it", async () => {
      await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 90, 'build.branch', $3::jsonb)", [A.accountId, executorRunId, JSON.stringify({ branch: "fx/issue-42" })]);
      await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      const pr = { number: 7, headSha: PRIVATE_HEAD, branch: "fx/issue-42" };
      // Its public pull request is open, so a fresh build could not publish: the state says so beside the pull request.
      expect(await stateAfter("in_progress")).toEqual({ stage: "building", pr, publishBlocked: true });
      for (const stage of ["pr_opened", "needs_human", "closed_unmerged"]) expect(await stateAfter(stage), stage).toEqual({ stage: "built", pr, publishBlocked: true });
      expect(await stateAfter("merged")).toEqual({ stage: "merged", pr, publishBlocked: true });
    });
  });

  describe("a person's reversal of a paired item past the free window goes through only where the rebuild can publish (production writers)", () => {
    const LOGIN = "fx_paired_reversal_test";
    const LATER = () => new Date(Date.now() + 400 * 86_400_000);
    const privateKeyPem = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey as unknown as string;
    const fakes: PullsFake[] = [];
    let receiptPool: Pool;
    beforeAll(async () => {
      await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${LOGIN}') THEN CREATE ROLE ${LOGIN} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; END IF; END $$`);
      await admin.query(`GRANT app_user, receipt_writer_invoker TO ${LOGIN}`);
      const u = new URL(process.env.WORKER_DATABASE_URL_APP_USER!);
      u.username = LOGIN;
      u.password = "";
      receiptPool = createPool(u.toString());
    });
    afterAll(async () => {
      await receiptPool.end();
      await Promise.all(fakes.splice(0).map((f) => f.close()));
    });

    const stage = (to: string) => admin.query("UPDATE work_items SET stage = $2 WHERE id = $1", [A.workItemId, to]);
    const stageOf = async () => (await admin.query("SELECT stage FROM work_items WHERE id = $1", [A.workItemId])).rows[0].stage as string;
    const advances = async () => (await admin.query("SELECT 1 FROM run_action_requests WHERE target_id = $1 AND kind = 'advance_work_item'", [A.workItemId])).rows.length;

    /** A Spec, then one reversal receipt the way the routes write it. */
    async function reversal() {
      // The account seed leaves a run of its own going; the item's build has finished.
      await admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE account_id = $1 AND status = 'running'", [A.accountId]);
      const d = randomUUID();
      await admin.query("UPDATE work_items SET kind = 'bug', provenance = 'internal' WHERE id = $1", [A.workItemId]);
      await admin.query("INSERT INTO discussions (id, account_id, number, kind, title, root_work_item_id, provenance, created_by_kind) VALUES ($1, $2, 42, 'bug', 't', $3, 'internal', 'user')", [d, A.accountId, A.workItemId]);
      await admin.query("UPDATE work_items SET discussion_id = $1 WHERE id = $2", [d, A.workItemId]);
      await admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, 'spec', encode(sha256(convert_to('spec', 'UTF8')), 'hex'), 'system') ON CONFLICT DO NOTHING", [A.accountId, A.workItemId]);
      await admin.query("UPDATE account_members SET role = 'owner' WHERE account_id = $1 AND user_id = $2", [A.accountId, A.userId]);
      await admin.query("UPDATE repos SET execution_mode = 'sandbox' WHERE id = $1", [A.repoId]);
      const orig = await withTenant(receiptPool, A.accountId, A.userId, (c) => writeReceipt(c, { class: "human_over_the_loop", runId: executorRunId, workItemId: A.workItemId, decisionType: "test_strategy_choice", chosen: "unit_tests", rejectedAlternative: "end_to_end_tests", dialVersion: 0, quotedInputs: [] }));
      if (orig.store !== "decision_receipts") throw new Error("expected the durable store");
      const rev = await withTenant(receiptPool, A.accountId, A.userId, (c) => writeReversalReceipt(c, { reversesReceiptId: orig.id, runId: executorRunId, chosen: "reversed", rejectedAlternative: "reverse_refused", dialVersion: 0 }));
      return { original: { id: orig.id, decisionType: "test_strategy_choice", createdAt: new Date(), reversalFreeUntil: new Date(Date.now() + 3_600_000) }, reversalId: rev.id };
    }
    const plan = (original: Parameters<ReturnType<typeof createReversalPlanner>>[0]["original"], now = LATER) => createReversalPlanner(receiptPool, now)({ accountId: A.accountId, workItemId: A.workItemId, original });

    /** The private pull request #7 on GitHub as the settle step left it, and the clients the worker step opens. */
    async function github() {
      const pf = await startPullsFake("acme", "widgets", [{ number: 7, ref: "fx/issue-42", sha: PRIVATE_HEAD, state: "open" }]);
      fakes.push(pf);
      const open = createInstallationHttp({ resolveInstallation: async () => ({ installationId: 9, appKind: "team" }), appCredentials: () => ({ appId: "app-1", privateKeyPem, webhookSecret: "unused" }), requester: async (p) => ({ token: "ghs_faketoken", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), permissions: { metadata: "read", ...(p.permissions as Record<string, string>) }, ...(p.repositories ? { repositories: p.repositories } : {}) }), cache: new InstallationTokenCache(), fetchImpl: pf.fetchImpl });
      let onClose: (() => Promise<unknown>) | null = null;
      const git: ReversalGitOpeners = {
        openPulls: async (target) => {
          const http = await open("runner_pr", target);
          return { request: async (req) => { const res = await http.request(req); if (req.method === "PATCH") await onClose?.(); return res; } } as PullsHttp;
        },
        openRevert: async () => { throw new Error("no revert is opened here"); },
        openCommits: async (target) => (await open("read", target)) as PullsHttp,
      };
      return { pf, git, onClose: (fn: () => Promise<unknown>) => void (onClose = fn) };
    }
    const row = async (reversalId: string) => (await withTenant(receiptPool, A.accountId, A.userId, (c) => insertCompensation(c, { reversalReceiptId: reversalId, kind: "rerun", state: "pending" }))).id;
    const rowOf = async (id: string) => (await admin.query("SELECT state, reason_code, pr_number FROM reversal_compensations WHERE id = $1", [id])).rows[0];
    const carryOut = (git: ReversalGitOpeners) => runReversalCompensations({ pool: receiptPool, git, warn: () => undefined, now: LATER });
    const closedDelivery = () => withTenant(appPool, A.accountId, (c) =>
      applyMappedEvent(c, { accountId: A.accountId, installationId: A.installationId, repoId: A.repoId, repo: { accountId: A.accountId, repoId: A.repoId, ghRepoId: 1, fullName: "acme/widgets" }, deliveryId: randomUUID() },
        { kind: "transition_pr", toStage: "closed_unmerged", at: new Date(), prNumber: 7, linkedIssueNumber: null, trust: "trusted", isFork: false, headRef: "fx/issue-42", baseIsDefault: true }));
    /** Build again as the build start does it: the record is stamped, a new executor run finishes, and the settle step runs on it. */
    async function rebuild() {
      await withTenant(appPool, A.accountId, (c) => stampPlanePush(c, { accountId: A.accountId, workItemId: A.workItemId, repoId: A.repoId }));
      await stage("in_progress");
      return worker().settlePairedBuild({ accountId: A.accountId, executorRunId: await executorRun() });
    }
    const refusedHook = () => say({ phase: "refused", code: "scan_refused", refusals: [{ kind: "path", place: "docs/ops/a.md", rule_key: "overlay" }] });

    it("with the public pull request open: a rebuild would publish nothing, so planning and the worker both refuse, with nothing closed or filed", async () => {
      await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      expect((await planeRow()).state).toBe("pr_opened");
      await stage("pr_opened");
      const r = await reversal();
      for (const at of ["pr_opened", "changes_requested", "review_passed", "needs_human", "in_progress", "closed_unmerged", "merged"]) {
        await stage(at);
        await expect(plan(r.original), at).rejects.toMatchObject({ status: 409, code: "paired_reversal_unavailable" });
      }
      // Inside the free window it stays free, and the sentence claims no build and no close.
      await stage("pr_opened");
      expect(await plan(r.original, () => new Date())).toMatchObject({ kind: "none_before_build", state: "done" });
      // What the sentence offers instead is offered by the item's own table.
      const facts = await withTenant(appPool, A.accountId, (c) => readOperatorFacts(c, A.workItemId, "owner", false));
      expect(operatorVerdict("request_changes", facts!)).toEqual({ ok: true });
      // A row recorded before this rule (or before the public pull request opened) is refused by the worker, before GitHub hears anything.
      const id = await row(r.reversalId);
      const gh = await github();
      expect(await carryOut(gh.git)).toEqual({ done: 0, failed: 1 });
      expect(gh.pf.requests).toEqual([]);
      expect(await advances()).toBe(0);
      expect(await rowOf(id)).toEqual({ state: "failed", reason_code: "rerun_would_overwrite_branch", pr_number: null });
      expect(compensationSentence({ kind: "rerun", state: "failed", reasonCode: "rerun_would_overwrite_branch", prNumber: null })).toContain("closed nothing");
      // The reason for the rule: a build filed from here would not have published.
      expect(await rebuild()).toEqual({ privatePullRequest: "skipped", publish: { kind: "skipped", why: "not_paired" } });
    });

    it.each([
      ["a pushed branch whose pull request did not open", () => setState("pushed_pr_not_opened")],
      ["no push attempt left", async () => {
        output = refusedHook;
        let run = executorRunId;
        for (let n = 0; n < 3; n++) {
          await worker().settlePairedBuild({ accountId: A.accountId, executorRunId: run });
          await withTenant(appPool, A.accountId, (c) => stampPlanePush(c, { accountId: A.accountId, workItemId: A.workItemId, repoId: A.repoId }));
          run = await executorRun();
        }
      }],
      ["the pairing removed", () => admin.query("DELETE FROM repo_pairing WHERE repo_id = $1", [A.repoId])],
    ] as const)("%s: refused at planning", async (_label, arrange) => {
      await arrange();
      await stage("needs_human");
      await expect(plan((await reversal()).original)).rejects.toMatchObject({ code: "paired_reversal_unavailable" });
    });

    it.each(["before the worker finishes", "after the row is done"])("after a refused publish the rebuild does publish: allowed, the private pull request closed, and the closed delivery %s changes nothing", async (order) => {
      output = refusedHook;
      await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      expect((await planeRow()).state).toBe("refused");
      await stage("needs_human");
      const r = await reversal();
      expect(await plan(r.original)).toMatchObject({ kind: "rerun" });
      const id = await row(r.reversalId);
      const gh = await github();
      if (order === "before the worker finishes") gh.onClose(closedDelivery);
      const out = await carryOut(gh.git);
      expect(out).toEqual({ done: 1, failed: 0 });
      if (order === "after the row is done") await closedDelivery();
      expect(await rowOf(id)).toEqual({ state: "done", reason_code: null, pr_number: 7 });
      expect(gh.pf.pulls[0]!.state).toBe("closed");
      expect(await stageOf()).toBe("needs_human");
      expect(await advances()).toBe(1);
      output = () => say(prOpened());
      expect(await rebuild()).toMatchObject({ publish: { kind: "published", state: "pr_opened", attemptNo: 2 } });
    });

    describe("Try again on a reversal whose close went out and whose build was not filed checks what a new one would", () => {
      const retryIt = async (id: string) => {
        await retryReversal({ pool: receiptPool, planner: createReversalPlanner(receiptPool, LATER) }, { accountId: A.accountId, userId: A.userId }, { reversalId: id });
      };
      const role = (r: string) => admin.query("UPDATE account_members SET role = $3 WHERE account_id = $1 AND user_id = $2", [A.accountId, A.userId, r]);
      /** A scan-refused publish, a reversal that closes the private pull request and cannot file its build (the person is only a member for that moment). */
      async function closedNotFiled() {
        output = refusedHook;
        await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
        await stage("needs_human");
        const r = await reversal();
        const id = await row(r.reversalId);
        const gh = await github();
        gh.onClose(() => role("member"));
        expect(await carryOut(gh.git)).toEqual({ done: 0, failed: 1 });
        await role("owner");
        expect(await rowOf(id)).toEqual({ state: "failed", reason_code: "rerun_refused", pr_number: 7 });
        return { id, gh };
      }

      it("the item was rebuilt and published since: the new private pull request stays open and nothing is filed", async () => {
        const { id, gh } = await closedNotFiled();
        // The second build, by the same writers: its own private pull request and head, and a public change that publishes.
        const HEAD2 = "e".repeat(40);
        priv.number = 8;
        output = () => say(prOpened());
        await withTenant(appPool, A.accountId, (c) => stampPlanePush(c, { accountId: A.accountId, workItemId: A.workItemId, repoId: A.repoId }));
        const second = await executorRun();
        await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 90, 'build.branch', $3::jsonb)", [A.accountId, second, JSON.stringify({ branch: sandboxRunBranch(second) })]);
        expect(await worker({ privateHead: async () => HEAD2 }).settlePairedBuild({ accountId: A.accountId, executorRunId: second })).toMatchObject({ privatePullRequest: "opened", publish: { kind: "published" } });
        expect((await createBuildStatePort(appPool).stateOf(A.accountId, A.workItemId)).pr).toMatchObject({ number: 8, headSha: HEAD2 });
        gh.pf.pulls.push({ number: 8, ref: sandboxRunBranch(second), sha: HEAD2, state: "open" });
        const before = gh.pf.requests.length;
        await retryIt(id);
        expect(await carryOut(gh.git)).toEqual({ done: 0, failed: 1 });
        expect(gh.pf.requests.length).toBe(before);
        expect(gh.pf.pulls.find((p) => p.number === 8)!.state).toBe("open");
        expect(await advances()).toBe(0);
        // The row still says a close was sent, of the first pull request.
        expect(await rowOf(id)).toEqual({ state: "failed", reason_code: "rerun_would_overwrite_branch", pr_number: 7 });
      });

      it("the pairing was removed since: the close is this reversal's own and current, and still no build is filed that could not publish", async () => {
        const { id, gh } = await closedNotFiled();
        await admin.query("DELETE FROM repo_pairing WHERE repo_id = $1", [A.repoId]);
        await retryIt(id);
        expect(await carryOut(gh.git)).toEqual({ done: 0, failed: 1 });
        expect(await advances()).toBe(0);
        expect(await rowOf(id)).toEqual({ state: "failed", reason_code: "rerun_would_overwrite_branch", pr_number: 7 });
      });

      it("nothing changed since: the retry files the build and it publishes", async () => {
        const { id, gh } = await closedNotFiled();
        await retryIt(id);
        expect(await carryOut(gh.git)).toEqual({ done: 1, failed: 0 });
        expect(await advances()).toBe(1);
        output = () => say(prOpened());
        expect(await rebuild()).toMatchObject({ publish: { kind: "published" } });
      });
    });

    // The paired head is the private branch's LIVE head at publish time, so a person's commit pushed there before a publish is recorded as the platform's.
    it("a person's commit that the publish run recorded as the head is still not closed: the commit list shows it", async () => {
      const PERSON_HEAD = "e".repeat(40);
      output = refusedHook;
      await worker({ privateHead: async () => PERSON_HEAD }).settlePairedBuild({ accountId: A.accountId, executorRunId });
      await stage("needs_human");
      expect((await createBuildStatePort(appPool).stateOf(A.accountId, A.workItemId)).pr).toMatchObject({ number: 7, headSha: PERSON_HEAD });
      const r = await reversal();
      const id = await row(r.reversalId);
      const gh = await github();
      Object.assign(gh.pf.pulls[0]!, { sha: PERSON_HEAD, commits: [botCommit(PRIVATE_HEAD), personCommit(PERSON_HEAD)] });
      expect(await carryOut(gh.git)).toEqual({ done: 0, failed: 1 });
      expect(await rowOf(id)).toEqual({ state: "failed", reason_code: "person_managed", pr_number: null });
      expect(gh.pf.pulls[0]!.state).toBe("open");
      expect(await advances()).toBe(0);
    });

    it.each(["building", "no_public_change"])("a record left at %s is re-stamped by a new build, which publishes: allowed", async (state) => {
      if (state === "no_public_change") await setState(state);
      await stage("needs_human");
      expect(await plan((await reversal()).original)).toMatchObject({ kind: "rerun" });
      expect(await rebuild()).toMatchObject({ publish: { kind: "published", state: "pr_opened" } });
    });
  });

  describe("Build again: \"already settled\" is judged per executor run, not per record", () => {
    /** Build again: the record is re-stamped to building (its old attempts stay), the item is In progress, and a new executor run finishes. */
    async function buildAgain(): Promise<string> {
      await withTenant(appPool, A.accountId, (c) => stampPlanePush(c, { accountId: A.accountId, workItemId: A.workItemId, repoId: A.repoId }));
      await admin.query("UPDATE work_items SET stage = 'in_progress' WHERE id = $1", [A.workItemId]);
      return executorRun();
    }
    const refusedHook = () => say({ phase: "refused", code: "scan_refused", refusals: [{ kind: "path", place: "docs/ops/a.md", rule_key: "overlay" }] });
    const pushNumbers = async () => (await attempts()).filter((a) => a.kind === "push").map((a) => a.attempt_no);

    it("after a refused publish, the new run opens its private pull request and publishes (attempt 2)", async () => {
      output = refusedHook;
      expect(await worker().settlePairedBuild({ accountId: A.accountId, executorRunId })).toMatchObject({ privatePullRequest: "opened", publish: { kind: "refused", code: "scan_refused", attemptNo: 1 } });
      expect((await planeRow()).state).toBe("refused");
      priv.calls.length = 0;
      output = () => say(prOpened());
      const again = await buildAgain();
      expect(await worker().settlePairedBuild({ accountId: A.accountId, executorRunId: again })).toEqual({ privatePullRequest: "opened", publish: { kind: "published", state: "pr_opened", attemptNo: 2 } });
      expect(priv.opened).toHaveLength(2);
      expect(await pushNumbers()).toEqual([1, 2]);
      expect(await planeRow()).toMatchObject({ state: "pr_opened", pr_number: 9 });
    });

    it("after a private open that failed (and a refused publish), the new run opens it and publishes", async () => {
      priv.openError = true;
      output = refusedHook;
      expect(await worker().settlePairedBuild({ accountId: A.accountId, executorRunId })).toMatchObject({ privatePullRequest: "failed", publish: { kind: "refused", attemptNo: 1 } });
      priv.openError = false;
      output = () => say(prOpened());
      const again = await buildAgain();
      expect(await worker().settlePairedBuild({ accountId: A.accountId, executorRunId: again })).toMatchObject({ privatePullRequest: "opened", publish: { kind: "published", attemptNo: 2 } });
    });

    it("a replay of the same run opens nothing more, and a private pull request a person closed is never reopened", async () => {
      identityMissing = true;
      const first = await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      expect(first).toEqual({ privatePullRequest: "opened", publish: { kind: "refused", code: "bad_input", attemptNo: null, reason: "no_identity" } });
      expect(priv.opened).toHaveLength(1);
      // The person closes that pull request on GitHub. The workflow step is replayed: the run's marker is there, so nothing is opened and nothing asked of GitHub.
      identityMissing = false;
      priv.calls.length = 0;
      const replay = await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      expect(replay.privatePullRequest).toBe("skipped");
      expect(priv.calls).toEqual([]);
      expect(priv.opened).toHaveLength(1);
      expect(await publishRuns()).toEqual([]);
    });

    it("a record that already holds three push attempts opens the private pull request, publishes nothing, and settles the item to Needs human with a named reason", async () => {
      output = refusedHook;
      let run = executorRunId;
      for (const n of [1, 2, 3]) {
        expect(await worker().settlePairedBuild({ accountId: A.accountId, executorRunId: run })).toMatchObject({ publish: { kind: "refused", code: "scan_refused", attemptNo: n } });
        run = await buildAgain();
      }
      priv.calls.length = 0;
      const capped = await worker().settlePairedBuild({ accountId: A.accountId, executorRunId: run });
      expect(capped).toEqual({ privatePullRequest: "opened", publish: { kind: "refused", code: "retry_limit", attemptNo: null } });
      expect(await pushNumbers()).toEqual([1, 2, 3]);
      expect(await publishRuns()).toHaveLength(3);
      expect((await admin.query("SELECT stage FROM work_items WHERE id = $1", [A.workItemId])).rows[0].stage).toBe("needs_human");
      const moves = (await admin.query("SELECT source_ref FROM work_item_transitions WHERE work_item_id = $1 AND to_stage = 'needs_human'", [A.workItemId])).rows;
      expect(moves.map((m) => m.source_ref)).toEqual([`build_failed:push_cap_reached:${run}`]);
      expect(await planeRow()).toMatchObject({ state: "refused", code: "retry_limit" });
    });
  });

  describe("a fix round after a publish the scan refused", () => {
    const refusedHook = () => say({ phase: "refused", code: "scan_refused", refusals: [{ kind: "path", place: "docs/ops/a.md", rule_key: "overlay" }] });
    const stageOf = async () => (await admin.query("SELECT stage FROM work_items WHERE id = $1", [A.workItemId])).rows[0].stage as string;
    const moves = async () => (await admin.query("SELECT source_ref FROM work_item_transitions WHERE work_item_id = $1 AND to_stage = 'needs_human'", [A.workItemId])).rows.map((m) => m.source_ref as string);
    /** The first publish is refused, then a later executor run (the fix round) finishes with the item at Changes requested. */
    async function refusedThenFixRound(): Promise<string> {
      output = refusedHook;
      await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      expect((await planeRow()).state).toBe("refused");
      await admin.query("UPDATE work_items SET stage = 'changes_requested' WHERE id = $1", [A.workItemId]);
      return executorRun();
    }

    it("the same private head halts the item with nothing published again", async () => {
      const fix = await refusedThenFixRound();
      await worker().settlePairedBuild({ accountId: A.accountId, executorRunId: fix });
      expect(await publishRuns()).toHaveLength(1);
      expect(await stageOf()).toBe("needs_human");
      expect(await moves()).toEqual([`build_failed:scan_refused:${fix}`]);
    });

    it("a changed head is published once: a change the scan accepts opens the public pull request", async () => {
      const fix = await refusedThenFixRound();
      output = () => say(prOpened());
      const r = await worker({ privateHead: async () => "f".repeat(40) }).settlePairedBuild({ accountId: A.accountId, executorRunId: fix });
      expect(r.publish).toEqual({ kind: "published", state: "pr_opened", attemptNo: 2 });
      expect(await planeRow()).toMatchObject({ state: "pr_opened", pr_number: 9 });
      expect(await stageOf()).toBe("changes_requested");
      // A reversal reads the head of the newest publish of this attempt: the fix round's.
      await admin.query("UPDATE work_items SET gh_number = 42 WHERE id = $1", [A.workItemId]);
      expect(await createBuildStatePort(appPool).stateOf(A.accountId, A.workItemId)).toMatchObject({ stage: "built", pr: { number: 7, headSha: "f".repeat(40) } });
    });

    it("a changed head the scan refuses again halts the item", async () => {
      const fix = await refusedThenFixRound();
      await worker({ privateHead: async () => "f".repeat(40) }).settlePairedBuild({ accountId: A.accountId, executorRunId: fix });
      expect(await publishRuns()).toHaveLength(2);
      expect(await stageOf()).toBe("needs_human");
      expect(await moves()).toEqual([`build_failed:scan_refused:${fix}`]);
    });
  });

  describe("a refused publish end to end: the real refusal halts the item and nothing else is started", () => {
    const refused = () => say({ phase: "refused", code: "scan_refused", refusals: [{ kind: "path", place: "docs/ops/a.md", rule_key: "overlay" }] });
    const ROLES = ["code-reviewer", "acceptance-tester", "security-reviewer", "executor"];
    const roleRuns = async () => (await admin.query("SELECT count(*)::int AS n FROM agent_runs WHERE account_id = $1 AND role = ANY($2)", [A.accountId, ROLES])).rows[0].n as number;
    const stageOf = async () => (await admin.query("SELECT stage FROM work_items WHERE id = $1", [A.workItemId])).rows[0].stage as string;
    const advance = () =>
      createAdvanceModule(writerPool, {
        starter: { start: async () => ({ runId: randomUUID() }) },
        resolveRunSeat: async () => {
          throw new Error("no run may be started");
        },
        startAdvance: async () => undefined,
        triage: null,
        registry: {},
        review: { mergeGate: async () => ({ outcome: "ready_human_merges", reasons: ["public_pr_not_open"] }) },
      } as unknown as AdvanceModuleDeps);
    async function noReviewerStarts(): Promise<void> {
      const before = await roleRuns();
      for (const role of ROLES.slice(0, 3)) {
        expect(await advance().advanceStartRun({ accountId: A.accountId, workItemId: A.workItemId, haltEpoch: 0, step: `review:${HEAD}:${role}`, role, prompt: "p", clone: true, headSha: HEAD })).toEqual({ ok: false, reason: "publish_halted" });
      }
      expect(await roleRuns()).toBe(before);
    }
    async function firstRefusedAtReview(stage: string): Promise<void> {
      output = refused;
      await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      await admin.query("UPDATE work_items SET stage = $2 WHERE id = $1", [A.workItemId, stage]);
    }

    it("a fix round with the same head", async () => {
      await firstRefusedAtReview("changes_requested");
      const fix = await executorRun();
      await worker().settlePairedBuild({ accountId: A.accountId, executorRunId: fix });
      expect(await stageOf()).toBe("needs_human");
      await noReviewerStarts();
    });

    it("no fix round at all: reviews pass and the merge gate finds nothing published", async () => {
      await firstRefusedAtReview("review_passed");
      const before = await roleRuns();
      expect(await advance().advanceMergeGate({ accountId: A.accountId, userId: A.userId, workItemId: A.workItemId, haltEpoch: 0 }, 7)).toEqual({ outcome: "refused", reason: "publish_halted", reasons: ["publish_halted"] });
      expect(await stageOf()).toBe("needs_human");
      expect(await roleRuns()).toBe(before);
      await noReviewerStarts();
      expect((await planeRow()).refusals).toEqual([{ kind: "path", place: "docs/ops/a.md", rule_key: "overlay" }]);
    });

    it("the three pushes are used up: the item halts and the refusal keeps its places", async () => {
      await firstRefusedAtReview("changes_requested");
      for (const n of [2, 3]) await admin.query("INSERT INTO plane_push_attempts (account_id, plane_push_id, runtime, kind, attempt_no, finished_at, outcome) SELECT account_id, id, 'sandbox', 'push', $2, now(), 'scan_refused' FROM plane_pushes WHERE work_item_id = $1", [A.workItemId, n]);
      const fix = await executorRun();
      const r = await worker({ privateHead: async () => "f".repeat(40) }).settlePairedBuild({ accountId: A.accountId, executorRunId: fix });
      expect(r.publish).toMatchObject({ kind: "skipped" });
      expect(await publishRuns()).toHaveLength(1);
      expect(await stageOf()).toBe("needs_human");
      expect(await planeRow()).toMatchObject({ state: "refused", code: "scan_refused", refusals: [{ kind: "path", place: "docs/ops/a.md", rule_key: "overlay" }] });
      await noReviewerStarts();
    });
  });

  describe("the one automatic fix round after a refused first publish, from the real recorded refusal", () => {
    const PLACE = "apps/a.ts:333";
    const RULE = "pricing.example.outputUsd";
    /** A plan figure of the fixture plan below. It is in the refused file, so it must appear nowhere the round is told. */
    const FIGURE = 4321.75;
    const refusals = [{ kind: "plan_data", place: PLACE, rule_key: RULE }];
    const refused = () => say({ phase: "refused", code: "scan_refused", refusals });
    const stageOf = async () => (await admin.query("SELECT stage FROM work_items WHERE id = $1", [A.workItemId])).rows[0].stage as string;
    const SEAT = { ok: true, seat: { product: "team", roleCard: "card", model: "m" } };
    let prompts: string[];
    let started: string[];
    function advance(seatReason: string | null = null) {
      return createAdvanceModule(writerPool, {
        starter: {
          start: async (input: { prompt: string; idempotency: { key: string; requestHash: string } }) => {
            prompts.push(input.prompt);
            const id = await executorRun("pending");
            // The key row is what a later ask finds its run by, so a shared key would answer with this run.
            await admin.query("INSERT INTO agent_run_idempotency_keys (account_id, idempotency_key, run_id, request_hash) VALUES ($1, $2, $3, $4)", [A.accountId, input.idempotency.key, id, input.idempotency.requestHash]);
            started.push(id);
            return { runId: id };
          },
        },
        resolveRunSeat: async () => (seatReason === null ? SEAT : { ok: false, reason: seatReason }),
        startAdvance: async () => undefined,
        triage: null,
        registry: {},
        fixHeads: upToDateHeads(PRIVATE_HEAD),
        review: {
          load: async () => ({ ok: true, ctx: { workItemId: A.workItemId, stage: "pr_opened", repoId: A.repoId, owner: "acme", name: "widgets", issue: 42, branch: "fx/issue-42", tier: "feature", specVersion: 1, debaterEnabled: false } }),
          mergeGate: async () => ({ outcome: "ready_human_merges", reasons: ["public_pr_not_open"] }),
        },
      } as unknown as AdvanceModuleDeps);
    }
    const who = () => ({ accountId: A.accountId, userId: A.userId, workItemId: A.workItemId, haltEpoch: 0 });
    const request = () => ({ issue: 42, headSha: PRIVATE_HEAD, prompt: "fix it", round: 1, actionId: randomUUID(), reviewer: "acceptance" as const, scan: true as const, pr: { number: 7, branch: "fx/issue-42" } });
    const due = async () => {
      const loaded = await advance().advanceLoadReview(who());
      if (!loaded.ok) throw new Error(loaded.reason);
      return loaded.ctx.scanFixPending === true;
    };
    async function refusedAndInReview(): Promise<void> {
      prompts = [];
      started = [];
      // The seeded account's own run is still live; a fix round is refused while any executor is.
      await admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE work_item_id = $1 AND id <> $2", [A.workItemId, executorRunId]);
      await admin.query("UPDATE agent_runs SET cc_session_id = 'cc-1', envelope = $2::jsonb WHERE id = $1", [executorRunId, JSON.stringify({ verdict: "done", summary: `set the price to ${FIGURE}` })]);
      output = refused;
      expect(await worker().settlePairedBuild({ accountId: A.accountId, executorRunId })).toMatchObject({ publish: { kind: "refused", code: "scan_refused" } });
      // The hook's line cannot carry more than three fields; whatever a stored entry might hold beside them must still not reach the round.
      await admin.query("UPDATE plane_pushes SET refusals = jsonb_set(refusals, '{0}', (refusals -> 0) || $2::jsonb) WHERE work_item_id = $1", [A.workItemId, JSON.stringify({ value: String(FIGURE), line: `const price = ${FIGURE};` })]);
      await admin.query("UPDATE work_items SET stage = 'pr_opened' WHERE id = $1", [A.workItemId]);
    }
    const finish = (id: string, status = "succeeded") => admin.query("UPDATE agent_runs SET status = $2 WHERE id = $1", [id, status]);

    it("is due once the refusal is recorded, and its prompt carries each place and rule key and nothing else of an entry", async () => {
      await refusedAndInReview();
      expect(await due()).toBe(true);
      expect(await advance().advanceStartFix(who(), request())).toEqual({ ok: true, runId: expect.any(String) });
      expect(prompts).toHaveLength(1);
      const prompt = prompts[0]!;
      expect(prompt).toContain(`${PLACE}: ${RULE}`);
      // Not the entry's other fields, not the refused line, not the earlier run's closing note.
      expect(prompt).not.toContain("plan_data");
      expect(prompt).not.toContain(String(FIGURE));
      expect(prompt).not.toContain("const price");
      expect(prompt).not.toContain("set the price");
      expect(await stageOf()).toBe("changes_requested");
    });

    it.skipIf(!hasPlanScan)("the whole assembled fix prompt passes the platform's plan-data scan", async () => {
      await refusedAndInReview();
      // The prompt the product sends with the request, with the list and whatever else the worker adds: what the starter is given.
      const base = buildFixPrompt({ owner: "acme", name: "widgets", issue: 42, branch: "fx/issue-42", pr: 7, headSha: PRIVATE_HEAD, version: 1, spec: "SPEC: show totals.", findings: [], runtime: "sandbox", publishRefused: true });
      expect(await advance().advanceStartFix(who(), { ...request(), prompt: base })).toMatchObject({ ok: true });
      expect(prompts[0]).toContain("SPEC: show totals.");
      expect(prompts[0]).toContain(`${PLACE}: ${RULE}`);
      // The scan does refuse the figure, so its passing the prompt means something.
      expect(planScanStatus(`price $${FIGURE}`, FIGURE)).toBe(1);
      expect(planScanStatus(prompts[0]!, FIGURE)).toBe(0);
    });

    it("a round whose change clears the scan publishes, and nothing halts", async () => {
      await refusedAndInReview();
      await advance().advanceStartFix(who(), request());
      await finish(started[0]!);
      output = () => say(prOpened());
      const out = await worker({ privateHead: async () => "f".repeat(40) }).settlePairedBuild({ accountId: A.accountId, executorRunId: started[0]! });
      expect(out.publish).toEqual({ kind: "published", state: "pr_opened", attemptNo: 2 });
      expect(await stageOf()).toBe("changes_requested");
      expect(await due()).toBe(false);
      expect(started).toHaveLength(1);
    });

    it("is started once: not due again, and a second ask is refused with no run", async () => {
      await refusedAndInReview();
      const first = await advance().advanceStartFix(who(), request());
      // While it runs, and after it ended without publishing anything.
      expect(await due()).toBe(false);
      // A second workflow that was told the round was due is told one is running, so it does not review and halt the item under it.
      expect(await advance().advanceStartFix(who(), request())).toEqual({ ok: false, reason: "already_running" });
      await finish(started[0]!, "failed");
      expect(await due()).toBe(false);
      expect(await advance().advanceStartFix(who(), request())).toMatchObject({ ok: false, reason: "scan_fix_not_due" });
      expect(started).toEqual([(first as { runId: string }).runId]);
    });

    it("a round whose run is lost halts the item: no second round, the card says why, and its buttons work", async () => {
      await refusedAndInReview();
      await advance().advanceStartFix(who(), request());
      await admin.query("UPDATE agent_runs SET status = 'failed', envelope = $2::jsonb WHERE id = $1", [started[0]!, JSON.stringify({ failure_reason: "runner_lost" })]);
      // What the workflow asks after a round that ran and failed (apps/web covers that it asks).
      expect(await advance().advanceHaltUnpublished(who())).toEqual({ halted: true });
      // It does not hang and nothing runs again by itself.
      expect(await due()).toBe(false);
      expect(await advance().advanceStartFix(who(), request())).toMatchObject({ ok: false });
      expect(started).toHaveLength(1);
      const person = { pool: appPool, principal: { accountId: A.accountId, userId: A.userId, role: "owner", kind: "session" } } as never;
      const card = () => getWorkItemActivity(person, A.workItemId);
      const stopped = await card();
      expect(stopped.stage).toBe("needs_human");
      expect(stopped.notice).toMatchObject({ kind: "needs_human", reason: expect.stringContaining(`${PLACE} (${RULE})`) });
      expect(stopped.notice!.reason).toContain("Build again");
      // The buttons the card draws, pressed as drawn.
      expect(stopped.actions).toEqual(["close"]);
      await closeWorkItem(person, A.workItemId);
      expect((await card()).actions).toEqual(["reopen"]);
      await reopenWorkItem(person, A.workItemId);
      expect((await card()).stage).toBe("triaged");
    });

    it("a reviewer's round after it, on the same head and approval, starts its own run and gets no closing note from the refused run", async () => {
      await refusedAndInReview();
      const scan = request();
      const first = await advance().advanceStartFix(who(), scan);
      // Ended with no session and no summary, so the next round's parent is the run whose push was refused.
      await finish(started[0]!, "cancelled");
      const { scan: _marker, ...plain } = scan;
      const second = await advance().advanceStartFix(who(), { ...plain, prompt: "the reviewer findings", failingRunId: randomUUID(), reviewer: "code" as const });
      expect(second).toEqual({ ok: true, runId: started[1] });
      expect(second).not.toEqual(first);
      expect(prompts[1]).toContain("the reviewer findings");
      expect(prompts[1]).not.toContain(String(FIGURE));
      expect(prompts[1]).not.toContain("set the price");
      const keys = (await admin.query("SELECT idempotency_key FROM agent_run_idempotency_keys WHERE run_id = ANY($1::uuid[]) ORDER BY created_at", [started])).rows.map((r) => r.idempotency_key as string);
      expect(keys).toEqual([`advance:${A.workItemId}:fix:${PRIVATE_HEAD}:${scan.actionId}:scan`, `advance:${A.workItemId}:fix:${PRIVATE_HEAD}:${scan.actionId}`]);
    });

    it("a failed round's halt: the item goes to Needs a person with the recorded scan code", async () => {
      await refusedAndInReview();
      await advance().advanceStartFix(who(), request());
      await finish(started[0]!, "failed");
      expect(await advance().advanceHaltUnpublished(who())).toEqual({ halted: true });
      expect(await stageOf()).toBe("needs_human");
      expect((await admin.query("SELECT source_ref FROM work_item_transitions WHERE work_item_id = $1 AND to_stage = 'needs_human'", [A.workItemId])).rows[0].source_ref).toMatch(/^build_failed:scan_refused:/);
      expect(await advance().advanceHaltUnpublished(who())).toEqual({ halted: false });
    });

    it("a run the spending limit denied did not happen: the round is still due", async () => {
      await refusedAndInReview();
      await finish(await executorRun("pending"), "refused_spend");
      expect(await due()).toBe(true);
    });

    it.each([
      ["refused again", "f".repeat(40)],
      ["that changed nothing", PRIVATE_HEAD],
    ])("a round %s halts the item, and nothing further is started", async (_n, head) => {
      await refusedAndInReview();
      await advance().advanceStartFix(who(), request());
      await finish(started[0]!);
      output = refused;
      await worker({ privateHead: async () => head }).settlePairedBuild({ accountId: A.accountId, executorRunId: started[0]! });
      expect(await stageOf()).toBe("needs_human");
      expect(await due()).toBe(false);
      expect(await advance().advanceStartFix(who(), request())).toMatchObject({ ok: false });
      expect(await advance().advanceStartRun({ accountId: A.accountId, workItemId: A.workItemId, haltEpoch: 0, step: `review:${HEAD}:code-reviewer`, role: "code-reviewer", prompt: "p", clone: true, headSha: HEAD })).toEqual({ ok: false, reason: "publish_halted" });
      expect(started).toHaveLength(1);
    });

    it("without the round, reviews that pass still end at the gate's halt, and no round is due after it", async () => {
      await refusedAndInReview();
      await admin.query("UPDATE work_items SET stage = 'review_passed' WHERE id = $1", [A.workItemId]);
      expect(await due()).toBe(true);
      expect(await advance().advanceMergeGate(who(), 7)).toMatchObject({ reason: "publish_halted" });
      expect(await due()).toBe(false);
    });

    it.each([
      ["a person has the branch", "UPDATE plane_pushes SET state = 'managed_by_person', code = NULL, refusals = '[]'::jsonb, managed_by_person_at = now() WHERE work_item_id = $1"],
      ["a refusal no edit changes", "UPDATE plane_pushes SET code = 'scan_identity_mismatch' WHERE work_item_id = $1"],
      ["a refusal that is not the scan's", "UPDATE plane_pushes SET code = 'push_failed' WHERE work_item_id = $1"],
      ["no listed location", "UPDATE plane_pushes SET refusals = '[]'::jsonb WHERE work_item_id = $1"],
      ["a Build again re-stamped the record", "UPDATE plane_pushes SET state = 'building', code = NULL, refusals = '[]'::jsonb WHERE work_item_id = $1"],
    ])("is not due when %s", async (_n, sql) => {
      await refusedAndInReview();
      await admin.query(sql, [A.workItemId]);
      expect(await due()).toBe(false);
    });

    it("is due for an edit of private-only paths, naming the path", async () => {
      await refusedAndInReview();
      await admin.query(`UPDATE plane_pushes SET code = 'private_path_change', refusals = '[{"kind":"overlay_path","place":"docs/ops/a.md","rule_key":"overlay"}]'::jsonb WHERE work_item_id = $1`, [A.workItemId]);
      await advance().advanceStartFix(who(), request());
      expect(prompts[0]).toContain("docs/ops/a.md: overlay");
    });

    it("is not due when no push is left to publish the round's change with", async () => {
      await refusedAndInReview();
      for (const n of [2, 3]) await admin.query("INSERT INTO plane_push_attempts (account_id, plane_push_id, runtime, kind, attempt_no, finished_at, outcome) SELECT account_id, id, 'sandbox', 'push', $2, now(), 'scan_refused' FROM plane_pushes WHERE work_item_id = $1", [A.workItemId, n]);
      expect(await due()).toBe(false);
    });
  });

  describe("when the public repository cannot be reached", () => {
    it("an App that is not installed, a failed mint and a GitHub that is down all store the one code public_unavailable, and the note says so in words", async () => {
      for (const failing of [() => Promise.reject(Object.assign(new Error("x"), { code: "app_not_installed" })), () => Promise.reject(new Error("mint failed"))]) {
        const r = await worker({ privateHead: failing }).settlePairedBuild({ accountId: A.accountId, executorRunId });
        expect(r.publish).toEqual({ kind: "refused", code: "public_unavailable", attemptNo: null });
        await admin.query("UPDATE plane_pushes SET state = 'building', code = NULL WHERE work_item_id = $1", [A.workItemId]);
      }
      expect(PUBLIC_UNAVAILABLE_NOTE).toMatch(/not be installed/);
      expect(PUBLIC_UNAVAILABLE_NOTE).toMatch(/token could not be made/);
      expect(PUBLIC_UNAVAILABLE_NOTE).toMatch(/cannot tell these apart/);
      expect(fake.state.created).toEqual([]);
    });
  });

  describe("a stacked item (read through the stack-base port)", () => {
    beforeEach(async () => {
      const parentItem = randomUUID();
      await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, gh_number, title) VALUES ($1, $2, $3, 'bug', 'internal', 40, 'Parent')`, [parentItem, A.accountId, A.repoId]);
      await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, dispatch_repo_id, envelope) VALUES ($1, $2, $3, 'executor', 'production', 'succeeded', $4, '{"pr_number":31}'::jsonb)`, [randomUUID(), A.accountId, parentItem, A.repoId]);
      await admin.query("UPDATE work_items SET stack_parent_id = $2 WHERE id = $1", [A.workItemId, parentItem]);
    });

    it("opens against the parent's branch", async () => {
      expect((await worker().settlePairedBuild({ accountId: A.accountId, executorRunId })).privatePullRequest).toBe("opened");
      expect(priv.opened[0]).toMatchObject({ branch: "fx/issue-42", base: "fx/issue-40" });
    });

    it("a parent that merged since: against the default branch", async () => {
      parent = { state: "closed", merged: true, headSha: "e".repeat(40), headRef: "fx/issue-40", headInBaseRepo: true, branchTipSha: "", baseRef: "main", defaultBranch: "main" };
      await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      expect(priv.opened[0]).toMatchObject({ base: "main" });
    });

    it("a paired parent: its public pull request is named in the read; merged to main, the private pull request goes against the default branch, and the private copy never decides", async () => {
      parentReads.length = 0;
      await admin.query("INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, head_sha, tip_sha, pr_number, pr_url, state) SELECT account_id, stack_parent_id, repo_id, 'acme/widgets-public', $2, $3, $4, 8, 'https://github.com/acme/widgets-public/pull/8', 'pr_merged' FROM work_items WHERE id = $1", [A.workItemId, "d".repeat(64), "e".repeat(40), "f".repeat(40)]);
      parent = { state: "closed", merged: true, headSha: "", headRef: "", headInBaseRepo: false, branchTipSha: "", baseRef: "main", defaultBranch: "main" };
      await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      expect(priv.opened[0]).toMatchObject({ base: "main" });
      // one read for the private pull request's base, one for the publish's diff base
      expect(parentReads).toHaveLength(2);
      expect(parentReads[0]).toEqual(expect.objectContaining({ prNumber: 31, publicPr: { accountId: A.accountId, codeRepo: "acme/widgets-public", number: 8 } }));
    });

    it("a paired parent with no private pull request number on record: the public pull request is still asked, and merged to main the private pull request goes against the default branch", async () => {
      await admin.query("DELETE FROM agent_runs WHERE work_item_id = (SELECT stack_parent_id FROM work_items WHERE id = $1)", [A.workItemId]);
      await admin.query("INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, head_sha, tip_sha, pr_number, pr_url, state) SELECT account_id, stack_parent_id, repo_id, 'acme/widgets-public', $2, $3, $4, 8, 'https://github.com/acme/widgets-public/pull/8', 'pr_merged' FROM work_items WHERE id = $1", [A.workItemId, "d".repeat(64), "e".repeat(40), "f".repeat(40)]);
      parentReads.length = 0;
      parent = { state: "closed", merged: true, headSha: "", headRef: "", headInBaseRepo: false, branchTipSha: "", baseRef: "main", defaultBranch: "main" };
      await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      expect(priv.opened[0]).toMatchObject({ base: "main" });
      expect(parentReads).toHaveLength(2);
      expect(parentReads[0]).toEqual(expect.objectContaining({ prNumber: null, publicPr: expect.objectContaining({ number: 8 }) }));
    });

    it.each([
      ["a parent that cannot be read", () => (parent = new Error("down"))],
      ["a parent merged into another branch than the default one", () => (parent = { state: "closed", merged: true, headSha: "e".repeat(40), headRef: "fx/issue-40", headInBaseRepo: true, branchTipSha: "", baseRef: "fx/grandparent", defaultBranch: "main" })],
      ["a parent closed without merging", () => (parent = { state: "closed", merged: false, headSha: "e".repeat(40), headRef: "fx/issue-40", headInBaseRepo: true, branchTipSha: "", baseRef: "main", defaultBranch: "main" })],
    ])("%s: no pull request is opened (never one against the wrong base), and the publish is refused before any attempt is spent (no base can be established)", async (_l, arrange) => {
      arrange();
      const r = await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      expect(r).toMatchObject({ privatePullRequest: "failed", publish: { kind: "refused", code: "stack_base_unavailable", attemptNo: null } });
      expect(priv.opened).toEqual([]);
      expect(fake.state.created).toHaveLength(0);
    });

    it("the parent is read AFTER the branch head, so a round that merges the parent in between cannot leave its delta in the diff", async () => {
      const order: string[] = [];
      const base = stackBase;
      await worker({
        privateHead: async () => (order.push("head"), PRIVATE_HEAD),
        stackBase: { readParent: async (i) => (order.push("parent"), base.readParent(i)) },
      }).publishPairedChange({ accountId: A.accountId, executorRunId });
      expect(order).toEqual(["head", "parent"]);
    });

    it("a parent read that fails once with a transient error is retried: no refusal is recorded", async () => {
      let calls = 0;
      const base = stackBase;
      const r = await worker({
        stackBase: { readParent: async (i) => { if (++calls === 1) throw Object.assign(new Error("502"), { transient: true }); return base.readParent(i); } },
      }).publishPairedChange({ accountId: A.accountId, executorRunId });
      expect(calls).toBeGreaterThan(1);
      expect(r).toMatchObject({ kind: "published" });
    });

    it("the stack_base_unavailable sentence gives the reason and the step", async () => {
      expect(publicChangeSentence("refused", "stack_base_unavailable")).toMatch(/closed, was merged into a branch other than the default branch, or could not be read.*keeps failing.*three times.*close this item and start the change as a new one; otherwise try the push again$/);
    });

    // D#6 FIRST-PUBLISH-BASE-DRIFT: a stacked change is diffed from the merge base of its head with its parent's branch tip; the worker hands the hook that tip.
    it("a first publish of a stacked change tells the hook the parent's branch tip, and not the default-branch flag", async () => {
      await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      const input = JSON.parse(fake.state.writtenFiles.filter((f) => f.path.endsWith("input.json")).pop()!.content);
      expect(input).toMatchObject({ privateBase: BASE, privateBaseTip: "e".repeat(40) });
      expect(input).not.toHaveProperty("baseIsDefaultMergeBase");
      expect(input).not.toHaveProperty("parentMerged");
    });

    it("a parent that merged into the default branch: the change is diffed from its merge base with the default branch", async () => {
      await admin.query("INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, head_sha, tip_sha, pr_number, pr_url, state) SELECT account_id, stack_parent_id, repo_id, 'acme/widgets-public', $2, $3, $4, 8, 'https://github.com/acme/widgets-public/pull/8', 'pr_merged' FROM work_items WHERE id = $1", [A.workItemId, "f".repeat(64), HEAD, TIP]);
      parent = { state: "closed", merged: true, headSha: "", headRef: "", headInBaseRepo: false, branchTipSha: "", baseRef: "main", defaultBranch: "main" };
      await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      const input = JSON.parse(fake.state.writtenFiles.filter((f) => f.path.endsWith("input.json")).pop()!.content);
      expect(input).toMatchObject({ baseIsDefaultMergeBase: true, parentMerged: true });
      expect(input).not.toHaveProperty("privateBaseTip");
    });
  });

  describe("open the public pull request again (pushed_pr_not_opened)", () => {
    const stuck = () => setState("pushed_pr_not_opened");
    const reopen = (over: Partial<PlanePublishDeps> = {}) => worker(over).openPublicPullRequest({ accountId: A.accountId, workItemId: A.workItemId });

    // D#6 REFUSAL-BUILD-AGAIN-FRESH: the retry acts on the item's newest record, never on an older scope-refused one beside it.
    it("opens the pull request of the newest record when an older, scope-refused one exists beside it", async () => {
      output = () => say({ phase: "pr_failed", head_sha: HEAD, tip_sha: TIP });
      await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      const older = await planeRow();
      expect(older.state).toBe("pushed_pr_not_opened");
      const restore = await withScopeRefusedSchema(admin); // the later schema, applied by hand for this check
      try {
        await admin.query("UPDATE plane_pushes SET state = 'scope_refused' WHERE id = $1", [older.id]);
        const newer = (
          await admin.query<{ id: string; branch: string }>(
            `INSERT INTO plane_pushes (account_id, work_item_id, repo_id, code_repo, pairing_digest, state, head_sha, tip_sha, source_head)
             VALUES ($1, $2, $3, $4, $5, 'pushed_pr_not_opened', $6, $7, $8) RETURNING id, branch`,
            [A.accountId, A.workItemId, older.repo_id, older.code_repo, older.pairing_digest, HEAD, TIP, older.source_head],
          )
        ).rows[0]!;
        expect(await reopen()).toMatchObject({ kind: "opened" });
        expect(gh.opened.map((o) => o.branch)).toEqual([newer.branch]);
        expect((await admin.query("SELECT state FROM plane_pushes WHERE id = $1", [older.id])).rows[0].state).toBe("scope_refused");
      } finally {
        await restore();
      }
    });

    it("a pull request that already exists for the pushed head is adopted, not opened a second time (the refused row GitHub later confirmed had one)", async () => {
      await executorRun("succeeded", "runner");
      await stuck();
      gh.existing = { number: 12, url: "https://github.com/acme/widgets-public/pull/12" };
      gh.pr = { url: "https://github.com/acme/widgets-public/pull/12" };
      expect(await reopen()).toMatchObject({ kind: "opened", prNumber: 12 });
      expect(gh.opened).toEqual([]);
      expect(await planeRow()).toMatchObject({ state: "pr_opened", pr_number: 12, pr_url: "https://github.com/acme/widgets-public/pull/12" });
    });

    it("sandbox-run row: opens the pull request with the fixed text, records pr_opened, and writes a pr_open attempt with no sandbox and no run row", async () => {
      output = () => say({ phase: "pr_failed", head_sha: HEAD, tip_sha: TIP });
      await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      expect((await planeRow()).state).toBe("pushed_pr_not_opened");
      const sandboxes = fake.state.created.length;
      const runs = (await admin.query("SELECT count(*)::int AS n FROM agent_runs WHERE account_id = $1", [A.accountId])).rows[0].n;

      expect(await reopen()).toEqual({ kind: "opened", prNumber: 9, attemptNo: 1 });
      const row = await planeRow();
      expect(row).toMatchObject({ state: "pr_opened", pr_number: 9, pr_url: "https://github.com/acme/widgets-public/pull/9", head_sha: HEAD, tip_sha: TIP, source_head: PRIVATE_HEAD, code: null });
      expect(gh.opened).toEqual([{ accountId: expect.any(String), codeRepo: "acme/widgets-public", branch: row.branch, title: expect.any(String), body: expect.any(String) }]);
      expect(gh.opened[0]!.body).not.toContain("Add a thing");
      const [push, pr] = await attempts();
      expect(push).toMatchObject({ kind: "push", attempt_no: 1 });
      expect(pr).toMatchObject({ kind: "pr_open", runtime: "hosted", run_id: null, attempt_no: 1, outcome: "pr_opened" });
      expect(pr.finished_at).toBeInstanceOf(Date);
      // No git, no sandbox, no run row.
      expect(fake.state.created).toHaveLength(sandboxes);
      expect((await admin.query("SELECT count(*)::int AS n FROM agent_runs WHERE account_id = $1", [A.accountId])).rows[0].n).toBe(runs);
    });

    it("the pairing's footer is appended to the reopened pull request's body; with no issue number it is left off and the run records a notice", async () => {
      await executorRun("succeeded", "runner");
      await stuck();
      await admin.query("UPDATE repo_pairing SET pr_footer = 'Refs D#{issue_number}' WHERE repo_id = $1", [A.repoId]);
      await admin.query("UPDATE work_items SET gh_number = 42 WHERE id = $1", [A.workItemId]);
      expect(await reopen()).toMatchObject({ kind: "opened" });
      expect(gh.opened[0]!.body).toMatch(/\n\nRefs D#42\n$/);

      await stuck();
      gh.opened.length = 0;
      await admin.query("UPDATE work_items SET gh_number = NULL WHERE id = $1", [A.workItemId]);
      expect(await reopen()).toMatchObject({ kind: "opened" });
      expect(gh.opened[0]!.body).not.toContain("Refs D#");
      const notes = (await admin.query("SELECT payload FROM run_events WHERE account_id = $1 AND kind = 'plane.pr_footer_skipped'", [A.accountId])).rows;
      expect(notes).toEqual([{ payload: { reason: "no_issue_number" } }]);
    });

    it("runner-run row: the same, from a row a runner's report left behind (no sandbox attempt exists)", async () => {
      await executorRun("succeeded", "runner");
      await stuck();
      expect(await reopen()).toEqual({ kind: "opened", prNumber: 9, attemptNo: 1 });
      expect(await planeRow()).toMatchObject({ state: "pr_opened", pr_number: 9 });
      expect((await attempts())[0]).toMatchObject({ kind: "pr_open", runtime: "hosted", run_id: null });
      expect(fake.state.created).toEqual([]);
    });

    it("a refusal by GitHub (pr_failed) or GitHub being down leaves the row exactly as it was, ends the attempt with that word, and can be tried again", async () => {
      await stuck();
      for (const [code, n] of [["pr_failed", 1], ["public_unavailable", 2]] as const) {
        gh.openError = code;
        expect(await reopen()).toEqual({ kind: "refused", code, attemptNo: n });
        expect(await planeRow()).toMatchObject({ state: "pushed_pr_not_opened", pr_number: null, head_sha: HEAD });
      }
      gh.openError = undefined;
      expect(await reopen()).toMatchObject({ kind: "opened", attemptNo: 3 });
      expect((await attempts()).map((a) => [a.attempt_no, a.outcome])).toEqual([[1, "pr_failed"], [2, "public_unavailable"], [3, "pr_opened"]]);
    });

    it("PR-open retries never use up push attempts: after several of them a sandbox push still gets all three of its own, and a fourth is refused", async () => {
      output = () => say({ phase: "pr_failed", head_sha: HEAD, tip_sha: TIP });
      await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      gh.openError = "pr_failed";
      for (const n of [1, 2, 3, 4]) expect(await reopen()).toMatchObject({ kind: "refused", attemptNo: n });
      // The item's push is refused later (a new build would do this); its retries are numbered among the pushes alone.
      await setState("refused");
      // A refusal a retry can change (the scan's own are never pushed again).
      await admin.query("UPDATE plane_pushes SET code = 'push_failed' WHERE work_item_id = $1", [A.workItemId]);
      output = () => say({ phase: "refused", code: "push_failed", refusals: [] });
      expect(await worker().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ kind: "refused", attemptNo: 2 });
      expect(await worker().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ kind: "refused", attemptNo: 3 });
      expect(await worker().retryPublish({ accountId: A.accountId, workItemId: A.workItemId })).toMatchObject({ kind: "refused", code: "retry_limit", attemptNo: null });
      const all = await attempts();
      expect(all.filter((a) => a.kind === "push").map((a) => a.attempt_no)).toEqual([1, 2, 3]);
      expect(all.filter((a) => a.kind === "pr_open").map((a) => a.attempt_no)).toEqual([1, 2, 3, 4]);
    });

    it("a branch that is no longer what was pushed is report_mismatch: no pull request is asked for", async () => {
      await stuck();
      gh.pushed = false;
      expect(await reopen()).toEqual({ kind: "refused", code: "report_mismatch", attemptNo: 1 });
      expect(gh.opened).toEqual([]);
      expect((await planeRow()).state).toBe("pushed_pr_not_opened");
    });

    it("a pull request GitHub does not show as ours is report_mismatch and nothing is recorded", async () => {
      await stuck();
      gh.pr = null;
      expect(await reopen()).toMatchObject({ kind: "refused", code: "report_mismatch" });
      expect((await planeRow()).state).toBe("pushed_pr_not_opened");
    });

    it("an address GitHub gives for another pull request or another repository is report_mismatch and nothing is recorded", async () => {
      await stuck();
      for (const url of ["https://github.com/acme/widgets-public/pull/10", "https://github.com/evil/widgets-public/pull/9"]) {
        gh.pr = { url };
        expect(await reopen()).toMatchObject({ kind: "refused", code: "report_mismatch" });
        expect(await planeRow()).toMatchObject({ state: "pushed_pr_not_opened", pr_number: null, pr_url: null });
      }
    });

    // D#6 PUSHED-NOT-OPENED-REFUSAL: the worker re-checks on its own, so a press that got past the table (or a stale page) still opens nothing.
    it("a branch pushed by a run whose scope refusal was recorded is not turned into a pull request: skipped, nothing asked of GitHub", async () => {
      output = () => say({ phase: "pr_failed", head_sha: HEAD, tip_sha: TIP });
      await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      expect((await planeRow()).state).toBe("pushed_pr_not_opened");
      const before = (await attempts()).length;
      await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 9000, 'run.scope_refused', $3::jsonb)", [A.accountId, executorRunId, JSON.stringify({ reason: "scope_violation", prNumber: 5, total: 1, paths: ["a.ts"] })]);
      gh.calls.length = 0;
      expect(await reopen()).toEqual({ kind: "skipped", why: "not_retryable" });
      expect(gh.calls).toEqual([]);
      expect(gh.opened).toEqual([]);
      expect(await attempts()).toHaveLength(before);
      expect(await planeRow()).toMatchObject({ state: "pushed_pr_not_opened", pr_number: null });
    });

    it("a refusal recorded on a run that did not write this branch does not hold it", async () => {
      output = () => say({ phase: "pr_failed", head_sha: HEAD, tip_sha: TIP });
      await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      const other = await executorRun("failed");
      await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'run.scope_refused', $3::jsonb)", [A.accountId, other, JSON.stringify({ reason: "scope_violation", prNumber: 5, total: 1, paths: ["a.ts"] })]);
      expect(await reopen()).toMatchObject({ kind: "opened" });
    });

    // D#6 PUSHED-NOT-OPENED-REFUSAL (fix round 1): a build again re-stamps the same row and keeps its old attempts, so only the newest finished attempt that pushed a head decides.
    describe("on a re-stamped row, the newest pushing attempt decides whether the scope refusal holds the branch", () => {
      const refuse = (runId: string) => admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 9000, 'run.scope_refused', $3::jsonb)", [A.accountId, runId, JSON.stringify({ reason: "scope_violation", prNumber: 5, total: 1, paths: ["a.ts"] })]);
      let n = 0;
      beforeEach(() => { n = 0; });
      const attempt = async (runId: string, o: { outcome: string | null; finished?: boolean; kind?: string }) => {
        n += 1;
        await admin.query(
          `INSERT INTO plane_push_attempts (id, account_id, plane_push_id, run_id, runtime, kind, attempt_no, created_at, finished_at, outcome)
           SELECT $1, $2, p.id, $3, 'sandbox', $4, $5, now() - ($6 || ' minutes')::interval, CASE WHEN $7::boolean THEN now() ELSE NULL END, $8 FROM plane_pushes p WHERE p.work_item_id = $9`,
          [randomUUID(), A.accountId, runId, o.kind ?? "push", n, String(100 - n), o.finished ?? true, o.outcome, A.workItemId],
        );
      };
      const facts = () => withTenant(appPool, A.accountId, (c) => readRetryFacts(c, A.workItemId));

      it("a refused build followed by a clean build that pushed: offered, and the pull request opens", async () => {
        const refusedRun = await executorRun("failed");
        await refuse(refusedRun);
        await attempt(refusedRun, { outcome: "pr_failed" });
        await attempt(await executorRun("succeeded"), { outcome: "pr_failed" });
        await stuck();
        expect(await facts()).toMatchObject({ state: "pushed_pr_not_opened", scopeRefused: false });
        expect(await reopen()).toMatchObject({ kind: "opened" });
      });

      it("a clean push followed by a refused build that pushed: held, and nothing is asked of GitHub", async () => {
        await attempt(await executorRun("succeeded"), { outcome: "pr_failed" });
        const refusedRun = await executorRun("failed");
        await refuse(refusedRun);
        await attempt(refusedRun, { outcome: "pr_failed" });
        await stuck();
        expect(await facts()).toMatchObject({ scopeRefused: true });
        gh.calls.length = 0;
        expect(await reopen()).toEqual({ kind: "skipped", why: "not_retryable" });
        expect(gh.calls).toEqual([]);
      });

      it("a refused build followed by a clean attempt that has not finished: still held", async () => {
        const refusedRun = await executorRun("failed");
        await refuse(refusedRun);
        await attempt(refusedRun, { outcome: "pr_failed" });
        // A runner attempt records `pushed` before it finishes, so an unfinished attempt can carry a pushed-head label.
        await attempt(await executorRun("running"), { outcome: "pushed", finished: false });
        await stuck();
        expect(await facts()).toMatchObject({ scopeRefused: true });
        expect(await reopen()).toEqual({ kind: "skipped", why: "not_retryable" });
      });

      it("a refused build followed by a clean attempt that finished without pushing a head: still held", async () => {
        const refusedRun = await executorRun("failed");
        await refuse(refusedRun);
        await attempt(refusedRun, { outcome: "pr_opened" });
        await attempt(await executorRun("succeeded"), { outcome: "scan_refused" });
        await stuck();
        expect(await facts()).toMatchObject({ scopeRefused: true });
        expect(await reopen()).toEqual({ kind: "skipped", why: "not_retryable" });
      });
    });

    it("the pairing now off: pairing_off, nothing asked of GitHub, nothing recorded (no attempt row, the pushed branch kept)", async () => {
      await stuck();
      await admin.query("DELETE FROM repo_pairing WHERE repo_id = $1", [A.repoId]);
      expect(await reopen()).toEqual({ kind: "refused", code: "pairing_off", attemptNo: null });
      expect(gh.calls).toEqual([]);
      expect(await attempts()).toEqual([]);
      expect(await planeRow()).toMatchObject({ state: "pushed_pr_not_opened", head_sha: HEAD });
    });

    it("the pairing now pointing at another repository: pairing_changed, nothing written", async () => {
      await stuck();
      await admin.query("UPDATE repo_pairing SET code_repo = 'acme/elsewhere' WHERE repo_id = $1", [A.repoId]);
      expect(await reopen()).toEqual({ kind: "refused", code: "pairing_changed", attemptNo: null });
      expect(gh.calls).toEqual([]);
    });

    it.each(["building", "refused", "pr_opened", "no_public_change"])("an item in %s is not retryable: skipped, nothing asked of GitHub", async (state) => {
      await setState(state);
      expect(await reopen()).toEqual({ kind: "skipped", why: "not_retryable" });
      expect(gh.calls).toEqual([]);
      expect(await attempts()).toEqual([]);
    });

    it("an item whose branch a person took over is not touched", async () => {
      await stuck();
      await admin.query("UPDATE plane_pushes SET managed_by_person_at = now() WHERE work_item_id = $1", [A.workItemId]);
      expect(await reopen()).toEqual({ kind: "skipped", why: "not_retryable" });
    });

    it("an unpaired item (no push record) is skipped; a worker without the ports answers not_configured", async () => {
      const other = await seedAccount(admin, randomUUID());
      expect(await worker().openPublicPullRequest({ accountId: other.accountId, workItemId: other.workItemId })).toEqual({ kind: "skipped", why: "not_retryable" });
      expect(await createPlanePublish(null).openPublicPullRequest({ accountId: A.accountId, workItemId: A.workItemId })).toEqual({ kind: "not_configured" });
    });
  });

  describe("a child stacked on a paired sandbox build whose two pull requests are open", () => {
    /** What the real parent looks like after its build: private pull request 7 (opened by the platform, the agent reported no number), public one 9. */
    async function settledParent(): Promise<void> {
      await admin.query(`UPDATE agent_runs SET envelope = '{"verdict":"done","branch":"fx/issue-42","tests":"passed"}'::jsonb WHERE id = $1`, [executorRunId]);
      await worker().settlePairedBuild({ accountId: A.accountId, executorRunId });
      await admin.query("UPDATE work_items SET stage = 'pr_opened' WHERE id = $1", [A.workItemId]);
    }

    async function childOf(parentId: string): Promise<string> {
      const id = randomUUID();
      await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, gh_number) VALUES ($1, $2, $3, 'bug', 'internal', 43)", [id, A.accountId, A.repoId]);
      await admin.query(
        "INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind, frontmatter) VALUES ($1, $2, 1, 'Do the next thing.', encode(sha256(convert_to('Do the next thing.', 'UTF8')), 'hex'), 'system', '{}'::jsonb)",
        [A.accountId, id],
      );
      await admin.query("UPDATE work_items SET stage = 'spec_ready', stack_parent_id = $2 WHERE id = $1", [id, parentId]);
      return id;
    }

    /** The real stack port over the two reads it makes, answering as GitHub does for private pull request 7 and its branch. */
    function github(o: { tip?: string; status?: number } = {}) {
      const paths: string[] = [];
      const repo = { full_name: "acme/widgets", default_branch: "main" };
      const port = createStackBasePort({
        publicPull: async () => ({ state: "open", merged: false, baseRef: "main", defaultBranch: "main" }),
        open: async () => ({
          request: async ({ path }) => {
            paths.push(path);
            if (o.status !== undefined) return { status: o.status, body: {} };
            if (path === "/repos/acme/widgets/pulls/7") return { status: 200, body: { state: "open", merged: false, head: { sha: PRIVATE_HEAD, ref: "fx/issue-42", repo }, base: { ref: "main", repo } } };
            if (path === "/repos/acme/widgets/git/ref/heads/fx/issue-42") return { status: 200, body: { object: { sha: o.tip ?? PRIVATE_HEAD } } };
            return { status: 404, body: {} };
          },
        }),
      });
      return { port, paths };
    }

    async function startChild(childId: string, port: StackBasePort) {
      const requests: AdvanceRunRequest[] = [];
      const ports: AdvanceRunPorts = {
        startRun: async (req) => {
          requests.push(req);
          const id = randomUUID();
          await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, $4, 'production', 'running')", [id, A.accountId, childId, req.role]);
          return { ok: true, runId: id };
        },
        findStep: async () => null,
        outcome: async () => ({ status: "running", done: false, envelope: null }),
        cancel: async () => undefined,
      };
      const result = await startBuildForItem(writerPool, A.accountId, childId, randomUUID(), ports, { stackBase: port });
      return { result, requests };
    }

    it("starts on the parent's private branch at the verified commit, from the rows the publish step really writes", async () => {
      await settledParent();
      const childId = await childOf(A.workItemId);
      const gh = github();
      const { result, requests } = await startChild(childId, gh.port);
      expect(result).toMatchObject({ status: "started" });
      expect(gh.paths).toEqual(["/repos/acme/widgets/pulls/7", "/repos/acme/widgets/git/ref/heads/fx/issue-42"]);
      expect(requests[0]!.headSha).toBe(PRIVATE_HEAD);
      expect(requests[0]!.prompt).toContain(`Its branch is fx/issue-42 and its head must be ${PRIVATE_HEAD}`);
    });

    it("the number the platform recorded wins over one the parent's agent reported", async () => {
      await settledParent();
      await admin.query(`UPDATE agent_runs SET envelope = '{"pr_number":3}'::jsonb WHERE id = $1`, [executorRunId]);
      const childId = await childOf(A.workItemId);
      expect(await withTenant(appPool, A.accountId, (c) => readStackParentPull(c, childId))).toMatchObject({ prNumber: 7 });
    });

    it.each([
      ["the parent's branch moved", { tip: "f".repeat(40) }, "stack_parent_head_moved"],
      ["the parent cannot be read", { status: 502 }, "stack_parent_unreadable"],
    ])("still refused when %s", async (_l, answer, reason) => {
      await settledParent();
      const { result, requests } = await startChild(await childOf(A.workItemId), github(answer).port);
      expect(result).toEqual({ status: "refused", reason });
      expect(requests).toEqual([]);
    });

    it("still refused when the parent's public change was refused", async () => {
      output = () => say({ phase: "refused", code: "scan_refused", refusals: [{ kind: "path", place: "docs/ops/a.md", rule_key: "overlay" }] });
      await settledParent();
      const { result, requests } = await startChild(await childOf(A.workItemId), github().port);
      expect(result).toEqual({ status: "refused", reason: "stack_parent_publish_refused" });
      expect(requests).toEqual([]);
    });

    it("still refused when the parent's private pull request never opened", async () => {
      priv.openError = true;
      await settledParent();
      const gh = github();
      const { result, requests } = await startChild(await childOf(A.workItemId), gh.port);
      expect(result).toEqual({ status: "refused", reason: "stack_parent_no_pull_request" });
      expect(requests).toEqual([]);
      expect(gh.paths).toEqual([]);
    });
  });
});

describe("through the Worker surface [pg] (D#598 P1f-5c)", () => {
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
  const build = () =>
    buildWorker({
      env: { FX_GH_FORWARD_SUFFIX: "fixture.test", FX_GH_FORWARD_HOST: "gh-proxy.fixture.test" },
      vercel: { teamId: "team_1", projectId: "prj_1", getToken: async () => "tok" },
      ports: {
        decryptTenantKey: async () => "k",
        modelConnection: createFakeModelConnectionPort(),
        connectionStatus: { markBroken: async () => {}, markCreditsExhausted: async () => {} },
        hooks: { resume: async () => {} },
        planePublish: {
          hook: () => "x",
          identity: () => ({ name: "B", email: "b@example.com" }),
          privateHead: async () => null,
          privateDefaultHead: async () => null,
          hosted: { verifyPushed: async () => false, verifyPullRequest: async () => null, openPullRequest: async () => Promise.reject(new Error("unused")) },
        },
      },
      sdk: createReaperSdkFake().sdk,
      createPools: async () => ({ runnerPool: writerPool, platformOpsPool: writerPool, receiptPool: writerPool, close: async () => undefined }),
    });

  it("the surface carries settlePairedBuild and openPublicPullRequest: an unpaired item is skipped on both, with no run row", async () => {
    const worker = await build();
    const a = await seedAccount(admin, randomUUID());
    const run = randomUUID();
    await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, dispatch_repo_id) VALUES ($1, $2, $3, 'executor', 'production', 'succeeded', $4)`, [run, a.accountId, a.workItemId, a.repoId]);
    expect(await worker.settlePairedBuild({ accountId: a.accountId, executorRunId: run })).toEqual({ privatePullRequest: "skipped", publish: { kind: "skipped", why: "not_paired" } });
    expect(await worker.openPublicPullRequest({ accountId: a.accountId, workItemId: a.workItemId })).toEqual({ kind: "skipped", why: "not_retryable" });
    expect((await admin.query("SELECT count(*)::int AS n FROM agent_runs WHERE account_id = $1 AND role = 'plane_publish'", [a.accountId])).rows[0].n).toBe(0);
  });

  it("the compute-settle tick lists a dead publish run (its worker died mid-attempt) and settles it by its recorded pp- name: run failed, attempt hook_crashed, the item refused so a retry is offered", async () => {
    const worker = await build();
    const a = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [a.repoId]);
    await admin.query("UPDATE work_items SET gh_number = 42 WHERE id = $1", [a.workItemId]);
    await admin.query(`INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', ARRAY['docs/ops/'])`, [a.repoId, a.accountId]);
    const appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
    try {
      await withTenant(appPool, a.accountId, (c) => stampPlanePush(c, { accountId: a.accountId, workItemId: a.workItemId, repoId: a.repoId }));
    } finally {
      await appPool.end();
    }
    const executor = randomUUID();
    await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, execution_mode, dispatch_repo_id) VALUES ($1, $2, $3, 'executor', 'production', 'succeeded', 'sandbox', $4)`, [executor, a.accountId, a.workItemId, a.repoId]);
    const runId = randomUUID();
    const attemptId = randomUUID();
    await admin.query(
      `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, sandbox_name, dispatch_repo_id, parent_run_id, sandbox_requested_at)
       VALUES ($1, $2, $3, 'plane_publish', 'production', 'running', $4, $5, $6, now() - interval '10 minutes')`,
      [runId, a.accountId, a.workItemId, `pp-${attemptId}`, a.repoId, executor],
    );
    const push = (await admin.query("SELECT id FROM plane_pushes WHERE work_item_id = $1", [a.workItemId])).rows[0].id;
    await admin.query(`INSERT INTO plane_push_attempts (id, account_id, plane_push_id, run_id, runtime, kind, attempt_no) VALUES ($1, $2, $3, $4, 'sandbox', 'push', 1)`, [attemptId, a.accountId, push, runId]);
    await admin.query("UPDATE plane_pushes SET state = 'scanning' WHERE id = $1", [push]);

    const tick = await worker.sweepComputeSettle();
    expect(tick.lost.settled).toBeGreaterThanOrEqual(1);
    expect((await admin.query("SELECT status FROM agent_runs WHERE id = $1", [runId])).rows[0].status).toBe("failed");
    expect((await admin.query("SELECT outcome, finished_at FROM plane_push_attempts WHERE id = $1", [attemptId])).rows[0]).toMatchObject({ outcome: "hook_crashed" });
    expect((await admin.query("SELECT state, code FROM plane_pushes WHERE id = $1", [push])).rows[0]).toEqual({ state: "refused", code: "hook_crashed" });
  });
});
