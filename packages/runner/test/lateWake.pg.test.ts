import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { buildExecutionRun, type StartAgentRunInput } from "../src/startAgentRun.js";
import { insertAgentRun } from "../src/runStatusWriter.js";
import { SandboxTarget } from "../src/targets/sandboxTarget.js";
import { createVercelSandboxPort } from "../src/vercelSandboxPort.js";
import { sweepComputeSettle } from "../src/computeSettleSweep.js";
import { seedAccount, seedMember, seedRepo, seedWorkItem } from "./helpers/seed.js";
import { createSandboxTargetHarness } from "./helpers/sandboxTargetFakes.js";
import { pgHarness } from "./helpers/pgHarness.js";

/**
 * A kept sandbox whose wake is answered too late, over the real port and a stand-in SDK. [pg]
 * The stand-in assumes what has not been observed against the provider: a wake request that this side gives up on can still wake the sandbox later. A stop of
 * a sandbox that is not awake changes nothing, and the provider lists a woken session's usage.
 */
describe("a kept sandbox that wakes after the start gave up [pg]", () => {
  const db = pgHarness();

  async function failedStart(looksMs: readonly number[], opts: { stopTakes?: boolean; stopAnswers404?: boolean; wakeAnswers?: boolean; neverStarted?: boolean } = {}) {
    const accountId = randomUUID();
    const repoId = randomUUID();
    const workItemId = randomUUID();
    await seedAccount(db.admin, accountId);
    await seedMember(db.admin, accountId, randomUUID());
    await seedRepo(db.admin, accountId, repoId);
    await seedWorkItem(db.admin, accountId, workItemId, repoId, { ghNumber: 7 });
    const harness = createSandboxTargetHarness(db.runWriterPool, []);

    // This test's own sandbox. The sweep also reaches runs that other tests left due: their sandboxes stay asleep.
    const box = { awake: false, stops: 0 };
    let own: string | undefined;
    const sdk = {
      create: async () => Promise.reject(new Error("nothing is created by a resume")),
      get: async (params: { name: string; resume?: boolean }) => {
        if (params.resume === true && opts.wakeAnswers !== true) throw Object.assign(new Error("aborted"), { name: "TimeoutError" });
        own ??= params.name;
        const awake = () => params.name === own && box.awake;
        return {
          name: params.name,
          status: awake() ? "running" : "stopped",
          timeout: 7_200_000,
          currentSession: () => ({ sessionId: awake() ? "sess-late" : "sess-old" }),
          stop: async () => {
            if (!awake()) return;
            box.stops++;
            box.awake = opts.stopTakes === false;
            if (opts.stopAnswers404) throw Object.assign(new Error("not found"), { status: 404 });
          },
          listSessions: async () => ({
            sessions: [{ id: "sess-late", memory: 2048, region: "iad1", duration: 2_000, activeCpuDurationMs: 100, networkTransfer: { egress: 0 } }],
            pagination: { next: null },
          }),
        };
      },
    };
    const port = createVercelSandboxPort({ teamId: "t", projectId: "p", getToken: async () => "tok", sdk: sdk as never, measureRetryDelayMs: 0 });
    const kept: Promise<unknown>[] = [];
    const target = new SandboxTarget({ ...harness.deps, sandboxPort: port, keepAlive: (work) => void kept.push(work), lateWakeLooksMs: looksMs });
    const looked = vi.spyOn(target, "stopLateWake");
    const input: StartAgentRunInput = {
      accountId, repoId, workItemId, pr: 7, role: "executor", product: "team", roleCard: "card", prompt: "fix it", model: "haiku-4.5", capUsd: 5,
      spend: { plan: "starter", estimateComputeUsd: 1, trigger: "foreground" },
    };
    const id = randomUUID();
    await insertAgentRun(db.runWriterPool, { id, accountId, workItemId, role: "executor", runtime: "production", executionMode: "sandbox", dispatchRepoId: repoId, dispatchPrNumber: 7 });
    const run = buildExecutionRun(id, input);
    if (opts.neverStarted !== true) {
      await target.admit(run, db.admin);
      await expect(target.resume(run, "cc-session-42")).rejects.toThrow();
    }
    const end = async (status: string) => db.admin.query(`UPDATE agent_runs SET status = $2, ended_at = now() WHERE id = $1`, [id, status]);
    const sweep = (afterMs: number) => sweepComputeSettle({ pool: db.runWriterPool, target, now: () => new Date(Date.now() + afterMs) });
    const compute = async () => (await db.admin.query(`SELECT usd::float AS usd, compute_basis AS basis FROM ledger WHERE run_id = $1 AND kind = 'compute'`, [id])).rows;
    const sessions = async () => (await db.admin.query(`SELECT sandbox_session_ids AS ids FROM agent_runs WHERE id = $1`, [id])).rows[0].ids as string[];
    /** What `startAgentRun` does after a start that failed: the run is written `failed`, then the target's cancel. */
    const settleFailure = async () => {
      await end("failed");
      await target.cancel(run);
    };
    return { accountId, repoId, id, run, target, box, kept, looked, end, sweep, compute, sessions, settleFailure };
  }

  it("this process stops it, records the session, and the sweep bills what ran", async () => {
    const t = await failedStart([20]);
    await t.settleFailure();
    expect(await t.compute()).toEqual([]);
    t.box.awake = true;
    await Promise.all(t.kept);
    expect(t.box).toEqual({ awake: false, stops: 1 });
    expect(await t.sessions()).toEqual(["sess-late"]);
    await t.sweep(60_000);
    const billed = await t.compute();
    expect(billed).toHaveLength(1);
    expect(billed[0]).toMatchObject({ basis: "measured" });
    expect(billed[0].usd).toBeLessThan(0.01);
  });

  it("with that process gone, the compute-settle sweep stops it and then bills it", async () => {
    const t = await failedStart([]);
    await t.settleFailure();
    t.box.awake = true;
    await t.sweep(60_000);
    expect(t.box.stops).toBe(1);
    expect(await t.compute()).toEqual([]);
    await t.sweep(120_000);
    expect(await t.compute()).toEqual([expect.objectContaining({ basis: "measured" })]);
  });

  it.each([
    ["accepted", { stopTakes: false }],
    ["answered 404", { stopTakes: false, stopAnswers404: true }],
  ] as const)("a stop that is %s and changes nothing holds the settle for one tick, and not at all past the deadline", async (_, opts) => {
    const t = await failedStart([], opts);
    await t.settleFailure();
    t.box.awake = true;
    await t.sweep(60_000);
    expect(await t.compute()).toEqual([]);
    await t.sweep(120_000);
    expect(await t.compute()).toHaveLength(1);
    expect(t.box.awake).toBe(true);

    const late = await failedStart([], opts);
    await late.settleFailure();
    late.box.awake = true;
    await late.sweep(24 * 3600_000);
    expect(late.box.stops).toBe(1);
    expect(await late.compute()).toHaveLength(1);
  });

  it("the process looks again after a stop that changed nothing, and no more once the sandbox is down", async () => {
    const stuck = await failedStart([1, 1, 1], { stopTakes: false });
    stuck.box.awake = true;
    await stuck.settleFailure();
    await Promise.all(stuck.kept);
    expect(stuck.box.stops).toBe(3);

    const down = await failedStart([200, 1, 1]);
    down.box.awake = true;
    await down.settleFailure();
    await Promise.all(down.kept);
    expect(down.box.stops).toBe(1);
    expect(down.looked).toHaveBeenCalledTimes(2);
  });

  it("a start that failed after its session answered starts no watch", async () => {
    const t = await failedStart([1], { wakeAnswers: true });
    await Promise.all(t.kept);
    expect(await t.sessions()).not.toEqual([]);
    expect(t.looked).not.toHaveBeenCalled();
  });

  it("a session that is not one of the run's own recorded ones is never stopped", async () => {
    const t = await failedStart([]);
    await t.settleFailure();
    await db.admin.query(`UPDATE agent_runs SET sandbox_session_ids = ARRAY['sess-mine'] WHERE id = $1`, [t.id]);
    t.box.awake = true;
    expect(await t.target.stopLateWake(t.run)).toBeNull();
    expect(t.box).toEqual({ awake: true, stops: 0 });
  });

  it("a run that never asked for a sandbox has none looked for", async () => {
    const t = await failedStart([], { neverStarted: true });
    await t.end("failed");
    t.box.awake = true;
    expect(await t.target.stopLateWake(t.run)).toBeNull();
    expect(t.box).toEqual({ awake: true, stops: 0 });
  });

  it("a run that is still pending or running is left alone", async () => {
    const t = await failedStart([]);
    t.box.awake = true;
    expect(await t.target.stopLateWake(t.run)).toBeNull();
    await t.end("succeeded");
    expect(await t.target.stopLateWake(t.run)).toBeNull();
    expect(t.box).toEqual({ awake: true, stops: 0 });
  });

  it("a session another run has recorded is left to that run", async () => {
    const t = await failedStart([]);
    await t.settleFailure();
    const other = randomUUID();
    await insertAgentRun(db.runWriterPool, { id: other, accountId: t.accountId, workItemId: (await db.admin.query(`SELECT work_item_id AS w FROM agent_runs WHERE id = $1`, [t.id])).rows[0].w, role: "executor", runtime: "production", executionMode: "sandbox", dispatchRepoId: t.repoId, dispatchPrNumber: 7 });
    await db.admin.query(`UPDATE agent_runs SET status = 'succeeded', ended_at = now(), sandbox_session_ids = ARRAY['sess-late'] WHERE id = $1`, [other]);
    t.box.awake = true;
    expect(await t.target.stopLateWake(t.run)).toBeNull();
    expect(t.box).toEqual({ awake: true, stops: 0 });
    expect(await t.sessions()).toEqual([]);
  });

  it("a sandbox another live run holds is never touched", async () => {
    const t = await failedStart([]);
    await t.settleFailure();
    await insertAgentRun(db.runWriterPool, { id: randomUUID(), accountId: t.accountId, workItemId: (await db.admin.query(`SELECT work_item_id AS w FROM agent_runs WHERE id = $1`, [t.id])).rows[0].w, role: "executor", runtime: "production", executionMode: "sandbox", dispatchRepoId: t.repoId, dispatchPrNumber: 7 });
    t.box.awake = true;
    expect(await t.target.stopLateWake(t.run)).toBeNull();
    await t.sweep(60_000);
    expect(t.box).toEqual({ awake: true, stops: 0 });
  });
});
