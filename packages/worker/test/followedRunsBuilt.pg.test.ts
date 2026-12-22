import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { configureAgentRunWiring, insertAgentRun, startAgentRun, writeRunStatus, type ExecutionTargetRegistry } from "@fx/runner";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { continueAfterLimit } from "@fx/pipeline";
import { createRunActionFacade } from "../src/runActions.js";
import { createRecordingVm, recordingSdk } from "../../runner/test/helpers/recorderSdk.js";
import { createFakeExecutionTarget } from "../../pipeline/test/build/helpers/fakeExecutionTarget.js";
import { createFakeModelConnectionPort } from "../../runner/test/helpers/sandboxTargetFakes.js";
import { assistantLine, envelopeBlock, resultLine, scriptedAgent, type SliceScript } from "../../runner/test/helpers/sliceRig.js";
import { buildWorker } from "../src/compositionRoot.js";
import { followSliceBody } from "../src/index.js";
import type { FollowArgs } from "../src/starter.js";

/**
 * [pg] The paths that start or continue a run, through the registry the PRODUCTION composition builds (with whatever it wraps the sandbox target in), on a
 * deployment with no reader setting: the follower's slice steps read the run to its end. A bare target proves the target; only this proves the follower can
 * reach its slice reader.
 */
const SCRIPT: SliceScript = { lines: [JSON.stringify({ type: "system", subtype: "init", session_id: "s1" }) + "\n", assistantLine("m1", 10), assistantLine("m2", 1000), resultLine(envelopeBlock("pass"))] };

