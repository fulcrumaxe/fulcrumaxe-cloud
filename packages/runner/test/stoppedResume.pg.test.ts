import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildExecutionRun, type StartAgentRunInput } from "../src/startAgentRun.js";
import { insertAgentRun } from "../src/runStatusWriter.js";
import { cancelRun } from "../src/cancelRun.js";
import { SandboxTarget } from "../src/targets/sandboxTarget.js";
import { createVercelSandboxPort } from "../src/vercelSandboxPort.js";
import { sweepComputeSettle } from "../src/computeSettleSweep.js";
import { seedAccount, seedMember, seedRepo, seedWorkItem } from "./helpers/seed.js";
import { createSandboxTargetHarness } from "./helpers/sandboxTargetFakes.js";
import { pgHarness } from "./helpers/pgHarness.js";

/**
 * A resumed round stopped by the process that started it, over the real port and a stand-in SDK, and what its compute hold then costs. [pg]
 * The stand-in assumes: a sandbox being put away cannot be woken, a wake starts a session, and the provider lists that session's usage.
 */
describe("a resumed round stopped while its kept sandbox is not yet awake [pg]", () => {
  const db = pgHarness();

  async function stopAt(at: "the settle wait" | "the wake") {
    const accountId = randomUUID();
    const repoId = randomUUID();
    const workItemId = randomUUID();
    const userId = randomUUID();
    await seedAccount(db.admin, accountId);
    await seedMember(db.admin, accountId, userId);
    await seedRepo(db.admin, accountId, repoId);
    await seedWorkItem(db.admin, accountId, workItemId, repoId, { ghNumber: 7 });
    const harness = createSandboxTargetHarness(db.runWriterPool, []);

    let looks = 0;
    let woken = false;
    let stoppedAwake = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let wakeAsked = false;
    const box = (name: string) => ({
      name,
      status: woken ? "running" : at === "the settle wait" ? "snapshotting" : "stopped",
      timeout: 7_200_000,
      currentSession: () => ({ sessionId: woken ? "sess-woken" : "sess-old" }),
      stop: async () => {
        if (woken) stoppedAwake = true;
      },
      listSessions: async () => ({
        sessions: woken ? [{ id: "sess-woken", memory: 2048, region: "iad1", duration: 2_000, activeCpuDurationMs: 100, networkTransfer: { egress: 0 } }] : [],
        pagination: { next: null },
      }),
    });
    const sdk = {
      create: async () => Promise.reject(new Error("nothing is created by a resume")),
      get: async (params: { name: string; resume?: boolean }) => {
        looks++;
        if (params.resume === true) {
          wakeAsked = true;
          await held;
          woken = true;
        }
        return box(params.name);
      },
    };
    const port = createVercelSandboxPort({ teamId: "t", projectId: "p", getToken: async () => "tok", sdk: sdk as never, settle: { waitMs: 60_000, pollMs: 5 }, measureRetryDelayMs: 0 });
    let stopSent!: () => void;
    const sent = new Promise<void>((resolve) => (stopSent = resolve));
    const realStop = port.stop.bind(port);
    port.stop = async (handle) => {
      const done = realStop(handle);
      stopSent();
      return done;
    };
    const target = new SandboxTarget({ ...harness.deps, sandboxPort: port });
    const input: StartAgentRunInput = {
      accountId, repoId, workItemId, pr: 7, role: "executor", product: "team", roleCard: "card", prompt: "fix it", model: "haiku-4.5", capUsd: 5,
      spend: { plan: "starter", estimateComputeUsd: 1, trigger: "foreground" },
    };
    const id = randomUUID();
    await insertAgentRun(db.runWriterPool, { id, accountId, workItemId, role: "executor", runtime: "production", executionMode: "sandbox", dispatchRepoId: repoId, dispatchPrNumber: 7 });
    const run = buildExecutionRun(id, input);
    await target.admit(run, db.admin);
    const resumed = target.resume(run, "cc-session-42").catch(() => undefined);
    const until = async (seen: () => boolean) => {
      while (!seen()) await new Promise((resolve) => setTimeout(resolve, 5));
    };
    await until(() => (at === "the settle wait" ? looks > 2 : wakeAsked));
    const cancelled = cancelRun({ pool: db.runWriterPool, principal: { accountId, userId, role: "owner" } as never }, id, { sandbox: target });
    await sent;
    release();
    await Promise.all([resumed, cancelled]);
    const compute = async () => (await db.admin.query(`SELECT usd::float AS usd, compute_basis AS basis FROM ledger WHERE run_id = $1 AND kind = 'compute'`, [id])).rows;
    const atOnce = await compute();
    await sweepComputeSettle({ pool: db.runWriterPool, target, now: () => new Date(Date.now() + 24 * 3600_000) });
    return { atOnce, after: await compute(), woken, stoppedAwake };
  }

  it("during the settle wait: nothing was woken, and the hold closes at $0 at once", async () => {
    const out = await stopAt("the settle wait");
    expect(out.woken).toBe(false);
    expect(out.atOnce).toEqual([{ usd: 0, basis: "no_sandbox" }]);
    expect(out.after).toEqual(out.atOnce);
  });

  it("during the wake: the woken session is stopped and billed for what it used, not for the whole hold", async () => {
    const out = await stopAt("the wake");
    expect(out.woken).toBe(true);
    expect(out.stoppedAwake).toBe(true);
    expect(out.after).toHaveLength(1);
    expect(out.after[0]).toMatchObject({ basis: "measured" });
    expect(out.after[0].usd).toBeLessThan(0.01);
  });
});
