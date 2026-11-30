import { beforeEach, describe, expect, it, vi } from "vitest";

const sleeps: number[] = [];
const advance = vi.fn();
const giveUp = vi.fn();
vi.mock("workflow", () => ({ sleep: async (ms: number) => { sleeps.push(ms); } }));
vi.mock("@fx/api/src/sse/pools.js", () => ({ appUserPool: () => ({ pool: true }) }));
vi.mock("../lib/runnerRoutes", () => ({ failRunnerLeases: async () => ({ runIds: [], complete: true }), runnerDeps: () => ({ deps: true }) }));
vi.mock("@fx/api/src/machines/unpark.js", () => ({ advanceUnpark: (...a: unknown[]) => advance(...a), giveUpUnpark: (...a: unknown[]) => giveUp(...a) }));

const ARGS = { accountId: "a1", userId: "u1", serverId: "s1", jobId: "j1" };

/** D#845 MC-6b1: the unpark Workflow only loops and sleeps; every decision is in `advanceUnpark`, which is tested against a real database. */
describe("machine unpark workflow", () => {
  beforeEach(() => {
    sleeps.length = 0;
    advance.mockReset();
    giveUp.mockReset();
  });

  it("looks again after the sleep each look asks for, with the account's own pool and the full deps, and ends at the first final look", async () => {
    advance
      .mockResolvedValueOnce({ final: false, step: "creating", delaySeconds: 10 })
      .mockResolvedValueOnce({ final: false, step: "booting", delaySeconds: 0 })
      .mockResolvedValueOnce({ final: true, step: "unparked", delaySeconds: 0 });
    const { machineUnparkWorkflow } = await import("./machineUnpark");
    expect(await machineUnparkWorkflow(ARGS)).toBe("unparked");
    expect(sleeps).toEqual([10_000]);
    expect(advance).toHaveBeenCalledTimes(3);
    expect(advance).toHaveBeenCalledWith({ pool: { pool: true }, principal: { accountId: "a1", userId: "u1" } }, { deps: true }, "s1", "j1");
  });

  it("ends on a failed look (it waits for Retry or Cancel, which start a new run) and gives up on a job that never changes", async () => {
    const { machineUnparkWorkflow } = await import("./machineUnpark");
    advance.mockResolvedValueOnce({ final: true, step: "running", delaySeconds: 0 });
    expect(await machineUnparkWorkflow(ARGS)).toBe("running");
    expect(giveUp).not.toHaveBeenCalled();
    advance.mockReset().mockResolvedValue({ final: false, step: "running", delaySeconds: 10 });
    expect(await machineUnparkWorkflow(ARGS)).toBe("gave_up");
    expect(advance).toHaveBeenCalledTimes(1500);
    // the run writes the failure itself, for its own job, so the row is never left `starting` with no run behind it
    expect(giveUp).toHaveBeenCalledTimes(1);
    expect(giveUp).toHaveBeenCalledWith({ pool: { pool: true }, principal: { accountId: "a1", userId: "u1" } }, "s1", "j1");
  });
});
