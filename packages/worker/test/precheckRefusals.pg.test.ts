import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEPLOY_VERIFIER_ROLE } from "@fulcrumaxe/runner-protocol";
import { createTestConnectionStatusPort, insertAgentRun, recordStage, writeRunStatus, type ExecutionRun } from "@fx/runner";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import type { CommitFacts, CommitRelation } from "@fx/core/src/verify/qualify.js";
import { createFakeModelConnectionPort } from "../../runner/test/helpers/sandboxTargetFakes.js";
import { buildVerifyPrompt } from "../../pipeline/src/verify/prompt.js";
import { outcomeFromAnswer } from "../../pipeline/src/verify/rules.js";
import { buildWorker, type Worker } from "../src/compositionRoot.js";
import { createRunActionFacade } from "../src/runActions.js";
import type { VerifyHostPort, VerifyTarget } from "../src/verifyStage.js";

/**
 * [pg] The runner target's `precheck` refuses a run before its row exists, by throwing from `startAgentRun` / `resumeAgentRun`. Each caller reached through the PRODUCTION
 * registry must turn that into an ordinary refusal that keeps the reason: the verify stage, a person's Retry and a person's Continue. The only stand-ins are the
 * repository visibility read, the job issuer (which must never be reached), the deploy host and the health read.
 */
const MERGE = "c".repeat(40);

class FakeHost implements VerifyHostPort {
  async mergeCommit(_t: VerifyTarget, _pr: number): Promise<string | null> {
    return MERGE;
  }
  async commit(): Promise<CommitFacts | null> {
    return null;
  }
  async relation(): Promise<CommitRelation> {
    return "unknown";
  }
}