describe("followed runs through the built worker [pg]", { timeout: 60_000 }, () => {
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
  afterEach(() => configureAgentRunWiring(undefined));

  /** With `followFails`, starting the follower throws after recording what it was asked to follow. */
  async function built(followFails = false) {
    const follows: FollowArgs[] = [];
    const vm = createRecordingVm();
    // The provider reports the session's usage, so a stopped sandbox's compute can be measured and booked at once.
    const usage = { id: "sess-1", memory: 4096, region: "iad1", duration: 120_000, activeCpuDurationMs: 30_000, networkTransfer: { ingress: 5, egress: 100 } };
    const agent = (name: string) => ({ ...scriptedAgent(SCRIPT, name), listSessions: async () => ({ sessions: [usage], pagination: { next: null } }) });
    const sdk = recordingSdk({ create: async (p) => agent(p.name), get: async (p) => agent(p.name) }, vm);
    const worker = await buildWorker({
      env: { FX_GH_FORWARD_SUFFIX: "fixture.test", FX_GH_FORWARD_HOST: "gh-proxy.fixture.test", VERCEL: "1", VERCEL_ENV: "production" },
      vercel: { teamId: "t", projectId: "p", getToken: async () => "tok" },
      ports: { decryptTenantKey: async () => "k", modelConnection: createFakeModelConnectionPort(), connectionStatus: { markBroken: async () => {}, markCreditsExhausted: async () => {} }, hooks: { resume: async () => {} }, authorCheck: () => null, follow: async (a) => {
        follows.push(a);
        if (followFails) throw new Error("the workflow service refused the start");
      } },
      lookup: async () => [{ address: "140.82.112.3", family: 4 }],
      sdk,
      createPools: async () => ({ runnerPool: writerPool, platformOpsPool: writerPool, receiptPool: writerPool, close: async () => {} }),
    });
    return { worker, follows };
  }

  /** A team account whose owner can ask, with one item of repo number 7 and no run yet. */
  async function account(): Promise<SeedRefs> {
    const a = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE accounts SET model_budget_usd_month = 500 WHERE id = $1", [a.accountId]);
    await admin.query("UPDATE account_members SET role = 'owner' WHERE account_id = $1 AND user_id = $2", [a.accountId, a.userId]);
    await admin.query("UPDATE work_items SET gh_number = 7 WHERE id = $1", [a.workItemId]);
    await admin.query("DELETE FROM agent_runs WHERE work_item_id = $1", [a.workItemId]);
    return a;
  }
  /** A claimed run action, requested by the owner through the real definer. */
  async function action(a: SeedRefs, kind: "retry_run" | "continue_work_item", target: string): Promise<string> {
    const row = await withTenant(appPool, a.accountId, a.userId, undefined, async (c) => (await c.query("SELECT * FROM run_action_request($1, $2, NULL, $3)", [kind, target, randomUUID().replace(/-/g, "").repeat(2)])).rows[0]);
    expect(await createRunActionFacade(writerPool, {} as ExecutionTargetRegistry).claimRunAction(row.action_id, 600)).not.toBeNull();
    return row.action_id;
  }

  async function retried(role: string, followFails = false) {
    const a = await account();
    const { worker, follows } = await built(followFails);
    const { id } = await insertAgentRun(writerPool, { id: randomUUID(), accountId: a.accountId, workItemId: a.workItemId, role, runtime: "production", executionMode: "sandbox", dispatchRepoId: a.repoId, dispatchPrNumber: 7, startPrompt: "do the work" });
    await writeRunStatus(writerPool, { accountId: a.accountId, runId: id, from: "pending", to: "running" });
    await writeRunStatus(writerPool, { accountId: a.accountId, runId: id, from: "running", to: "failed" });
    const performed = worker.performRetryRun(await action(a, "retry_run", id));
    if (followFails) await expect(performed).rejects.toBeDefined();
    else expect(await performed).toMatchObject({ result: "done" });
    return follows;
  }

  async function continued(followFails = false) {
    const a = await account();
    for (const toStage of ["spec_ready", "in_progress"]) await admin.query("UPDATE work_items SET stage = $2 WHERE id = $1", [a.workItemId, toStage]);
    await admin.query("INSERT INTO run_limits (account_id, role, auto_resume) VALUES ($1, '*', false)", [a.accountId]);
    // A build that ended at a limit with its session, parked for a person (the setup's run is on a stand-in target).
    const setup: ExecutionTargetRegistry = { sandbox: createFakeExecutionTarget().target };
    const started = await startAgentRun(writerPool, setup, { accountId: a.accountId, repoId: a.repoId, workItemId: a.workItemId, role: "executor", product: "team", pr: 7, prompt: "implement", roleCard: "card", model: "haiku-4.5", capUsd: 5, spend: { plan: "starter", estimateComputeUsd: 1, trigger: "foreground", estimateModelUsd: 0.001, monthlyModelBudgetUsd: 500, perSpawnCapUsd: 5 } });
    await writeRunStatus(writerPool, { accountId: a.accountId, runId: started.id, from: "running", to: "timed_out", result: { sessionId: "s1" }, checkpoint: { kind: "run_time", ccSessionId: "s1", meteredUsd: 1, extensionsUsed: 0 } });
    expect((await continueAfterLimit(writerPool, setup, { accountId: a.accountId, runId: started.id, resumeInput: {} as never })).outcome).toBe("parked");
    const { worker, follows } = await built(followFails);
    const performed = worker.performContinueWorkItem(await action(a, "continue_work_item", a.workItemId));
    if (followFails) await expect(performed).rejects.toBeDefined();
    else expect(await performed).toMatchObject({ result: "done" });
    return follows;
  }

  for (const [name, begin] of [
    ["a retried build", () => retried("executor")],
    ["a retried review", () => retried("code-reviewer")],
    ["a continued build (the resume a fix round also uses)", continued],
  ] as const) {
    it(`${name}: the follower's slice reads it to its end`, async () => {
      const follows = await begin();
      expect(follows).toHaveLength(1);
      const f = follows[0]!;
      expect(f.slice, "the follower was told to read").toBeDefined();
      expect(await followSliceBody(f.accountId, f.runId, f.slice)).toMatchObject({ sliced: true, done: true });
      expect((await admin.query("SELECT status, cc_session_id FROM agent_runs WHERE id = $1", [f.runId])).rows[0]).toEqual({ status: "succeeded", cc_session_id: "s1" });
    });
  }

  for (const [name, begin] of [["a retry's start", () => retried("executor", true)], ["a continuation's resume", () => continued(true)]] as const) {
    it(`a follower that cannot start through ${name}: the run is stopped and failed, and its spend is booked once`, async () => {
      const follows = await begin();
      expect(follows).toHaveLength(1);
      const runId = follows[0]!.runId;
      expect((await admin.query("SELECT status FROM agent_runs WHERE id = $1", [runId])).rows[0]).toEqual({ status: "failed" });
      expect((await admin.query("SELECT count(*)::int AS n FROM ledger WHERE run_id = $1 AND kind = 'compute'", [runId])).rows[0].n).toBe(1);
      expect((await admin.query("SELECT kind FROM ledger WHERE run_id = $1 GROUP BY kind HAVING count(*) > 1", [runId])).rows).toEqual([]);
      expect((await admin.query("SELECT count(*)::int AS n FROM spend_reservations WHERE run_id = $1 AND state = 'open'", [runId])).rows[0].n).toBe(0);
    });
  }
});
