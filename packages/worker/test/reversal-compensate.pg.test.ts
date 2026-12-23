import { generateKeyPairSync, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { writeReceipt, writeReversalReceipt } from "@fx/db/src/receiptWriter.js";
import { claimCompensation, insertCompensation, COMPENSATION_MAX_ATTEMPTS } from "@fx/db/src/reversalCompensation.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { applyMappedEvent, createInstallationHttp, InstallationTokenCache, type AccessTokenRequester, type InstallationHttp } from "@fx/github";
import type { PullsHttp } from "@fx/receipts";
import { ghError } from "../../github/test/helpers/strictGithub.js";
import { startRevertFake, type RevertFake } from "../../github/test/helpers/revertGithubFake.js";
import { startPullsFake, type PullsFake } from "../../receipts/test/helpers/pullsGithubFake.js";
import { retryReversal } from "@fx/core/src/decisions/reversalRequest.js";
import { compensationSentence, createReversalPlanner } from "@fx/receipts";
import { runAskWindowTick } from "../src/askWindowTick.js";
import { reconcileHolder } from "../src/prSlotReconcile.js";
import { runReversalCompensations, type ReversalCompensateDeps, type ReversalGitOpeners } from "../src/reversalCompensate.js";

/**
 * [pg] D#7 DP7-2d, the worker step on real Postgres: claim, plan from the build state as it is now, the real GitPort over the REAL installation clients
 * and token minter against strict HTTPS fakes of GitHub (real TLS through Node's connection path, a bearer token, a User-Agent), the move to Needs a
 * person and Build again in the person's name, and the finish. The webhook race is run through the real `applyMappedEvent`.
 * What cannot be faked: GitHub's revert-conflict detection (declared by the fake), the delay before GitHub sends the closed delivery, rate limits.
 */
const LOGIN = "fx_reversal_compensate_test";
const SHA = "a".repeat(40);
const LATER = () => new Date(Date.now() + 400 * 86_400_000); // past every receipt's free window

describe("reversal compensation worker step [pg]", { timeout: 120_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let receiptPool: Pool;
  let appPool: Pool;
  let privateKeyPem: string;
  const servers: Array<PullsFake | RevertFake> = [];

  beforeAll(async () => {
    privateKeyPem = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey as unknown as string;
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${LOGIN}') THEN CREATE ROLE ${LOGIN} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; END IF; END $$`);
    await admin.query(`GRANT app_user, receipt_writer_invoker TO ${LOGIN}`);
    const u = new URL(process.env.WORKER_DATABASE_URL_APP_USER!);
    u.username = LOGIN;
    u.password = "";
    receiptPool = createPool(u.toString());
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
  });
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.close()));
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, receiptPool, appPool]) await p.end();
  });

  interface Item extends SeedRefs { itemId: string; branch: string; compensationId: string; name: string }

  /** A runner-built item at `stage` whose run's `done` recorded pull request 7 on `fx/<run>-g1` at SHA, and one pending re-run row for its reversal. */
  async function seed(o: { stage?: string; mode?: string; actor?: "person" | "policy"; repo?: boolean } = {}): Promise<Item> {
    const t = await seedAccount(admin, randomUUID());
    const name = `widgets-${t.repoId.slice(0, 8)}`;
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = $2, execution_mode = $3 WHERE id = $1", [t.repoId, o.repo === false ? null : name, o.mode ?? "runner_verified"]);
    const itemId = randomUUID();
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number) VALUES ($1, $2, $3, 'bug', 'internal', $4, 41)`, [itemId, t.accountId, t.repoId, o.stage ?? "pr_opened"]);
    const discussion = randomUUID();
    await admin.query(`INSERT INTO discussions (id, account_id, number, kind, title, root_work_item_id, provenance, created_by_kind) VALUES ($1, $2, 41, 'bug', 't', $3, 'internal', 'user')`, [discussion, t.accountId, itemId]);
    await admin.query("UPDATE work_items SET discussion_id = $1 WHERE id = $2", [discussion, itemId]);
    await admin.query(`INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, 'spec', encode(sha256(convert_to('spec', 'UTF8')), 'hex'), 'system')`, [t.accountId, itemId]);
    const runId = randomUUID();
    const branch = `fx/${runId}-g1`;
    await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'executor', 'runner', 'succeeded')`, [runId, t.accountId, itemId]);
    await admin.query(`INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'run.status_changed', $3::jsonb)`, [t.accountId, runId, JSON.stringify({ viaRunnerDone: true, to: "succeeded", branch, prNumber: "7", headOid: SHA })]);
    const writer = o.actor === "policy" ? (fn: (c: PoolClient) => Promise<{ id: string; store?: string }>) => withTenant(receiptPool, t.accountId, fn) : (fn: (c: PoolClient) => Promise<{ id: string; store?: string }>) => withTenant(receiptPool, t.accountId, t.userId, fn);
    const orig = await withTenant(receiptPool, t.accountId, t.userId, (c) => writeReceipt(c, { class: "human_over_the_loop", runId, workItemId: itemId, decisionType: "test_strategy_choice", chosen: "unit_tests", rejectedAlternative: "end_to_end_tests", dialVersion: 0, quotedInputs: [] }));
    if (orig.store !== "decision_receipts") throw new Error("expected the durable store");
    const rev = await writer((c) => writeReversalReceipt(c, { reversesReceiptId: orig.id, runId, chosen: "reversed", rejectedAlternative: "reverse_refused", dialVersion: 0 }));
    const { id } = await withTenant(receiptPool, t.accountId, t.userId, (c) => insertCompensation(c, { reversalReceiptId: rev.id, kind: o.stage === "merged" ? "revert_pr" : "rerun", state: "pending" }));
    return { ...t, itemId, branch, compensationId: id, name };
  }

  const requester: AccessTokenRequester = async (p) => ({ token: "ghs_faketoken", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), permissions: { metadata: "read", ...(p.permissions as Record<string, string>) }, ...(p.repositories ? { repositories: p.repositories } : {}) });
  const opener = (fetchImpl: typeof fetch, installed: boolean) =>
    createInstallationHttp({ resolveInstallation: async () => (installed ? { installationId: 9, appKind: "team" } : null), appCredentials: () => ({ appId: "app-1", privateKeyPem, webhookSecret: "unused" }), requester, cache: new InstallationTokenCache(), fetchImpl });

  /** The real clients against the fakes. `onClose` runs after GitHub has closed the pull request and before our step records anything. */
  async function github(i: Item, o: { installed?: boolean; onClose?: () => Promise<void>; merged?: boolean } = {}) {
    const pf = await startPullsFake("acme", i.name, [{ number: 7, ref: i.branch, sha: SHA, state: "open" }]);
    const rf = await startRevertFake("acme", i.name, [{ number: 7, nodeId: "PR_kwDOAAAAAc4AAAAH", merged: o.merged ?? true, headRef: i.branch }]);
    servers.push(pf, rf);
    const pulls = opener(pf.fetchImpl, o.installed ?? true);
    const git: ReversalGitOpeners = {
      async openPulls(target) {
        const http: InstallationHttp = await pulls("runner_pr", target);
        const wrapped: PullsHttp = {
          async request(req) {
            const res = await http.request(req);
            if (req.method === "PATCH" && o.onClose) await o.onClose();
            return res;
          },
        };
        return wrapped;
      },
      openRevert: opener(rf.fetchImpl, o.installed ?? true),
      openCommits: (target) => pulls("read", target),
    };
    return { pf, rf, git };
  }

  const blocks: string[] = [];
  const deps = (git: ReversalGitOpeners): ReversalCompensateDeps => ({ pool: receiptPool, git, warn: () => undefined, now: LATER, refreshBlock: async (x) => void blocks.push(x.workItemId) });
  const rowOf = async (i: Item) => (await admin.query("SELECT state, reason_code, attempts, pr_number, run_action_id FROM reversal_compensations WHERE id = $1", [i.compensationId])).rows[0];
  const stageOf = async (i: Item) => (await admin.query("SELECT stage FROM work_items WHERE id = $1", [i.itemId])).rows[0].stage as string;
  const advances = async (i: Item) => (await admin.query("SELECT requested_by FROM run_action_requests WHERE target_id = $1 AND kind = 'advance_work_item'", [i.itemId])).rows;
  const seen = (f: PullsFake | RevertFake) => f.requests.map((r) => `${r.method} ${r.path}`);
  /** The pull_request.closed delivery for pull request 7, through the real webhook apply on the app role. */
  const webhookClosed = (i: Item) =>
    withTenant(appPool, i.accountId, (c) =>
      applyMappedEvent(c, { accountId: i.accountId, installationId: i.installationId, repoId: i.repoId, repo: { accountId: i.accountId, repoId: i.repoId, ghRepoId: 1, fullName: `acme/${i.name}` }, deliveryId: randomUUID() },
        { kind: "transition_pr", toStage: "closed_unmerged", at: new Date(), prNumber: 7, linkedIssueNumber: null, trust: "trusted", isFork: false, headRef: i.branch, baseIsDefault: true }));

  describe("after the build: close at the recorded head, then Needs a person and Build again in the person's name", () => {
    it("closes once, keeps the branch, files one advance_work_item as the person, finishes done and re-renders the block", async () => {
      const i = await seed();
      const { pf, git } = await github(i);
      blocks.length = 0;
      expect(await runReversalCompensations(deps(git))).toEqual({ done: 1, failed: 0 });
      expect(seen(pf)).toEqual([`GET /repos/acme/${i.name}/pulls`, `GET /repos/acme/${i.name}/pulls/7`, `GET /repos/acme/${i.name}/pulls/7/commits`, `GET /repos/acme/${i.name}/pulls/7`, `PATCH /repos/acme/${i.name}/pulls/7`]);
      expect(pf.requests.some((r) => r.method === "DELETE" || /\/git\/refs|\/branches\//.test(r.path))).toBe(false);
      expect(await stageOf(i)).toBe("needs_human");
      expect(await advances(i)).toEqual([{ requested_by: `session:${i.userId}` }]);
      expect(await rowOf(i)).toMatchObject({ state: "done", reason_code: null, attempts: 1, pr_number: 7 });
      expect((await rowOf(i)).run_action_id).not.toBeNull();
      // Filed by the tick, not pressed: marked, so it ends no later "stop" (migration 1239).
      expect((await admin.query("SELECT 1 FROM audit_log WHERE action = 'run_action.automatic' AND payload ->> 'action_id' = $1", [(await rowOf(i)).run_action_id])).rows).toHaveLength(1);
      expect(blocks).toEqual([i.itemId]);
    });

    it("webhook FIRST: the closed delivery lands after GitHub closed it and before our move; it is held back and the item still ends at Needs a person", async () => {
      const i = await seed();
      const results: unknown[] = [];
      const { git } = await github(i, { onClose: async () => void results.push(await webhookClosed(i)) });
      expect(await runReversalCompensations(deps(git))).toEqual({ done: 1, failed: 0 });
      expect(results).toEqual([{ applied: "skipped", reason: "pull_request.closed: closed by a reversal, which records the move itself" }]);
      expect(await stageOf(i)).toBe("needs_human");
      expect(await advances(i)).toHaveLength(1);
    });

    it("the stale pull-request sweep reading the close before our move is held back the same way", async () => {
      const i = await seed();
      await admin.query("INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'in_progress', 'pr_opened', now() - interval '1 hour', 'control_plane', 'seed-entry')", [i.accountId, i.itemId]);
      const closedPr = { number: 7, state: "closed", merged_at: null, closed_at: new Date().toISOString(), head: { ref: i.branch, sha: SHA, repo: { full_name: `acme/${i.name}` } } };
      const outcomes: string[] = [];
      const runnerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
      try {
        const { git } = await github(i, { onClose: async () => void outcomes.push(await reconcileHolder(runnerPool, async () => ({ request: async () => ({ status: 200, body: [closedPr] }) }), i.accountId, i.itemId)) });
        await runReversalCompensations(deps(git));
      } finally {
        await runnerPool.end();
      }
      expect(outcomes).toEqual(["not_held"]);
      expect(await stageOf(i)).toBe("needs_human");
      expect(await advances(i)).toHaveLength(1);
    });

    it("webhook AFTER: the closed delivery lands once the row is done; it is held back and the item stays at Needs a person", async () => {
      const i = await seed();
      const { git } = await github(i);
      await runReversalCompensations(deps(git));
      expect(await webhookClosed(i)).toEqual({ applied: "skipped", reason: "pull_request.closed: closed by a reversal, which records the move itself" });
      expect(await stageOf(i)).toBe("needs_human");
      expect(await advances(i)).toHaveLength(1);
      // A close of some other pull request of the item is not held.
      const other = await withTenant(appPool, i.accountId, (c) => applyMappedEvent(c, { accountId: i.accountId, installationId: i.installationId, repoId: i.repoId, repo: { accountId: i.accountId, repoId: i.repoId, ghRepoId: 1, fullName: `acme/${i.name}` }, deliveryId: randomUUID() },
        { kind: "transition_pr", toStage: "closed_unmerged", at: new Date(), prNumber: 8, linkedIssueNumber: 41, trust: "trusted", isFork: false, headRef: "fx/issue-41", baseIsDefault: true }));
      expect(other).toMatchObject({ applied: "transitioned" });
    });

    it("a person who may not build (a member now) is refused before anything is closed: failed rerun_refused, GitHub untouched", async () => {
      const i = await seed();
      await admin.query("UPDATE account_members SET role = 'member' WHERE account_id = $1 AND user_id = $2", [i.accountId, i.userId]);
      const { pf, git } = await github(i);
      expect(await runReversalCompensations(deps(git))).toEqual({ done: 0, failed: 1 });
      expect(pf.requests).toEqual([]);
      expect(await stageOf(i)).toBe("pr_opened");
      expect(await rowOf(i)).toMatchObject({ state: "failed", reason_code: "rerun_refused" });
    });

    it("a policy actor ends with no_person_actor and calls nothing (a sandbox item is re-run on a branch of its own: sandboxRerunReversal.pg.test.ts)", async () => {
      const policy = await seed({ actor: "policy" });
      const { pf, git } = await github(policy);
      await runReversalCompensations(deps(git));
      expect(pf.requests).toEqual([]);
      expect(await rowOf(policy)).toMatchObject({ state: "failed", reason_code: "no_person_actor" });
    });
  });

  it("inside the free window nothing is looked up: an item whose pull request has no recorded head is redone, with no GitHub call", async () => {
    const i = await seed();
    await admin.query("UPDATE run_events SET payload = payload - 'headOid' WHERE account_id = $1", [i.accountId]);
    const { pf, git } = await github(i);
    expect(await runReversalCompensations({ ...deps(git), now: () => new Date() })).toEqual({ done: 1, failed: 0 });
    expect(await rowOf(i)).toMatchObject({ state: "done", reason_code: null, pr_number: null });
    expect(pf.requests).toEqual([]);
    expect(await advances(i)).toEqual([]);
  });

  it("a later build on a new branch with no pull request: nothing on GitHub is touched, and the row says why", async () => {
    const i = await seed({ stage: "merged" });
    const next = randomUUID();
    await admin.query(`INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'executor', 'runner', 'succeeded')`, [next, i.accountId, i.itemId]);
    await admin.query(`INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'build.branch', $3::jsonb)`, [i.accountId, next, JSON.stringify({ branch: "fx/second" })]);
    const { rf, pf, git } = await github(i);
    expect(await runReversalCompensations(deps(git))).toEqual({ done: 0, failed: 1 });
    expect(await rowOf(i)).toMatchObject({ state: "failed", reason_code: "state_changed", pr_number: null });
    expect([...pf.requests, ...rf.requests]).toEqual([]);
  });

  it("after merge: one draft revert, done with the revert's number", async () => {
    const i = await seed({ stage: "merged" });
    const { rf, pf, git } = await github(i);
    expect(await runReversalCompensations(deps(git))).toEqual({ done: 1, failed: 0 });
    expect(rf.mutations).toHaveLength(1);
    expect(pf.requests).toEqual([]);
    const done = await rowOf(i);
    expect(done).toMatchObject({ state: "done", reason_code: null });
    // The revert's own number (the fake numbers new pull requests from 900), never the original's.
    expect(done.pr_number).toBeGreaterThanOrEqual(900);
  });

  it("criterion 6: the App uninstalled ends failed no_installation, the receipt block is not written, and the row is not retried by itself", async () => {
    const i = await seed();
    const { pf, git } = await github(i, { installed: false });
    blocks.length = 0;
    expect(await runReversalCompensations(deps(git))).toEqual({ done: 0, failed: 1 });
    expect(await rowOf(i)).toMatchObject({ state: "failed", reason_code: "no_installation", attempts: 1 });
    expect(blocks).toEqual([]);
    expect(pf.requests).toEqual([]);
    await runReversalCompensations(deps(git));
    expect(await rowOf(i)).toMatchObject({ attempts: 1 });
    expect(await stageOf(i)).toBe("pr_opened");
  });

  it("a repository row that can no longer be addressed ends failed repo_gone", async () => {
    const i = await seed({ repo: false });
    const { pf, git } = await github(i);
    await runReversalCompensations(deps(git));
    expect(await rowOf(i)).toMatchObject({ state: "failed", reason_code: "repo_gone", attempts: 1 });
    expect(pf.requests).toEqual([]);
  });

  it("criterion 2: a GitHub failure is failed tooling_error, the receipt keeps its row, and the next ticks retry until the cap, then stop", async () => {
    const i = await seed();
    const { pf, git } = await github(i);
    for (let n = 1; n <= COMPENSATION_MAX_ATTEMPTS; n += 1) {
      pf.override.reply = ghError(502, "Bad Gateway");
      // Through the tick itself, so the call in runAskWindowTick is what retries.
      await runAskWindowTick({ pool: receiptPool, warn: () => undefined, reversals: { git, now: LATER } });
      expect(await rowOf(i)).toMatchObject({ state: "failed", reason_code: "tooling_error", attempts: n });
    }
    const before = pf.requests.length;
    await runAskWindowTick({ pool: receiptPool, warn: () => undefined, reversals: { git, now: LATER } });
    expect(pf.requests.length).toBe(before);
    expect((await admin.query("SELECT count(*)::int AS n FROM reversal_compensations c JOIN decision_receipts r ON r.id = c.reversal_receipt_id WHERE c.id = $1", [i.compensationId])).rows[0].n).toBe(1);
    expect(await stageOf(i)).toBe("pr_opened");
  });

  describe("DP7-2g: a person's retry reuses the failed row and the next tick carries it out", () => {
    const retry = (i: Item) => retryReversal({ pool: receiptPool, planner: createReversalPlanner(receiptPool) }, { accountId: i.accountId, userId: i.userId }, { reversalId: i.compensationId });

    it("the App uninstalled: failed no_installation, not taken by the tick, reconnect, retry, then done: one row, one reversal receipt", async () => {
      const i = await seed({ stage: "merged" });
      const off = await github(i, { installed: false });
      expect(await runReversalCompensations(deps(off.git))).toEqual({ done: 0, failed: 1 });
      expect(await rowOf(i)).toMatchObject({ state: "failed", reason_code: "no_installation", attempts: 1 });
      // Reconnected, but nothing happens by itself: the tick does not list this row.
      const on = await github(i);
      expect(await runReversalCompensations(deps(on.git))).toEqual({ done: 0, failed: 0 });
      expect(on.rf.mutations).toHaveLength(0);
      expect(await retry(i)).toMatchObject({ status: "started", reversalId: i.compensationId });
      expect(await rowOf(i)).toMatchObject({ state: "pending", reason_code: null, attempts: 0 });
      expect(await runReversalCompensations(deps(on.git))).toEqual({ done: 1, failed: 0 });
      const done = await rowOf(i);
      expect(done).toMatchObject({ state: "done", reason_code: null, attempts: 1 });
      expect(done.pr_number).toBeGreaterThanOrEqual(900);
      expect(on.rf.mutations).toHaveLength(1);
      expect((await admin.query("SELECT count(*)::int AS n FROM reversal_compensations WHERE account_id = $1", [i.accountId])).rows[0].n).toBe(1);
      expect((await admin.query("SELECT count(*)::int AS n FROM decision_receipts WHERE account_id = $1 AND reverses_receipt_id IS NOT NULL", [i.accountId])).rows[0].n).toBe(1);
    });

    it("the repository gone: failed repo_gone, the repository connected again, retry fails again with its new reason, a second retry succeeds, all on one row id", async () => {
      const i = await seed({ stage: "merged", repo: false });
      const g = await github(i);
      expect(await runReversalCompensations(deps(g.git))).toEqual({ done: 0, failed: 1 });
      expect(await rowOf(i)).toMatchObject({ state: "failed", reason_code: "repo_gone" });
      expect(await retry(i)).toMatchObject({ status: "started" });
      // Still gone: the same failure comes back, and the person may press again.
      expect(await runReversalCompensations(deps(g.git))).toEqual({ done: 0, failed: 1 });
      expect(await rowOf(i)).toMatchObject({ state: "failed", reason_code: "repo_gone", attempts: 1 });
      await admin.query("UPDATE repos SET gh_name = $2 WHERE id = $1", [i.repoId, i.name]);
      expect(await retry(i)).toMatchObject({ status: "started" });
      expect(await runReversalCompensations(deps(g.git))).toEqual({ done: 1, failed: 0 });
      expect(await rowOf(i)).toMatchObject({ state: "done", reason_code: null });
      expect(g.rf.mutations).toHaveLength(1);
      expect((await admin.query("SELECT count(*)::int AS n FROM reversal_compensations WHERE account_id = $1", [i.accountId])).rows[0].n).toBe(1);
    });

    it("a failed re-run is retried the same way: the original is closed once and Build again is filed in the person's name", async () => {
      const i = await seed({ mode: "runner_verified" });
      const off = await github(i, { installed: false });
      expect(await runReversalCompensations(deps(off.git))).toEqual({ done: 0, failed: 1 });
      expect(await advances(i)).toHaveLength(0);
      const on = await github(i);
      await retry(i);
      expect(await runReversalCompensations(deps(on.git))).toEqual({ done: 1, failed: 0 });
      expect(await rowOf(i)).toMatchObject({ state: "done" });
      expect(on.pf.requests.filter((r) => r.method === "PATCH")).toHaveLength(1);
      expect(await advances(i)).toHaveLength(1);
    });

    it.each([false, true])("the close went through and filing did not (closed delivery then recorded: %s): the row says so and keeps the number; the retry closes nothing again, and files the build when it still can", async (delivered) => {
      const i = await seed();
      const role = (r: string) => admin.query("UPDATE account_members SET role = $3 WHERE account_id = $1 AND user_id = $2", [i.accountId, i.userId, r]);
      const { pf, git } = await github(i, { onClose: async () => void (await role("member")) });
      expect(await runReversalCompensations(deps(git))).toEqual({ done: 0, failed: 1 });
      const row = await rowOf(i);
      expect(row).toMatchObject({ state: "failed", reason_code: "rerun_refused", pr_number: 7 });
      expect(compensationSentence({ kind: "rerun", state: "failed", reasonCode: row.reason_code, prNumber: row.pr_number })).toBe(
        "No fresh build was started, and this reversal may have closed the pull request. An owner or admin can use Try again on this reversal once nothing else is running.",
      );
      if (delivered) await webhookClosed(i);
      await role("owner");
      await retry(i);
      expect(await stageOf(i)).toBe(delivered ? "closed_unmerged" : "needs_human");
      // The webhook's `closed_unmerged` is our own close's: the retry of this reversal files the build from there too.
      expect(await runReversalCompensations(deps(git))).toEqual({ done: 1, failed: 0 });
      expect(await rowOf(i)).toMatchObject({ state: "done", reason_code: null, pr_number: 7 });
      expect(pf.requests.filter((r) => r.method === "PATCH")).toHaveLength(1);
      expect(await advances(i)).toHaveLength(1);
      expect(await stageOf(i)).toBe("needs_human");
    });

    it("the intent is on record before the close is sent: the row's id, the number and the head", async () => {
      const i = await seed();
      const found: unknown[] = [];
      const { git } = await github(i, { onClose: async () => void found.push(...(await admin.query("SELECT payload, runner_seq FROM run_events WHERE account_id = $1 AND kind = 'reversal.close_sent'", [i.accountId])).rows) });
      await runReversalCompensations(deps(git));
      expect(found).toEqual([{ payload: { reversal_id: i.compensationId, pr_number: 7, head_sha: SHA }, runner_seq: null }]);
    });

    it.each(["before any attempt", "after a close GitHub refused", "on an older row that names a number but never sent a close", "with a runner event that claims the close"])("a pull request a person closed %s is never built from: nothing is filed", async (when) => {
      const i = await seed();
      const { pf, git } = await github(i);
      if (when === "after a close GitHub refused") {
        pf.override.patch = ghError(422, "Validation Failed");
        expect(await runReversalCompensations(deps(git))).toEqual({ done: 0, failed: 1 });
      }
      if (when.startsWith("with a runner event")) {
        await admin.query("UPDATE reversal_compensations SET state = 'failed', reason_code = 'tooling_error', attempts = 1, pr_number = 7 WHERE id = $1", [i.compensationId]);
        await admin.query("INSERT INTO run_events (account_id, run_id, seq, runner_seq, runner_body_sha256, kind, payload) SELECT account_id, id, 50, 1, repeat('a', 64), 'reversal.close_sent', $2::jsonb FROM agent_runs WHERE work_item_id = $1", [i.itemId, JSON.stringify({ reversal_id: i.compensationId, pr_number: 7, head_sha: SHA })]);
      }
      if (when.startsWith("on an older row")) await admin.query("UPDATE reversal_compensations SET state = 'failed', reason_code = 'tooling_error', attempts = 1, pr_number = 7 WHERE id = $1", [i.compensationId]);
      pf.pulls[0]!.state = "closed";
      await webhookClosed(i);
      expect(await runReversalCompensations(deps(git))).toEqual({ done: 0, failed: 1 });
      expect(await rowOf(i)).toMatchObject({ state: "failed", reason_code: "state_changed" });
      expect(await advances(i)).toEqual([]);
      expect(await stageOf(i)).toBe("closed_unmerged");
    });
  });

  // A close an earlier attempt sent counts only for the very pull request on record now. Otherwise a person's close of that one would pass for ours.
  it.each([["the same head under another number", 6, SHA], ["the same number at another head", 7, "d".repeat(40)]] as const)("an earlier close of %s is not this pull request's: a person's close of it is not built from, and the row keeps the earlier number", async (_label, number, head) => {
    const i = await seed();
    const { pf, git } = await github(i);
    await admin.query("UPDATE reversal_compensations SET state = 'failed', reason_code = 'tooling_error', attempts = 1, pr_number = $2 WHERE id = $1", [i.compensationId, number]);
    await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) SELECT account_id, id, 50, 'reversal.close_sent', $2::jsonb FROM agent_runs WHERE work_item_id = $1", [i.itemId, JSON.stringify({ reversal_id: i.compensationId, pr_number: number, head_sha: head })]);
    pf.pulls[0]!.state = "closed";
    await webhookClosed(i);
    expect(await runReversalCompensations(deps(git))).toEqual({ done: 0, failed: 1 });
    expect(await rowOf(i)).toMatchObject({ state: "failed", reason_code: "state_changed", pr_number: number });
    expect(await advances(i)).toEqual([]);
  });

  describe("a pull request a person opened again after this reversal closed it", () => {
    const patches = (pf: PullsFake) => pf.requests.filter((r) => r.method === "PATCH").length;
    const filing = (on: boolean) => admin.query(on ? "ALTER TABLE run_action_requests DROP CONSTRAINT IF EXISTS fx_no_filing" : "ALTER TABLE run_action_requests ADD CONSTRAINT fx_no_filing CHECK (false) NOT VALID");
    afterEach(async () => void (await filing(true)));

    /** The close goes through and filing fails with tooling_error, which the tick retries by itself. Then a person opens the pull request again. */
    async function closedThenReopened(answerLost = false) {
      const i = await seed();
      const gh = await github(i);
      await filing(false);
      if (answerLost) gh.pf.override.patchApplied = true;
      expect(await runReversalCompensations(deps(gh.git))).toEqual({ done: 0, failed: 1 });
      expect(await rowOf(i)).toMatchObject({ state: "failed", reason_code: "tooling_error", pr_number: 7 });
      await filing(true);
      return { i, ...gh };
    }

    it.each(["answered", "found closed by the retry that followed a lost answer"])("the tick leaves it open and files nothing (the close %s), and does not come back to it", async (how) => {
      const lost = how !== "answered";
      const { i, pf, git } = await closedThenReopened(lost);
      if (lost) {
        await filing(false);
        expect(await runReversalCompensations(deps(git))).toEqual({ done: 0, failed: 1 });
        await filing(true);
      }
      pf.pulls[0]!.state = "open";
      expect(await runReversalCompensations(deps(git))).toEqual({ done: 0, failed: 1 });
      expect(await rowOf(i)).toMatchObject({ state: "failed", reason_code: "pr_reopened", pr_number: 7 });
      expect(pf.pulls[0]!.state).toBe("open");
      expect(patches(pf)).toBe(1);
      expect(await advances(i)).toEqual([]);
      expect(await runReversalCompensations(deps(git))).toEqual({ done: 0, failed: 0 });
    });

    it("a person's Try again closes it and builds", async () => {
      const { i, pf, git } = await closedThenReopened();
      pf.pulls[0]!.state = "open";
      await runReversalCompensations(deps(git));
      await retryReversal({ pool: receiptPool, planner: createReversalPlanner(receiptPool) }, { accountId: i.accountId, userId: i.userId }, { reversalId: i.compensationId });
      expect(await runReversalCompensations(deps(git))).toEqual({ done: 1, failed: 0 });
      expect(pf.pulls[0]!.state).toBe("closed");
      expect(patches(pf)).toBe(2);
      expect(await advances(i)).toHaveLength(1);
    });

    // Whether the close went through cannot be told from an open pull request, so the tick does not send a second one.
    it.each(["went through, its answer lost, and a person opened it again", "was never carried out"])("a close that was asked for and %s: the tick leaves it open, and Try again closes it", async (how) => {
      const i = await seed();
      const { pf, git } = await github(i);
      if (how.startsWith("went through")) pf.override.patchApplied = true;
      else pf.override.patch = ghError(502, "Server Error");
      expect(await runReversalCompensations(deps(git))).toEqual({ done: 0, failed: 1 });
      expect(await rowOf(i)).toMatchObject({ reason_code: "tooling_error", pr_number: 7 });
      pf.pulls[0]!.state = "open";
      expect(await runReversalCompensations(deps(git))).toEqual({ done: 0, failed: 1 });
      expect(await rowOf(i)).toMatchObject({ reason_code: "pr_reopened", pr_number: 7 });
      expect(patches(pf)).toBe(1);
      expect(pf.pulls[0]!.state).toBe("open");
      await retryReversal({ pool: receiptPool, planner: createReversalPlanner(receiptPool) }, { accountId: i.accountId, userId: i.userId }, { reversalId: i.compensationId });
      expect(await runReversalCompensations(deps(git))).toEqual({ done: 1, failed: 0 });
      expect(pf.pulls[0]!.state).toBe("closed");
      expect(await advances(i)).toHaveLength(1);
    });

    it("a failure before any close was asked for is still retried by the tick", async () => {
      const i = await seed();
      const { pf, git } = await github(i);
      pf.override.reply = ghError(502, "Server Error");
      expect(await runReversalCompensations(deps(git))).toEqual({ done: 0, failed: 1 });
      expect(await rowOf(i)).toMatchObject({ reason_code: "tooling_error", pr_number: null });
      expect(await runReversalCompensations(deps(git))).toEqual({ done: 1, failed: 0 });
      expect(pf.pulls[0]!.state).toBe("closed");
    });
  });

  describe("an attempt that was cut off (its row left running) is carried out again", () => {
    /** Claims as a tick would, sends the close on record as that attempt would have, and then stops: no finish. */
    async function cutOff(i: Item, events: ("sent" | "refused")[] = ["sent"]) {
      await claimCompensation(receiptPool, i.compensationId);
      for (const [n, e] of events.entries()) {
        await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) SELECT account_id, id, $3, $4, $2::jsonb FROM agent_runs WHERE work_item_id = $1", [i.itemId, JSON.stringify({ reversal_id: i.compensationId, pr_number: 7, head_sha: SHA }), 50 + n, `reversal.close_${e}`]);
      }
      await admin.query("UPDATE reversal_compensations SET updated_at = clock_timestamp() - interval '601 seconds' WHERE id = $1", [i.compensationId]);
    }

    it("before any close was asked for: the next tick sends it and builds", async () => {
      const i = await seed();
      const { pf, git } = await github(i);
      await cutOff(i, []);
      expect(await runReversalCompensations(deps(git))).toEqual({ done: 1, failed: 0 });
      expect(pf.pulls[0]!.state).toBe("closed");
      expect(await advances(i)).toHaveLength(1);
    });

    it("a close was asked for and the pull request is open: the tick cannot tell a lost call from a reopening, so it leaves it open", async () => {
      const i = await seed();
      const { pf, git } = await github(i);
      await cutOff(i);
      expect(await runReversalCompensations(deps(git))).toEqual({ done: 0, failed: 1 });
      expect(await rowOf(i)).toMatchObject({ state: "failed", reason_code: "pr_reopened", pr_number: 7 });
      expect(pf.pulls[0]!.state).toBe("open");
      expect(await advances(i)).toEqual([]);
    });

    it("this reversal's build is already asked for: the row is finished with it, and nothing is read from GitHub or touched", async () => {
      const i = await seed();
      await runReversalCompensations(deps((await github(i)).git));
      const filed = (await rowOf(i)).run_action_id;
      // The process stopped after filing and before ending the row.
      await admin.query("UPDATE reversal_compensations SET state = 'running', run_action_id = NULL, updated_at = clock_timestamp() - interval '601 seconds' WHERE id = $1", [i.compensationId]);
      const { pf, git } = await github(i);
      expect(await runReversalCompensations(deps(git))).toEqual({ done: 1, failed: 0 });
      expect(await rowOf(i)).toMatchObject({ state: "done", reason_code: null, pr_number: 7, run_action_id: filed });
      expect(pf.requests).toEqual([]);
      expect(await advances(i)).toHaveLength(1);
    });

    it("the ask, then a new build starts, then the retry: nothing is closed or filed, and the row tells the person", async () => {
      const i = await seed();
      const { pf, git } = await github(i);
      await cutOff(i, []);
      await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'executor', 'runner', 'running')", [randomUUID(), i.accountId, i.itemId]);
      expect(await runReversalCompensations(deps(git))).toEqual({ done: 0, failed: 1 });
      const row = await rowOf(i);
      expect(row).toMatchObject({ state: "failed", reason_code: "built_since" });
      expect(pf.requests).toEqual([]);
      expect(await advances(i)).toEqual([]);
      expect(compensationSentence({ kind: "rerun", state: "failed", reasonCode: row.reason_code, prNumber: row.pr_number })).toBe(
        "A build of this item started after this reversal was asked for, so we closed nothing and built nothing. If you still want to reverse it, an owner or admin can use Try again on this reversal, which closes the current pull request and builds again.",
      );
    });

    it("after the close went out, the delivery already received: the close is this reversal's own, though the row never got the number", async () => {
      const i = await seed();
      const { pf, git } = await github(i);
      await cutOff(i);
      pf.pulls[0]!.state = "closed";
      await admin.query("UPDATE work_items SET stage = 'closed_unmerged' WHERE id = $1", [i.itemId]);
      expect(await runReversalCompensations(deps(git))).toEqual({ done: 1, failed: 0 });
      expect(await rowOf(i)).toMatchObject({ state: "done", pr_number: 7 });
    });

    it("after a close GitHub refused: a person's close is still not ours", async () => {
      const i = await seed();
      const { pf, git } = await github(i);
      await cutOff(i, ["sent", "refused"]);
      pf.pulls[0]!.state = "closed";
      await webhookClosed(i);
      expect(await runReversalCompensations(deps(git))).toEqual({ done: 0, failed: 1 });
      expect(await rowOf(i)).toMatchObject({ reason_code: "state_changed" });
      expect(await advances(i)).toEqual([]);
    });

    it("an attempt that finds its row claimed again sends nothing, files nothing and ends nothing", async () => {
      const i = await seed();
      const { pf, git } = await github(i);
      const lost: ReversalGitOpeners = { ...git, openPulls: async (t) => {
        await admin.query("UPDATE reversal_compensations SET attempts = attempts + 1 WHERE id = $1", [i.compensationId]);
        return git.openPulls(t);
      } };
      expect(await runReversalCompensations(deps(lost))).toEqual({ done: 0, failed: 0 });
      expect(pf.requests.filter((r) => r.method === "PATCH")).toEqual([]);
      expect(await advances(i)).toEqual([]);
      expect(await rowOf(i)).toMatchObject({ state: "running" });
    });
  });

  describe("an old row walks around nothing: what changed since it was asked for stops it, with nothing closed or opened", () => {
    const refused = async (i: Item, gh: Awaited<ReturnType<typeof github>>, reason = "state_changed") => {
      expect(await runReversalCompensations(deps(gh.git))).toEqual({ done: 0, failed: 1 });
      expect(await rowOf(i)).toMatchObject({ state: "failed", reason_code: reason, pr_number: null });
      expect([...gh.pf.requests, ...gh.rf.requests]).toEqual([]);
      expect(await advances(i)).toEqual([]);
    };

    it.each([
      ["another reversal of the item was carried out, its build not started yet", async (i: Item) => {
        const runId = (await admin.query<{ id: string }>("SELECT id FROM agent_runs WHERE work_item_id = $1 LIMIT 1", [i.itemId])).rows[0]!.id;
        const orig = await withTenant(receiptPool, i.accountId, i.userId, (c) => writeReceipt(c, { class: "human_over_the_loop", runId, workItemId: i.itemId, decisionType: "test_strategy_choice", chosen: "end_to_end_tests", rejectedAlternative: "unit_tests", dialVersion: 0, quotedInputs: [] }));
        if (orig.store !== "decision_receipts") throw new Error("expected the durable store");
        const rev = await withTenant(receiptPool, i.accountId, i.userId, (c) => writeReversalReceipt(c, { reversesReceiptId: orig.id, runId, chosen: "reversed", rejectedAlternative: "reverse_refused", dialVersion: 0 }));
        const { id } = await withTenant(receiptPool, i.accountId, i.userId, (c) => insertCompensation(c, { reversalReceiptId: rev.id, kind: "rerun", state: "pending" }));
        await admin.query("UPDATE reversal_compensations SET state = 'done', updated_at = clock_timestamp() WHERE id = $1", [id]);
      }],
      ["a person stopped the item", (i: Item) => admin.query("UPDATE work_items SET halted_at = now(), halt_action_id = gen_random_uuid() WHERE id = $1", [i.itemId])],
      ["the item was merged", (i: Item) => admin.query("UPDATE work_items SET stage = 'merged' WHERE id = $1", [i.itemId])],
      ["the item was closed", (i: Item) => admin.query("UPDATE work_items SET stage = 'closed' WHERE id = $1", [i.itemId])],
      ["the item went back to before its build", (i: Item) => admin.query("UPDATE work_items SET stage = 'triaged' WHERE id = $1", [i.itemId])],
    ] as const)("%s", async (_label, change) => {
      const i = await seed();
      const gh = await github(i);
      await change(i);
      await refused(i, gh);
    });

    it("a revert asked for by a person who is no longer an owner or admin opens nothing", async () => {
      const i = await seed({ stage: "merged" });
      await admin.query("UPDATE account_members SET role = 'member' WHERE account_id = $1 AND user_id = $2", [i.accountId, i.userId]);
      await refused(i, await github(i));
    });
  });

  describe("code that stays local: the pull request cannot be checked, so it is never closed", () => {
    it("a merged item of a local-only repository still gets its revert pull request, and nothing is closed", async () => {
      const i = await seed({ stage: "merged", mode: "runner_local" });
      const { pf, rf, git } = await github(i);
      expect(await runReversalCompensations(deps(git))).toEqual({ done: 1, failed: 0 });
      expect(await rowOf(i)).toMatchObject({ state: "done", reason_code: null });
      expect((await rowOf(i)).pr_number).toBeGreaterThan(0);
      expect(rf.mutations).toHaveLength(1);
      expect(pf.requests.filter((r) => r.method === "PATCH")).toEqual([]);
      expect(pf.pulls[0]!.state).toBe("open");
      expect(await advances(i)).toEqual([]);
    });

    it("a repository that is local-only from the start: the commits are not read and nothing is closed", async () => {
      const i = await seed({ mode: "runner_local" });
      const { pf, git } = await github(i);
      expect(await runReversalCompensations(deps(git))).toEqual({ done: 0, failed: 1 });
      expect(await rowOf(i)).toMatchObject({ state: "failed", reason_code: "local_only" });
      expect(pf.requests).toEqual([]);
      expect(pf.pulls[0]!.state).toBe("open");
      expect(await advances(i)).toEqual([]);
    });

    it.each([
      ["the repository became local-only after the reversal was asked for", (i: Item) => admin.query("UPDATE repos SET execution_mode = 'runner_local' WHERE id = $1", [i.repoId])],
      ["the item was placed on the local runner of a repository that is not verified", async (i: Item) => {
        await admin.query("UPDATE repos SET execution_mode = 'sandbox' WHERE id = $1", [i.repoId]);
        await admin.query("UPDATE work_items SET placement = 'runner' WHERE id = $1", [i.itemId]);
      }],
    ] as const)("%s", async (_label, change) => {
      const i = await seed();
      const { pf, git } = await github(i);
      await change(i);
      expect(await runReversalCompensations(deps(git))).toEqual({ done: 0, failed: 1 });
      const row = await rowOf(i);
      expect(row).toMatchObject({ state: "failed", reason_code: "local_only", pr_number: null });
      expect(pf.requests).toEqual([]);
      expect(await advances(i)).toEqual([]);
      expect(compensationSentence({ kind: "rerun", state: "failed", reasonCode: row.reason_code, prNumber: null })).toContain("we cannot check on the code host whether its pull request may be closed");
    });
  });

  it("criterion 4: two workers ticking at once perform one compensation", async () => {
    const i = await seed();
    const { pf, git } = await github(i);
    const [a, b] = await Promise.all([runReversalCompensations(deps(git)), runReversalCompensations(deps(git))]);
    expect(a.done + b.done).toBe(1);
    expect(pf.requests.filter((r) => r.method === "PATCH")).toHaveLength(1);
    expect(await advances(i)).toHaveLength(1);
  });
});
