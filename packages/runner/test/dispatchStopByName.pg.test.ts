import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildExecutionRun, type StartAgentRunInput } from "../src/startAgentRun.js";
import { insertAgentRun } from "../src/runStatusWriter.js";
import { SandboxTarget } from "../src/targets/sandboxTarget.js";
import { seedAccount, seedRepo, seedWorkItem } from "./helpers/seed.js";
import { createSandboxTargetHarness } from "./helpers/sandboxTargetFakes.js";
import { pgHarness } from "./helpers/pgHarness.js";

/**
 * The three places `dispatch` stops a sandbox after it was made: the run had left "pending" once the sandbox was created, or by the last look before the agent's
 * command, or a cancel reached this instance while the command was starting. An executor's sandbox name is shared by every run on the pull request.
 */
describe("dispatch stops a sandbox by name only when the name is its own [pg]", () => {
  const db = pgHarness();

  async function scenario(o: { at: "created" | "beforeStart" | "starting"; owner: "own" | "newer" | "unreadable" }) {
    const accountId = randomUUID();
    const repoId = randomUUID();
    const workItemId = randomUUID();
    await seedAccount(db.admin, accountId);
    await seedRepo(db.admin, accountId, repoId);
    await seedWorkItem(db.admin, accountId, workItemId, repoId, { ghNumber: 7 });
    const harness = createSandboxTargetHarness(db.runWriterPool, []);
    const input: StartAgentRunInput = {
      accountId, repoId, workItemId, pr: 7, role: "executor", product: "team", roleCard: "card", prompt: "fix it", model: "haiku-4.5", capUsd: 5,
      spend: { plan: "starter", estimateComputeUsd: 1, trigger: "foreground" },
    };
    const newRun = async (): Promise<ReturnType<typeof buildExecutionRun>> => {
      const id = randomUUID();
      await insertAgentRun(db.runWriterPool, { id, accountId, workItemId, role: "executor", runtime: "production", executionMode: "sandbox", dispatchRepoId: repoId, dispatchPrNumber: 7 });
      return buildExecutionRun(id, input);
    };
    const run = await newRun();
    // One live executor run per pull request: a newer run exists only once this one has been ended, and it takes the name by asking for the sandbox.
    const takeTheName = async (): Promise<void> => {
      await db.admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE id = $1", [run.id]);
      await db.admin.query("UPDATE agent_runs SET sandbox_requested_at = now() WHERE id = $1", [(await newRun()).id]);
    };

    const seen = { stops: 0, starts: 0, abandoned: 0 };
    const base = harness.deps.sandboxPort;
    const target: SandboxTarget = new SandboxTarget({
      ...harness.deps,
      sandboxPort: {
        ...base,
        async stop(h) {
          seen.stops++;
          return base.stop(h);
        },
        startDetached(h, opts) {
          seen.starts++;
          // The cancel that reached this instance while the command was starting.
          if (o.at === "starting") (target as unknown as { runs: Map<string, { cancelRequested?: boolean }> }).runs.get(run.id)!.cancelRequested = true;
          return { ...base.startDetached(h, opts), abandon: async () => void seen.abandoned++ };
        },
      },
    });
    const reads = target as unknown as { isRunStillPending: (a: string, r: string) => Promise<boolean>; hasNewerLiveSibling: () => Promise<boolean> };
    const look = reads.isRunStillPending.bind(target);
    let looks = 0;
    // The look (1: the sandbox is created, 2: before the command) at which this happens. For "starting" the second look still answers "pending": the run ends just after it.
    reads.isRunStillPending = async (a, r) => {
      if (++looks !== (o.at === "created" ? 1 : 2)) return look(a, r);
      if (o.owner === "newer") await takeTheName();
      return o.at === "starting";
    };
    if (o.owner === "unreadable") reads.hasNewerLiveSibling = async () => Promise.reject(new Error("db down"));
    await target.admit(run, db.admin);
    const settled = await target.dispatch(run).then(() => "started", (e: Error) => e.name);
    return { seen, settled };
  }

  describe.each(["created", "beforeStart"] as const)("the run is no longer pending (%s)", (at) => {
    it("its own sandbox is stopped", async () => {
      const { seen, settled } = await scenario({ at, owner: "own" });
      expect(settled).toBe("DispatchAbortedError");
      expect(seen).toMatchObject({ stops: 1, starts: 0 });
    });

    it.each(["newer", "unreadable"] as const)("a name that is, or may be, a newer run's is left running (%s)", async (owner) => {
      const { seen, settled } = await scenario({ at, owner });
      expect(settled).toBe("DispatchAbortedError");
      expect(seen).toMatchObject({ stops: 0, starts: 0 });
    });
  });

  describe("a cancel reached this instance while the command was starting", () => {
    it("its own sandbox is stopped", async () => {
      const { seen } = await scenario({ at: "starting", owner: "own" });
      expect(seen).toMatchObject({ starts: 1, stops: 1, abandoned: 0 });
    });

    it.each(["newer", "unreadable"] as const)("a name that is, or may be, a newer run's is left running and only the command is ended (%s)", async (owner) => {
      const { seen } = await scenario({ at: "starting", owner });
      expect(seen).toMatchObject({ starts: 1, stops: 0, abandoned: 1 });
    });
  });
});
