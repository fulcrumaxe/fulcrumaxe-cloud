import { loadPlanData } from "@fx/plan-data";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PLANE_PUSH_PAIRING_PATH, PLANE_PUSH_REPORT_PATH, PLANE_PUSH_TOKEN_PATH, PlanePushPairingReply, PlanePushTokenReply, STOP_REASONS, StopReply, sha256Text, signJob, type Job } from "@fulcrumaxe/runner-protocol";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { insertRunner } from "@fx/db/test/helpers/runnerFixtures.js";
import { mayOpenPublicPullRequest, stampPlanePush } from "@fx/core/src/repos/planePushRecord.js";
import { raiseBranchPushedByPerson } from "@fx/core/src/setup-requests/branchPushed.js";
import { keepBranch, replaceBranch } from "@fx/core/src/setup-requests/branchPushedAnswer.js";
import { statusSentence } from "@fx/core/src/setup-requests/copy.js";
import { listSetupRequests } from "@fx/core/src/setup-requests/store.js";
import { getWorkItemActivity } from "@fx/core/src/work-items/activity.js";
import { PUBLIC_CHANGE_REFUSAL_REASON } from "@fx/core/src/repos/publicChangeCopy.js";
import { republishFailedSentence, FIX_ROUND_STOP_SENTENCE, REPUBLISH_BRANCH_MOVED_SENTENCE, REPUBLISH_FAILED_SENTENCE, REPUBLISH_NO_CHANGE_SENTENCE, REPUBLISH_REPLACE_NO_CHANGE_SENTENCE, REPUBLISH_REPLACE_FAILED_SENTENCE, REPUBLISH_PAIRING_OFF_SENTENCE, REPUBLISH_TIP_MOVED_SENTENCE } from "@fx/core/src/work-items/baseSync.js";
import { planePushPairingRun, planePushReportRun, planePushTokenRun, toResponse, type PlanePushHostedPort, type RunnerCloudDeps, type RunnerLeaseOps } from "@fx/runner-cloud";
import { mergeQueue } from "@fx/pipeline";
import { RUNNER_REPLACE_ROUND_KIND, insertRunEvent } from "@fx/runner";
import { createRunnerClaimFacade } from "../src/runnerClaims.js";
import { LIVE_READ_FAILED_EVENT, MAX_FAILED_LIVE_READS_PER_LEASE, REVERIFY_BACKOFF_MS, REVERIFY_EVENT, claimReverify, createRunnerPlanePushFacade } from "../src/runnerPlanePush.js";
import { reverifyRefusedPush } from "../src/planePushReverify.js";
import { readScanFixDue } from "../src/scanFix.js";
import { createAdvanceModule, type AdvanceModuleDeps } from "../src/advance.js";
import { createFixGate } from "../src/fixGateStep.js";
import { plannedFixture } from "@fx/db/test/helpers/plannedChildren.js";
import { resolveBuildIdentity } from "@fx/core/src/work-items/buildIdentity.js";
import { answerAsk } from "@fx/core/src/decisions/answer.js";
import { approveSubItem } from "@fx/core/src/decisions/approveSubItem.js";
import { FIX_ASK_START } from "@fx/core/src/decisions/fixRoundGate.js";
import { buildFixPrompt } from "@fx/pipeline";
import { upToDateHeads } from "./withIssuePr.js";
import { hasPlanScan, planScanStatus } from "./planScan.js";
import { ORIGIN, newKey, signed, type TestKey } from "../../runner-cloud/test/helpers.js";

/**
 * [pg] D#598 P1f-2: the two public-push routes against the real fence (0754), the real run rows, the real `plane_pushes` and
 * `plane_push_attempts` tables and their constraints. The routes, the worker's four methods and the database are all real. GitHub is a
 * recording stand-in (its real calls are exercised over TLS in packages/github/test/planePushHosted.test.ts), so what these tests show is what
 * the hosted side does with each answer: nothing is recorded before GitHub confirms it, and the second request for a lease mints nothing.
 */