describe("a precheck refusal through the production registry [pg]", { timeout: 120_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let appPool: Pool;
  const issued: ExecutionRun[] = [];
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

  const build = (visibility: "public" | "unknown"): Promise<Worker> =>
    buildWorker({
      env: { FX_GH_FORWARD_SUFFIX: "fixture.test", FX_GH_FORWARD_HOST: "gh-proxy.fixture.test" },
      vercel: { teamId: "team_1", projectId: "prj_1", getToken: async () => "tok" },
      ports: {
        decryptTenantKey: async () => "fake-key",
        modelConnection: createFakeModelConnectionPort(),
        connectionStatus: createTestConnectionStatusPort(),
        hooks: { resume: async () => undefined },
        follow: async () => undefined,
        repoVisibility: { visibility: async () => visibility },
        runnerLimits: { runsPerDay: () => null },
        jobIssuer: { issue: async ({ run }) => void issued.push(run) },
      },
      verifyStage: { host: new FakeHost(), health: async () => ({ kind: "ok", commit: MERGE }), run: { prompt: buildVerifyPrompt, outcome: outcomeFromAnswer, limits: () => ({ runUsd: 1.25, perRepoDailyUsd: 10, perRepoDailyRuns: 30 }) } },
      createPools: async () => ({ runnerPool: writerPool, platformOpsPool: adminPool, receiptPool: adminPool, close: async () => undefined }),
    });

  /** An account with a budget, an owner, and a repository that builds on a runner. */
  async function account(): Promise<SeedRefs> {
    const a = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE accounts SET model_budget_usd_month = 500 WHERE id = $1", [a.accountId]);
    await admin.query("UPDATE account_members SET role = 'owner' WHERE account_id = $1 AND user_id = $2", [a.accountId, a.userId]);
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets', execution_mode = 'runner_local' WHERE id = $1", [a.repoId]);
    // The seed gives the item a run of its own; these tests count the runs the caller makes.
    await admin.query("DELETE FROM agent_runs WHERE work_item_id = $1", [a.workItemId]);
    return a;
  }
  const runsOf = async (a: SeedRefs): Promise<number> => Number((await admin.query("SELECT count(*) AS n FROM agent_runs WHERE account_id = $1", [a.accountId])).rows[0].n);
  const reservationsOf = async (a: SeedRefs): Promise<number> => Number((await admin.query("SELECT count(*) AS n FROM spend_reservations WHERE account_id = $1", [a.accountId])).rows[0].n);
  async function action(a: SeedRefs, kind: "retry_run" | "continue_work_item", target: string): Promise<string> {
    const row = await withTenant(appPool, a.accountId, a.userId, undefined, async (c) => (await c.query("SELECT * FROM run_action_request($1, $2, NULL, $3)", [kind, target, "h".repeat(64)])).rows[0]);
    expect(await createRunActionFacade(writerPool, {} as never).claimRunAction(row.action_id, 600)).not.toBeNull();
    return row.action_id;
  }
  /** An executor run on the runner that ended in `status`, with its prompt stored. */
  async function endedRun(a: SeedRefs, status: "failed" | "timed_out"): Promise<string> {
    const { id } = await insertAgentRun(writerPool, { id: randomUUID(), accountId: a.accountId, workItemId: a.workItemId, role: "executor", runtime: "runner", executionMode: "runner_local", dispatchRepoId: a.repoId, startPrompt: "implement" });
    await writeRunStatus(writerPool, { accountId: a.accountId, runId: id, from: "pending", to: "running" });
    await writeRunStatus(writerPool, {
      accountId: a.accountId, runId: id, from: "running", to: status, result: { sessionId: "cc-owned" },
      ...(status === "timed_out" ? { checkpoint: { kind: "run_time" as const, ccSessionId: "cc-owned", meteredUsd: 1, extensionsUsed: 0 } } : {}),
    });
    return id;
  }

  it.each(["public", "unknown"] as const)("verify stage, repository read as %s: the row ends unverified with the reason on its fact, no run is written, and the next pass has nothing to do", async (seen) => {
    const reason = seen === "public" ? "public_repo" : "repo_visibility_unknown";
    const worker = await build(seen);
    const a = await account();
    await admin.query("INSERT INTO verify_settings (repo_id, account_id, enabled, base_url, eligibility) VALUES ($1, $2, true, 'https://app.example', 'all')", [a.repoId, a.accountId]);
    await admin.query("ALTER TABLE verify_settings DISABLE TRIGGER verify_settings_stamp_enabled_since");
    try {
      await admin.query("UPDATE verify_settings SET enabled_since = now() - interval '1 hour' WHERE repo_id = $1", [a.repoId]);
    } finally {
      await admin.query("ALTER TABLE verify_settings ENABLE TRIGGER verify_settings_stamp_enabled_since");
    }
    const item = randomUUID();
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage) VALUES ($1, $2, $3, 'feature', 'internal', 'merged')`, [item, a.accountId, a.repoId]);
    await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'review_passed', 'merged', now(), 'webhook', $3)`, [a.accountId, item, `d-${item}`]);
    await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'merged_by_gate', 'merged', $3, 7, 'k')`, [a.accountId, item, "1".repeat(40)]);
    await admin.query(`INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, '1. [ui] Open the page', encode(sha256(convert_to('1. [ui] Open the page', 'UTF8')), 'hex'), 'agent')`, [a.accountId, item]);
    try {
      await worker.sweepVerifyStage(); // takes the merge into a row and places its deploy order
      await admin.query("ALTER TABLE verify_deploy_orders DISABLE TRIGGER verify_deploy_orders_guard");
      try {
        await admin.query(`UPDATE verify_deploy_orders SET state = 'succeeded', exit_code = 0, finished_at = now() WHERE repo_id = $1`, [a.repoId]);
      } finally {
        await admin.query("ALTER TABLE verify_deploy_orders ENABLE TRIGGER verify_deploy_orders_guard");
      }
      const runsBefore = await runsOf(a);
      await worker.sweepVerifyStage();
      const row = (await admin.query("SELECT status, reason_code, run_id FROM verify_rows WHERE repo_id = $1", [a.repoId])).rows;
      expect(row).toEqual([{ status: "unverified", reason_code: "run_failed", run_id: null }]);
      const fact = (await admin.query("SELECT * FROM work_item_driver_events WHERE account_id = $1 AND kind = 'verify_unverified'", [a.accountId])).rows;
      expect(JSON.stringify(fact)).toContain(`"${reason}"`);
      expect(await runsOf(a)).toBe(runsBefore);
      expect((await admin.query("SELECT 1 FROM agent_runs WHERE account_id = $1 AND role = $2", [a.accountId, DEPLOY_VERIFIER_ROLE])).rowCount).toBe(0);
      expect(await reservationsOf(a)).toBe(0);
    } finally {
      await admin.query("UPDATE verify_settings SET enabled = false WHERE account_id = $1", [a.accountId]);
      await worker.close();
    }
  });

  it("Retry: the action is refused with the reason, on the first try and on a second, and nothing is written", async () => {
    const worker = await build("public");
    const a = await account();
    const id = await action(a, "retry_run", await endedRun(a, "failed"));
    const before = { runs: await runsOf(a), reservations: await reservationsOf(a) };
    expect(await worker.performRetryRun(id)).toEqual({ result: "refused", errorCode: "public_repo" });
    expect(await worker.performRetryRun(id)).toEqual({ result: "refused", errorCode: "public_repo" });
    expect({ runs: await runsOf(a), reservations: await reservationsOf(a) }).toEqual(before);
    expect((await admin.query("SELECT 1 FROM agent_run_idempotency_keys WHERE account_id = $1", [a.accountId])).rowCount).toBe(0);
    await worker.close();
  });

  it("manual Continue: the action is refused with the reason, nothing is written, and the item keeps its park so Continue can be asked again", async () => {
    const worker = await build("public");
    const a = await account();
    for (const stage of ["spec_ready", "in_progress"] as const) {
      await withTenant(writerPool, a.accountId, (c) => recordStage(c, { workItemId: a.workItemId, toStage: stage, at: new Date(), source: "control_plane", sourceRef: `t-${randomUUID()}` }));
    }
    await admin.query("UPDATE work_items SET gh_number = 7 WHERE id = $1", [a.workItemId]);
    await endedRun(a, "timed_out");
    await withTenant(writerPool, a.accountId, (c) => recordStage(c, { workItemId: a.workItemId, toStage: "needs_human", at: new Date(), source: "control_plane", sourceRef: `t-${randomUUID()}` }));
    await admin.query("INSERT INTO domain_events (account_id, type, subject_id, payload) VALUES ($1, 'work_item.needs_human', $2, $3)", [a.accountId, a.workItemId, JSON.stringify({ reason: "run_limit_reached" })]);
    const id = await action(a, "continue_work_item", a.workItemId);
    const parks = async () => (await admin.query("SELECT 1 FROM domain_events WHERE account_id = $1 AND type = 'work_item.needs_human'", [a.accountId])).rowCount;
    const before = { runs: await runsOf(a), reservations: await reservationsOf(a), parks: await parks() };
    expect(await worker.performContinueWorkItem(id)).toEqual({ result: "refused", errorCode: "public_repo" });
    expect({ runs: await runsOf(a), reservations: await reservationsOf(a), parks: await parks() }).toEqual(before);
    expect((await admin.query("SELECT stage FROM work_items WHERE id = $1", [a.workItemId])).rows[0].stage).toBe("needs_human");
    expect(issued).toEqual([]);
    await worker.close();
  });
});
