import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildExecutionRun, type StartAgentRunInput } from "../src/startAgentRun.js";
import { insertAgentRun } from "../src/runStatusWriter.js";
import { SandboxTarget } from "../src/targets/sandboxTarget.js";
import { sandboxNameFor } from "../src/sandboxNaming.js";
import { seedAccount, seedRepo, seedWorkItem } from "./helpers/seed.js";
import { createSandboxTargetHarness } from "./helpers/sandboxTargetFakes.js";
import { pgHarness } from "./helpers/pgHarness.js";
import { assistantLine, resultLine, sliceRig } from "./helpers/sliceRig.js";

/**
 * The stop that goes with a kill (a spending limit, a broken model key), for an executor whose sandbox name a newer run may hold by then. The port is the real one
 * over the recording VM, so "the command ends" is the port's own doing: it kills the command when the metering callback throws, whether or not a stop follows.
 */
const KILLS = {
  "a spending limit": assistantLine("m1", 50_000_000),
  "a broken model key": resultLine("API Error: 401 authentication_error: invalid x-api-key", { is_error: true }),
};

describe("a kill stops an executor sandbox unless a newer run is known to own its name [pg]", () => {
  const db = pgHarness();

  async function scenario(line: string, owner: "own" | "newer" | "unreadable" | "hanging", o: { before?: string; finalize?: boolean } = {}) {
    const accountId = randomUUID();
    const repoId = randomUUID();
    const workItemId = randomUUID();
    await seedAccount(db.admin, accountId);
    await seedRepo(db.admin, accountId, repoId);
    await seedWorkItem(db.admin, accountId, workItemId, repoId, { ghNumber: 7 });
    const harness = createSandboxTargetHarness(db.runWriterPool, []);
    if (o.finalize) delete (harness.deps as { finalizeBeforeResume?: boolean }).finalizeBeforeResume;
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
    const name = sandboxNameFor({ role: "executor", runId: run.id, accountId, repoId, pr: 7 });
    const rig = sliceRig({ script: { lines: [...(o.before === undefined ? [] : [o.before]), line], endless: true }, runId: run.id, sandboxName: name });
    const at: { thrown?: number } = {};
    const reads = () => target as unknown as { hasNewerLiveSibling: () => Promise<boolean> };
    const target: SandboxTarget = new SandboxTarget({
      ...harness.deps,
      killOwnershipWaitMs: 500,
      sandboxPort: {
        ...rig.port,
        startDetached: (handle, opts) =>
          rig.port.startDetached(handle, {
            ...opts,
            onEvent: async (event, meta) => {
              // The run is ended elsewhere and a newer one takes the name (or the reads of who owns it go bad) just before the line that kills.
              if (owner === "newer" && !(o.before !== undefined && event.usage !== undefined)) {
                await db.admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE id = $1", [run.id]);
                await db.admin.query("UPDATE agent_runs SET sandbox_requested_at = now() WHERE id = $1", [(await newRun()).id]);
              }
              if (owner === "unreadable") reads().hasNewerLiveSibling = async () => Promise.reject(new Error("db down"));
              if (owner === "hanging") reads().hasNewerLiveSibling = () => new Promise<never>(() => undefined);
              try {
                await opts.onEvent(event, meta);
              } catch (err) {
                at.thrown ??= Date.now();
                throw err;
              }
            },
          }),
      },
    });
    await target.admit(run, db.admin);
    await target.dispatch(run);
    const seen = (kind: string): boolean => rig.vm.log.some((e) => e.kind === kind);
    const waitFor = async (kind: string): Promise<number> => {
      for (let i = 0; i < 300 && !seen(kind); i++) await new Promise((r) => setTimeout(r, 5));
      expect(seen(kind), kind).toBe(true);
      return Date.now() - at.thrown!;
    };
    const booked = async (): Promise<number[]> =>
      (await db.admin.query<{ usd: string }>("SELECT usd::text AS usd FROM ledger WHERE run_id = $1 AND budget = 'model'", [run.id])).rows.map((r) => Number(r.usd));
    return { seen, waitFor, booked };
  }

  describe.each(Object.keys(KILLS) as Array<keyof typeof KILLS>)("%s", (kill) => {
    it.each(["own", "unreadable"] as const)("the command ends and the sandbox is stopped (%s)", async (owner) => {
      const s = await scenario(KILLS[kill], owner);
      await s.waitFor("agent_kill");
      await s.waitFor("sandbox_stop");
    });

    it("a newer run's sandbox is left on, and the old run's command still ends", async () => {
      const s = await scenario(KILLS[kill], "newer");
      await s.waitFor("agent_kill");
      await new Promise((r) => setTimeout(r, 700)); // past the wait for the ownership read
      expect(s.seen("sandbox_stop")).toBe(false);
      if (kill === "a spending limit") expect(await s.booked()).toHaveLength(1);
    });

    it("an ownership read that never answers holds neither the command's kill nor, past its bound, the stop", async () => {
      const s = await scenario(KILLS[kill], "hanging");
      expect(await s.waitFor("agent_kill")).toBeLessThan(400);
      expect(s.seen("sandbox_stop")).toBe(false);
      expect(await s.waitFor("sandbox_stop")).toBeGreaterThanOrEqual(450);
    });
  });

  it("what a run with a broken key had spent is booked once by its own finalize, which leaves the newer run's sandbox on too", async () => {
    const s = await scenario(KILLS["a broken model key"], "newer", { before: assistantLine("m1", 100_000), finalize: true });
    await s.waitFor("agent_kill");
    for (let i = 0; i < 200 && (await s.booked()).length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 700));
    const booked = await s.booked();
    expect(booked).toHaveLength(1);
    expect(booked[0]).toBeGreaterThan(0);
    expect(s.seen("sandbox_stop")).toBe(false);
  });
});
