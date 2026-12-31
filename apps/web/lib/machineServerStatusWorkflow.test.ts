import { beforeEach, describe, expect, it, vi } from "vitest";
import { PUBLIC_MAX_AGE_SECONDS } from "@fx/api/src/machines/publicMaxAge.js";

/** D#6: the status worker follows a server for as long as the server's row may still change, walked here second by second on a pretend clock. */
const clock = vi.hoisted(() => ({ seconds: 0, looks: 0, delay: 60, finalAfter: 0 }));
vi.mock("workflow", () => ({ sleep: async (ms: number) => void (clock.seconds += ms / 1000), FatalError: class extends Error {}, getStepMetadata: () => ({ attempt: 1 }) }));
vi.mock("@fx/api/src/machines/lifecycle.js", () => ({
  advanceServer: async () => {
    clock.looks += 1;
    const final = clock.seconds > clock.finalAfter;
    return { final, status: final ? "failed" : "registering", delaySeconds: final ? 0 : clock.delay };
  },
}));
vi.mock("@fx/api/src/sse/pools.js", () => ({ appUserPool: () => ({}) }));
vi.mock("@fx/api/src/machines/projectServer.js", () => ({ removeProjectOfServer: vi.fn() }));
vi.mock("./runnerRoutes", () => ({ runnerDeps: () => ({}) }));
vi.mock("./machineServerPorts", () => ({ wireMachineServerPorts: () => {} }));

const { machineServerStatusWorkflow } = await import("../workflows/machineServers");
const run = () => machineServerStatusWorkflow({ accountId: "a", userId: "u", serverId: "s" });

describe("machineServerStatusWorkflow", () => {
  beforeEach(() => Object.assign(clock, { seconds: 0, looks: 0 }));

  // The sleeps a server can be given: while it reports, and while it waits long for its certificate.
  it.each([15, 60, 300])("with sleeps of %i s it is still there when the longest rule ends the row", async (delay) => {
    Object.assign(clock, { delay, finalAfter: PUBLIC_MAX_AGE_SECONDS });
    expect(await run()).toBe("failed");
    expect(clock.seconds).toBeGreaterThan(PUBLIC_MAX_AGE_SECONDS);
  });

  it("stops by itself soon after that for a row that never changes", async () => {
    Object.assign(clock, { delay: 300, finalAfter: Number.POSITIVE_INFINITY });
    expect(await run()).toBe("gave_up");
    expect(clock.seconds).toBeLessThanOrEqual(PUBLIC_MAX_AGE_SECONDS + 900);
  });
});
