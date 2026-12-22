import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestConnectionStatusPort, resolveExecutionTarget, startAgentRun, type StartAgentRunInput } from "@fx/runner";
import { createPool } from "@fx/db/src/pool.js";
import { seedAccount, seedRepo } from "../../runner/test/helpers/seed.js";
import { createRecordingVm, recordingSdk } from "../../runner/test/helpers/recorderSdk.js";
import { createFakeModelConnectionPort } from "../../runner/test/helpers/sandboxTargetFakes.js";
import { assistantLine, envelopeBlock, resultLine, scriptedAgent } from "../../runner/test/helpers/sliceRig.js";
import { sliceFactsOf } from "../../runner/src/sliceRun.js";
import { buildWorker, type WorkerPorts } from "../src/compositionRoot.js";
import { followSliceBody } from "../src/index.js";

/**
 * [pg] The follower's step through the PRODUCTION registry: `buildWorker` with the reader setting on, over a fake sandbox SDK. Dispatch hands the command over and
 * reads nothing; one follower step must then read the log and move the reader row. Tests that build a `SandboxTarget` by hand do not cover what the composition
 * root puts around it.
 */
const SPEND = { plan: "starter" as const, estimateComputeUsd: 1, trigger: "foreground" as const, estimateModelUsd: 0.001, monthlyModelBudgetUsd: 1000, perSpawnCapUsd: 5 };
const STREAM = [
  JSON.stringify({ type: "system", subtype: "init", session_id: "s1" }) + "\n",
  assistantLine("m1", 10),
  assistantLine("m2", 1000),
  resultLine(envelopeBlock("pass")),
];

describe("the follower's step through the production registry [pg]", { timeout: 60_000 }, () => {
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

  const build = (over: Partial<WorkerPorts> = {}, vm = createRecordingVm()) => {
    const sandbox = async (p: { name: string }) => scriptedAgent({ lines: STREAM }, p.name);
    return buildWorker({
      env: { FX_GH_FORWARD_SUFFIX: "fixture.test", FX_GH_FORWARD_HOST: "gh-proxy.fixture.test", FX_READER_SLICE_MS: "60000" },
      vercel: { teamId: "team_1", projectId: "prj_1", getToken: async () => "tok" },
      ports: { decryptTenantKey: async () => "fake-key", modelConnection: createFakeModelConnectionPort(), connectionStatus: createTestConnectionStatusPort(), hooks: { resume: async () => {} }, ...over },
      sdk: recordingSdk({ create: sandbox, get: sandbox }, vm),
      lookup: async () => [{ address: "140.82.112.3", family: 4 }],
      createPools: async () => ({ runnerPool: writerPool, platformOpsPool: adminPool, receiptPool: adminPool, close: async () => undefined }),
    });
  };

  it("a run the runner target refuses is still refused by admit: it ends refused_spend with the reason, and nothing is thrown", async () => {
    const worker = await build({ repoVisibility: { visibility: async () => "public" }, runnerLimits: { runsPerDay: () => null } });
    const accountId = randomUUID();
    const repoId = randomUUID();
    await seedAccount(admin, accountId);
    await seedRepo(admin, accountId, repoId);
    await admin.query("UPDATE repos SET execution_mode = 'runner_local' WHERE id = $1", [repoId]);
    const input: StartAgentRunInput = { accountId, repoId, role: "code-reviewer", product: "team", roleCard: "fake role card", prompt: "fake prompt", model: "haiku-4.5", capUsd: 5, spend: SPEND };
    const started = await startAgentRun(writerPool, worker.registry, input);
    expect(started).toMatchObject({ status: "refused_spend", reason: "public_repo" });
    expect((await admin.query("SELECT status FROM agent_runs WHERE id = $1", [started.id])).rows[0]).toEqual({ status: "refused_spend" });
    await worker.close();
  });

  async function handedOver() {
    const vm = createRecordingVm();
    const worker = await build({}, vm);
    const accountId = randomUUID();
    const repoId = randomUUID();
    await seedAccount(admin, accountId);
    await seedRepo(admin, accountId, repoId);
    const input: StartAgentRunInput = { accountId, repoId, role: "code-reviewer", product: "team", roleCard: "fake role card", prompt: "fake prompt", model: "haiku-4.5", capUsd: 5, spend: SPEND, slice: true };
    const started = await startAgentRun(writerPool, worker.registry, input);
    if (started.status !== "running") throw new Error(`test setup: expected "running", got "${started.status}"`);
    const slice = { startedMs: started.startedMs!, run: sliceFactsOf({ ...input, id: started.id }) };
    const row = async () => (await admin.query("SELECT epoch, state FROM run_log_readers WHERE run_id = $1", [started.id])).rows[0] as { epoch: string; state: unknown };
    const status = async () => (await admin.query("SELECT status FROM agent_runs WHERE id = $1", [started.id])).rows[0].status as string;
    return { worker, vm, accountId, runId: started.id, slice, row, status };
  }

  it("one follower step reads a slice: the reader row moves and the finished run is finalized", async () => {
    const d = await handedOver();
    const before = await d.row();
    expect(Number(before.epoch)).toBe(0);
    expect(await d.status()).toBe("running");

    expect(await followSliceBody(d.accountId, d.runId, d.slice)).toMatchObject({ sliced: true, held: true, done: true });

    const after = await d.row();
    expect(Number(after.epoch)).toBe(1);
    expect(after.state).not.toEqual(before.state);
    expect((await admin.query("SELECT 1 FROM run_events WHERE run_id = $1 AND kind = 'agent.output'", [d.runId])).rowCount).toBe(2);
    expect(await d.status()).toBe("succeeded");
    await d.worker.close();
  });

  it("every registry entry that runs in our sandbox offers the follower's and the sweep's methods", async () => {
    const d = await handedOver();
    const reviewerInVerified = resolveExecutionTarget("runner_verified", d.worker.registry).forRole!("code-reviewer");
    for (const target of [resolveExecutionTarget("sandbox", d.worker.registry), reviewerInVerified]) {
      for (const name of ["settleIfLost", "followSlice", "settleAttachLost", "revisitSavedMeter"] as const) expect(typeof target[name], name).toBe("function");
    }
    // No entry offers `precheck`, nor does what the verified target hands out for a role.
    const verified = resolveExecutionTarget("runner_verified", d.worker.registry);
    for (const target of [resolveExecutionTarget("sandbox", d.worker.registry), resolveExecutionTarget("runner_local", d.worker.registry), reviewerInVerified, verified.forRole!("executor")]) {
      expect("precheck" in target).toBe(false);
    }
    // The runner's target reads nothing in slices, and the wrapper must not pretend it does.
    expect("followSlice" in resolveExecutionTarget("runner_local", d.worker.registry)).toBe(false);
    await d.worker.close();
  });

  it("a handed-over run whose target reads no slices says so in one warning", async () => {
    const d = await handedOver();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const target = resolveExecutionTarget("sandbox", d.worker.registry);
    const followSlice = target.followSlice;
    delete target.followSlice;
    try {
      expect(await followSliceBody(d.accountId, d.runId, d.slice)).toMatchObject({ sliced: false, done: false });
      expect(warn.mock.calls.map((c) => String(c[0]))).toContain(JSON.stringify({ event: "run.follow_slice_unavailable", run_id: d.runId }));
    } finally {
      target.followSlice = followSlice;
      warn.mockRestore();
      await d.worker.close();
    }
  });
});
