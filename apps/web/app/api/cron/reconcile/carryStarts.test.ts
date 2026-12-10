import { afterEach, describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({ causes: [] as Array<string | undefined>, woken: [] as string[] }));
vi.mock("@fx/core/src/pendingWork", async (original) => ({
  ...(await original<typeof import("@fx/core/src/pendingWork")>()),
  markRunnerWork: (accountId: string) => { seen.woken.push(accountId); return Promise.resolve(); },
}));
vi.mock("@fx/runner-cloud", async (original) => ({
  ...(await original<typeof import("@fx/runner-cloud")>()),
  drainOperateQueue: async () => ({ not_configured: false, issued: 0, results: [] }),
  issueSystemStarts: async (_deps: unknown, scope: { cause?: string }) => {
    seen.causes.push(scope.cause);
    return { not_configured: false, issued: scope.cause === "state_carry" ? 1 : 0, results: scope.cause === "state_carry" ? [{ account_id: "a", repo_id: "r", result: "issued" }] : [] };
  },
}));

const { defaultReconcileDeps, logStartResults } = await import("./handler.js");

/** D#845 MC-9b2d: the start of a move whose carry is sealed rides the 60 s start job, after the first starts and the engine update restarts, on the same time budget; FU-365: so does the restart after a switch back to the app, last. */
describe("the reconcile tick's system starts", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("also runs the state carry pass and the identity-switch restart pass, and counts what it issued", async () => {
    vi.stubEnv("DATABASE_URL_PLATFORM_OPS", "postgres://unused.invalid/none");
    seen.woken.length = 0;
    const pass = await defaultReconcileDeps().engineSystemStarts!({ msLeft: () => 1000 });
    expect(seen.causes).toEqual([undefined, "engine_update", "state_carry", "identity_switched"]);
    // push, not poll: the account whose start was just issued has its runner woken
    expect(seen.woken).toEqual(["a"]);
    expect(pass).toEqual({ not_configured: false, issued: 1, results: [{ account_id: "a", repo_id: "r", result: "issued" }] });
  });

  // Bug 54: the restart of a merged engine update is issued alone, held to its repo, with the runner woken.
  it("with the cause engine_update runs only that pass, for the account and repo, and wakes the runner", async () => {
    vi.stubEnv("DATABASE_URL_PLATFORM_OPS", "postgres://unused.invalid/none");
    seen.woken.length = 0;
    seen.causes.length = 0;
    const pass = await defaultReconcileDeps().engineSystemStarts!({ msLeft: () => 1000, accountId: "a", repoId: "r", cause: "engine_update" });
    expect(seen.causes).toEqual(["engine_update"]);
    expect(pass.issued).toBe(0);
    expect(seen.woken).toEqual([]);
  });

  it("logs every start that was not issued, by cause and result code with the row ids and nothing else, and nothing for an issued one", () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((l: unknown) => void lines.push(String(l)));
    const codes = ["busy", "cause_gone", "plan", "epoch_moved", "not_placed", "machine_parking", "engine_start_reissued", "github_unavailable", "github_refused", "error"];
    try {
      logStartResults("engine_update", [{ account_id: "a", repo_id: "r", result: "issued" }, ...codes.map((result) => ({ account_id: "a", repo_id: "r", result }))]);
    } finally {
      spy.mockRestore();
    }
    expect(lines.map((l) => JSON.parse(l))).toEqual(codes.map((result) => ({ event: "reconcile.engine_start_result", cause: "engine_update", result, account_id: "a", repo_id: "r" })));
  });
});