describe("plane push token and report: claim -> token -> report [pg]", () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let appPool: Pool;
  const signing = generateKeyPairSync("ed25519").privateKey;
  const T0 = Math.floor(Date.now() / 1000) * 1000;
  let clock = T0;
  let A: SeedRefs;
  let runner: string;
  let key: TestKey;
  let claims: ReturnType<typeof createRunnerClaimFacade>;
  const HEAD = "a".repeat(40);
  const TIP = "b".repeat(40);
  const TOKEN = ["g", "hs", "w".repeat(36)].join("_"); // gitleaks:allow

  // The recording stand-in for GitHub.
  const github = { mints: [] as string[], mintedFor: [] as string[], mintError: null as unknown, pushed: true, pr: { url: "https://github.com/acme/widgets-public/pull/9" } as { url: string } | null, asked: [] as string[], mainTip: "9".repeat(40) as string | null, heads: [] as string[] };
  const port: PlanePushHostedPort = {
    mintToken: async (codeRepo, accountId) => {
      await duringMint?.();
      github.mints.push(codeRepo);
      github.mintedFor.push(accountId);
      if (github.mintError) throw github.mintError;
      return { token: TOKEN, expiresAt: new Date(clock + 55 * 60_000) };
    },
    verifyPushed: async () => {
      github.asked.push("pushed");
      return github.pushed;
    },
    verifyPullRequest: async () => {
      github.asked.push("pr");
      return github.pr;
    },
    revokeToken: async (t) => (revoked.push(t), true),
    // The real port reads one branch of the repository in the request (its own token, revoked after).
    branchHead: async ({ codeRepo, branch }) => {
      github.heads.push(`${codeRepo}@${branch}`);
      return branch === "main" ? github.mainTip : null;
    },
  };

  /** Runs between the grant and the token: what a person can do while the runner waits for its token. */
  let duringMint: (() => Promise<void>) | null = null;
  const revoked: string[] = [];
  let identity: { name: string; email: string } | null = { name: "Fulcrumaxe Bot", email: "bot@example.com" };
  /** D#6 REPUBLISH-CLOSED-PR: the live pull request read the grant makes; unset (open) in every test but the ones that look at it; null is a facade built with no read at all. */
  let livePr: ((i: { accountId: string; codeRepo: string; number: number }) => Promise<"open" | "closed" | "merged" | "unknown">) | null | undefined;
  const facade = () => createRunnerPlanePushFacade(writerPool, { now: () => clock, publicHead: (i) => port.branchHead!(i), ...(livePr === null ? {} : { pullRequestState: livePr ?? (async () => "open" as const) }) });
  const ops = (): RunnerLeaseOps => ({ ...claims, ...facade() }) as unknown as RunnerLeaseOps;
  const deps = (): RunnerCloudDeps => ({ appUserPool: appPool, origin: ORIGIN, failRunnerLeases: null, leases: ops(), planePush: port, planePushIdentity: () => identity, now: () => new Date(clock), sleep: async () => undefined, log: () => undefined });
  const created = () => Math.floor(clock / 1000);
  const token = (body: unknown, nonce?: string) => toResponse(() => planePushTokenRun(deps(), signed(key, PLANE_PUSH_TOKEN_PATH, body, { created: created(), ...(nonce ? { nonce } : {}) })));
  /** A report as the hook sends it: it echoes the digest of the pairing it read (here, the stamp on the record) unless a test says otherwise. */
  const report = async (run: { id: string; generation: number }, body: Record<string, unknown>) => {
    const stamped = (await planeRow())?.pairing_digest as string | undefined;
    return toResponse(() => planePushReportRun(deps(), signed(key, PLANE_PUSH_REPORT_PATH, { run_id: run.id, lease_generation: run.generation, ...(stamped ? { pairing_digest: stamped } : {}), ...body }, { created: created() })));
  };
  const askPairing = (run: { id: string; generation: number }, nonce?: string) =>
    toResponse(() => planePushPairingRun(deps(), signed(key, PLANE_PUSH_PAIRING_PATH, { run_id: run.id, lease_generation: run.generation }, { created: created(), ...(nonce ? { nonce } : {}) })));
  const askToken = (run: { id: string; generation: number }) => token({ run_id: run.id, lease_generation: run.generation });

  let receiptPool: Pool;
  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
    // The login the fix round's gate writes receipts with, as in production: its own role.
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fx_plane_push_gate_test') THEN CREATE ROLE fx_plane_push_gate_test LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; END IF;
    END $$`);
    await admin.query("GRANT app_user, receipt_writer_invoker TO fx_plane_push_gate_test");
    const receiptUrl = new URL(process.env.WORKER_DATABASE_URL_APP_USER!);
    receiptUrl.username = "fx_plane_push_gate_test";
    receiptUrl.password = "";
    receiptPool = createPool(receiptUrl.toString());
    claims = createRunnerClaimFacade(writerPool, { visibility: { visibility: async () => "private" }, now: () => clock, randomBetween: (min) => min });
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, writerPool, appPool, receiptPool]) await p.end();
  });
  beforeEach(async () => {
    clock = T0;
    duringMint = null;
    revoked.length = 0;
    identity = { name: "Fulcrumaxe Bot", email: "bot@example.com" };
    github.mints.length = 0;
    github.mintedFor.length = 0;
    github.asked.length = 0;
    github.heads.length = 0;
    github.mainTip = "9".repeat(40);
    github.mintError = null;
    github.pushed = true;
    github.pr = { url: "https://github.com/acme/widgets-public/pull/9" };
    await admin.query(`UPDATE agent_runs SET status = 'cancelled' WHERE runtime = 'runner' AND status IN ('running', 'pending')`);
    A = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE repos SET execution_mode = 'runner_local', gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [A.repoId]);
    key = newKey();
    runner = await insertRunner(admin, A.accountId, A.userId, { jwk: key.jwk, jkt: key.jkt, credentialMode: "api_key" });
    await admin.query("UPDATE runners SET allowed_repo_ids = $2::uuid[], allowed_roles = '{}' WHERE id = $1", [runner, [A.repoId]]);
  });

  const pair = (globs: string[] = ["docs/ops/"]) =>
    admin.query(
      `INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', $3)
       ON CONFLICT (repo_id) DO UPDATE SET overlay_globs = EXCLUDED.overlay_globs`,
      [A.repoId, A.accountId, globs],
    );
  /** The build-start stamp, through the real module, as the build step writes it. */
  const stamp = () => withTenant(appPool, A.accountId, (c) => stampPlanePush(c, { accountId: A.accountId, workItemId: A.workItemId, repoId: A.repoId }));
  const planeRow = async () => (await admin.query("SELECT * FROM plane_pushes WHERE work_item_id = $1", [A.workItemId])).rows[0];
  // attempt_no counts from 1 per kind (migration 0882), so a push and a fix_round can both be 1: order by creation,
  // with attempt_no then id as tiebreaks so rows created in one instant still come back in a fixed order.
  const attempts = async () => (await admin.query("SELECT * FROM plane_push_attempts WHERE account_id = $1 ORDER BY created_at, attempt_no, id", [A.accountId])).rows;

  /** A pending executor runner run with a real signed job, claimed. */
  async function claimedRun(o: { role?: string; continues?: { baseSha?: string }; specVersionId?: string } = {}): Promise<{ id: string; generation: number }> {
    const id = randomUUID();
    const job: Job = {
      schema_version: 1,
      job_id: randomUUID(),
      run_id: id,
      repo: { id: A.repoId, owner: "acme", name: "widgets", private: true },
      role: (o.role ?? "executor") as Job["role"],
      mode: "local",
      spec: null,
      task: { kind: "implement", prompt: "p", prompt_sha256: sha256Text("p") },
      role_card: { text: "c", sha256: sha256Text("c") },
      role_tools_sha256: "a".repeat(64),
      continues: o.continues ? { parent_run_id: randomUUID(), session_id: "sess-1", branch: `fx/${randomUUID()}-g1`, ...(o.continues.baseSha ? { base_sha: o.continues.baseSha } : {}) } : null,
      branch_prefix: "fx/",
      model_hint: null,
      issued_at: new Date(T0 - 1000).toISOString(),
      expires_at: new Date(T0 + 72 * 3_600_000).toISOString(),
      key_id: "k1",
    };
    await admin.query(
      `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, execution_mode, dispatch_repo_id, job_signed, initiated_by, created_at, spec_version_id)
       VALUES ($1, $2, $3, $4, 'runner', 'pending', 'runner_local', $5, $6::jsonb, $7, to_timestamp($8 / 1000.0), $9)`,
      [id, A.accountId, A.workItemId, job.role, A.repoId, JSON.stringify(signJob(job, signing)), A.userId, T0 - 5000, o.specVersionId ?? null],
    );
    const claimed = await claims.claimRunnerRun({ pipelineRuns: true, accountId: A.accountId, runnerId: runner });
    if (claimed.kind !== "claimed" || claimed.runId !== id) throw new Error("not claimed");
    return { id, generation: claimed.leaseGeneration };
  }
  const leaseEnd = async (id: string): Promise<number> => (await admin.query("SELECT lease_expires_at FROM agent_runs WHERE id = $1", [id])).rows[0].lease_expires_at.getTime();
  /** A paired item with a stamped record and a held executor run. */
  async function ready(): Promise<{ id: string; generation: number }> {
    await pair();
    await stamp();
    return claimedRun();
  }

  describe("the token", () => {
    it("a held executor run on a paired item gets 200 { token, expires_at, code_repo, branch, base } from OUR row, no-store, and one attempt row", async () => {
      const run = await ready();
      const before = await leaseEnd(run.id);
      const row = await planeRow();
      const res = await askToken(run);
      expect(res.status).toBe(200);
      const reply = PlanePushTokenReply.parse(res.body);
      expect(reply).toEqual({
        token: TOKEN,
        expires_at: new Date(T0 + 55 * 60_000).toISOString(),
        code_repo: "acme/widgets-public",
        branch: `fx/p-${row.id}`,
        base: "main",
        pr: { title: `Change from fulcrumaxe run ${run.id.slice(0, 8)}`, body: expect.stringContaining(`Run: ${run.id}`) },
        identity: { name: "Fulcrumaxe Bot", email: "bot@example.com" },
      });
      expect(res.headers).toMatchObject({ "cache-control": "no-store" });
      expect(github.mints).toEqual(["acme/widgets-public"]);
      const [attempt, ...rest] = await attempts();
      expect(rest).toEqual([]);
      expect(attempt).toMatchObject({ plane_push_id: row.id, run_id: run.id, lease_generation: run.generation, runtime: "runner", kind: "push", attempt_no: 1, token_revoked: null, finished_at: null, outcome: null });
      expect(attempt.token_issued_at).toBeInstanceOf(Date);
      expect(await leaseEnd(run.id)).toBe(before);
    });

    it("the PR title comes from the item's row, cleaned: a hostile stored title is one clean line with no mention, no reference and no URL, and the body has none of it", async () => {
      const run = await ready();
      await admin.query("UPDATE work_items SET title = $2 WHERE id = $1", [A.workItemId, "Fixes #12 @victim https://evil.example/x\nsecond line"]);
      const res = await askToken(run);
      expect(res.status).toBe(200);
      const reply = PlanePushTokenReply.parse(res.body);
      expect(reply.pr.title).toBe("Fixes victim second line");
      expect(reply.pr.body).not.toMatch(/victim|evil|second/);
    });

    describe("the pairing's pull request footer", () => {
      const BASE_BODY = (id: string) => `This change was prepared by a fulcrumaxe run and checked against the paired repository's rules before it was sent.\n\nRun: ${id}\n`;
      const setFooter = (footer: string | null) => admin.query("UPDATE repo_pairing SET pr_footer = $2 WHERE repo_id = $1", [A.repoId, footer]);
      const setIssue = (n: number | null) => admin.query("UPDATE work_items SET gh_number = $2 WHERE id = $1", [A.workItemId, n]);
      const events = async (runId: string) => (await admin.query("SELECT kind, payload FROM run_events WHERE run_id = $1 AND kind = 'plane.pr_footer_skipped'", [runId])).rows;

      it("off by default: no footer set gives today's body and no notice", async () => {
        const run = await ready();
        const reply = PlanePushTokenReply.parse((await askToken(run)).body);
        expect(reply.pr.body).toBe(BASE_BODY(run.id));
        expect(await events(run.id)).toEqual([]);
      });

      it("renders a literal footer, {issue_number} and {run_id} into the token reply's body, after a blank line", async () => {
        const run = await ready();
        await setIssue(77);
        await setFooter("Refs D#6 / issue {issue_number} / run {run_id}");
        const reply = PlanePushTokenReply.parse((await askToken(run)).body);
        expect(reply.pr.body).toBe(`${BASE_BODY(run.id)}\nRefs D#6 / issue 77 / run ${run.id}\n`);
      });

      it("a footer whose placeholder has no value (no issue number) is left off, the body is today's, and the run records a notice line", async () => {
        const run = await ready();
        await setIssue(null);
        await setFooter("Refs D#{issue_number}");
        const reply = PlanePushTokenReply.parse((await askToken(run)).body);
        expect(reply.pr.body).toBe(BASE_BODY(run.id));
        expect(await events(run.id)).toEqual([{ kind: "plane.pr_footer_skipped", payload: { reason: "no_issue_number" } }]);
      });

      it("editing the footer after the build started does not invalidate the build: the token is still granted, with the new footer", async () => {
        const run = await ready();
        await setFooter("Refs D#9");
        const res = await askToken(run);
        expect(res.status).toBe(200);
        expect(PlanePushTokenReply.parse(res.body).pr.body).toBe(`${BASE_BODY(run.id)}\nRefs D#9\n`);
      });

      it("the pairing reply to the hook does not carry the footer", async () => {
        const run = await ready();
        await setFooter("Refs D#9");
        const res = await askPairing(run);
        expect(res.status).toBe(200);
        expect(JSON.stringify(res.body)).not.toContain("Refs D#9");
      });
    });

    it("a missing identity setting is 503 not_configured BEFORE any attempt row: the row count is unchanged, GitHub is not asked, and after the setting is restored the same run still gets its one grant", async () => {
      const run = await ready();
      identity = null;
      const before = (await attempts()).length;
      const res = await askToken(run);
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ error: { code: "not_configured" } });
      expect((await attempts()).length).toBe(before);
      expect(github.mints).toEqual([]);
      identity = { name: "Platform Bot", email: "platform@example.org" };
      const ok = await askToken(run);
      expect(ok.status).toBe(200);
      expect(PlanePushTokenReply.parse(ok.body).identity).toEqual({ name: "Platform Bot", email: "platform@example.org" });
      expect(await attempts()).toHaveLength(before + 1);
    });

    it("an UPPERCASE run id gets its one grant, one attempt row and a 200 (the id is lowercased before the grant), and nothing is minted twice", async () => {
      const run = await ready();
      const res = await token({ run_id: run.id.toUpperCase(), lease_generation: run.generation });
      expect(res.status).toBe(200);
      expect(PlanePushTokenReply.parse(res.body).pr.body).toContain(`Run: ${run.id}`);
      expect(await attempts()).toHaveLength(1);
      expect(github.mints).toHaveLength(1);
      expect((await askToken(run)).body).toMatchObject({ error: { code: "already_issued" } });
    });

    it("the same signed request replayed is 409 nonce_reused; a fresh request for the same run and generation is 409 already_issued; neither mints", async () => {
      const run = await ready();
      const nonce = randomBytes(16).toString("base64url");
      expect((await token({ run_id: run.id, lease_generation: run.generation }, nonce)).status).toBe(200);
      const replay = await token({ run_id: run.id, lease_generation: run.generation }, nonce);
      expect(replay.status).toBe(409);
      expect(replay.body).toMatchObject({ error: { code: "nonce_reused" } });
      const again = await askToken(run);
      expect(again.status).toBe(409);
      expect(again.body).toMatchObject({ error: { code: "already_issued" } });
      expect(JSON.stringify(again.body)).not.toContain(TOKEN);
      expect(github.mints).toHaveLength(1);
      expect(await attempts()).toHaveLength(1);
    });

    it("is 403 not_paired for a run that is not an executor's, and for an item with no record; nothing is minted or written", async () => {
      await pair();
      await stamp();
      const reviewer = await claimedRun({ role: "code-reviewer" });
      const res = await askToken(reviewer);
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ error: { code: "not_paired" } });
      await admin.query(`UPDATE agent_runs SET status = 'cancelled' WHERE id = $1`, [reviewer.id]);
      await admin.query("DELETE FROM plane_pushes WHERE work_item_id = $1", [A.workItemId]);
      const bare = await claimedRun();
      const none = await askToken(bare);
      expect(none.status).toBe(403);
      expect(none.body).toMatchObject({ error: { code: "not_paired" } });
      expect(github.mints).toEqual([]);
      expect(await attempts()).toEqual([]);
    });

    it("is 409 pairing_changed when the pairing's digest no longer matches, or the pairing was removed; nothing is minted or written", async () => {
      const run = await ready();
      await pair(["docs/ops/", "scripts/private/"]);
      const edited = await askToken(run);
      expect(edited.status).toBe(409);
      expect(edited.body).toMatchObject({ error: { code: "pairing_changed" } });
      await admin.query("DELETE FROM repo_pairing WHERE repo_id = $1", [A.repoId]);
      const removed = await askToken(run);
      expect(removed.status).toBe(409);
      expect(removed.body).toMatchObject({ error: { code: "pairing_changed" } });
      expect(github.mints).toEqual([]);
      expect(await attempts()).toEqual([]);
    });

    it("a stale generation, an expired lease and a finished run are the 409 { continue: false } a heartbeat gives, and the lease's expiry is unchanged", async () => {
      const run = await ready();
      const before = await leaseEnd(run.id);
      const stale = await askToken({ id: run.id, generation: run.generation + 1 });
      expect(stale.status).toBe(409);
      expect(stale.body).toEqual({ continue: false, reason: "stale_generation" });
      expect(await leaseEnd(run.id)).toBe(before);
      const unknown = await askToken({ id: randomUUID(), generation: 1 });
      expect(unknown.body).toEqual({ continue: false, reason: "stale_generation" });
      clock = before + 1000;
      const expired = await askToken(run);
      expect(expired.body).toEqual({ continue: false, reason: "lease_expired" });
      clock = T0;
      await admin.query(`UPDATE agent_runs SET status = 'cancelled' WHERE id = $1`, [run.id]);
      const ended = await askToken(run);
      expect(ended.body).toEqual({ continue: false, reason: "run_terminal" });
      expect(github.mints).toEqual([]);
      expect(await attempts()).toEqual([]);
    });

    it("a record that already has three push attempts is 409 attempts_exhausted", async () => {
      const run = await ready();
      const row = await planeRow();
      for (const n of [1, 2, 3]) await admin.query(`INSERT INTO plane_push_attempts (account_id, plane_push_id, runtime, kind, attempt_no) VALUES ($1, $2, 'hosted', 'push', $3)`, [A.accountId, row.id, n]);
      const res = await askToken(run);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: { code: "attempts_exhausted" } });
      expect(github.mints).toEqual([]);
    });

    it("attempts are numbered per kind (0882): PR-open rows on the record do not use up the runner's push attempts", async () => {
      const run = await ready();
      const row = await planeRow();
      for (const n of [1, 2, 3]) await admin.query(`INSERT INTO plane_push_attempts (account_id, plane_push_id, runtime, kind, attempt_no) VALUES ($1, $2, 'hosted', 'pr_open', $3)`, [A.accountId, row.id, n]);
      const res = await askToken(run);
      expect(res.status).toBe(200);
      expect((await attempts()).filter((a) => a.kind === "push").map((a) => a.attempt_no)).toEqual([1]);
    });

    it("a mint GitHub refuses spends the grant: 409 app_not_installed, the attempt records why and has no token, and a second request is already_issued", async () => {
      const run = await ready();
      github.mintError = Object.assign(new Error("x"), { code: "app_not_installed" });
      const res = await askToken(run);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: { code: "app_not_installed" } });
      const [attempt] = await attempts();
      expect(attempt).toMatchObject({ token_issued_at: null, outcome: "app_not_installed" });
      expect(attempt.finished_at).toBeInstanceOf(Date);
      github.mintError = null;
      expect((await askToken(run)).body).toMatchObject({ error: { code: "already_issued" } });
      expect(github.mints).toHaveLength(1);
    });

    it("a run id this account does not have is a stop, not a token", async () => {
      const run = await ready();
      const other = await seedAccount(admin, randomUUID());
      const foreign = await token({ run_id: other.workItemId, lease_generation: run.generation });
      expect(foreign.status).toBe(409);
      expect(foreign.body).toEqual({ continue: false, reason: "stale_generation" });
      expect(github.mints).toEqual([]);
    });
  });

  describe("the report", () => {
    async function granted() {
      const run = await ready();
      expect((await askToken(run)).status).toBe(200);
      return run;
    }

    it("records scanning, then the verified push, then the verified pull request, and finishes the attempt with the token's revocation", async () => {
      const run = await granted();
      const row = await planeRow();
      expect((await report(run, { phase: "building" })).status).toBe(200);
      expect((await planeRow()).state).toBe("building");
      expect((await report(run, { phase: "scanning" })).status).toBe(200);
      expect((await planeRow()).state).toBe("scanning");
      expect((await report(run, { phase: "pushed", branch: row.branch, head_sha: HEAD, tip_sha: TIP })).status).toBe(200);
      expect(await planeRow()).toMatchObject({ state: "pushed", head_sha: HEAD, tip_sha: TIP, pr_number: null });
      expect((await attempts())[0].finished_at).toBeNull();
      const opened = await report(run, { phase: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9, token_revoked: true });
      expect(opened.status).toBe(200);
      expect(opened.body).toEqual({ recorded: true });
      expect(await planeRow()).toMatchObject({ state: "pr_opened", pr_number: 9, pr_url: "https://github.com/acme/widgets-public/pull/9", code: null, source_head: null });
      const [attempt] = await attempts();
      expect(attempt).toMatchObject({ token_revoked: true, outcome: "pr_opened" });
      expect(attempt.finished_at).toBeInstanceOf(Date);
      expect(github.asked).toEqual(["pushed", "pushed", "pr"]);
      // A late report from the same attempt cannot move a settled item back.
      expect((await report(run, { phase: "scanning" })).status).toBe(200);
      expect((await planeRow()).state).toBe("pr_opened");
    });

    it("bounded work: once the attempt has finished, a push report is free (no GitHub read, nothing recorded); a repeated `pushed` is free after the first", async () => {
      const run = await granted();
      expect((await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP })).status).toBe(200);
      expect(github.asked).toEqual(["pushed"]);
      expect((await attempts())[0]).toMatchObject({ outcome: "pushed", finished_at: null });
      expect((await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP })).status).toBe(200);
      expect(github.asked).toEqual(["pushed"]);
      expect((await report(run, { phase: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9 })).status).toBe(200);
      expect(github.asked).toEqual(["pushed", "pushed", "pr"]);
      const settled = await planeRow();
      expect(settled.state).toBe("pr_opened");
      for (const body of [{ phase: "pushed" }, { phase: "pr_failed" }, { phase: "pr_opened", pr_number: 10 }]) {
        expect((await report(run, { head_sha: "c".repeat(40), tip_sha: TIP, ...body })).status).toBe(200);
      }
      expect(github.asked).toEqual(["pushed", "pushed", "pr"]);
      expect(await planeRow()).toMatchObject({ state: "pr_opened", head_sha: HEAD, pr_number: 9 });
    });

    it("a mismatch finishes the attempt, so a runner repeating the same false report costs GitHub one bound re-check and then nothing until the backoff", async () => {
      const run = await granted();
      github.pushed = false;
      await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP });
      await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP });
      await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP });
      // The first report reads four times (one try and three retries, none of which sleeps here); the first repeat is the one re-check (one read); the next waits for the backoff.
      expect(github.asked).toEqual(["pushed", "pushed", "pushed", "pushed", "pushed"]);
    });

    it("settling an attempt that is already finished or gone matches no row (false), so the route can revoke instead of handing the token out", async () => {
      const run = await granted();
      const [attempt] = await attempts();
      const f = facade();
      const lease = { accountId: A.accountId, runnerId: runner, runId: run.id, leaseGeneration: run.generation };
      expect(await f.planePushSettleGrant({ ...lease, attemptId: attempt.id, issued: true })).toBe(false);
      expect(await f.planePushSettleGrant({ ...lease, attemptId: randomUUID(), issued: false, code: "mint_failed" })).toBe(false);
    });

    it("a pushed report whose head the fake GitHub does not show records refused / report_mismatch and stores no branch or sha", async () => {
      const run = await granted();
      github.pushed = false;
      const res = await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP });
      expect(res.status).toBe(200);
      expect(await planeRow()).toMatchObject({ state: "refused", code: "report_mismatch", head_sha: null, tip_sha: null, pr_number: null, pr_url: null });
      expect((await attempts())[0]).toMatchObject({ outcome: "report_mismatch" });
    });

    it("a pr_opened report for a pull request GitHub does not show as asked records the mismatch and no pull request", async () => {
      const run = await granted();
      github.pr = null;
      await report(run, { phase: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9 });
      expect(await planeRow()).toMatchObject({ state: "refused", code: "report_mismatch", pr_number: null, pr_url: null, head_sha: null });
    });

    it("a push reported by a run that never got a token is a mismatch, and GitHub is not even asked", async () => {
      const run = await ready();
      await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP });
      expect(github.asked).toEqual([]);
      expect(await planeRow()).toMatchObject({ state: "refused", code: "report_mismatch", head_sha: null });
    });

    describe("D#6 PLANE-PUSH-REVERIFY-BOUND: a refused report is read again only against what its own attempt stored", () => {
      const HEAD2 = "c".repeat(40);
      const PR_URL = "https://github.com/acme/widgets-public/pull/9";
      /** Moves the attempt's end, and the re-check evaluations already counted, far enough back that the backoff has passed. */
      const age = async () => {
        await admin.query("UPDATE plane_push_attempts SET finished_at = finished_at - interval '10 minutes' WHERE account_id = $1", [A.accountId]);
        await admin.query("UPDATE run_events SET created_at = created_at - interval '10 minutes' WHERE account_id = $1 AND kind = $2", [A.accountId, REVERIFY_EVENT]);
      };
      const evaluations = async () => Number((await admin.query("SELECT count(*) AS n FROM run_events WHERE account_id = $1 AND kind = $2", [A.accountId, REVERIFY_EVENT])).rows[0].n);
      /** A first report GitHub does not confirm: the attempt ends as report_mismatch. */
      async function refusedPush(extra: Record<string, unknown> = { phase: "pushed" }) {
        const run = await granted();
        github.pushed = false;
        await report(run, { head_sha: HEAD, tip_sha: TIP, ...extra });
        expect(await planeRow()).toMatchObject({ state: "refused", code: "report_mismatch" });
        github.pushed = true;
        github.asked.length = 0;
        return run;
      }
      type Run = { id: string; generation: number };
      const direct = async (run: Run, over: Record<string, unknown> = {}) =>
        facade().planePushRecordReport({ accountId: A.accountId, runnerId: runner, runId: run.id, leaseGeneration: run.generation, planePushId: (await planeRow()).id, outcome: { state: "pushed", headSha: HEAD, tipSha: TIP }, terminal: true, label: "pushed", reverify: true, ...over } as Parameters<ReturnType<typeof facade>["planePushRecordReport"]>[0]);
      const laterAttempt = () => admin.query(`INSERT INTO plane_push_attempts (account_id, plane_push_id, runtime, kind, attempt_no) SELECT account_id, id, 'hosted', 'pr_open', 1 FROM plane_pushes WHERE work_item_id = $1`, [A.workItemId]);

      it("stores the check, head and tip of a head GitHub did not confirm, on the attempt that ended as report_mismatch", async () => {
        await refusedPush();
        expect((await attempts())[0]).toMatchObject({ outcome: "report_mismatch", refused_check: "head_unconfirmed", refused_head_sha: HEAD, refused_tip_sha: TIP });
      });

      it("stores pr_unconfirmed when the push is there and the pull request is not", async () => {
        const run = await granted();
        github.pr = null;
        await report(run, { phase: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9 });
        expect((await attempts())[0]).toMatchObject({ outcome: "report_mismatch", refused_check: "pr_unconfirmed", refused_head_sha: HEAD, refused_tip_sha: TIP, refused_pr_number: 9 });
      });

      it.each([
        ["pairing_digest", async (run: Run) => report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP, pairing_digest: "d".repeat(64) })],
        ["branch_differs", async (run: Run) => report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP, branch: "fx/p-someone-else" })],
        ["pr_address", async (run: Run) => { github.pr = { url: "https://github.com/evil/widgets-public/pull/9" }; return report(run, { phase: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9 }); }],
      ])("a %s refusal stores nothing and is never read again, however long it has been", async (_check, send) => {
        const run = await granted();
        await send(run);
        expect(await planeRow()).toMatchObject({ state: "refused", code: "report_mismatch" });
        expect((await attempts())[0]).toMatchObject({ outcome: "report_mismatch", refused_check: null, refused_head_sha: null, refused_tip_sha: null });
        await age();
        github.pr = { url: PR_URL };
        github.asked.length = 0;
        await report(run, { phase: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9 });
        expect(github.asked).toEqual([]);
        expect(await evaluations()).toBe(0);
        expect(await planeRow()).toMatchObject({ state: "refused", code: "report_mismatch", head_sha: null });
      });

      it("a push GitHub now shows is recorded as pushed after ONE branch read, and the attempt is relabelled", async () => {
        const run = await refusedPush();
        await age();
        const res = await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP });
        expect(res.status).toBe(200);
        expect(github.asked).toEqual(["pushed"]);
        expect(await planeRow()).toMatchObject({ state: "pushed", head_sha: HEAD, tip_sha: TIP, code: null });
        expect((await attempts())[0]).toMatchObject({ outcome: "pushed", refused_check: "head_unconfirmed", refused_head_sha: HEAD });
        expect(await evaluations()).toBe(1);
        // The row is no longer the refusal, so a repeat is free.
        github.asked.length = 0;
        await age();
        await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP });
        expect(github.asked).toEqual([]);
      });

      it("a pull request GitHub now shows is recorded with the address GitHub gave, after one branch read and one pull request read", async () => {
        const run = await granted();
        github.pr = null;
        await report(run, { phase: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9 });
        github.asked.length = 0;
        github.pr = { url: PR_URL };
        await age();
        await report(run, { phase: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9 });
        expect(github.asked).toEqual(["pushed", "pr"]);
        expect(await planeRow()).toMatchObject({ state: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9, pr_url: PR_URL });
        expect((await attempts())[0]).toMatchObject({ outcome: "pr_opened" });
      });

      it("a pr_failed re-check records the push with no pull request", async () => {
        const run = await refusedPush({ phase: "pr_failed" });
        await age();
        await report(run, { phase: "pr_failed", head_sha: HEAD, tip_sha: TIP });
        expect(github.asked).toEqual(["pushed"]);
        expect(await planeRow()).toMatchObject({ state: "pushed_pr_not_opened", head_sha: HEAD, pr_number: null });
      });

      it("the hook's own follow-up (pr_opened a moment after a refused pushed) is the first evaluation: it is recorded, after one branch read and one pull request read", async () => {
        const run = await refusedPush();
        github.pr = { url: PR_URL };
        const res = await report(run, { phase: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9 });
        expect(res.status).toBe(200);
        expect(github.asked).toEqual(["pushed", "pr"]);
        expect(await evaluations()).toBe(1);
        expect(await planeRow()).toMatchObject({ state: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9, pr_url: PR_URL });
        expect((await attempts())[0]).toMatchObject({ outcome: "pr_opened" });
      });

      it("a follow-up whose pull request GitHub still does not show reads once more and stands refused; its next try waits for the backoff", async () => {
        const run = await refusedPush();
        github.pr = null;
        await report(run, { phase: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9 });
        expect(github.asked).toEqual(["pushed", "pr"]);
        expect(await planeRow()).toMatchObject({ state: "refused", code: "report_mismatch" });
        github.asked.length = 0;
        github.pr = { url: PR_URL };
        await report(run, { phase: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9 });
        expect(github.asked).toEqual([]);
        expect(await evaluations()).toBe(1);
      });

      it("a continuing round's refused first publish is never re-read, and the direct record refuses it", async () => {
        await pair();
        await stamp();
        const run = await claimedRun({ continues: {} });
        expect((await askToken(run)).status).toBe(200);
        github.pushed = false;
        await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP });
        expect(await planeRow()).toMatchObject({ state: "refused", code: "report_mismatch" });
        expect((await attempts())[0]).toMatchObject({ outcome: "report_mismatch", refused_check: "head_unconfirmed", refused_head_sha: HEAD });
        github.pushed = true;
        github.asked.length = 0;
        await age();
        await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP });
        expect(github.asked).toEqual([]);
        expect(await evaluations()).toBe(0);
        expect(await direct(run)).toEqual({ kind: "recorded", recorded: false });
        expect(await planeRow()).toMatchObject({ state: "refused", code: "report_mismatch", head_sha: null });
      });

      describe("the cloud's own trigger (the merge gate's lookup)", () => {
        const gate = (h: { pushed?: boolean; pr?: { url: string } | null; found?: { number: number; url: string } | null } = {}) => {
          const seen: string[] = [];
          const hosted = {
            // The stand-in shows only the push this attempt stored (HEAD on TIP) and pull request 9.
            verifyPushed: async (i: { headSha: string; tipSha: string }) => (seen.push("pushed"), i.headSha === HEAD && i.tipSha === TIP && (h.pushed ?? true)),
            verifyPullRequest: async (i: { number: number }) => (seen.push("pr"), i.number === 9 ? (h.pr === undefined ? { url: PR_URL } : h.pr) : null),
            // The one open pull request of the branch, asked about the stored head only.
            findOpenPullRequest: async (i: { headSha: string }) => (seen.push("find"), i.headSha === HEAD ? (h.found ?? null) : null),
          };
          return { seen, run: () => reverifyRefusedPush(writerPool, hosted, { accountId: A.accountId, workItemId: A.workItemId }) };
        };
        async function prRefused() {
          const run = await granted();
          github.pr = null;
          await report(run, { phase: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9 });
          github.asked.length = 0;
          return run;
        }

        it("records a pr_unconfirmed row once GitHub shows the stored head and the stored pull request, with no report from the runner", async () => {
          await prRefused();
          expect((await attempts())[0]).toMatchObject({ refused_check: "pr_unconfirmed", refused_pr_number: 9 });
          const g = gate();
          expect(await g.run()).toBe(true);
          expect(g.seen).toEqual(["pushed", "pr"]);
          expect(await planeRow()).toMatchObject({ state: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9, pr_url: PR_URL });
          expect((await attempts())[0]).toMatchObject({ outcome: "pr_opened" });
          expect(await evaluations()).toBe(1);
        });

        it("a head_unconfirmed row whose head now shows and whose branch has its one open pull request is recorded as opened, with that number", async () => {
          await refusedPush();
          const g = gate({ found: { number: 12, url: "https://github.com/acme/widgets-public/pull/12" } });
          expect(await g.run()).toBe(true);
          expect(g.seen).toEqual(["pushed", "find"]);
          expect(await planeRow()).toMatchObject({ state: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 12, pr_url: "https://github.com/acme/widgets-public/pull/12" });
          expect((await attempts())[0]).toMatchObject({ outcome: "pr_opened" });
        });

        it("a head_unconfirmed row whose head shows and whose branch has no matching open pull request is recorded as pushed, pull request not opened, and the open-it-again action applies", async () => {
          await refusedPush();
          const g = gate({ found: null });
          expect(await g.run()).toBe(true);
          expect(g.seen).toEqual(["pushed", "find"]);
          const row = await planeRow();
          expect(row).toMatchObject({ state: "pushed_pr_not_opened", head_sha: HEAD, tip_sha: TIP, pr_number: null });
          expect(mayOpenPublicPullRequest({ state: row.state, lastPushRuntime: "runner", pushAttempts: 1, managedByPerson: false, code: row.code })).toBe(true);
          expect((await attempts())[0]).toMatchObject({ outcome: "pr_failed" });
        });

        it("a found pull request whose address is not the paired repository's own pull request of that number is not recorded as opened", async () => {
          await refusedPush();
          const g = gate({ found: { number: 12, url: "https://github.com/evil/widgets-public/pull/12" } });
          expect(await g.run()).toBe(true);
          expect(await planeRow()).toMatchObject({ state: "pushed_pr_not_opened", pr_number: null, pr_url: null });
        });

        it("a pr_unconfirmed row never asks for the branch's pull request: it reads the stored number", async () => {
          await prRefused();
          const g = gate({ found: { number: 12, url: "https://github.com/acme/widgets-public/pull/12" } });
          expect(await g.run()).toBe(true);
          expect(g.seen).toEqual(["pushed", "pr"]);
          expect(await planeRow()).toMatchObject({ state: "pr_opened", pr_number: 9 });
        });

        it("the pull request read of a head check is inside the evaluation: a throw there records nothing and the count stays", async () => {
          await refusedPush();
          const hosted = { verifyPushed: async () => true, verifyPullRequest: async () => null, findOpenPullRequest: async (): Promise<{ number: number; url: string } | null> => { throw new Error("down"); } };
          expect(await reverifyRefusedPush(writerPool, hosted, { accountId: A.accountId, workItemId: A.workItemId })).toBe(false);
          expect(await planeRow()).toMatchObject({ state: "refused", code: "report_mismatch" });
          expect(await evaluations()).toBe(1);
        });

        describe("only an executor run on a runner is re-checked", () => {
          /** A refused, stored attempt of a run with the given role and runtime, built by hand (a run's role and runtime cannot be changed once it exists). */
          async function refusedBy(role: string, runtime: string) {
            await pair();
            await stamp();
            const runId = randomUUID();
            await admin.query(
              `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, execution_mode, dispatch_repo_id, initiated_by)
               VALUES ($1, $2, $3, $4, $5, 'succeeded', $6, $7, $8)`,
              [runId, A.accountId, A.workItemId, role, runtime, runtime === "runner" ? "runner_local" : "sandbox", A.repoId, A.userId],
            );
            const row = await planeRow();
            await admin.query("UPDATE plane_pushes SET state = 'refused', code = 'report_mismatch' WHERE id = $1", [row.id]);
            await admin.query("INSERT INTO plane_push_attempts (account_id, plane_push_id, run_id, lease_generation, runtime, kind, attempt_no) VALUES ($1, $2, $3, 1, 'runner', 'push', 1)", [A.accountId, row.id, runId]);
            await admin.query(
              "UPDATE plane_push_attempts SET finished_at = now() - interval '10 minutes', outcome = 'report_mismatch', refused_check = 'head_unconfirmed', refused_head_sha = $2, refused_tip_sha = $3 WHERE run_id = $1",
              [runId, HEAD, TIP],
            );
          }

          it("an executor run on a runner is (the control)", async () => {
            await refusedBy("executor", "runner");
            const g = gate();
            expect(await g.run()).toBe(true);
            expect(g.seen).toEqual(["pushed", "find"]);
          });

          it.each([
            ["a run that is not an executor's", "reviewer", "runner"],
            ["a run that is not on a runner", "executor", "local"],
          ])("reads nothing for %s", async (_name, role, runtime) => {
            await refusedBy(role, runtime);
            const g = gate();
            expect(await g.run()).toBe(false);
            expect(g.seen).toEqual([]);
            expect(await evaluations()).toBe(0);
          });
        });

        it("GitHub not confirming, or throwing, changes nothing but the count, and the count caps it", async () => {
          await prRefused();
          expect(await gate({ pr: null }).run()).toBe(false);
          expect(await planeRow()).toMatchObject({ state: "refused", code: "report_mismatch" });
          await age();
          const throwing = { verifyPushed: async (): Promise<boolean> => { throw new Error("down"); }, verifyPullRequest: async () => null, findOpenPullRequest: async () => null };
          expect(await reverifyRefusedPush(writerPool, throwing, { accountId: A.accountId, workItemId: A.workItemId })).toBe(false);
          await age();
          expect(await gate({ pushed: false }).run()).toBe(false);
          expect(await evaluations()).toBe(REVERIFY_BACKOFF_MS.length);
          await age();
          const g = gate();
          expect(await g.run()).toBe(false);
          expect(g.seen).toEqual([]);
          expect(await planeRow()).toMatchObject({ state: "refused", code: "report_mismatch" });
        });

        it("shares the report route's count: the evaluation the route made is not made again at once", async () => {
          const run = await prRefused();
          github.pr = { url: PR_URL };
          github.pushed = false;
          await report(run, { phase: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9 });
          const g = gate();
          expect(await g.run()).toBe(false);
          expect(g.seen).toEqual([]);
          expect(await evaluations()).toBe(1);
        });

        it.each([
          ["a later attempt on the record", async () => laterAttempt()],
          ["a record that moved to another refusal", async () => admin.query("UPDATE plane_pushes SET code = 'push_failed' WHERE work_item_id = $1", [A.workItemId])],
          ["an attempt whose run is gone", async () => admin.query("UPDATE plane_push_attempts SET run_id = NULL WHERE account_id = $1", [A.accountId])],
          ["a person who took the branch over", async () => admin.query("UPDATE plane_pushes SET managed_by_person_at = now() WHERE work_item_id = $1", [A.workItemId])],
        ])("reads nothing for %s", async (_name, arrange) => {
          await prRefused();
          await arrange();
          const g = gate();
          expect(await g.run()).toBe(false);
          expect(g.seen).toEqual([]);
        });

        it("reads nothing for a runner-side refusal (nothing stored)", async () => {
          const run = await granted();
          await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP, branch: "fx/p-someone-else" });
          const g = gate();
          expect(await g.run()).toBe(false);
          expect(g.seen).toEqual([]);
        });

        it("a continuing round's refusal is not re-read", async () => {
          await pair();
          await stamp();
          const run = await claimedRun({ continues: {} });
          expect((await askToken(run)).status).toBe(200);
          github.pushed = false;
          await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP });
          const g = gate();
          expect(await g.run()).toBe(false);
          expect(g.seen).toEqual([]);
          expect(await evaluations()).toBe(0);
        });

        it("two lookups at once spend one evaluation and make one read (the attempt's row lock serialises them)", async () => {
          await prRefused();
          const g = gate();
          const both = await Promise.all([g.run(), g.run()]);
          expect(both.filter(Boolean)).toHaveLength(1);
          expect(await evaluations()).toBe(1);
        });
      });

      it("the attempt's row lock is held from the count to the commit: a second evaluation waits for the first (proved with an explicit barrier on the database's lock wait)", async () => {
        const run = await refusedPush();
        const a = (await attempts())[0];
        const lease = { accountId: A.accountId, runId: run.id, leaseGeneration: run.generation };
        const pushId = (await planeRow()).id as string;
        const claim = (c: PoolClient) => claimReverify(c, lease, pushId, a);
        let release!: () => void;
        const gateOpen = new Promise<void>((r) => (release = r));
        let firstHeld!: () => void;
        const held = new Promise<void>((r) => (firstHeld = r));
        const first = withTenant(writerPool, A.accountId, async (c) => {
          const got = await claim(c);
          firstHeld();
          await gateOpen;
          return got;
        });
        await held;
        let secondDone = false;
        const second = withTenant(writerPool, A.accountId, async (c) => claim(c)).then((v) => ((secondDone = true), v));
        // The barrier: the second transaction shows up as waiting on a lock. Without the lock it would finish at once and never be seen waiting.
        let waiting = false;
        for (let i = 0; i < 100 && !waiting && !secondDone; i++) {
          waiting = (await admin.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()")).rows.length > 0;
          if (!waiting) await new Promise((r) => setTimeout(r, 50));
        }
        expect(waiting).toBe(true);
        expect(secondDone).toBe(false);
        release();
        const [one, two] = await Promise.all([first, second]);
        expect(one).toMatchObject({ check: "head_unconfirmed" });
        // The second ran after the first committed: it saw the first's count, and its backoff has not passed.
        expect(two).toBeUndefined();
        expect(await evaluations()).toBe(1);
      });

      it.each([
        ["a head the runner names now", { head_sha: HEAD2, tip_sha: TIP }],
        ["a tip the runner names now", { head_sha: HEAD, tip_sha: HEAD2 }],
      ])("%s is not the stored push: nothing is read and the refusal stands", async (_name, shas) => {
        const run = await refusedPush();
        await age();
        await report(run, { phase: "pushed", ...shas });
        expect(github.asked).toEqual([]);
        expect(await planeRow()).toMatchObject({ state: "refused", code: "report_mismatch", head_sha: null });
      });

      it("a stored pr_unconfirmed check is not satisfied by a pushed report", async () => {
        const run = await granted();
        github.pr = null;
        await report(run, { phase: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9 });
        github.asked.length = 0;
        await age();
        await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP });
        expect(github.asked).toEqual([]);
        expect(await planeRow()).toMatchObject({ state: "refused", code: "report_mismatch" });
      });

      it("a branch GitHub does not show at the stored head is read once and the refusal stands", async () => {
        const run = await refusedPush();
        await age();
        github.pushed = false;
        await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP });
        expect(github.asked).toEqual(["pushed"]);
        expect(await planeRow()).toMatchObject({ state: "refused", code: "report_mismatch", head_sha: null });
      });

      it(`an attempt is evaluated at most ${REVERIFY_BACKOFF_MS.length} times, each with one read, even when GitHub keeps answering no and the runner keeps asking`, async () => {
        const run = await refusedPush();
        github.pushed = false;
        for (let i = 0; i < REVERIFY_BACKOFF_MS.length; i++) {
          await age();
          await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP });
        }
        expect(github.asked).toEqual(REVERIFY_BACKOFF_MS.map(() => "pushed"));
        expect(await evaluations()).toBe(REVERIFY_BACKOFF_MS.length);
        // Past the cap: GitHub has the push now, and still nothing is read or recorded.
        github.pushed = true;
        github.asked.length = 0;
        await age();
        await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP });
        expect(github.asked).toEqual([]);
        expect(await planeRow()).toMatchObject({ state: "refused", code: "report_mismatch", head_sha: null });
      });

      it("each evaluation waits for the backoff after the previous one, not only after the attempt ended", async () => {
        const run = await refusedPush();
        github.pushed = false;
        await age();
        await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP });
        github.asked.length = 0;
        await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP });
        expect(github.asked).toEqual([]);
        expect(await evaluations()).toBe(1);
      });

      it("a later attempt on the same record (another run's push) means the earlier attempt's head is never attributed to it: nothing is read", async () => {
        const run = await refusedPush();
        await laterAttempt();
        await age();
        await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP });
        expect(github.asked).toEqual([]);
        expect(await planeRow()).toMatchObject({ state: "refused", code: "report_mismatch", head_sha: null });
      });

      it("a record that has moved on (another refusal code) is not a refusal to re-check: nothing is read", async () => {
        const run = await refusedPush();
        await admin.query("UPDATE plane_pushes SET code = 'push_failed' WHERE work_item_id = $1", [A.workItemId]);
        await age();
        await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP });
        expect(github.asked).toEqual([]);
      });

      describe("the recording repeats the binding in its own condition (the route and its read are bypassed)", () => {
        it("records the stored push", async () => {
          const run = await refusedPush();
          expect(await direct(run)).toEqual({ kind: "recorded", recorded: true });
          expect(await planeRow()).toMatchObject({ state: "pushed", head_sha: HEAD });
        });

        it.each([
          ["a head other than the stored one", { outcome: { state: "pushed", headSha: HEAD2, tipSha: TIP } }],
          ["a tip other than the stored one", { outcome: { state: "pushed", headSha: HEAD, tipSha: HEAD2 } }],
        ])("%s records nothing", async (_name, over) => {
          const run = await refusedPush();
          expect(await direct(run, over)).toEqual({ kind: "recorded", recorded: false });
          expect(await planeRow()).toMatchObject({ state: "refused", code: "report_mismatch", head_sha: null });
          expect((await attempts())[0]).toMatchObject({ outcome: "report_mismatch" });
        });

        it("records nothing for an attempt that is not this run's (its run is gone)", async () => {
          const run = await refusedPush();
          await admin.query("UPDATE plane_push_attempts SET run_id = NULL WHERE account_id = $1", [A.accountId]);
          expect(await direct(run)).toEqual({ kind: "recorded", recorded: false });
          expect(await planeRow()).toMatchObject({ state: "refused", head_sha: null });
        });

        it("records nothing for an attempt of another lease generation", async () => {
          const run = await refusedPush();
          await admin.query("ALTER TABLE plane_push_attempts DISABLE TRIGGER plane_push_attempts_guard");
          try {
            await admin.query("UPDATE plane_push_attempts SET lease_generation = lease_generation + 7 WHERE account_id = $1", [A.accountId]);
          } finally {
            await admin.query("ALTER TABLE plane_push_attempts ENABLE TRIGGER plane_push_attempts_guard");
          }
          expect(await direct(run)).toEqual({ kind: "recorded", recorded: false });
          expect(await planeRow()).toMatchObject({ state: "refused", head_sha: null });
        });

        it("records nothing when a later attempt exists", async () => {
          const run = await refusedPush();
          await laterAttempt();
          expect(await direct(run)).toEqual({ kind: "recorded", recorded: false });
          expect(await planeRow()).toMatchObject({ state: "refused", head_sha: null });
        });

        it("records nothing when the record is no longer the report_mismatch refusal", async () => {
          const run = await refusedPush();
          await admin.query("UPDATE plane_pushes SET code = 'push_failed' WHERE work_item_id = $1", [A.workItemId]);
          expect(await direct(run)).toEqual({ kind: "recorded", recorded: false });
          expect((await planeRow()).head_sha).toBeNull();
        });

        it("records nothing for an attempt whose refusal was the runner's own (nothing stored)", async () => {
          const run = await granted();
          await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP, branch: "fx/p-someone-else" });
          expect(await direct(run)).toEqual({ kind: "recorded", recorded: false });
          expect((await planeRow()).head_sha).toBeNull();
        });

        it("records nothing for a pull request number other than the one the refused report named; the named one records", async () => {
          const run = await granted();
          github.pr = null;
          await report(run, { phase: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9 });
          const opened = (n: number) => ({ outcome: { state: "pr_opened", headSha: HEAD, tipSha: TIP, prNumber: n, prUrl: `https://github.com/acme/widgets-public/pull/${n}` }, label: "pr_opened" });
          expect(await direct(run, opened(10))).toEqual({ kind: "recorded", recorded: false });
          expect(await planeRow()).toMatchObject({ state: "refused", pr_number: null });
          expect(await direct(run, opened(9))).toEqual({ kind: "recorded", recorded: true });
          expect(await planeRow()).toMatchObject({ state: "pr_opened", pr_number: 9 });
        });

        it("records nothing for an outcome that is not a push of a first publish", async () => {
          const run = await refusedPush();
          expect(await direct(run, { outcome: { state: "updated", headSha: HEAD, tipSha: TIP } })).toEqual({ kind: "recorded", recorded: false });
          expect(await direct(run, { outcome: { state: "refused", code: "push_failed" } })).toEqual({ kind: "recorded", recorded: false });
          expect((await planeRow()).code).toBe("report_mismatch");
        });
      });

      describe("what a report may store on its attempt", () => {
        const refusedBody = (headSha: string) => ({ outcome: { state: "refused", code: "report_mismatch" }, label: "report_mismatch", reverify: undefined, refused: { check: "pr_unconfirmed", headSha, tipSha: TIP, prNumber: 9 } });

        it("is set only by the report that ends the attempt as report_mismatch: a later report cannot replace it", async () => {
          const run = await refusedPush();
          await expect(direct(run, refusedBody(HEAD2))).resolves.toMatchObject({ kind: "recorded" });
          expect((await attempts())[0]).toMatchObject({ refused_check: "head_unconfirmed", refused_head_sha: HEAD, refused_tip_sha: TIP });
        });

        it("is not set by a report that ends the attempt any other way", async () => {
          const run = await granted();
          await direct(run, { outcome: { state: "pushed_pr_not_opened", headSha: HEAD, tipSha: TIP }, label: "pr_failed", reverify: undefined, refused: { check: "head_unconfirmed", headSha: HEAD, tipSha: TIP } });
          expect((await attempts())[0]).toMatchObject({ outcome: "pr_failed", refused_check: null, refused_head_sha: null, refused_tip_sha: null });
        });

        it("a malformed report is refused before anything is written", async () => {
          const run = await granted();
          await expect(direct(run, { refused: { check: "pr_address", headSha: HEAD, tipSha: TIP } })).rejects.toThrow(/bad refused report/);
          await expect(direct(run, { refused: { check: "head_unconfirmed", headSha: "A".repeat(40), tipSha: TIP } })).rejects.toThrow(/bad refused report/);
        });
      });

      describe("the database keeps the stored report honest", () => {
        const setAttempt = (sql: string, params: unknown[] = []) => admin.query(`UPDATE plane_push_attempts SET ${sql} WHERE account_id = $1`, [A.accountId, ...params]);

        it("an attempt cannot be created with any part of a refused report", async () => {
          const run = await granted();
          const pushId = (await planeRow()).id;
          const insert = (cols: string, vals: string) =>
            admin.query(`INSERT INTO plane_push_attempts (account_id, plane_push_id, runtime, kind, attempt_no, ${cols}) VALUES ($1, $2, 'hosted', 'pr_open', 1, ${vals})`, [A.accountId, pushId]);
          expect(run.id).toBeTruthy();
          await expect(insert("refused_check, refused_head_sha, refused_tip_sha", `'head_unconfirmed', '${HEAD}', '${TIP}'`)).rejects.toThrow(/cannot be set when the attempt is created/);
          await expect(insert("refused_check, refused_head_sha, refused_tip_sha, refused_pr_number", `'pr_unconfirmed', '${HEAD}', '${TIP}', 9`)).rejects.toThrow(/cannot be set when the attempt is created/);
          await expect(insert("refused_pr_number", "9")).rejects.toThrow();
          await expect(insert("finished_at, outcome, refused_check, refused_head_sha, refused_tip_sha", `now(), 'report_mismatch', 'head_unconfirmed', '${HEAD}', '${TIP}'`)).rejects.toThrow(/cannot be set when the attempt is created/);
        });

        it("a pull request number belongs to a pr_unconfirmed check and to no other", async () => {
          await granted();
          const body = (check: string, pr: string) => `finished_at = now(), outcome = 'report_mismatch', refused_check = '${check}', refused_head_sha = '${HEAD}', refused_tip_sha = '${TIP}', refused_pr_number = ${pr}`;
          await expect(setAttempt(body("pr_unconfirmed", "NULL"))).rejects.toThrow();
          await expect(setAttempt(body("head_unconfirmed", "9"))).rejects.toThrow();
          await expect(setAttempt(body("pr_unconfirmed", "0"))).rejects.toThrow();
        });

        it("a stored report cannot be changed or cleared", async () => {
          await refusedPush();
          await expect(setAttempt("refused_head_sha = $2", [HEAD2])).rejects.toThrow(/set once/);
          await expect(setAttempt("refused_tip_sha = $2", [HEAD2])).rejects.toThrow(/set once/);
          await expect(setAttempt("refused_check = 'pr_unconfirmed'")).rejects.toThrow(/set once/);
          await expect(setAttempt("refused_check = NULL, refused_head_sha = NULL, refused_tip_sha = NULL")).rejects.toThrow(/set once/);
        });

        it("a stored pull request number cannot be changed or cleared", async () => {
          const run = await granted();
          github.pr = null;
          await report(run, { phase: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9 });
          expect((await attempts())[0]).toMatchObject({ refused_check: "pr_unconfirmed", refused_pr_number: 9 });
          await expect(setAttempt("refused_pr_number = 10")).rejects.toThrow(/set once/);
          await expect(setAttempt("refused_check = NULL, refused_head_sha = NULL, refused_tip_sha = NULL, refused_pr_number = NULL")).rejects.toThrow(/set once/);
        });

        it("it is set only when the attempt ends as report_mismatch: not on an open attempt, not on another outcome, not after the end", async () => {
          await granted();
          await expect(setAttempt("refused_check = 'head_unconfirmed', refused_head_sha = $2, refused_tip_sha = $3", [HEAD, TIP])).rejects.toThrow(/ends as report_mismatch/);
          await expect(setAttempt("finished_at = now(), outcome = 'push_failed', refused_check = 'head_unconfirmed', refused_head_sha = $2, refused_tip_sha = $3", [HEAD, TIP])).rejects.toThrow(/ends as report_mismatch/);
          await setAttempt("finished_at = now(), outcome = 'push_failed'");
          await expect(setAttempt("outcome = 'report_mismatch', refused_check = 'head_unconfirmed', refused_head_sha = $2, refused_tip_sha = $3", [HEAD, TIP])).rejects.toThrow(/ends as report_mismatch/);
        });

        it.each([
          ["only the check", "refused_check = 'head_unconfirmed'"],
          ["only the head", `refused_head_sha = '${"a".repeat(40)}'`],
          ["a check outside the closed list", `finished_at = now(), outcome = 'report_mismatch', refused_check = 'pr_address', refused_head_sha = '${"a".repeat(40)}', refused_tip_sha = '${"b".repeat(40)}'`],
          ["an uppercase sha", `finished_at = now(), outcome = 'report_mismatch', refused_check = 'head_unconfirmed', refused_head_sha = '${"A".repeat(40)}', refused_tip_sha = '${"b".repeat(40)}'`],
          ["a short sha", `finished_at = now(), outcome = 'report_mismatch', refused_check = 'head_unconfirmed', refused_head_sha = 'abc', refused_tip_sha = '${"b".repeat(40)}'`],
        ])("refuses %s", async (_name, sql) => {
          await granted();
          await expect(setAttempt(sql)).rejects.toThrow();
        });
      });
    });

    it("a refusal is recorded with its code and its place-plus-rule-key entries only, and the attempt notes a token that was not confirmed revoked", async () => {
      const run = await granted();
      const refusals = [{ kind: "identifier", place: "src/a.ts:12", rule_key: "ident.internal-name" }];
      expect((await report(run, { phase: "refused", code: "scan_refused", refusals })).status).toBe(200);
      expect(await planeRow()).toMatchObject({ state: "refused", code: "scan_refused", refusals });
      expect((await attempts())[0]).toMatchObject({ outcome: "scan_refused", token_revoked: false });
    });

    it("a pairing that moved after the build started can still record its pairing_changed refusal (only the token route checks the digest)", async () => {
      const run = await ready();
      await pair(["docs/ops/", "elsewhere/"]);
      expect((await askToken(run)).status).toBe(409);
      expect((await report(run, { phase: "refused", code: "pairing_changed" })).status).toBe(200);
      expect(await planeRow()).toMatchObject({ state: "refused", code: "pairing_changed" });
    });

    it("no_change records no public change", async () => {
      const run = await ready();
      expect((await report(run, { phase: "no_change" })).status).toBe(200);
      expect(await planeRow()).toMatchObject({ state: "no_public_change", code: null });
    });

    it("a fenced run's report is the stop reply and records nothing (a cancelled or lost run reports nothing)", async () => {
      const run = await ready();
      await admin.query(`UPDATE agent_runs SET status = 'cancelled' WHERE id = $1`, [run.id]);
      const res = await report(run, { phase: "refused", code: "push_failed" });
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ continue: false, reason: "run_terminal" });
      expect((await planeRow()).state).toBe("building");
    });

    it("GitHub unreachable: 503 and nothing recorded", async () => {
      const run = await granted();
      port.verifyPushed = async () => {
        throw Object.assign(new Error("down"), { code: "public_unavailable" });
      };
      try {
        const res = await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP });
        expect(res.status).toBe(503);
        expect((await planeRow()).state).toBe("building");
      } finally {
        port.verifyPushed = async () => {
          github.asked.push("pushed");
          return github.pushed;
        };
      }
    });
  });
  describe("a change the scan refuses halts after one fix round", () => {
    const refusals = [{ kind: "plan_data", place: "apps/a.ts:333", rule_key: "pricing.example.outputUsd" }];
    const refusedReport = { phase: "refused", code: "scan_refused", refusals };
    const stageOf = async () => (await admin.query("SELECT stage FROM work_items WHERE id = $1", [A.workItemId])).rows[0].stage as string;
    const moves = async () => (await admin.query("SELECT from_stage, source_ref FROM work_item_transitions WHERE work_item_id = $1 AND to_stage = 'needs_human'", [A.workItemId])).rows;
    const setStage = (stage: string) => admin.query("UPDATE work_items SET stage = $2 WHERE id = $1", [A.workItemId, stage]);
    const finish = (id: string) => admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE id = $1", [id]);
    const notice = async () => (await getWorkItemActivity({ pool: adminPool, principal: { accountId: A.accountId, userId: A.userId } }, A.workItemId)).notice;

    /** The first build's publish is refused; the item is then in review with its fix round starting. */
    async function firstRefused(): Promise<void> {
      await setStage("in_progress");
      const first = await ready();
      expect((await askToken(first)).status).toBe(200);
      expect((await report(first, refusedReport)).status).toBe(200);
      await finish(first.id);
    }
    async function fixRound(): Promise<{ id: string; generation: number }> {
      await setStage("changes_requested");
      return claimedRun({ continues: {} });
    }

    it("the first refusal halts nothing: the one automatic fix round has not run", async () => {
      await firstRefused();
      expect(await stageOf()).toBe("in_progress");
      expect(await moves()).toEqual([]);
    });

    it("a fix round whose check could not get a sandbox is not a round: the automatic fix is still due for the next press", async () => {
      await firstRefused();
      await setStage("pr_opened");
      const run = randomUUID();
      await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'executor', 'runner', 'failed')", [run, A.accountId, A.workItemId]);
      await admin.query("INSERT INTO run_checks (account_id, run_id, exit_code, duration_ms, timed_out, summary, reason) VALUES ($1, $2, NULL, 0, false, 'x', 'sandbox_unavailable')", [A.accountId, run]);
      expect(await withTenant(adminPool, A.accountId, (c) => readScanFixDue(c, A.accountId, A.workItemId))).toEqual(refusals);
    });

    it("the runner's recorded refusal makes the one automatic fix round due, until a run has had it", async () => {
      await firstRefused();
      await setStage("pr_opened");
      const due = () => withTenant(adminPool, A.accountId, (c) => readScanFixDue(c, A.accountId, A.workItemId));
      expect(await due()).toEqual(refusals);
      // A later executor run, created when the product would create it (the database's time; this file's own runs carry its fixed clock).
      await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'executor', 'runner', 'pending')", [randomUUID(), A.accountId, A.workItemId]);
      expect(await due()).toBeNull();
    });

    const due = () => withTenant(adminPool, A.accountId, (c) => readScanFixDue(c, A.accountId, A.workItemId));
    const activityAs = (role: "owner" | "member") => getWorkItemActivity({ pool: adminPool, principal: { accountId: A.accountId, userId: A.userId, role } }, A.workItemId);
    /** A push of this record made before the refused one: a runner's outcome is on the attempt, a sandbox's in its publish run's envelope. */
    async function earlierPush(path: "runner" | "sandbox", code: string): Promise<void> {
      let runId: string | null = null;
      if (path === "sandbox") {
        runId = randomUUID();
        await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, envelope, created_at) VALUES ($1, $2, $3, 'plane_publish', 'production', 'succeeded', $4::jsonb, now() - interval '1 hour')", [runId, A.accountId, A.workItemId, JSON.stringify({ publish: { outcome: code } })]);
      }
      await admin.query(
        "INSERT INTO plane_push_attempts (account_id, plane_push_id, run_id, runtime, kind, attempt_no, lease_generation, created_at, finished_at, outcome) SELECT account_id, id, $2, $3, 'push', 2, $5, now() - interval '1 hour', now(), $4 FROM plane_pushes WHERE work_item_id = $1",
        [A.workItemId, runId, path, path === "runner" ? code : null, path === "runner" ? 9 : null],
      );
    }

    it.each(["runner", "sandbox"] as const)("%s: a push refused for a moved main before the scan's first refusal does not use up the fix round", async (path) => {
      await firstRefused();
      await setStage("pr_opened");
      await earlierPush(path, "base_diverged");
      expect(await due()).toEqual(refusals);
    });

    it.each(["runner", "sandbox"] as const)("%s: a second refusal by the scan in the same build is not fixed automatically", async (path) => {
      await firstRefused();
      await setStage("pr_opened");
      await earlierPush(path, "scan_refused");
      expect(await due()).toBeNull();
    });

    it("two refusals at once are one round's work; the card names both, rule names only for an owner, and an older record keeps today's sentence", async () => {
      await firstRefused();
      await setStage("pr_opened");
      // The seeded account's own run is still live.
      await admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE work_item_id = $1", [A.workItemId]);
      const two = [...refusals, { kind: "plan_data", place: "apps/b.ts:7", rule_key: "pricing.example.inputUsd" }];
      await admin.query("UPDATE plane_pushes SET refusals = $2::jsonb WHERE work_item_id = $1", [A.workItemId, JSON.stringify(two)]);
      expect(await due()).toEqual(two);
      const owner = (await activityAs("owner")).public_change!.sentence;
      expect(owner).toContain("apps/a.ts:333 (pricing.example.outputUsd), apps/b.ts:7 (pricing.example.inputUsd)");
      expect(owner).toContain("One automatic fix round is still owed. It has not started");
      const member = (await activityAs("member")).public_change!.sentence;
      expect(member).toContain("Found at: apps/a.ts:333, apps/b.ts:7.");
      expect(member).not.toContain("pricing.example");
      await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'executor', 'runner', 'pending')", [randomUUID(), A.accountId, A.workItemId]);
      expect((await activityAs("owner")).public_change!.sentence).toContain("The app is fixing it now.");
      await admin.query("UPDATE agent_runs SET status = 'failed' WHERE work_item_id = $1 AND status = 'pending'", [A.workItemId]);
      expect((await activityAs("owner")).public_change!.sentence).toContain("A person is needed");
      await admin.query("UPDATE plane_pushes SET refusals = '[]'::jsonb WHERE work_item_id = $1", [A.workItemId]);
      expect((await activityAs("owner")).public_change!.sentence).not.toMatch(/Found at|person is needed|still owed|fixing/);
    });

    it("never asks for a person while the fix round's change is being published, or about to be", async () => {
      await firstRefused();
      await setStage("pr_opened");
      await admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE work_item_id = $1", [A.workItemId]);
      await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'executor', 'runner', 'succeeded')", [randomUUID(), A.accountId, A.workItemId]);
      const sentence = async () => (await activityAs("owner")).public_change!.sentence;
      expect(await sentence()).toContain("has not been published yet");
      expect(await sentence()).not.toContain("person is needed");
      const publish = randomUUID();
      await admin.query("INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status) VALUES ($1, $2, $3, 'plane_publish', 'production', 'running')", [publish, A.accountId, A.workItemId]);
      await admin.query("INSERT INTO plane_push_attempts (account_id, plane_push_id, run_id, runtime, kind, attempt_no) SELECT account_id, id, $2, 'sandbox', 'push', 2 FROM plane_pushes WHERE work_item_id = $1", [A.workItemId, publish]);
      expect(await sentence()).toContain("The push is being tried again now");
      expect(await sentence()).not.toMatch(/person is needed|still owed|published yet|\.\./);
    });

    it("says nothing about a person on a finished item, and calls no round owed past the plan's limit", async () => {
      await firstRefused();
      await setStage("pr_opened");
      await admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE work_item_id = $1", [A.workItemId]);
      const sentence = async () => (await activityAs("owner")).public_change!.sentence;
      for (let n = 0; n < loadPlanData().caps.maxFixRounds; n++) {
        await admin.query("INSERT INTO work_item_driver_events (account_id, work_item_id, kind, dedupe_key) VALUES ($1, $2, 'fix_round_started', $3)", [A.accountId, A.workItemId, `fix:${HEAD}:${randomUUID()}`]);
      }
      expect(await sentence()).toContain("A person is needed");
      expect(await sentence()).not.toContain("still owed");
      for (const stage of ["merged", "closed_unmerged"]) {
        await setStage(stage);
        expect(await sentence()).toContain("Found at:");
        expect(await sentence()).not.toMatch(/person is needed|still owed|fixing/);
      }
    });

    it("the private paths sentence gets one full stop, not two", async () => {
      await firstRefused();
      await setStage("needs_human");
      await admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE work_item_id = $1", [A.workItemId]);
      await admin.query("UPDATE plane_pushes SET code = 'private_path_change' WHERE work_item_id = $1", [A.workItemId]);
      const sentence = (await activityAs("owner")).public_change!.sentence;
      expect(sentence).toContain("A person is needed");
      expect(sentence).not.toContain("..");
    });

    it("with the spending question open the card says that is what holds the fix, and promises no round", async () => {
      await firstRefused();
      await setStage("pr_opened");
      await admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE work_item_id = $1", [A.workItemId]);
      await admin.query(
        `INSERT INTO decision_asks (account_id, work_item_id, decision_type, options, proposed, rationale, input_trust_classes, answer_due_at, timeout_outcome)
         VALUES ($1, $2, 'spend_past_envelope', '[{"id":"raise_limit","label":"Raise"},{"id":"stop_item","label":"Stop"}]', 'stop_item', 'why', '[]', now() + interval '1 day', 'stop_and_flag')`, [A.accountId, A.workItemId]);
      const sentence = (await activityAs("owner")).public_change!.sentence;
      expect(sentence).toContain("the spending question on this item is still open");
      expect(sentence).not.toContain("still owed");
    });

    it.each([
      ["the item is halted", () => admin.query("UPDATE work_items SET halted_at = now(), halt_action_id = $2 WHERE id = $1", [A.workItemId, randomUUID()])],
      ["the item is at Needs a person", () => setStage("needs_human")],
      ["no push is left", () => admin.query("INSERT INTO plane_push_attempts (account_id, plane_push_id, runtime, kind, attempt_no, finished_at, outcome, created_at) SELECT account_id, id, 'sandbox', 'push', n, now(), 'base_diverged', now() - interval '1 hour' FROM plane_pushes, generate_series(2, 3) n WHERE work_item_id = $1", [A.workItemId])],
      ["the automatic start that launched it no longer holds", async () => {
        // The record says the dial launched it and no person pressed since; nothing now lets the product start it again by itself.
        await admin.query("INSERT INTO audit_log (account_id, actor, action, payload) VALUES ($1, 'policy', 'child_launch.dial', $2::jsonb)", [A.accountId, JSON.stringify({ child_id: A.workItemId })]);
      }],
      ["the spending question was answered stop", async () => {
        const ask = (await admin.query(
          `INSERT INTO decision_asks (account_id, work_item_id, decision_type, options, proposed, rationale, input_trust_classes, answer_due_at, timeout_outcome)
           VALUES ($1, $2, 'spend_past_envelope', '[{"id":"raise_limit","label":"Raise"},{"id":"stop_item","label":"Stop"}]', 'stop_item', 'why', '[]', now() + interval '1 day', 'stop_and_flag') RETURNING id`, [A.accountId, A.workItemId])).rows[0].id;
        await admin.query("UPDATE decision_asks SET state = 'answered', answered_option = 'stop_item', answered_by = $2, answered_at = now() WHERE id = $1", [ask, A.userId]);
      }],
    ])("no round is due while %s", async (_why, hold) => {
      await firstRefused();
      await setStage("pr_opened");
      expect(await due()).toEqual(refusals);
      await hold();
      expect(await due()).toBeNull();
    });

    it("a fix round refused by the scan again goes to Needs a person, and the notice names place and rule key only", async () => {
      await firstRefused();
      const run = await fixRound();
      expect((await askToken(run)).status).toBe(200);
      expect((await report(run, refusedReport)).status).toBe(200);
      expect(await stageOf()).toBe("needs_human");
      expect(await moves()).toEqual([{ from_stage: "changes_requested", source_ref: `build_failed:scan_refused:${run.id}` }]);
      const shown = (await activityAs("owner")).notice;
      expect(shown).toMatchObject({ kind: "needs_human" });
      expect(JSON.stringify(shown)).toContain("apps/a.ts:333 (pricing.example.outputUsd)");
      expect(JSON.stringify(await notice())).not.toContain("pricing.example");
      expect((shown as { reason: string }).reason).toContain(PUBLIC_CHANGE_REFUSAL_REASON.scan_refused);
    });

    it("a fix round that added nothing (no_change) halts too, and the record keeps the refusal", async () => {
      await firstRefused();
      const run = await fixRound();
      expect((await report(run, { phase: "no_change" })).status).toBe(200);
      expect(await stageOf()).toBe("needs_human");
      expect(await moves()).toEqual([{ from_stage: "changes_requested", source_ref: `build_failed:scan_refused:${run.id}` }]);
      expect(await planeRow()).toMatchObject({ state: "refused", code: "scan_refused", refusals });
    });

    it("with no push attempt left the fix round is refused a token, and the item halts with the scan's refusal kept", async () => {
      await firstRefused();
      for (const n of [2, 3]) await admin.query("INSERT INTO plane_push_attempts (account_id, plane_push_id, runtime, kind, attempt_no, finished_at, outcome) SELECT account_id, id, 'sandbox', 'push', $2, now(), 'scan_refused' FROM plane_pushes WHERE work_item_id = $1", [A.workItemId, n]);
      const run = await fixRound();
      const token = await askToken(run);
      expect(token.status).toBe(409);
      // What the hook sends for a token refusal outside its closed list.
      expect((await report(run, { phase: "refused", code: "public_unavailable" })).status).toBe(200);
      expect(await stageOf()).toBe("needs_human");
      expect(await moves()).toEqual([{ from_stage: "changes_requested", source_ref: `build_failed:scan_refused:${run.id}` }]);
      expect(await planeRow()).toMatchObject({ state: "refused", code: "scan_refused", refusals });
    });

    it("a refusal from before a Build again is not this build's: its first fix round does not halt early", async () => {
      await firstRefused();
      await admin.query("INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'needs_human', 'in_progress', now(), 'control_plane', 'build:again')", [A.accountId, A.workItemId]);
      const run = await fixRound();
      expect((await askToken(run)).status).toBe(200);
      expect((await report(run, refusedReport)).status).toBe(200);
      expect(await stageOf()).toBe("changes_requested");
      expect(await moves()).toEqual([]);
    });

    it("a fix round whose change clears the scan publishes: the pull request is opened and nothing halts", async () => {
      await firstRefused();
      const run = await fixRound();
      expect((await askToken(run)).status).toBe(200);
      expect((await report(run, { phase: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9 })).status).toBe(200);
      expect(await planeRow()).toMatchObject({ state: "pr_opened", pr_number: 9 });
      expect(await stageOf()).toBe("changes_requested");
      expect(await moves()).toEqual([]);
    });

    describe("the round started as the automatic scan round", () => {
      const ISSUE = 42;
      /** A plan figure of the fixture plan. It is in the first run's closing note and in the stored entry, so it must not be told to the round. */
      const FIGURE = 4321.75;
      let prompts: string[];
      let runs: Array<{ id: string; generation: number }>;
      const who = () => ({ accountId: A.accountId, userId: A.userId, workItemId: A.workItemId, haltEpoch: 0 });
      const advance = () =>
        createAdvanceModule(writerPool, {
          starter: {
            start: async (input: { prompt: string }) => {
              prompts.push(input.prompt);
              const run = await claimedRun({ continues: {} });
              runs.push(run);
              return { runId: run.id };
            },
          },
          resolveRunSeat: async () => ({ ok: true, seat: { product: "team", roleCard: "card", model: "m" } }),
          startAdvance: async () => undefined,
          triage: null,
          registry: {},
          fixHeads: upToDateHeads(HEAD),
          review: { load: async () => ({ ok: false, reason: "no_spec" }) },
        } as unknown as AdvanceModuleDeps);
      const request = () => ({
        issue: ISSUE, headSha: HEAD, round: 1, actionId: randomUUID(), reviewer: "acceptance" as const, scan: true as const, pr: { number: 41, branch: `fx/issue-${ISSUE}` },
        prompt: buildFixPrompt({ owner: "acme", name: "widgets", issue: ISSUE, branch: `fx/issue-${ISSUE}`, pr: 41, headSha: HEAD, version: 1, spec: "SPEC: show totals.", findings: [], runtime: "runner", publishRefused: true }),
      });

      async function refusedOnce(): Promise<void> {
        prompts = [];
        runs = [];
        await admin.query("UPDATE work_items SET gh_number = $2, stage = 'in_progress' WHERE id = $1", [A.workItemId, ISSUE]);
        // The seeded account's own run is still live; a fix round is refused while any executor is.
        await admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE work_item_id = $1", [A.workItemId]);
        const spec = (await admin.query("INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, 'spec', encode(sha256(convert_to('spec', 'UTF8')), 'hex'), 'system') RETURNING id", [A.accountId, A.workItemId])).rows[0].id as string;
        await pair();
        await stamp();
        const first = await claimedRun({ specVersionId: spec });
        expect((await askToken(first)).status).toBe(200);
        expect((await report(first, refusedReport)).status).toBe(200);
        await admin.query("UPDATE agent_runs SET status = 'succeeded', cc_session_id = 'cc-1', envelope = $2::jsonb WHERE id = $1", [first.id, JSON.stringify({ verdict: "done", summary: `set the price to ${FIGURE}` })]);
        await admin.query("UPDATE plane_pushes SET refusals = jsonb_set(refusals, '{0}', (refusals -> 0) || $2::jsonb) WHERE work_item_id = $1", [A.workItemId, JSON.stringify({ value: String(FIGURE) })]);
        await setStage("pr_opened");
      }
      /** The build's publish is refused, then the scan round is started on the runner. */
      async function scanRound(): Promise<{ id: string; generation: number }> {
        await refusedOnce();
        const out = await advance().advanceStartFix(who(), request());
        expect(out).toEqual({ ok: true, runId: expect.any(String) });
        return runs[0]!;
      }
      const nothingMore = async () => {
        expect(await advance().advanceStartFix(who(), request())).toMatchObject({ ok: false });
        expect(await advance().advanceStartRun({ accountId: A.accountId, workItemId: A.workItemId, haltEpoch: 0, step: `review:${HEAD}:code-reviewer`, role: "code-reviewer", prompt: "p", clone: true, headSha: HEAD })).toEqual({ ok: false, reason: "publish_halted" });
        expect(runs).toHaveLength(1);
      };

      it("starts on a runner_local item, and its prompt carries the list and no figure", async () => {
        await scanRound();
        expect((await admin.query("SELECT execution_mode FROM repos WHERE id = $1", [A.repoId])).rows[0].execution_mode).toBe("runner_local");
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain("apps/a.ts:333: pricing.example.outputUsd");
        expect(prompts[0]).toContain("SPEC: show totals.");
        expect(prompts[0]).not.toContain(String(FIGURE));
        expect(prompts[0]).not.toContain("set the price");
        expect(await stageOf()).toBe("changes_requested");
      });

      it("the reviewers' own fix round started while it is still due is told the list as well, and no second round follows", async () => {
        await refusedOnce();
        const out = await advance().advanceStartFix(who(), { ...request(), scan: undefined, failingRunId: runs[0]?.id ?? randomUUID(), prompt: "REVIEWER FINDINGS: the label is wrong" });
        expect(out).toEqual({ ok: true, runId: expect.any(String) });
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain("the label is wrong");
        expect(prompts[0]).toContain("apps/a.ts:333: pricing.example.outputUsd");
        expect(prompts[0]).not.toContain("set the price");
        expect(await advance().advanceStartFix(who(), request())).toMatchObject({ ok: false });
        expect(runs).toHaveLength(1);
      });

      // An approved item's rounds pass the D#7 gate first, on a login of their own. This round comes before any review, so the run it hangs on is the build.
      describe("an approved item: the gate before that round", () => {
        const answerAs = () => ({ pool: receiptPool, principal: { accountId: A.accountId, userId: A.userId } });
        const gate = (personFiled = false) =>
          createAdvanceModule(writerPool, { registry: {}, triage: null, startAdvance: async () => undefined, resolveRunSeat: async () => ({ ok: true }), fixGate: createFixGate(receiptPool) } as unknown as AdvanceModuleDeps)
            .advanceFixGate(who(), { personFiled });
        const receipts = async () => (await admin.query("SELECT actor, sub_item_key, run_id FROM decision_receipts WHERE work_item_id = $1", [A.workItemId])).rows;
        const newestBuild = async () => (await admin.query("SELECT id FROM agent_runs WHERE work_item_id = $1 AND role = 'executor' AND status = 'succeeded' ORDER BY COALESCE(ended_at, created_at) DESC, id DESC LIMIT 1", [A.workItemId])).rows[0]!.id as string;
        async function approvedAndRefused(dial?: "ask"): Promise<void> {
          await refusedOnce();
          await withTenant(appPool, A.accountId, A.userId, (c) => c.query("SELECT work_item_approval_record($1::uuid, 'work_item_approve')", [A.workItemId]));
          if (dial) await admin.query("INSERT INTO decision_settings (account_id, repo_id, decision_type, disposition, preset, version, changed_by) VALUES ($1, $2, 'launch_sub_item', $3, 'balanced', 1, $4)", [A.accountId, A.repoId, dial, A.userId]);
        }
        /** The round then runs and its change is published. */
        async function roundPublishes(): Promise<void> {
          expect(await advance().advanceStartFix(who(), request())).toEqual({ ok: true, runId: expect.any(String) });
          const run = runs[0]!;
          expect((await askToken(run)).status).toBe(200);
          expect((await report(run, { phase: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9 })).status).toBe(200);
          expect(await planeRow()).toMatchObject({ state: "pr_opened", pr_number: 9 });
        }

        it("by the default setting: the round starts, its receipt on the build whose publish was refused, and the second publish goes out", async () => {
          await approvedAndRefused();
          const build = await newestBuild();
          expect(await gate()).toMatchObject({ proceed: true });
          expect(await receipts()).toEqual([{ actor: "policy", sub_item_key: "fix-1", run_id: build }]);
          await roundPublishes();
        });

        it("set to ask: one question, the person's answer, and the round starts", async () => {
          await approvedAndRefused("ask");
          expect(await gate()).toMatchObject({ proceed: false, reason: "asked" });
          const asks = (await admin.query("SELECT id, run_id FROM decision_asks WHERE work_item_id = $1 AND decision_type = 'launch_sub_item' AND state = 'open'", [A.workItemId])).rows;
          expect(asks).toEqual([{ id: expect.any(String), run_id: await newestBuild() }]);
          await answerAsk(answerAs(), { askId: asks[0]!.id, choice: FIX_ASK_START });
          expect(await gate()).toMatchObject({ proceed: true, how: "already_decided" });
          await roundPublishes();
        });

        it("a person can also approve the round itself", async () => {
          await approvedAndRefused("ask");
          await approveSubItem(answerAs(), { workItemId: A.workItemId, key: "fix-1" });
          expect(await receipts()).toEqual([{ actor: A.userId, sub_item_key: "fix-1", run_id: await newestBuild() }]);
          await roundPublishes();
        });

        it("a planned part: the same, under the parent's approval", async () => {
          const f = await plannedFixture(admin, appPool, { dial: null, weeklyUsd: null });
          A = { ...f.t, workItemId: f.kids.api! };
          await admin.query("UPDATE repos SET execution_mode = 'runner_local', gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [A.repoId]);
          key = newKey();
          runner = await insertRunner(admin, A.accountId, A.userId, { jwk: key.jwk, jkt: key.jkt, credentialMode: "api_key" });
          await admin.query("UPDATE runners SET allowed_repo_ids = $2::uuid[], allowed_roles = '{}' WHERE id = $1", [runner, [A.repoId]]);
          await admin.query("UPDATE work_items SET gh_number = $2 WHERE id = $1", [f.parent, ISSUE]);
          await setStage("in_progress");
          prompts = [];
          runs = [];
          await pair();
          await stamp();
          const first = await claimedRun({ specVersionId: f.specV1 });
          expect((await askToken(first)).status).toBe(200);
          expect((await report(first, refusedReport)).status).toBe(200);
          await admin.query("UPDATE agent_runs SET status = 'succeeded', cc_session_id = 'cc-1' WHERE id = $1", [first.id]);
          await setStage("pr_opened");

          expect(await gate()).toMatchObject({ proceed: true });
          expect(await receipts()).toEqual([{ actor: "policy", sub_item_key: "fix-1", run_id: first.id }]);
          const identity = await withTenant(writerPool, A.accountId, (c) => resolveBuildIdentity(c, A.accountId, A.workItemId, "start"));
          if (!identity.ok) throw new Error(identity.reason);
          const out = await advance().advanceStartFix(who(), { ...request(), pr: { number: 41, branch: identity.identity.branch } });
          expect(out).toEqual({ ok: true, runId: expect.any(String) });
          expect((await askToken(runs[0]!)).status).toBe(200);
          expect((await report(runs[0]!, { phase: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9 })).status).toBe(200);
          expect(await planeRow()).toMatchObject({ state: "pr_opened", pr_number: 9 });
        });

        it("with no succeeded executor run there is nothing to hang it on: blocked, and nothing is written", async () => {
          await approvedAndRefused();
          await admin.query("UPDATE agent_runs SET status = 'failed' WHERE work_item_id = $1 AND role = 'executor'", [A.workItemId]);
          expect(await gate()).toMatchObject({ proceed: false, reason: "blocked", blockedBy: "no_anchor_run" });
          expect(await receipts()).toEqual([]);
        });
      });

      it.skipIf(!hasPlanScan)("its whole assembled prompt passes the platform's plan-data scan", async () => {
        await scanRound();
        expect(planScanStatus(`price $${FIGURE}`, FIGURE)).toBe(1);
        expect(planScanStatus(prompts[0]!, FIGURE)).toBe(0);
      });

      it("a round that changed nothing halts, with no further run", async () => {
        const run = await scanRound();
        expect((await report(run, { phase: "no_change" })).status).toBe(200);
        expect(await moves()).toEqual([{ from_stage: "changes_requested", source_ref: `build_failed:scan_refused:${run.id}` }]);
        await nothingMore();
      });

      it("a round refused again halts, with no further run", async () => {
        const run = await scanRound();
        expect((await askToken(run)).status).toBe(200);
        expect((await report(run, refusedReport)).status).toBe(200);
        expect(await moves()).toEqual([{ from_stage: "changes_requested", source_ref: `build_failed:scan_refused:${run.id}` }]);
        await nothingMore();
      });

      it("a round whose change clears the scan goes on to publish", async () => {
        const run = await scanRound();
        expect((await askToken(run)).status).toBe(200);
        expect((await report(run, { phase: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9 })).status).toBe(200);
        expect(await planeRow()).toMatchObject({ state: "pr_opened", pr_number: 9 });
        expect(await stageOf()).toBe("changes_requested");
        expect(await moves()).toEqual([]);
      });
    });

    it("a fix round refused for another reason is left as it was", async () => {
      await firstRefused();
      const run = await fixRound();
      expect((await askToken(run)).status).toBe(200);
      expect((await report(run, { phase: "refused", code: "push_failed" })).status).toBe(200);
      expect(await stageOf()).toBe("changes_requested");
      expect(await moves()).toEqual([]);
    });
  });
  describe("the pairing route (D#598 P1f-2b)", () => {
    // The digest of acme/widgets-public with globs ["docs/ops/"] and no rule paths, computed outside this code:
    //   printf '%s' '["acme/widgets-public",["docs/ops/"],null,null]' | sha256sum
    const PLAIN = "0b3654573286a23ed56daef0a50f90a3baee835cae43d146654316cb6d2c8046";
    // And with globs ["docs/ops/","scripts/private/"], identifier rules "rules/ids.txt" and plan-data rules "rules/plan.json":
    //   printf '%s' '["acme/widgets-public",["docs/ops/","scripts/private/"],"rules/ids.txt","rules/plan.json"]' | sha256sum
    const FULL = "76845459453f9a88ccb656f0d4d986c666aaa7d6d01da0a35333078dae3606a3";
    const fullPairing = (over: { code_repo?: string; globs?: string[]; ids?: string | null; plan?: string | null } = {}) =>
      admin.query(
        `INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs, identifier_rules_path, plan_data_rules_path) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (repo_id) DO UPDATE SET code_repo = EXCLUDED.code_repo, overlay_globs = EXCLUDED.overlay_globs, identifier_rules_path = EXCLUDED.identifier_rules_path, plan_data_rules_path = EXCLUDED.plan_data_rules_path`,
        [A.repoId, A.accountId, over.code_repo ?? "acme/widgets-public", over.globs ?? ["docs/ops/", "scripts/private/"], over.ids === undefined ? "rules/ids.txt" : over.ids, over.plan === undefined ? "rules/plan.json" : over.plan],
      );
    async function readyFull(): Promise<{ id: string; generation: number }> {
      await fullPairing();
      await stamp();
      return claimedRun();
    }
    const spent = async () => ({ attempts: (await attempts()).length, mints: github.mints.length, asked: github.asked.length });

    it("answers a valid signed request 200, no-store, with the row and its digest; the digest equals the stamp and the independently computed value; GitHub sees nothing and no attempt row is written", async () => {
      const run = await ready();
      const res = await askPairing(run);
      expect(res.status).toBe(200);
      expect(res.headers).toMatchObject({ "cache-control": "no-store" });
      expect(res.body).toEqual({ code_repo: "acme/widgets-public", overlay_globs: ["docs/ops/"], identifier_rules_path: null, plan_data_rules_path: null, pairing_digest: PLAIN });
      expect(PlanePushPairingReply.safeParse(res.body).success).toBe(true);
      expect((await planeRow()).pairing_digest).toBe(PLAIN);
      expect(github.mints).toEqual([]);
      expect(github.asked).toEqual([]);
      expect(await attempts()).toEqual([]);
    });

    it("reads the whole row, rule paths included, and the reply parses (the digest recomputes)", async () => {
      const run = await readyFull();
      const res = await askPairing(run);
      expect(res.status).toBe(200);
      const reply = PlanePushPairingReply.parse(res.body);
      expect(reply).toMatchObject({ overlay_globs: ["docs/ops/", "scripts/private/"], identifier_rules_path: "rules/ids.txt", plan_data_rules_path: "rules/plan.json" });
      expect(reply.pairing_digest).toBe((await planeRow()).pairing_digest);
      expect(reply.pairing_digest).toBe(FULL);
    });

    it("can be asked again and again (the hook asks twice by design), while the same signed request replayed is 409 nonce_reused and a spent lease is not extended", async () => {
      const run = await ready();
      const before = await leaseEnd(run.id);
      const nonce = randomBytes(16).toString("base64url");
      expect((await askPairing(run, nonce)).status).toBe(200);
      expect((await askPairing(run)).status).toBe(200);
      expect((await askPairing(run)).status).toBe(200);
      const replay = await askPairing(run, nonce);
      expect(replay.status).toBe(409);
      expect(replay.body).toMatchObject({ error: { code: "nonce_reused" } });
      expect(await leaseEnd(run.id)).toBe(before);
      expect(await attempts()).toEqual([]);
    });

    it("a stale generation, an unknown run, an expired lease and a finished run are the 409 stop a heartbeat gives, with the lease's expiry unchanged", async () => {
      const run = await ready();
      const before = await leaseEnd(run.id);
      const stale = await askPairing({ id: run.id, generation: run.generation + 1 });
      expect(stale.status).toBe(409);
      expect(StopReply.parse(stale.body)).toEqual({ continue: false, reason: "stale_generation" });
      expect((await askPairing({ id: randomUUID(), generation: 1 })).body).toEqual({ continue: false, reason: "stale_generation" });
      clock = before + 1000;
      expect((await askPairing(run)).body).toEqual({ continue: false, reason: "lease_expired" });
      clock = T0;
      expect(await leaseEnd(run.id)).toBe(before);
      await admin.query(`UPDATE agent_runs SET status = 'cancelled' WHERE id = $1`, [run.id]);
      expect((await askPairing(run)).body).toEqual({ continue: false, reason: "run_terminal" });
      expect(STOP_REASONS).toContain("run_terminal");
    });

    it("is 403 not_paired for a run that is not an executor's and for an item with no record", async () => {
      await pair();
      await stamp();
      const reviewer = await claimedRun({ role: "code-reviewer" });
      const res = await askPairing(reviewer);
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ error: { code: "not_paired" } });
      await admin.query(`UPDATE agent_runs SET status = 'cancelled' WHERE id = $1`, [reviewer.id]);
      await admin.query("DELETE FROM plane_pushes WHERE work_item_id = $1", [A.workItemId]);
      const bare = await claimedRun();
      const none = await askPairing(bare);
      expect(none.status).toBe(403);
      expect(none.body).toMatchObject({ error: { code: "not_paired" } });
    });

    it("another account's run id is a stop, not a pairing", async () => {
      const run = await ready();
      const other = await seedAccount(admin, randomUUID());
      const foreign = await toResponse(() => planePushPairingRun(deps(), signed(key, PLANE_PUSH_PAIRING_PATH, { run_id: other.workItemId, lease_generation: run.generation }, { created: created() })));
      expect(foreign.status).toBe(409);
      expect(foreign.body).toEqual({ continue: false, reason: "stale_generation" });
    });

    describe("after the build started, each edit is 409 pairing_changed with no pairing in the body", () => {
      const cases: Array<[string, () => Promise<unknown>]> = [
        ["a glob added", () => fullPairing({ globs: ["docs/ops/", "scripts/private/", "extra/"] })],
        ["a glob removed", () => fullPairing({ globs: ["docs/ops/"] })],
        ["the order of globs changed", () => fullPairing({ globs: ["scripts/private/", "docs/ops/"] })],
        ["a rule path changed", () => fullPairing({ ids: "rules/other.txt" })],
        ["a rule path cleared", () => fullPairing({ plan: null })],
        ["code_repo changed to a different repo", () => fullPairing({ code_repo: "acme/another-public" })],
        ["the pairing row deleted", () => admin.query("DELETE FROM repo_pairing WHERE repo_id = $1", [A.repoId])],
      ];
      it.each(cases)("%s", async (_label, edit) => {
        const run = await readyFull();
        expect((await askPairing(run)).status).toBe(200);
        await edit();
        const res = await askPairing(run);
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ error: { code: "pairing_changed" } });
        for (const field of ["overlay_globs", "docs/ops", "scripts/private", "rules/", "acme/"]) expect(JSON.stringify(res.body), field).not.toContain(field);
        expect(await attempts()).toEqual([]);
        expect(github.mints).toEqual([]);
      });

      it("changing only the letter case of code_repo still answers 200 (the digest case-folds the repo name)", async () => {
        const run = await readyFull();
        await fullPairing({ code_repo: "ACME/Widgets-Public" });
        const res = await askPairing(run);
        expect(res.status).toBe(200);
        expect(PlanePushPairingReply.parse(res.body).code_repo).toBe("ACME/Widgets-Public");
      });

      it("an edit between the first and the second call is seen by the second, and putting the pairing back makes it 200 again (derived from the row each time)", async () => {
        const run = await readyFull();
        expect((await askPairing(run)).status).toBe(200);
        await fullPairing({ globs: ["docs/ops/"] });
        expect((await askPairing(run)).status).toBe(409);
        await fullPairing();
        expect((await askPairing(run)).status).toBe(200);
      });

      it("the token route says the same, spends no attempt and mints nothing", async () => {
        const run = await readyFull();
        await fullPairing({ globs: ["docs/ops/"] });
        const before = await spent();
        const res = await askToken(run);
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ error: { code: "pairing_changed" } });
        expect(await spent()).toEqual(before);
      });
    });
  });

  describe("the report echoes the pairing digest (D#598 P1f-2b)", () => {
    async function granted() {
      const run = await ready();
      expect((await askToken(run)).status).toBe(200);
      return run;
    }

    it.each(["pushed", "pr_failed", "pr_opened"])("a %s report without pairing_digest is 400 and records nothing", async (phase) => {
      const run = await granted();
      const res = await report(run, { phase, head_sha: HEAD, tip_sha: TIP, ...(phase === "pr_opened" ? { pr_number: 9 } : {}), pairing_digest: undefined });
      expect(res.status).toBe(400);
      expect((await planeRow()).state).toBe("building");
      expect(github.asked).toEqual([]);
    });

    it.each(["pushed", "pr_failed", "pr_opened"])("a %s report with a digest that differs from the stamp records refused / report_mismatch, stores no branch, sha or pull request, and GitHub is not asked", async (phase) => {
      const run = await granted();
      const res = await report(run, { phase, head_sha: HEAD, tip_sha: TIP, ...(phase === "pr_opened" ? { pr_number: 9 } : {}), pairing_digest: "e".repeat(64) });
      expect(res.status).toBe(200);
      expect(await planeRow()).toMatchObject({ state: "refused", code: "report_mismatch", head_sha: null, tip_sha: null, pr_number: null, pr_url: null });
      expect((await attempts())[0]).toMatchObject({ outcome: "report_mismatch" });
      expect(github.asked).toEqual([]);
    });

    it("with the stamped digest it records as before, and a pairing edited after the token does not change that (the stamp is what a report is compared with)", async () => {
      const run = await granted();
      await pair(["docs/ops/", "scripts/private/", "later/"]);
      expect((await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP })).status).toBe(200);
      expect(await planeRow()).toMatchObject({ state: "pushed", head_sha: HEAD, tip_sha: TIP });
      expect((await report(run, { phase: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9 })).status).toBe(200);
      expect(await planeRow()).toMatchObject({ state: "pr_opened", pr_number: 9 });
    });
  });

  describe("a fix round updates the open public pull request (FIXROUND-REPUBLISH R2-c1)", () => {
    const BASE = "c".repeat(40);
    const NEW_HEAD = "d".repeat(40);
    const NEW_TIP = "e".repeat(40);
    /** A paired item whose first publication is done: its public pull request is open and the stamp is the head the platform pushed. */
    async function open(): Promise<void> {
      await pair();
      await stamp();
      await admin.query("UPDATE plane_pushes SET state = 'pr_opened', head_sha = $2, tip_sha = $3, pr_number = 9, pr_url = 'https://github.com/acme/widgets-public/pull/9' WHERE work_item_id = $1", [A.workItemId, HEAD, TIP]);
      await admin.query("UPDATE work_items SET stage = 'changes_requested' WHERE id = $1", [A.workItemId]);
    }
    const stageOf = async () => (await admin.query("SELECT stage FROM work_items WHERE id = $1", [A.workItemId])).rows[0].stage as string;
    const facts = async () => (await admin.query("SELECT kind, code FROM work_item_driver_events WHERE work_item_id = $1 ORDER BY seq", [A.workItemId])).rows;
    const finish = (id: string) => admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE id = $1", [id]);

    it("a fix round signed with a base is granted a token that names the head the platform pushed, as an attempt of its own kind", async () => {
      await open();
      const run = await claimedRun({ continues: { baseSha: BASE } });
      const res = await askToken(run);
      expect(res.status).toBe(200);
      expect(PlanePushTokenReply.parse(res.body).replaces_head).toBe(HEAD);
      const [attempt, ...rest] = await attempts();
      expect(rest).toEqual([]);
      expect(attempt).toMatchObject({ run_id: run.id, kind: "fix_round", attempt_no: 1 });
    });

    it("D#598 P1g-3a: after a confirmed Replace the token names the head the person was shown (no runner capability needed), and a round with no authorization still names the stamp", async () => {
      await open();
      const SHOWN = "b".repeat(40);
      await admin.query("UPDATE plane_pushes SET replace_authorized_head = $2 WHERE work_item_id = $1", [A.workItemId, SHOWN]);
      const first = await claimedRun({ continues: { baseSha: BASE } });
      const res = await askToken(first);
      expect(res.status).toBe(200);
      expect(PlanePushTokenReply.parse(res.body).replaces_head).toBe(SHOWN);
      await finish(first.id);
      await admin.query("UPDATE plane_pushes SET replace_authorized_head = NULL WHERE work_item_id = $1", [A.workItemId]);
      const again = await askToken(await claimedRun({ continues: { baseSha: BASE } }));
      expect(PlanePushTokenReply.parse(again.body).replaces_head).toBe(HEAD);
    });

    describe("a Keep that arrives during a round whose lease is on the person's head (D#598 P1g-3a)", () => {
      const THEIRS = "7".repeat(40);
      const person = { accountId: () => A.accountId, userId: () => A.userId };
      /** A person pushed, the request was raised, and they confirmed Replace: the round's lease is on their head. Returns the request id. */
      async function replaced(): Promise<string> {
        await open();
        const [req] = await withTenant(appPool, A.accountId, async (c) => {
          const raised = await raiseBranchPushedByPerson(c, { workItemId: A.workItemId, seenHead: THEIRS });
          return raised.kind === "not_applicable" ? [] : [raised.request];
        });
        await replaceBranch({ pool: appPool }, { accountId: person.accountId(), userId: person.userId(), id: req!.id, shownHead: THEIRS });
        return req!.id;
      }
      const keep = (id: string) => keepBranch({ pool: appPool }, { accountId: person.accountId(), userId: person.userId(), id });

      it("between the grant and the token: no token is handed out, the attempt ends with a fixed code, nothing is pushed, and Keep's managed state stands with the stamp untouched", async () => {
        const id = await replaced();
        duringMint = async () => void (await keep(id));
        const run = await claimedRun({ continues: { baseSha: BASE } });
        const res = await askToken(run);
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ error: { code: "branch_managed_by_person" } });
        expect(res.body).not.toHaveProperty("token");
        // The token that had been minted was revoked, never issued; the attempt is finished and says why.
        expect(revoked).toEqual([TOKEN]);
        const [attempt] = await attempts();
        expect(attempt).toMatchObject({ kind: "fix_round", token_issued_at: null, outcome: "managed_after_grant" });
        expect(attempt.finished_at).toBeInstanceOf(Date);
        expect(await planeRow()).toMatchObject({ state: "managed_by_person", head_sha: HEAD, replace_authorized_head: null });
        expect((await planeRow()).managed_by_person_at).not.toBeNull();
        // The row is the person's now: a second request for the same run is told there is nothing to push to, and nothing is minted.
        expect((await askToken(run)).body).toMatchObject({ error: { code: "not_paired" } });
        expect(github.mints).toHaveLength(1);
      });

      it("a spent authorization between the grant and the token (the branch was put back) refuses the token the same way, with its own fixed code: nothing is pushed", async () => {
        await replaced();
        duringMint = async () => void (await admin.query("UPDATE plane_pushes SET replace_authorized_head = NULL WHERE work_item_id = $1", [A.workItemId]));
        const res = await askToken(await claimedRun({ continues: { baseSha: BASE } }));
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ error: { code: "update_lease_changed" } });
        expect(revoked).toEqual([TOKEN]);
        expect((await attempts())[0]).toMatchObject({ token_issued_at: null, outcome: "lease_changed_after_grant" });
        expect(await planeRow()).toMatchObject({ state: "pr_opened", head_sha: HEAD });
      });

      it("after the token: the push lands, the update is recorded on the managed row with its new head and a fixed-code event, and the managed line names both commits", async () => {
        const id = await replaced();
        const run = await claimedRun({ continues: { baseSha: BASE } });
        const res = await askToken(run);
        expect(res.status).toBe(200);
        expect(PlanePushTokenReply.parse(res.body).replaces_head).toBe(THEIRS);
        await keep(id);
        expect((await report(run, { phase: "updated", head_sha: NEW_HEAD, tip_sha: NEW_TIP, branch: (await planeRow()).branch })).status).toBe(200);
        expect(await planeRow()).toMatchObject({ state: "managed_by_person", head_sha: NEW_HEAD, tip_sha: NEW_TIP, replace_authorized_head: null });
        expect((await planeRow()).managed_by_person_at).not.toBeNull();
        expect((await attempts())[0]).toMatchObject({ outcome: "updated" });
        const events = (await admin.query("SELECT payload FROM run_events WHERE run_id = $1 AND kind = 'plane.updated_after_keep'", [run.id])).rows;
        expect(events).toEqual([{ payload: { code: "updated_after_keep", head: NEW_HEAD, replaced: THEIRS } }]);
        const [line] = (await withTenant(appPool, A.accountId, (c) => listSetupRequests(c, { state: "needs_you" }))).requests;
        const said = statusSentence(line!, { checksAvailable: false })!;
        expect(said).toContain("before your Keep was seen");
        expect(said).toContain(THEIRS.slice(0, 7));
        expect(said).toContain(NEW_HEAD.slice(0, 7));
      });

      it("a Replace that nobody answered with Keep is unchanged: the token is issued, the update lands, the authorization is spent and the row stays open", async () => {
        await replaced();
        const run = await claimedRun({ continues: { baseSha: BASE } });
        expect((await askToken(run)).status).toBe(200);
        expect((await report(run, { phase: "updated", head_sha: NEW_HEAD, tip_sha: NEW_TIP, branch: (await planeRow()).branch })).status).toBe(200);
        expect(await planeRow()).toMatchObject({ state: "pr_opened", head_sha: NEW_HEAD, replace_authorized_head: null, managed_by_person_at: null });
        expect((await admin.query("SELECT 1 FROM run_events WHERE run_id = $1 AND kind = 'plane.updated_after_keep'", [run.id])).rowCount).toBe(0);
      });
    });

    it("every fix round has its attempt: the three of a first publish are not a limit on them, and they are numbered on their own", async () => {
      await open();
      for (let round = 1; round <= 5; round++) {
        const run = await claimedRun({ continues: { baseSha: BASE } });
        expect((await askToken(run)).status, `round ${round}`).toBe(200);
        await finish(run.id);
      }
      expect((await attempts()).map((a) => [a.kind, a.attempt_no])).toEqual([1, 2, 3, 4, 5].map((n) => ["fix_round", n]));
    });

    it("a fix round with no signed base is refused republish_base_missing: no token is minted, no attempt is spent", async () => {
      await open();
      const run = await claimedRun({ continues: {} });
      const res = await askToken(run);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: { code: "republish_base_missing" } });
      expect(github.mints).toEqual([]);
      expect(await attempts()).toEqual([]);
    });

    it("D#598 P1g-1: a closed or merged public pull request, or a pairing that is off, is refused at the token in words: no token minted, no attempt, the item paused with the fixed sentence", async () => {
      const cases: Array<[string, string, string, string]> = [
        ["push row merged", "UPDATE plane_pushes SET state = 'pr_merged' WHERE work_item_id = $1", "republish_pr_merged", "Public PR already merged"],
        ["push row closed", "UPDATE plane_pushes SET state = 'pr_closed' WHERE work_item_id = $1", "republish_pr_closed", "Public PR closed"],
        ["item merged", "UPDATE work_items SET stage = 'merged' WHERE id = $1", "republish_pr_merged", "Public PR already merged"],
        ["item closed unmerged", "UPDATE work_items SET stage = 'closed_unmerged' WHERE id = $1", "republish_pr_closed", "Public PR closed"],
      ];
      for (const [name, sql, code, words] of cases) {
        await admin.query("DELETE FROM work_item_driver_events WHERE work_item_id = $1", [A.workItemId]);
        await admin.query("DELETE FROM plane_pushes WHERE work_item_id = $1", [A.workItemId]);
        await open();
        await admin.query(sql, [A.workItemId]);
        const run = await claimedRun({ continues: { baseSha: BASE } });
        const res = await askToken(run);
        expect(res.status, name).toBe(409);
        expect(res.body, name).toMatchObject({ error: { code } });
        expect(await facts(), name).toEqual([{ kind: "escalated", code }]);
        expect(FIX_ROUND_STOP_SENTENCE[code]!.startsWith(words), name).toBe(true);
        await finish(run.id);
      }
      expect(github.mints).toEqual([]);
      expect(await attempts()).toEqual([]);
    });

    // D#6 REPUBLISH-CLOSED-PR: the token path reads the pull request's live state per grant. Order: the lease fence, then the read (a fenced, finished or already-granted request makes none), then the grant.
    // A closed or merged pull request is recorded like the stored-state stops; a read that fails or cannot say is 503 `public_unavailable` with nothing recorded, spent or refused.
    describe("D#6 REPUBLISH-CLOSED-PR: the live pull request read at the token", () => {
      const SHOWN = "b".repeat(40);
      const PERSON = "7".repeat(40);
      type Live = "open" | "closed" | "merged" | "unknown" | "throws";
      let answer: Live;
      const asked: Array<{ codeRepo: string; number: number }> = [];
      beforeEach(() => {
        answer = "open";
        asked.length = 0;
        livePr = async (i) => {
          asked.push({ codeRepo: i.codeRepo, number: i.number });
          if (answer === "throws") throw new Error("GitHub 503");
          return answer;
        };
      });
      afterEach(() => {
        livePr = undefined;
      });
      const capable = () => admin.query("INSERT INTO runner_capabilities (runner_id, account_id, capabilities) VALUES ($1, $2, $3::text[]) ON CONFLICT (runner_id) DO UPDATE SET capabilities = EXCLUDED.capabilities", [runner, A.accountId, ["tip_publish_v1"]]);
      const mark = (id: string) => withTenant(writerPool, A.accountId, (c) => insertRunEvent(c, A.accountId, id, RUNNER_REPLACE_ROUND_KIND, {}));
      const openRequests = async () => (await admin.query("SELECT seen_head FROM setup_requests WHERE account_id = $1 AND kind = 'branch_pushed_by_person' AND state = 'open'", [A.accountId])).rows;
      const untouched = async () => {
        expect(await facts()).toEqual([]);
        expect(await attempts()).toEqual([]);
        expect(github.mints).toEqual([]);
        expect(await planeRow()).toMatchObject({ state: "pr_opened", head_sha: HEAD });
      };
      const refuseAfter503 = async (run: { id: string; generation: number }) => {
        const original = port.branchHead;
        try {
          port.branchHead = async () => PERSON;
          return await report(run, { phase: "refused", code: "public_unavailable" });
        } finally {
          port.branchHead = original;
        }
      };

      it.each([
        ["closed", "republish_pr_closed"],
        ["merged", "republish_pr_merged"],
      ] as Array<[Live, string]>)("a record that says open while the pull request is %s on GitHub is refused at the token with %s: no token, no attempt, the push row untouched", async (state, code) => {
        await open();
        answer = state;
        const res = await askToken(await claimedRun({ continues: { baseSha: BASE } }));
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ error: { code } });
        expect(await facts()).toEqual([{ kind: "escalated", code }]);
        expect(await planeRow()).toMatchObject({ state: "pr_opened", head_sha: HEAD });
        expect(github.mints).toEqual([]);
        expect(await attempts()).toEqual([]);
        expect(asked).toEqual([{ codeRepo: "acme/widgets-public", number: 9 }]);
      });

      it.each([["unknown"], ["throws"]] as Array<[Live]>)("a read that %s is 503 public_unavailable: nothing recorded, no token, no attempt; the next grant reads again and goes through once it can say open", async (state) => {
        await open();
        answer = state;
        const run = await claimedRun({ continues: { baseSha: BASE } });
        const res = await askToken(run);
        expect(res.status).toBe(503);
        expect(res.body).toMatchObject({ error: { code: "public_unavailable" } });
        await untouched();
        expect(await stageOf()).toBe("changes_requested");
        answer = "open";
        expect((await askToken(run)).status).toBe(200);
        expect(asked).toHaveLength(2);
      });

      // D#6 REPUBLISH-TRANSIENT-RETRY: the hosted port retries the read inside one ask; asks on a lease whose read keeps THROWING are capped by count, per lease (run + generation).
      describe("D#6 REPUBLISH-TRANSIENT-RETRY: asks on a lease whose live read keeps failing", () => {
        const failures = async (runId: string) => (await admin.query("SELECT payload FROM run_events WHERE run_id = $1 AND kind = $2 ORDER BY seq", [runId, LIVE_READ_FAILED_EVENT])).rows.map((r) => r.payload);

        it(`the first ${MAX_FAILED_LIVE_READS_PER_LEASE} asks that throw each read and are counted on the lease; the next makes no read and no token and still answers 503 public_unavailable, even when GitHub is back`, async () => {
          await open();
          answer = "throws";
          const run = await claimedRun({ continues: { baseSha: BASE } });
          for (let i = 1; i <= MAX_FAILED_LIVE_READS_PER_LEASE; i++) {
            expect((await askToken(run)).status).toBe(503);
            expect(asked).toHaveLength(i);
          }
          expect(await failures(run.id)).toEqual(Array.from({ length: MAX_FAILED_LIVE_READS_PER_LEASE }, () => ({ lease_generation: run.generation })));
          answer = "open";
          const capped = await askToken(run);
          expect(capped.status).toBe(503);
          expect(capped.body).toMatchObject({ error: { code: "public_unavailable" } });
          expect(asked).toHaveLength(MAX_FAILED_LIVE_READS_PER_LEASE);
          expect(await failures(run.id)).toHaveLength(MAX_FAILED_LIVE_READS_PER_LEASE);
          await untouched();
        });

        it("the cap is per lease: another run reads again, and an answer that is not a throw (unknown, a 404) is never counted", async () => {
          await open();
          answer = "unknown";
          const quiet = await claimedRun({ continues: { baseSha: BASE } });
          for (let i = 0; i < MAX_FAILED_LIVE_READS_PER_LEASE + 2; i++) expect((await askToken(quiet)).status).toBe(503);
          expect(asked).toHaveLength(MAX_FAILED_LIVE_READS_PER_LEASE + 2);
          expect(await failures(quiet.id)).toEqual([]);
          answer = "open";
          expect((await askToken(quiet)).status).toBe(200);
        });

        it("a capped lease on one run does not stop a fresh run of the same item", async () => {
          await open();
          answer = "throws";
          const first = await claimedRun({ continues: { baseSha: BASE } });
          for (let i = 0; i < MAX_FAILED_LIVE_READS_PER_LEASE; i++) await askToken(first);
          await admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE id = $1", [first.id]);
          answer = "open";
          expect((await askToken(await claimedRun({ continues: { baseSha: BASE } }))).status).toBe(200);
        });
      });

      it("a facade built with no live read answers 503 public_unavailable for an update and records nothing (fail closed, no refusal code)", async () => {
        livePr = null;
        await open();
        const res = await askToken(await claimedRun({ continues: { baseSha: BASE } }));
        expect(res.status).toBe(503);
        expect(res.body).toMatchObject({ error: { code: "public_unavailable" } });
        await untouched();
      });

      it("the read comes after the lease fence: a stale generation, an expired lease and a finished run make no read; an ordinary first push makes none either", async () => {
        await open();
        const run = await claimedRun({ continues: { baseSha: BASE } });
        const leaseAt = await leaseEnd(run.id);
        expect((await askToken({ id: run.id, generation: run.generation + 1 })).body).toEqual({ continue: false, reason: "stale_generation" });
        clock = leaseAt + 1000;
        expect((await askToken(run)).body).toEqual({ continue: false, reason: "lease_expired" });
        clock = T0;
        await admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE id = $1", [run.id]);
        expect((await askToken(run)).body).toEqual({ continue: false, reason: "run_terminal" });
        expect(asked).toEqual([]);
        await admin.query("DELETE FROM plane_pushes WHERE work_item_id = $1", [A.workItemId]);
        await pair();
        await stamp();
        expect((await askToken(await claimedRun())).status).toBe(200);
        expect(asked).toEqual([]);
      });

      it("a re-ask for a lease that already has its attempt makes no read and still answers already_issued", async () => {
        await open();
        const run = await claimedRun({ continues: { baseSha: BASE } });
        expect((await askToken(run)).status).toBe(200);
        expect(asked).toHaveLength(1);
        answer = "throws";
        const again = await askToken(run);
        expect(again.status).toBe(409);
        expect(again.body).toMatchObject({ error: { code: "already_issued" } });
        expect(asked).toHaveLength(1);
        expect(await attempts()).toHaveLength(1);
      });

      it("a row whose pull request number changed while the read was out is not believed: 503 public_unavailable, nothing granted (the repository cannot change: a trigger fixes it)", async () => {
        await open();
        const run = await claimedRun({ continues: { baseSha: BASE } });
        let moved = false;
        livePr = async (i) => (asked.push({ codeRepo: i.codeRepo, number: i.number }), await admin.query("UPDATE plane_pushes SET pr_number = 10 WHERE work_item_id = $1", [A.workItemId]), (moved = true), "open");
        const res = await askToken(run);
        expect(moved).toBe(true);
        expect(res.status).toBe(503);
        expect(res.body).toMatchObject({ error: { code: "public_unavailable" } });
        expect(github.mints).toEqual([]);
        expect(await attempts()).toEqual([]);
        expect(await facts()).toEqual([]);
      });

      describe("a round a person's Replace started", () => {
        it("a failed read on the ordinary (non-tip) round leaves the authorization unspent and records nothing; the runner's report of the 503 puts the question again with the live head", async () => {
          await open();
          await admin.query("UPDATE plane_pushes SET replace_authorized_head = $2 WHERE work_item_id = $1", [A.workItemId, SHOWN]);
          const run = await claimedRun({ continues: { baseSha: BASE } });
          await mark(run.id);
          answer = "throws";
          expect((await askToken(run)).status).toBe(503);
          expect(await facts()).toEqual([]);
          expect(await planeRow()).toMatchObject({ state: "pr_opened", head_sha: HEAD, replace_authorized_head: SHOWN });
          expect(await openRequests()).toEqual([]);
          expect((await refuseAfter503(run)).status).toBe(200);
          expect(await facts()).toEqual([{ kind: "escalated", code: "republish_replace_failed" }]);
          expect(await planeRow()).toMatchObject({ state: "waiting_person_pushed", head_sha: HEAD, replace_authorized_head: null });
          expect(await openRequests()).toEqual([{ seen_head: PERSON }]);
          expect(await stageOf()).toBe("needs_human");
        });

        it("a failed read on the branch-tip round (at_tip) is the same: 503, nothing recorded, and the report raises the question once", async () => {
          await open();
          await admin.query("UPDATE plane_pushes SET replace_authorized_head = $2 WHERE work_item_id = $1", [A.workItemId, SHOWN]);
          await capable();
          const run = await claimedRun({ continues: { baseSha: BASE } });
          await mark(run.id);
          answer = "unknown";
          const res = await token({ run_id: run.id, lease_generation: run.generation, at_tip: true });
          expect(res.status).toBe(503);
          expect(res.body).toMatchObject({ error: { code: "public_unavailable" } });
          expect(await facts()).toEqual([]);
          expect(await planeRow()).toMatchObject({ replace_authorized_head: SHOWN });
          expect((await refuseAfter503(run)).status).toBe(200);
          expect(await facts()).toEqual([{ kind: "escalated", code: "republish_replace_failed" }]);
          expect(await openRequests()).toEqual([{ seen_head: PERSON }]);
        });

        it("a live closed pull request on a Replace round is recorded under its own code (the same as the stored-state stop and the sandbox path): the item is paused with the reopen sentence and nothing is left to ask", async () => {
          await open();
          await admin.query("UPDATE plane_pushes SET replace_authorized_head = $2 WHERE work_item_id = $1", [A.workItemId, SHOWN]);
          const run = await claimedRun({ continues: { baseSha: BASE } });
          await mark(run.id);
          answer = "closed";
          const res = await askToken(run);
          expect(res.status).toBe(409);
          expect(res.body).toMatchObject({ error: { code: "republish_pr_closed" } });
          expect(await facts()).toEqual([{ kind: "escalated", code: "republish_pr_closed" }]);
          expect(await planeRow()).toMatchObject({ replace_authorized_head: null });
          expect(await openRequests()).toEqual([]);
          expect(await stageOf()).toBe("needs_human");
          // The runner's follow-up report does not overwrite the stop.
          expect((await refuseAfter503(run)).status).toBe(200);
          expect(await facts()).toEqual([{ kind: "escalated", code: "republish_pr_closed" }]);
        });
      });
    });

    it("D#598 P1g-1: a runner's follow-up report after a stop-class token refusal (an old runner says public_unavailable, a new one the stop's own code) does not overwrite the stop", async () => {
      const cases: Array<[string, string, string]> = [
        ["pairing off", "SELECT $1::uuid", "republish_pairing_off"],
        ["push row closed", "UPDATE plane_pushes SET state = 'pr_closed' WHERE work_item_id = $1", "republish_pr_closed"],
        ["push row merged", "UPDATE plane_pushes SET state = 'pr_merged' WHERE work_item_id = $1", "republish_pr_merged"],
      ];
      for (const [name, sql, code] of cases) {
        for (const reported of ["public_unavailable", code]) {
          await admin.query("DELETE FROM work_item_driver_events WHERE work_item_id = $1", [A.workItemId]);
          await admin.query("DELETE FROM plane_pushes WHERE work_item_id = $1", [A.workItemId]);
          await admin.query("DELETE FROM repo_pairing WHERE repo_id = $1", [A.repoId]);
          await open();
          await admin.query(sql, [A.workItemId]);
          if (code === "republish_pairing_off") await admin.query("DELETE FROM repo_pairing WHERE repo_id = $1", [A.repoId]);
          const run = await claimedRun({ continues: { baseSha: BASE } });
          expect((await askToken(run)).status, name).toBe(409);
          expect((await report(run, { phase: "refused", code: reported })).status, `${name} / ${reported}`).toBe(200);
          expect(await facts(), `${name} / ${reported}`).toEqual([{ kind: "escalated", code }]);
          expect(await stageOf(), name).toBe("needs_human");
          expect((await getWorkItemActivity({ pool: adminPool, principal: { accountId: A.accountId, userId: A.userId } }, A.workItemId)).notice, `${name} / ${reported}`).toEqual({ kind: "public_update_stopped", reason: FIX_ROUND_STOP_SENTENCE[code] });
          await finish(run.id);
        }
      }
    });

    it("D#598 P1g-1: a pairing that is gone while the public pull request is open: republish_pairing_off at the token, the item in Needs a person with its sentence", async () => {
      await open();
      await admin.query("DELETE FROM repo_pairing WHERE repo_id = $1", [A.repoId]);
      const run = await claimedRun({ continues: { baseSha: BASE } });
      const res = await askToken(run);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: { code: "republish_pairing_off" } });
      expect(await facts()).toEqual([{ kind: "escalated", code: "republish_pairing_off" }]);
      expect(await stageOf()).toBe("needs_human");
      expect((await getWorkItemActivity({ pool: adminPool, principal: { accountId: A.accountId, userId: A.userId } }, A.workItemId)).notice).toEqual({ kind: "public_update_stopped", reason: REPUBLISH_PAIRING_OFF_SENTENCE });
      expect(github.mints).toEqual([]);
      expect(await attempts()).toEqual([]);
    });

    it("D#598 P1g-1: the hook's second 'public main moved' refusal is recorded as republish_tip_moved with the fixed sentence; the stamp stays", async () => {
      await open();
      const run = await claimedRun({ continues: { baseSha: BASE } });
      await askToken(run);
      expect((await report(run, { phase: "refused", code: "public_tip_moved" })).status).toBe(200);
      expect(await facts()).toEqual([{ kind: "escalated", code: "republish_tip_moved" }]);
      expect(await stageOf()).toBe("needs_human");
      expect((await getWorkItemActivity({ pool: adminPool, principal: { accountId: A.accountId, userId: A.userId } }, A.workItemId)).notice).toEqual({ kind: "public_update_stopped", reason: REPUBLISH_TIP_MOVED_SENTENCE });
      expect(await planeRow()).toMatchObject({ state: "pr_opened", head_sha: HEAD });
    });

    it("an unsigned fix round on an open pull request is refused at the token, and its refusal report puts the item in Needs a person", async () => {
      await open();
      const run = await claimedRun({ continues: {} });
      expect((await askToken(run)).status).toBe(409);
      expect((await report(run, { phase: "refused", code: "republish_base_missing" })).status).toBe(200);
      expect(await facts()).toEqual([{ kind: "escalated", code: "republish_base_missing" }]);
      expect(await stageOf()).toBe("needs_human");
      expect(await planeRow()).toMatchObject({ state: "pr_opened", head_sha: HEAD });
    });

    it("a fix round on an item whose pull request a person took over, or whose branch is pushed without a pull request, is told it has nothing to push to", async () => {
      await open();
      await admin.query("UPDATE plane_pushes SET managed_by_person_at = now() WHERE work_item_id = $1", [A.workItemId]);
      const managed = await claimedRun({ continues: { baseSha: BASE } });
      expect((await askToken(managed)).status).toBe(403);
      await finish(managed.id);
      await admin.query("UPDATE plane_pushes SET managed_by_person_at = NULL, state = 'pushed', pr_number = NULL, pr_url = NULL WHERE work_item_id = $1", [A.workItemId]);
      const pushed = await claimedRun({ continues: {} });
      expect((await askToken(pushed)).status).toBe(403);
      expect(github.mints).toEqual([]);
    });

    it("an update goes through the same mint as a first push, for the runner's own account: a pairing whose installation is another account's is refused app_not_installed, with nothing minted or issued", async () => {
      await open();
      const run = await claimedRun({ continues: { baseSha: BASE } });
      github.mintError = Object.assign(new Error("refused"), { code: "code_repo_installation_not_owned" });
      const res = await askToken(run);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: { code: "app_not_installed" } });
      expect(github.mintedFor).toEqual([A.accountId]);
      const [attempt] = await attempts();
      expect(attempt).toMatchObject({ kind: "fix_round", token_issued_at: null, outcome: "code_repo_installation_not_owned" });
      expect(await planeRow()).toMatchObject({ head_sha: HEAD });
    });

    // D#598 P1g-3a-3: the round a person's confirmed Replace started adds nothing and publishes the branch tip. The marker is the cloud's own run event, written in the round's create transaction (startFix);
    // here it is written the same way. A runner can only ASK (`at_tip`), and only a runner that listed `tip_publish_v1` is ever answered.
    describe("the branch tip is granted to the marked round only (tip_publish_v1)", () => {
      const SHOWN = "b".repeat(40);
      const capable = (caps: string[] = ["tip_publish_v1"]) => admin.query("INSERT INTO runner_capabilities (runner_id, account_id, capabilities) VALUES ($1, $2, $3::text[]) ON CONFLICT (runner_id) DO UPDATE SET capabilities = EXCLUDED.capabilities", [runner, A.accountId, caps]);
      const mark = (id: string) => withTenant(writerPool, A.accountId, (c) => insertRunEvent(c, A.accountId, id, RUNNER_REPLACE_ROUND_KIND, {}));
      const askTip = (run: { id: string; generation: number }, extra: Record<string, unknown> = {}) => token({ run_id: run.id, lease_generation: run.generation, at_tip: true, ...extra });
      const eventsOf = async (id: string, kind: string) => (await admin.query("SELECT payload FROM run_events WHERE run_id = $1 AND kind = $2", [id, kind])).rows.map((r) => r.payload);
      const nothingWritten = async (id: string) => {
        expect(await attempts()).toEqual([]);
        expect(github.mints).toEqual([]);
        expect(await eventsOf(id, "plane.update_lease")).toEqual([]);
      };

      it("the marked round of a runner that listed the capability is granted an update with the lease on the head the person was shown; the report then moves the stamp and spends the authorization", async () => {
        await open();
        await admin.query("UPDATE plane_pushes SET replace_authorized_head = $2 WHERE work_item_id = $1", [A.workItemId, SHOWN]);
        await capable();
        const run = await claimedRun({ continues: { baseSha: BASE } });
        await mark(run.id);
        const res = await askTip(run);
        expect(res.status).toBe(200);
        expect(PlanePushTokenReply.parse(res.body).replaces_head).toBe(SHOWN);
        expect(await eventsOf(run.id, "plane.update_lease")).toEqual([{ head: SHOWN }]);
        const [attempt, ...rest] = await attempts();
        expect(rest).toEqual([]);
        expect(attempt).toMatchObject({ run_id: run.id, kind: "fix_round", attempt_no: 1 });
        expect((await report(run, { phase: "updated", head_sha: NEW_HEAD, tip_sha: NEW_TIP, branch: (await planeRow()).branch })).status).toBe(200);
        expect(await planeRow()).toMatchObject({ state: "pr_opened", head_sha: NEW_HEAD, tip_sha: NEW_TIP, replace_authorized_head: null });
        expect((await attempts())[0]).toMatchObject({ outcome: "updated" });
      });

      it("an ordinary round that asks for the tip is refused no_changes with nothing written: no attempt, no mint, no lease event, and the item is left as it was", async () => {
        await open();
        await capable();
        const run = await claimedRun({ continues: { baseSha: BASE } });
        const res = await askTip(run);
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ error: { code: "no_changes" } });
        await nothingWritten(run.id);
        expect(await facts()).toEqual([]);
        expect(await stageOf()).toBe("changes_requested");
        // The same round, asking the ordinary way, is still granted exactly as before.
        expect((await askToken(run)).status).toBe(200);
      });

      // PUSH-REFUSAL-REASON-VISIBLE: a reviewed fix whose public update was refused stays pending. A later round that adds nothing may ask for the branch tip (the route's own content check still decides whether it differs).
      describe("a round that adds nothing after a refused update of the public pull request", () => {
        const noteCard = async () => (await getWorkItemActivity({ pool: adminPool, principal: { accountId: A.accountId, userId: A.userId } }, A.workItemId)).notice;
        /** The earlier round: it was granted an update and the public push was refused with `code`. */
        const refusedRound = async (code: string) => {
          await open();
          await capable();
          const earlier = await claimedRun({ continues: { baseSha: BASE } });
          expect((await askToken(earlier)).status).toBe(200);
          expect((await report(earlier, { phase: "refused", code })).status).toBe(200);
          await finish(earlier.id);
        };

        it("is granted the branch tip, and the update that lands ends the pending state", async () => {
          await refusedRound("base_diverged");
          const run = await claimedRun({ continues: { baseSha: BASE } });
          const res = await askTip(run);
          expect(res.status).toBe(200);
          expect(PlanePushTokenReply.parse(res.body).replaces_head).toBe(HEAD);
          expect((await attempts()).map((a) => [a.run_id === run.id, a.kind, a.outcome])).toEqual([[false, "fix_round", "base_diverged"], [true, "fix_round", null]]);
          expect((await report(run, { phase: "updated", head_sha: NEW_HEAD, tip_sha: NEW_TIP, branch: (await planeRow()).branch })).status).toBe(200);
          expect(await planeRow()).toMatchObject({ state: "pr_opened", head_sha: NEW_HEAD, tip_sha: NEW_TIP });
          // Public now carries the change: the next round that adds nothing is refused the tip, with nothing written.
          await finish(run.id);
          const next = await claimedRun({ continues: { baseSha: BASE } });
          const again = await askTip(next);
          expect(again.status).toBe(409);
          expect(again.body).toMatchObject({ error: { code: "no_changes" } });
          expect((await attempts()).length).toBe(2);
        });

        it("when public already matches, the route finds nothing to send and the pending state clears: the next round is not granted", async () => {
          await refusedRound("public_unavailable");
          const run = await claimedRun({ continues: { baseSha: BASE } });
          expect((await askTip(run)).status).toBe(200);
          expect((await report(run, { phase: "no_change" })).status).toBe(200);
          expect((await attempts())[1]).toMatchObject({ outcome: "no_change" });
          await finish(run.id);
          const next = await claimedRun({ continues: { baseSha: BASE } });
          expect((await askTip(next)).status).toBe(409);
        });

        it("a base that is still diverged is refused again, and the card says why in the closed words of the stored code", async () => {
          await refusedRound("base_diverged");
          const run = await claimedRun({ continues: { baseSha: BASE } });
          expect((await askTip(run)).status).toBe(200);
          expect((await report(run, { phase: "refused", code: "base_diverged" })).status).toBe(200);
          expect((await attempts()).map((a) => a.outcome)).toEqual(["base_diverged", "base_diverged"]);
          const reason = PUBLIC_CHANGE_REFUSAL_REASON.base_diverged!;
          expect(reason).toBe("the public repository changed the same files since the build started");
          expect(await facts()).toEqual([{ kind: "escalated", code: "republish_failed" }, { kind: "escalated", code: "republish_failed" }]);
          expect(await stageOf()).toBe("needs_human");
          expect(await noteCard()).toEqual({ kind: "needs_human", reason: republishFailedSentence(false, false, reason) });
          expect((await noteCard())!.reason).toContain(`Refused: ${reason}.`);
          expect((await noteCard())!.reason).not.toMatch(/base_diverged|republish_|null|undefined/);
        });

        it.each(["base_unavailable", "base_not_on_parent", "base_not_on_default"])("a terminal code (%s) ends the sentence on the reason: it never says both that retrying will not help and to press Request changes", async (code) => {
          await refusedRound(code);
          const reason = PUBLIC_CHANGE_REFUSAL_REASON[code]!;
          expect(reason).toContain("retrying will not help");
          const text = (await noteCard())!.reason;
          expect(text).toBe(republishFailedSentence(false, false, reason, true));
          expect(text).toContain(`Refused: ${reason}.`);
          expect(text).not.toMatch(/Request changes/);
        });

        it.each(["private_path_change", "stack_base_unavailable"])("%s keeps the generic sentence: its own words are not spliced in", async (code) => {
          await refusedRound("push_failed");
          // The stored word is set directly: a runner's report can only carry the push route's codes, but the stored attempt outcome may hold others.
          await admin.query("UPDATE plane_push_attempts SET outcome = $2 WHERE account_id = $1", [A.accountId, code]);
          expect((await noteCard())!.reason).toBe(REPUBLISH_FAILED_SENTENCE);
        });

        it("a code the closed vocabulary does not know keeps the generic sentence", async () => {
          await refusedRound("push_failed");
          await admin.query("UPDATE plane_push_attempts SET outcome = 'something_new' WHERE account_id = $1", [A.accountId]);
          expect((await noteCard())!.reason).toBe(REPUBLISH_FAILED_SENTENCE);
        });

        it("is refused the tip when the earlier attempt ended report_mismatch, or the runner did not list the capability", async () => {
          await refusedRound("base_diverged");
          await admin.query("UPDATE plane_push_attempts SET outcome = 'report_mismatch' WHERE account_id = $1", [A.accountId]);
          const run = await claimedRun({ continues: { baseSha: BASE } });
          const mintsBefore = github.mints.length;
          expect((await askTip(run)).status).toBe(409);
          await admin.query("UPDATE plane_push_attempts SET outcome = 'base_diverged' WHERE account_id = $1", [A.accountId]);
          await capable([]);
          expect((await askTip(run)).status).toBe(409);
          expect(github.mints.length).toBe(mintsBefore);
          expect(await eventsOf(run.id, "plane.update_lease")).toEqual([]);
        });
      });

      it("the marked round of a runner that did NOT list the capability (an older daemon, a lapsed hello) is refused the same way", async () => {
        await open();
        const run = await claimedRun({ continues: { baseSha: BASE } });
        await mark(run.id);
        for (const caps of [null, [], ["plane_merge_v1", "ordered_facts_v1"]]) {
          await admin.query("DELETE FROM runner_capabilities WHERE runner_id = $1", [runner]);
          if (caps !== null) await capable(caps);
          const res = await askTip(run);
          expect(res.status, JSON.stringify(caps)).toBe(409);
          expect(res.body).toMatchObject({ error: { code: "no_changes" } });
        }
        await nothingWritten(run.id);
      });

      it("a runner cannot make a round the marked one: only `at_tip: true` is accepted, and a key that names the marker, a head or a branch is a strict-parse 400", async () => {
        await open();
        await capable();
        const run = await claimedRun({ continues: { baseSha: BASE } });
        for (const extra of [{ replace_round: true }, { marker: "plane.replace_round" }, { head_sha: HEAD }, { replaces_head: SHOWN }, { at_tip: false }, { at_tip: "true" }]) {
          const res = await askTip(run, extra);
          expect(res.status, JSON.stringify(extra)).toBe(400);
        }
        // The claim in the message changes nothing: the unmarked round is refused, whatever it said.
        expect((await askTip(run)).status).toBe(409);
        await nothingWritten(run.id);
        // And a run event a runner could post (the `runner.event` kind) is not the marker.
        await withTenant(writerPool, A.accountId, (c) => insertRunEvent(c, A.accountId, run.id, "runner.event", { type: RUNNER_REPLACE_ROUND_KIND }));
        expect((await askTip(run)).status).toBe(409);
      });

      it("an older daemon (no request) on the marked round: the round is reported as no change and the item stops for a person with the fixed sentence; nothing is minted or published", async () => {
        await open();
        await capable();
        const run = await claimedRun({ continues: { baseSha: BASE } });
        await mark(run.id);
        expect((await report(run, { phase: "no_change" })).status).toBe(200);
        await nothingWritten(run.id);
        // The Replace round has its own sentence: it does not say to build again (the Replace is spent and a rebuild is refused while the pull request is open).
        expect(await facts()).toEqual([{ kind: "escalated", code: "republish_replace_no_change" }]);
        expect(await stageOf()).toBe("needs_human");
        expect((await getWorkItemActivity({ pool: adminPool, principal: { accountId: A.accountId, userId: A.userId } }, A.workItemId)).notice).toEqual({ kind: "needs_human", reason: REPUBLISH_REPLACE_NO_CHANGE_SENTENCE });
        expect(REPUBLISH_REPLACE_NO_CHANGE_SENTENCE).not.toMatch(/Build again/);
        expect(await planeRow()).toMatchObject({ state: "pr_opened", head_sha: HEAD });
      });

      it("a head that moved since the person confirmed (the remote refuses the lease) is reported refused public_branch_moved: the stale authorization is cleared and the request is raised again with the head seen", async () => {
        const PERSON = "7".repeat(40);
        await open();
        await admin.query("UPDATE plane_pushes SET replace_authorized_head = $2 WHERE work_item_id = $1", [A.workItemId, SHOWN]);
        await capable();
        const run = await claimedRun({ continues: { baseSha: BASE } });
        await mark(run.id);
        expect((await askTip(run)).status).toBe(200);
        const original = port.branchHead;
        try {
          port.branchHead = async () => PERSON;
          expect((await report(run, { phase: "refused", code: "public_branch_moved" })).status).toBe(200);
        } finally {
          port.branchHead = original;
        }
        expect(await facts()).toEqual([{ kind: "escalated", code: "republish_branch_moved" }]);
        // The stale authorization is cleared and the record waits for a new answer; nothing was published.
        expect(await planeRow()).toMatchObject({ state: "waiting_person_pushed", head_sha: HEAD, replace_authorized_head: null });
        const raised = await admin.query("SELECT seen_head FROM setup_requests WHERE account_id = $1 AND kind = 'branch_pushed_by_person' AND state = 'open'", [A.accountId]);
        expect(raised.rows).toEqual([{ seen_head: PERSON }]);
      });

      // D#598 P1g-3a-3: a refusal that is not about the branch (GitHub could not be reached) must not strand a person whose Replace it just spent: the question is asked again, with the branch as it is now.
      describe("a refusal that maps to republish_failed", () => {
        const PERSON = "7".repeat(40);
        const openRequests = async () => (await admin.query("SELECT seen_head FROM setup_requests WHERE account_id = $1 AND kind = 'branch_pushed_by_person' AND state = 'open'", [A.accountId])).rows;
        const roundsOf = async () => Number((await admin.query("SELECT (SELECT count(*) FROM agent_runs WHERE work_item_id = $1) + (SELECT count(*) FROM work_item_driver_events WHERE work_item_id = $1 AND kind = 'fix_round_started') AS n", [A.workItemId])).rows[0].n);
        const refuse = async (run: { id: string; generation: number }) => {
          const original = port.branchHead;
          try {
            port.branchHead = async () => PERSON;
            return await report(run, { phase: "refused", code: "public_unavailable" });
          } finally {
            port.branchHead = original;
          }
        };

        it("on the round a person's Replace started: the authorization is spent, one request is open with the live head, no round is started, and the sentence does not say to build again", async () => {
          await open();
          await admin.query("UPDATE plane_pushes SET replace_authorized_head = $2 WHERE work_item_id = $1", [A.workItemId, SHOWN]);
          await capable();
          const run = await claimedRun({ continues: { baseSha: BASE } });
          await mark(run.id);
          expect((await askTip(run)).status).toBe(200);
          const rounds = await roundsOf();
          expect((await refuse(run)).status).toBe(200);
          expect(await facts()).toEqual([{ kind: "escalated", code: "republish_replace_failed" }]);
          expect(await stageOf()).toBe("needs_human");
          expect(await planeRow()).toMatchObject({ state: "waiting_person_pushed", head_sha: HEAD, replace_authorized_head: null });
          expect(await openRequests()).toEqual([{ seen_head: PERSON }]);
          expect(await roundsOf()).toBe(rounds);
          const notice = (await getWorkItemActivity({ pool: adminPool, principal: { accountId: A.accountId, userId: A.userId } }, A.workItemId)).notice;
          expect(notice).toEqual({ kind: "needs_human", reason: REPUBLISH_REPLACE_FAILED_SENTENCE });
          expect(REPUBLISH_REPLACE_FAILED_SENTENCE).not.toMatch(/Build again/);
          // The same refusal said again raises nothing new: still one open request.
          expect((await refuse(run)).status).toBe(200);
          expect(await openRequests()).toEqual([{ seen_head: PERSON }]);
        });

        // D#598 P1g-3a-3: the same rule for every end of a marked round that is not a landed update.
        it.each([
          ["a round that made no change", { phase: "no_change" }, "republish_replace_no_change"],
          ["the public main moving twice", { phase: "refused", code: "public_tip_moved" }, "republish_replace_tip_moved"],
        ])("on the round a person's Replace started, %s: recorded as %s's code, one request is open with the live head, and the sentence does not say to build again", async (_label, body, code) => {
          await open();
          await admin.query("UPDATE plane_pushes SET replace_authorized_head = $2 WHERE work_item_id = $1", [A.workItemId, SHOWN]);
          await capable();
          const run = await claimedRun({ continues: { baseSha: BASE } });
          await mark(run.id);
          const original = port.branchHead;
          try {
            port.branchHead = async () => PERSON;
            expect((await report(run, body)).status).toBe(200);
          } finally {
            port.branchHead = original;
          }
          expect(await facts()).toEqual([{ kind: "escalated", code }]);
          expect(await planeRow()).toMatchObject({ state: "waiting_person_pushed", replace_authorized_head: null });
          expect(await openRequests()).toEqual([{ seen_head: PERSON }]);
          expect(FIX_ROUND_STOP_SENTENCE[code]).toBeDefined();
          expect(FIX_ROUND_STOP_SENTENCE[code]).not.toMatch(/Build again/);
          expect((await getWorkItemActivity({ pool: adminPool, principal: { accountId: A.accountId, userId: A.userId } }, A.workItemId)).notice).toMatchObject({ reason: FIX_ROUND_STOP_SENTENCE[code] });
        });

        it("on an ordinary round (no marker) it stays as it was: the old sentence, nothing raised, the record still follows the pull request", async () => {
          await open();
          const run = await claimedRun({ continues: { baseSha: BASE } });
          expect((await askToken(run)).status).toBe(200);
          expect((await refuse(run)).status).toBe(200);
          expect(await facts()).toEqual([{ kind: "escalated", code: "republish_failed" }]);
          expect(await openRequests()).toEqual([]);
          expect(await planeRow()).toMatchObject({ state: "pr_opened", head_sha: HEAD });
          expect((await getWorkItemActivity({ pool: adminPool, principal: { accountId: A.accountId, userId: A.userId } }, A.workItemId)).notice).toEqual({ kind: "needs_human", reason: republishFailedSentence(false, false, PUBLIC_CHANGE_REFUSAL_REASON.public_unavailable!) });
        });
      });
    });

    it("a fresh run (not a continuation) is granted as it always was: no head to replace, a push attempt", async () => {
      await open();
      const run = await claimedRun();
      const reply = PlanePushTokenReply.parse((await askToken(run)).body);
      expect(reply.replaces_head).toBeUndefined();
      expect((await attempts())[0]).toMatchObject({ kind: "push", attempt_no: 1 });
    });

    it("the update report moves the stamp to the verified head and tip, keeps the pull request, and ends the attempt; GitHub is asked first", async () => {
      await open();
      const run = await claimedRun({ continues: { baseSha: BASE } });
      await askToken(run);
      await admin.query("UPDATE plane_pushes SET source_head = $1 WHERE state = 'pr_opened'", ["e".repeat(40)]);
      expect((await report(run, { phase: "updated", head_sha: NEW_HEAD, tip_sha: NEW_TIP, branch: (await planeRow()).branch })).status).toBe(200);
      expect(github.asked).toEqual(["pushed"]);
      expect(await planeRow()).toMatchObject({ state: "pr_opened", head_sha: NEW_HEAD, tip_sha: NEW_TIP, source_head: null, pr_number: 9 });
      expect((await attempts())[0]).toMatchObject({ outcome: "updated" });
      expect(await stageOf()).toBe("changes_requested");
    });

    it("an update GitHub does not confirm, or one reported for a pull request that is not open, changes no stamp: the item goes to a person with the fixed failure sentence", async () => {
      await open();
      const run = await claimedRun({ continues: { baseSha: BASE } });
      await askToken(run);
      github.pushed = false;
      expect((await report(run, { phase: "updated", head_sha: NEW_HEAD, tip_sha: NEW_TIP })).status).toBe(200);
      expect(await planeRow()).toMatchObject({ state: "pr_opened", head_sha: HEAD, tip_sha: TIP });
      expect(await facts()).toEqual([{ kind: "escalated", code: "republish_failed" }]);
      expect(await stageOf()).toBe("needs_human");
      expect((await getWorkItemActivity({ pool: adminPool, principal: { accountId: A.accountId, userId: A.userId } }, A.workItemId)).notice).toEqual({ kind: "needs_human", reason: republishFailedSentence(false, false, PUBLIC_CHANGE_REFUSAL_REASON.report_mismatch!) });
    });

    it("a refusal because the public branch moved is recorded as republish_branch_moved and puts the item in Needs a person; the stamp stays", async () => {
      await open();
      const run = await claimedRun({ continues: { baseSha: BASE } });
      await askToken(run);
      expect((await report(run, { phase: "refused", code: "public_branch_moved" })).status).toBe(200);
      expect(await facts()).toEqual([{ kind: "escalated", code: "republish_branch_moved" }]);
      expect(await stageOf()).toBe("needs_human");
      expect(await planeRow()).toMatchObject({ state: "pr_opened", head_sha: HEAD });
      // The card says so in the fixed words, read the way a person reads it.
      expect((await getWorkItemActivity({ pool: adminPool, principal: { accountId: A.accountId, userId: A.userId } }, A.workItemId)).notice).toEqual({ kind: "needs_human", reason: REPUBLISH_BRANCH_MOVED_SENTENCE });
      // The same report again records nothing new (one fact per round).
      await report(run, { phase: "refused", code: "public_branch_moved" });
      expect(await facts()).toHaveLength(1);
    });

    it("D#598 P1g-2: the same refusal on the runner path asks a person: the branch is read, one request holds the head seen, nothing is overwritten; an unreadable branch raises nothing", async () => {
      const PERSON = "7".repeat(40);
      await open();
      const run = await claimedRun({ continues: { baseSha: BASE } });
      await askToken(run);
      const original = port.branchHead;
      try {
        port.branchHead = async () => {
          throw new Error("public_unavailable");
        };
        expect((await report(run, { phase: "refused", code: "public_branch_moved" })).status).toBe(200);
        expect((await admin.query("SELECT 1 FROM setup_requests WHERE account_id = $1 AND kind = 'branch_pushed_by_person'", [A.accountId])).rowCount).toBe(0);
        port.branchHead = async () => PERSON;
        await report(run, { phase: "refused", code: "public_branch_moved" });
      } finally {
        port.branchHead = original;
      }
      const rows = (await admin.query<{ state: string; origin: string; created_by: string | null; seen_head: string }>("SELECT state, origin, created_by, seen_head FROM setup_requests WHERE account_id = $1 AND kind = 'branch_pushed_by_person'", [A.accountId])).rows;
      expect(rows).toEqual([{ state: "open", origin: "derived", created_by: null, seen_head: PERSON }]);
      expect(await planeRow()).toMatchObject({ state: "waiting_person_pushed", head_sha: HEAD });
    });

    it("only the run that was granted an update may move the stamp: an update report from a fresh run (a push attempt) records nothing", async () => {
      await open();
      const run = await claimedRun();
      await askToken(run);
      await report(run, { phase: "updated", head_sha: NEW_HEAD, tip_sha: NEW_TIP, branch: (await planeRow()).branch });
      expect(await planeRow()).toMatchObject({ state: "pr_opened", head_sha: HEAD, tip_sha: TIP });
      // A continuation that never asked for a token has no grant either.
      await finish(run.id);
      const other = await claimedRun({ continues: { baseSha: BASE } });
      await report(other, { phase: "updated", head_sha: NEW_HEAD, tip_sha: NEW_TIP, branch: (await planeRow()).branch });
      expect(await planeRow()).toMatchObject({ head_sha: HEAD });
    });

    it("an update with nothing to publish is recorded and escalated with its own fixed sentence, so the public pull request does not go stale unseen", async () => {
      await open();
      const run = await claimedRun({ continues: { baseSha: BASE } });
      await askToken(run);
      expect((await report(run, { phase: "no_change" })).status).toBe(200);
      expect(await facts()).toEqual([{ kind: "escalated", code: "republish_no_change" }]);
      expect(await stageOf()).toBe("needs_human");
      expect((await getWorkItemActivity({ pool: adminPool, principal: { accountId: A.accountId, userId: A.userId } }, A.workItemId)).notice).toEqual({ kind: "needs_human", reason: REPUBLISH_NO_CHANGE_SENTENCE });
      expect(await planeRow()).toMatchObject({ state: "pr_opened", head_sha: HEAD });
    });

    it("a first publication that changed nothing is unchanged: no escalation", async () => {
      await pair();
      await stamp();
      const run = await claimedRun();
      await askToken(run);
      await report(run, { phase: "no_change" });
      expect(await planeRow()).toMatchObject({ state: "no_public_change" });
      expect(await facts()).toEqual([]);
    });

    it("a refusal of a first publication is unchanged: recorded on the row, no escalation", async () => {
      await pair();
      await stamp();
      const run = await claimedRun();
      await askToken(run);
      await report(run, { phase: "refused", code: "scan_refused" });
      expect(await planeRow()).toMatchObject({ state: "refused", code: "scan_refused" });
      expect(await facts()).toEqual([]);
    });
  });

  describe("a fix round of an item whose first round never published creates the public pull request", () => {
    const BASE = "c".repeat(40);
    const finish = (id: string) => admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE id = $1", [id]);

    it.each([["no signed base", {}], ["a signed base", { baseSha: BASE }]])("a continuation with %s is granted a push, as a first publish: no head to replace, a push attempt", async (_label, continues) => {
      await pair();
      await stamp();
      const run = await claimedRun({ continues });
      const res = await askToken(run);
      expect(res.status).toBe(200);
      expect(PlanePushTokenReply.parse(res.body).replaces_head).toBeUndefined();
      expect((await attempts())[0]).toMatchObject({ run_id: run.id, kind: "push", attempt_no: 1 });
      expect(github.mints).toEqual(["acme/widgets-public"]);
    });

    it.each(["building", "refused", "scanning", "no_public_change"])("a record in the %s state that a person has taken over gets no first publish, with or without a base", async (state) => {
      await pair();
      await stamp();
      await admin.query("UPDATE plane_pushes SET state = $2, code = CASE WHEN $2 = 'refused' THEN 'scan_refused' END, managed_by_person_at = now() WHERE work_item_id = $1", [A.workItemId, state]);
      for (const continues of [{}, { baseSha: BASE }]) {
        const run = await claimedRun({ continues });
        expect((await askToken(run)).status).toBe(403);
        await finish(run.id);
      }
      expect(github.mints).toEqual([]);
      expect(await attempts()).toEqual([]);
    });

    it("its reports create the pull request exactly as a first round's do, and the item's record ends open (a stuck item recovers this way)", async () => {
      await pair();
      await stamp();
      const run = await claimedRun({ continues: {} });
      await askToken(run);
      expect((await report(run, { phase: "pushed", head_sha: HEAD, tip_sha: TIP })).status).toBe(200);
      expect(await planeRow()).toMatchObject({ state: "pushed", head_sha: HEAD });
      expect((await report(run, { phase: "pr_opened", head_sha: HEAD, tip_sha: TIP, pr_number: 9 })).status).toBe(200);
      expect(await planeRow()).toMatchObject({ state: "pr_opened", pr_number: 9, head_sha: HEAD });
      // The next fix round of the now-published item updates it, as today.
      await finish(run.id);
      const next = await claimedRun({ continues: { baseSha: BASE } });
      expect(PlanePushTokenReply.parse((await askToken(next)).body).replaces_head).toBe(HEAD);
      expect((await attempts()).map((a) => a.kind)).toEqual(["push", "fix_round"]);
    });

    it("a refused earlier attempt may be tried again by a later fix round, and the three push attempts of a record are still the limit", async () => {
      await pair();
      await stamp();
      for (let n = 1; n <= 3; n++) {
        const run = await claimedRun({ continues: {} });
        expect((await askToken(run)).status, `attempt ${n}`).toBe(200);
        await report(run, { phase: "refused", code: "scan_refused" });
        expect((await planeRow()).state).toBe("refused");
        await finish(run.id);
      }
      const fourth = await claimedRun({ continues: {} });
      const res = await askToken(fourth);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: { code: "attempts_exhausted" } });
    });

    it("a pairing edited since the build started still stops it, and a continuation that already has a grant is not granted twice", async () => {
      await pair();
      await stamp();
      const run = await claimedRun({ continues: {} });
      expect((await askToken(run)).status).toBe(200);
      expect((await askToken(run)).status).toBe(409);
      await finish(run.id);
      await pair(["docs/ops/", "later/"]);
      const next = await claimedRun({ continues: {} });
      const res = await askToken(next);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: { code: "pairing_changed" } });
    });
  });

  // D#519 MQ4-E1-B-RUNNER-ROUND-END: the end of a runner's merge-conflict round on a public copy, read from the platform's own rows.
  describe("a conflict round's republish is judged like a sandbox round's (C15-1 to C15-6)", () => {
    const BASE = "c".repeat(40);
    const NEW_HEAD = "d".repeat(40);
    const NEW_TIP = "e".repeat(40);
    const OLD_MAIN = "8".repeat(40);
    const MAIN = "9".repeat(40);
    async function open(): Promise<void> {
      await pair();
      await stamp();
      await admin.query("UPDATE plane_pushes SET state = 'pr_opened', head_sha = $2, tip_sha = $3, pr_number = 9, pr_url = 'https://github.com/acme/widgets-public/pull/9' WHERE work_item_id = $1", [A.workItemId, HEAD, TIP]);
      await admin.query("UPDATE work_items SET stage = 'changes_requested' WHERE id = $1", [A.workItemId]);
    }
    /** A claimed continuation signed with a base; with `conflict`, the item's round row names it (the marker). */
    async function round(conflict: boolean, base: string | null = BASE) {
      const run = await claimedRun({ continues: base === null ? {} : { baseSha: base } });
      if (conflict) {
        const started = await mergeQueue.startEntrylessConflictRound(admin as never, { accountId: A.accountId, workItemId: A.workItemId, fromSha: HEAD, baseSha: BASE, baseRef: "main", conflictFiles: ["a.txt"] });
        if (!started.ok) throw new Error("no round");
        await mergeQueue.recordRoundRun(admin as never, { accountId: A.accountId, roundId: started.round.id, runId: run.id });
      }
      return run;
    }
    const roundTips = async (id: string) => (await admin.query("SELECT payload FROM run_events WHERE run_id = $1 AND kind = 'plane.round_tip'", [id])).rows.map((r) => r.payload);
    const readOutcome = (id: string) => mergeQueue.readRepublishOutcome(admin as never, { accountId: A.accountId, runId: id } as never);
    const outcomeOf = async (id: string) => {
      await admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE id = $1", [id]);
      return readOutcome(id);
    };
    const updated = (run: { id: string; generation: number }, tip: string) => report(run, { phase: "updated", head_sha: NEW_HEAD, tip_sha: tip });

    it("C15-1: the grant of a conflict round records the public main tip it read (main of the paired repository only); a review round records none and reads nothing", async () => {
      await open();
      const r = await round(true);
      expect((await askToken(r)).status).toBe(200);
      expect(github.heads).toEqual(["acme/widgets-public@main"]);
      expect(await roundTips(r.id)).toEqual([{ tip: MAIN }]);
      await admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE id = $1", [r.id]);
      const review = await round(false);
      expect((await askToken(review)).status).toBe(200);
      expect(github.heads).toHaveLength(1);
      expect(await roundTips(review.id)).toEqual([]);
    });

    it("C15-2: a republish on the recorded tip is accepted though main has moved since; it moves the stamp and the round reads done", async () => {
      await open();
      const r = await round(true);
      await askToken(r);
      github.mainTip = NEW_TIP;
      expect((await updated(r, MAIN)).status).toBe(200);
      expect(await planeRow()).toMatchObject({ head_sha: NEW_HEAD, tip_sha: MAIN });
      expect(await outcomeOf(r.id)).toBe("done");
    });

    it("C15-2: with no tip recorded (the grant could not read one), only the main tip read at the report is accepted", async () => {
      await open();
      const r = await round(true);
      github.mainTip = null;
      await askToken(r);
      expect(await roundTips(r.id)).toEqual([]);
      github.mainTip = OLD_MAIN;
      expect((await updated(r, OLD_MAIN)).status).toBe(200);
      expect(await outcomeOf(r.id)).toBe("done");
    });

    it("C15-4/-5: a tip that is neither the recorded one nor main's now ends history_rewritten, whatever the hook says; the stamp stays and the item goes to a person", async () => {
      await open();
      const r = await round(true);
      await askToken(r);
      github.mainTip = NEW_TIP;
      expect((await updated(r, OLD_MAIN)).status).toBe(200);
      expect(github.asked).toEqual([]);
      expect(await planeRow()).toMatchObject({ head_sha: HEAD, tip_sha: TIP });
      expect((await attempts())[0]).toMatchObject({ outcome: "history_rewritten" });
      expect(await outcomeOf(r.id)).toBe("history_rewritten");
      expect((await admin.query("SELECT stage FROM work_items WHERE id = $1", [A.workItemId])).rows[0].stage).toBe("needs_human");
    });

    it("C15-4: a head GitHub does not confirm (two parents, or not the branch head) ends history_rewritten even on the right tip", async () => {
      await open();
      const r = await round(true);
      await askToken(r);
      github.pushed = false;
      expect((await updated(r, MAIN)).status).toBe(200);
      expect(github.asked).toEqual(["pushed", "pushed", "pushed", "pushed"]);
      expect(await planeRow()).toMatchObject({ head_sha: HEAD });
      expect(await outcomeOf(r.id)).toBe("history_rewritten");
    });

    it("C15-6: a review round is judged as before: any tip is only checked by GitHub, no main read, no history label", async () => {
      await open();
      const r = await round(false);
      await askToken(r);
      expect((await updated(r, OLD_MAIN)).status).toBe(200);
      expect(github.heads).toEqual([]);
      expect(await planeRow()).toMatchObject({ head_sha: NEW_HEAD });
      await admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE id = $1", [r.id]);
      github.pushed = false;
      const again = await round(false);
      await askToken(again);
      await updated(again, OLD_MAIN);
      expect((await attempts()).at(-1)).toMatchObject({ outcome: "report_mismatch" });
    });

    it("C15-3: the hook's lease refusal (public_branch_moved) reads branch_moved for a conflict round, with nothing moved on GitHub; a review round's attempt keeps its label", async () => {
      await open();
      const r = await round(true);
      await askToken(r);
      expect((await report(r, { phase: "refused", code: "public_branch_moved" })).status).toBe(200);
      expect(github.asked).toEqual([]);
      expect(await planeRow()).toMatchObject({ head_sha: HEAD, tip_sha: TIP });
      expect(await outcomeOf(r.id)).toBe("branch_moved");
      const review = await round(false);
      await askToken(review);
      await report(review, { phase: "refused", code: "public_branch_moved" });
      expect((await attempts()).at(-1)).toMatchObject({ outcome: "public_branch_moved" });
    });

    it("any other failure reads failed, and a round the hook has not reported on reads pending", async () => {
      await open();
      const waiting = await round(true);
      await askToken(waiting);
      expect(await outcomeOf(waiting.id)).toBe("pending");
      await admin.query("UPDATE agent_runs SET status = 'running' WHERE id = $1", [waiting.id]);
      await report(waiting, { phase: "refused", code: "scan_refused" });
      expect(await outcomeOf(waiting.id)).toBe("failed");
    });

    it("a runner round whose job carries no base is no republishing round: none", async () => {
      await open();
      const run = await round(true, null);
      expect(await outcomeOf(run.id)).toBe("none");
    });
  });
});
