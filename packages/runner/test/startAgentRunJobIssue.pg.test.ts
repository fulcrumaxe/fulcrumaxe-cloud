import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DISPATCH_RETRY, startAgentRun, type StartAgentRunInput } from "../src/startAgentRun.js";
import { SandboxTarget } from "../src/targets/sandboxTarget.js";
import { JobIssueError } from "../src/targets/jobIssuer.js";
import { DispatchFailedError, type ExecutionRun, type ExecutionTargetRegistry } from "../src/executionTarget.js";
import { seedAccount, seedRepo } from "./helpers/seed.js";
import { createSandboxTargetHarness } from "./helpers/sandboxTargetFakes.js";
import { pgHarness } from "./helpers/pgHarness.js";

/**
 * [pg] What the start path does with the job issuer's closed refusal: a final code fails the run at once, is logged with its code and is recorded on the run for the card;
 * a refusal that may pass (GitHub could not be read) is asked again before the run is failed for it.
 */
describe("startAgentRun with a job issuer refusal [pg]", () => {
  const db = pgHarness();
  const savedDelays = [...DISPATCH_RETRY.delaysMs];
  afterEach(() => {
    DISPATCH_RETRY.delaysMs = [...savedDelays];
    vi.restoreAllMocks();
  });

  async function setup(refusals: JobIssueError[]) {
    const accountId = randomUUID();
    const repoId = randomUUID();
    await seedAccount(db.admin, accountId);
    await seedRepo(db.admin, accountId, repoId);
    const harness = createSandboxTargetHarness(db.runWriterPool);
    const real = new SandboxTarget(harness.deps);
    const state = { calls: 0 };
    // The sandbox target stands in for a runner target: its dispatch refuses as the issuer does, for as many calls as it is given refusals, then answers as itself.
    const target = Object.assign(Object.create(real), {
      async dispatch(run: ExecutionRun) {
        const refusal = refusals[state.calls++];
        if (refusal) throw refusal;
        return real.dispatch(run);
      },
    }) as SandboxTarget;
    const registry: ExecutionTargetRegistry = { sandbox: target };
    const input: StartAgentRunInput = { accountId, repoId, role: "code-reviewer", product: "team", roleCard: "fake role card", prompt: "fake prompt", model: "haiku-4.5", capUsd: 5, spend: { plan: "starter", estimateComputeUsd: 1, trigger: "foreground" } };
    return { accountId, registry, input, state };
  }
  const runOf = async (accountId: string) => (await db.admin.query<{ id: string; status: string }>("SELECT id, status FROM agent_runs WHERE account_id = $1", [accountId])).rows[0]!;
  const eventsOf = async (runId: string, kind: string) => (await db.admin.query<{ payload: Record<string, unknown> }>("SELECT payload FROM run_events WHERE run_id = $1 AND kind = $2 ORDER BY seq", [runId, kind])).rows.map((r) => r.payload);

  it("a final refusal fails the run once, logs its code, and records the code on the run", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = await setup([new JobIssueError("spec_without_discussion")]);
    await expect(startAgentRun(db.runWriterPool, s.registry, s.input)).rejects.toThrow(DispatchFailedError);
    expect(s.state.calls).toBe(1);
    const run = await runOf(s.accountId);
    expect(run.status).toBe("failed");
    expect(await eventsOf(run.id, "run.dispatch_refused")).toEqual([{ code: "spec_without_discussion" }]);
    const logged = warn.mock.calls.map((c) => String(c[0])).find((l) => l.includes("run.dispatch_failed"));
    expect(JSON.parse(logged!)).toMatchObject({ event: "run.dispatch_failed", run_id: run.id, error: "JobIssueError", code: "spec_without_discussion", retryable: false });
  });

  it("a refusal that may pass is asked again, and the run goes on when a later try is issued", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    DISPATCH_RETRY.delaysMs = [0, 0, 0];
    const s = await setup([new JobIssueError("continues_base_unavailable", { retryable: true }), new JobIssueError("continues_base_unavailable", { retryable: true })]);
    const out = await startAgentRun(db.runWriterPool, s.registry, s.input);
    expect(out.status).not.toBe("failed");
    expect(s.state.calls).toBe(3);
    const run = await runOf(s.accountId);
    expect(run.status).not.toBe("failed");
    expect(await eventsOf(run.id, "run.dispatch_refused")).toEqual([]);
  });

  it("a refusal that keeps passing is retried a bounded number of times, then fails the run with its code recorded as retryable", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    DISPATCH_RETRY.delaysMs = [0, 0];
    const s = await setup(Array.from({ length: 10 }, () => new JobIssueError("continues_base_unavailable", { retryable: true })));
    await expect(startAgentRun(db.runWriterPool, s.registry, s.input)).rejects.toThrow(DispatchFailedError);
    expect(s.state.calls).toBe(3);
    const run = await runOf(s.accountId);
    expect(run.status).toBe("failed");
    expect(await eventsOf(run.id, "run.dispatch_refused")).toEqual([{ code: "continues_base_unavailable" }]);
    const logged = warn.mock.calls.map((c) => String(c[0])).find((l) => l.includes("run.dispatch_failed"));
    expect(JSON.parse(logged!)).toMatchObject({ code: "continues_base_unavailable", retryable: true });
  });

  it("a refusal that is not the issuer's leaves no refusal record", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = await setup([]);
    const real = s.registry.sandbox as unknown as { dispatch: () => Promise<never> };
    real.dispatch = async () => {
      throw new Error("boom");
    };
    await expect(startAgentRun(db.runWriterPool, s.registry, s.input)).rejects.toThrow(DispatchFailedError);
    const run = await runOf(s.accountId);
    expect(await eventsOf(run.id, "run.dispatch_refused")).toEqual([]);
  });
});
