import { beforeEach, describe, expect, it, vi } from "vitest";

const sleeps: number[] = [];
const advance = vi.fn();
const giveUp = vi.fn();
vi.mock("workflow", () => ({ sleep: async (ms: number) => { sleeps.push(ms); } }));
vi.mock("@fx/api/src/sse/pools.js", () => ({ appUserPool: () => ({ pool: true }) }));
vi.mock("../lib/runnerRoutes", () => ({ failRunnerLeases: async () => ({ runIds: [], complete: true }), runnerDeps: () => ({ deps: true }) }));
vi.mock("@fx/api/src/machines/park.js", () => ({ advancePark: (...a: unknown[]) => advance(...a), giveUpPark: (...a: unknown[]) => giveUp(...a) }));

const ARGS = { accountId: "a1", userId: "u1", serverId: "s1", jobId: "j1" };

/** D#845 MC-6a1: the park Workflow only loops and sleeps; every decision is in `advancePark`, which is tested against a real database. */
describe("machine park workflow", () => {
  beforeEach(() => {
    sleeps.length = 0;
    advance.mockReset();
    giveUp.mockReset();
  });

  it("looks again after the sleep each look asks for, with the account's own pool and the full deps, and ends at the first final look", async () => {
    advance
      .mockResolvedValueOnce({ final: false, step: "pausing", delaySeconds: 10 })
      .mockResolvedValueOnce({ final: false, step: "powering_off", delaySeconds: 0 })
      .mockResolvedValueOnce({ final: true, step: "parked", delaySeconds: 0 });
    const { machineParkWorkflow } = await import("./machinePark");
    expect(await machineParkWorkflow(ARGS)).toBe("parked");
    expect(sleeps).toEqual([10_000]);
    expect(advance).toHaveBeenCalledTimes(3);
    expect(advance).toHaveBeenCalledWith({ pool: { pool: true }, principal: { accountId: "a1", userId: "u1" } }, { deps: true }, "s1", "j1");
  });

  it("ends on a failed look (it waits for Retry or Cancel, which start a new run) and gives up on a job that never changes", async () => {
    const { machineParkWorkflow } = await import("./machinePark");
    advance.mockResolvedValueOnce({ final: true, step: "verifying", delaySeconds: 0 });
    expect(await machineParkWorkflow(ARGS)).toBe("verifying");
    expect(giveUp).not.toHaveBeenCalled();
    advance.mockReset().mockResolvedValue({ final: false, step: "verifying", delaySeconds: 10 });
    expect(await machineParkWorkflow(ARGS)).toBe("gave_up");
    expect(advance).toHaveBeenCalledTimes(1500);
    // the run writes the failure itself, for its own job, so the row is never left `parking` with no run behind it
    expect(giveUp).toHaveBeenCalledTimes(1);
    expect(giveUp).toHaveBeenCalledWith({ pool: { pool: true }, principal: { accountId: "a1", userId: "u1" } }, "s1", "j1");
  });
});
