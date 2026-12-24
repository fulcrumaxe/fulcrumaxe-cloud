import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { startAgentRun, type StartAgentRunInput } from "../src/startAgentRun.js";
import { SandboxTarget } from "../src/targets/sandboxTarget.js";
import type { SandboxPort } from "../src/sandboxPort.js";
import type { VerifyAnswerRead } from "../src/sandboxAnswer.js";
import type { TerminalReport } from "../src/executionTarget.js";
import { seedAccount, seedMember, seedRepo, seedWorkItem } from "./helpers/seed.js";
import { createSandboxTargetHarness } from "./helpers/sandboxTargetFakes.js";
import { pgHarness } from "./helpers/pgHarness.js";
import { envelopeBlock, resultLine, sliceRig } from "./helpers/sliceRig.js";
import { insertReader } from "../src/readerStore.js";
import { sandboxNameFor } from "../src/sandboxNaming.js";

/** D#6 P4b: what a sandbox deploy verifier's run stores. The run is started as another role and finalized as the verifier, which nothing can start yet. [pg] */
describe("D#6 P4b: the verifier's stored envelope is the sandbox's answer file [pg]", () => {
  const db = pgHarness();
  const CLAIM = { journeys: [{ id: "c1", result: "pass", note: "model text" }] };
  const ANSWER: VerifyAnswerRead = { ok: true, origin: "https://app.example.test", answer: { journeys: [] } };

  async function finalize(role: "deploy-verifier" | "code-reviewer", report: TerminalReport, read: VerifyAnswerRead | "throws" | "none", noSpec = false) {
    const accountId = randomUUID();
    const userId = randomUUID();
    const repoId = randomUUID();
    const workItemId = randomUUID();
    await seedAccount(db.admin, accountId);
    await seedMember(db.admin, accountId, userId);
    await seedRepo(db.admin, accountId, repoId);
    await seedWorkItem(db.admin, accountId, workItemId, repoId, { ghNumber: 5 });
    const input: StartAgentRunInput = {
      accountId, repoId, workItemId, role: "code-reviewer", product: "team", roleCard: "rc", prompt: "p", model: "haiku-4.5", capUsd: 5,
      spend: { plan: "starter", estimateComputeUsd: 1, trigger: "foreground" },
    };
    const h = createSandboxTargetHarness(db.runWriterPool);
    const order: string[] = [];
    const inner = h.deps.sandboxPort;
    const port: SandboxPort = {
      ...inner,
      // The agent never ends on its own: the test ends the run.
      startDetached: (handle, opts) => (inner.startDetached(handle, opts), { handle, hookFired: new Promise(() => undefined) }),
      stop: async (handle) => (order.push("stop"), inner.stop(handle)),
      readVerifyAnswer: read === "none" ? undefined : async () => {
        order.push("read");
        if (read === "throws") throw new Error("boom");
        return read;
      },
    };
    const target = new SandboxTarget({ ...h.deps, sandboxPort: port });
    const started = await startAgentRun(db.runWriterPool, { sandbox: target }, input);
    if (started.status !== "running") throw new Error("run did not start");
    // A verifier's run carries its launch spec (only its presence is read here).
    const spec = role === "deploy-verifier" && !noSpec ? { verify: { method: "playwright_sandbox", baseUrl: "https://app.example.test" } as never } : {};
    await target.finalize({ id: started.id, accountId, repoId, role, product: "team", roleCard: "rc", prompt: "p", model: "haiku-4.5", capUsd: 5, spend: input.spend, ...spec }, report);
    const { rows } = await db.admin.query<{ status: string; envelope: unknown }>("SELECT status, envelope FROM agent_runs WHERE id = $1", [started.id]);
    return { ...rows[0]!, order, runId: started.id };
  }

  it("stores the answer, read before the stop, in place of what the model said", async () => {
    const r = await finalize("deploy-verifier", { status: "succeeded", envelope: CLAIM }, ANSWER);
    expect(r.order).toEqual(["read", "stop"]);
    expect(r.status).toBe("succeeded");
    expect(r.envelope).toEqual({ fx_sandbox_answer: { v: 1, run_id: r.runId, origin: "https://app.example.test", answer: { journeys: [] } } });
    expect(JSON.stringify(r.envelope)).not.toContain("model text");
  });

  it.each([
    ["no answer file", { ok: false, reason: "missing" } as const, "missing"],
    ["a port that throws", "throws" as const, "unavailable"],
    ["a port without the read", "none" as const, "unavailable"],
  ])("%s is a failed run, whatever the model claimed", async (_label, read, problem) => {
    const r = await finalize("deploy-verifier", { status: "succeeded", envelope: CLAIM }, read);
    expect(r.status).toBe("failed");
    expect(r.envelope).toEqual({ fx_sandbox_answer: { v: 1, run_id: r.runId, problem } });
  });

  it("an agent that printed no envelope still has its answer read", async () => {
    const r = await finalize("deploy-verifier", { status: "failed", failureReason: "empty_agent_output", envelope: null }, ANSWER);
    expect(r.status).toBe("succeeded");
  });

  it("a checkpoint from the model neither times the run out nor is stored", async () => {
    const r = await finalize("deploy-verifier", { status: "timed_out", envelope: { verdict: "checkpoint" }, agentCheckpoint: { summary: "model text" } }, ANSWER);
    expect(r.status).toBe("succeeded");
    expect(JSON.stringify(r.envelope)).not.toContain("checkpoint");
  });

  it.each(["failed", "timed_out", "killed_spend"] as const)("an end that was not the agent's (%s) keeps its status and carries what the tester had saved", async (status) => {
    const r = await finalize("deploy-verifier", { status, envelope: CLAIM }, ANSWER);
    expect(r).toMatchObject({ status, order: ["read", "stop"] });
    expect(r.envelope).toEqual({ fx_sandbox_answer: { v: 1, run_id: r.runId, origin: "https://app.example.test", answer: { journeys: [] } } });
    expect(JSON.stringify(r.envelope)).not.toContain("model text");
  });

  it.each([[{ status: "failed" as const, envelope: CLAIM }, true], [{ status: "failed" as const, failureReason: "sandbox_error" as const, envelope: null }, false]])("a failure that is no stop part way reads nothing (%#)", async (report, noSpec) => {
    const r = await finalize("deploy-verifier", report, ANSWER, noSpec);
    expect(r).toMatchObject({ status: "failed", envelope: null, order: ["stop"] });
  });

  it("such an end with no readable answer stores nothing", async () => {
    const r = await finalize("deploy-verifier", { status: "failed", envelope: CLAIM }, { ok: false, reason: "missing" });
    expect(r).toMatchObject({ status: "failed", envelope: null });
  });

  it("another role is as before", async () => {
    const r = await finalize("code-reviewer", { status: "succeeded", envelope: CLAIM }, ANSWER);
    expect(r).toMatchObject({ status: "succeeded", envelope: CLAIM, order: ["stop"] });
  });

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** A run whose agent ends at once with `output`, finalized as `role` (nothing can dispatch a sandbox verifier yet): the workflow hook's payload and the stored row. */
  async function resumed(role: "deploy-verifier" | "code-reviewer", output: Record<string, unknown> | undefined, read: VerifyAnswerRead, during: { beforeWrite?: (runId: string) => Promise<unknown>; cancelBeforeEnd?: boolean } = {}) {
    const accountId = randomUUID();
    const repoId = randomUUID();
    await seedAccount(db.admin, accountId);
    await seedRepo(db.admin, accountId, repoId);
    const h = createSandboxTargetHarness(db.runWriterPool);
    const hooks: unknown[] = [];
    const inner = h.deps.sandboxPort;
    let cancel: (() => Promise<unknown>) | undefined;
    const port: SandboxPort = {
      ...inner,
      startDetached: (handle) => ({ handle, hookFired: sleep(50).then(() => cancel?.()).then(() => ({ type: "result", isError: false, ...(output && { agentOutput: output }) }) as never) }),
      readVerifyAnswer: async () => read,
    };
    class As extends SandboxTarget {
      override async finalize(...[run, ...rest]: Parameters<SandboxTarget["finalize"]>): ReturnType<SandboxTarget["finalize"]> {
        await during.beforeWrite?.(run.id);
        return super.finalize({ ...run, role }, ...rest);
      }
      // A cancelled run is never finalized, so the ending path's own role test is what runs: the dispatched run is renamed once it is under way.
      override async dispatch(...[run, ...rest]: Parameters<SandboxTarget["dispatch"]>): ReturnType<SandboxTarget["dispatch"]> {
        const original = { ...run };
        const dispatched = await super.dispatch(run, ...rest);
        if (during.cancelBeforeEnd) {
          cancel = async () => (await elsewhere("cancelled")(original.id), this.cancel(original));
          Object.assign(run, { role });
        }
        return dispatched;
      }
    }
    const target = new As({ ...h.deps, sandboxPort: port, finalizeBeforeResume: true, hooks: { resume: async (_token, result) => void hooks.push(result) } });
    const input: StartAgentRunInput = { accountId, repoId, role: "code-reviewer", product: "team", roleCard: "rc", prompt: "p", model: "haiku-4.5", capUsd: 5, spend: { plan: "starter", estimateComputeUsd: 1, trigger: "foreground" } };
    const started = await startAgentRun(db.runWriterPool, { sandbox: target }, input);
    if (started.status !== "running") throw new Error("run did not start");
    for (let i = 0; i < 200 && hooks.length === 0; i++) await sleep(25);
    const { rows } = await db.admin.query<{ status: string }>("SELECT status FROM agent_runs WHERE id = $1", [started.id]);
    return { hooks, stored: rows[0]!.status, runId: started.id };
  }

  it.each([
    ["deploy-verifier", { verdict: "pass" }, { ok: false, reason: "missing" }, "failed"],
    ["deploy-verifier", undefined, ANSWER, "succeeded"],
    ["code-reviewer", { verdict: "pass" }, { ok: false, reason: "missing" }, "succeeded"],
    ["code-reviewer", undefined, ANSWER, "failed"],
  ] as const)("the hook of a %s run (output %j) is resumed with the stored status", async (role, output, read, status) => {
    const r = await resumed(role, output, read);
    expect(r.stored).toBe(status);
    expect(r.hooks).toEqual([{ runId: r.runId, status }]);
  });

  const elsewhere = (to: string) => (runId: string) => db.admin.query("UPDATE agent_runs SET status = $2 WHERE id = $1", [runId, to]);

  // A hook has no `cancelled`: such a run wakes its waiter as failed.
  it.each([["cancelled", "failed"], ["timed_out", "timed_out"]])("the hook of a verifier whose row another writer made %s is told %s, not that it succeeded", async (to, told) => {
    const r = await resumed("deploy-verifier", undefined, ANSWER, { beforeWrite: elsewhere(to) });
    expect(r.stored).toBe(to);
    expect(r.hooks).toEqual([{ runId: r.runId, status: told }]);
  });

  it("the hook of a verifier cancelled on this instance before it ended is told it failed (the row is written by the canceller, as `cancelRun` does)", async () => {
    const r = await resumed("deploy-verifier", { verdict: "pass" }, ANSWER, { cancelBeforeEnd: true });
    expect(r.stored).toBe("cancelled");
    expect(r.hooks).toEqual([{ runId: r.runId, status: "failed" }]);
  });

  /** The sliced reader's answer to its caller, for a run finalized as `role`. */
  it.each([
    ["deploy-verifier", envelopeBlock("pass"), { ok: false, reason: "missing" }, "failed"],
    ["deploy-verifier", "no envelope", ANSWER, "succeeded"],
    ["code-reviewer", envelopeBlock("pass"), { ok: false, reason: "missing" }, "succeeded"],
  ] as const)("a sliced %s run answers its caller with the stored status (%#)", async (role, text, read, status) => {
    const accountId = randomUUID();
    const repoId = randomUUID();
    await seedAccount(db.admin, accountId);
    await seedRepo(db.admin, accountId, repoId);
    const h = createSandboxTargetHarness(db.runWriterPool);
    const idle: SandboxPort = { ...h.deps.sandboxPort, startDetached: (handle) => ({ handle, hookFired: new Promise(() => undefined), launched: Promise.resolve() }) };
    const spend = { plan: "starter" as const, estimateComputeUsd: 1, trigger: "foreground" as const, estimateModelUsd: 0.001, monthlyModelBudgetUsd: 1000, perSpawnCapUsd: 5 };
    const input: StartAgentRunInput = { accountId, repoId, role: "code-reviewer", product: "team", roleCard: "rc", prompt: "p", model: "haiku-4.5", capUsd: 5, spend };
    const started = await startAgentRun(db.runWriterPool, { sandbox: new SandboxTarget({ ...h.deps, sandboxPort: idle }) }, input);
    if (started.status !== "running") throw new Error("run did not start");
    const rig = sliceRig({ script: { lines: [resultLine(text)] }, runId: started.id, sandboxName: sandboxNameFor({ role, runId: started.id, accountId, repoId }) });
    const cmdId = await rig.startCommand();
    expect(await insertReader(db.runWriterPool, { accountId, runId: started.id, cmdId })).toBe(true);
    // The re-attach is told the role the command was started as: a verifier's re-attach needs its launch spec, which nothing passes yet.
    const port: SandboxPort = { ...rig.port, readSlice: (handle, o) => rig.port.readSlice!(handle, { ...o, role: "code-reviewer" }), readVerifyAnswer: async () => read };
    const target = new SandboxTarget({ ...h.deps, sandboxPort: port });
    const run = { id: started.id, accountId, repoId, role, product: "team" as const, roleCard: "rc", prompt: "p", model: "haiku-4.5", capUsd: 5, spend };
    expect(await target.readSlice(run, { untilMs: Date.now() + 60_000 })).toMatchObject({ done: true, status });
    const { rows } = await db.admin.query<{ status: string; envelope: unknown }>("SELECT status, envelope FROM agent_runs WHERE id = $1", [started.id]);
    expect(rows[0]!.status).toBe(status);
    // The status came from the answer read, not from a slice that failed some other way.
    expect(JSON.stringify(rows[0]!.envelope).includes("fx_sandbox_answer")).toBe(role === "deploy-verifier");
  });

  /** A sliced verifier run that claims a pass and has an answer, with `meanwhile` done after its last read: what `readSlice` then tells its caller. */
  async function slicedAfter(meanwhile: (target: SandboxTarget, run: Parameters<SandboxTarget["cancel"]>[0]) => Promise<unknown>) {
    const accountId = randomUUID();
    const repoId = randomUUID();
    await seedAccount(db.admin, accountId);
    await seedRepo(db.admin, accountId, repoId);
    const h = createSandboxTargetHarness(db.runWriterPool);
    const idle: SandboxPort = { ...h.deps.sandboxPort, startDetached: (handle) => ({ handle, hookFired: new Promise(() => undefined), launched: Promise.resolve() }) };
    const spend = { plan: "starter" as const, estimateComputeUsd: 1, trigger: "foreground" as const, estimateModelUsd: 0.001, monthlyModelBudgetUsd: 1000, perSpawnCapUsd: 5 };
    const input: StartAgentRunInput = { accountId, repoId, role: "code-reviewer", product: "team", roleCard: "rc", prompt: "p", model: "haiku-4.5", capUsd: 5, spend };
    const started = await startAgentRun(db.runWriterPool, { sandbox: new SandboxTarget({ ...h.deps, sandboxPort: idle }) }, input);
    if (started.status !== "running") throw new Error("run did not start");
    const rig = sliceRig({ script: { lines: [resultLine(envelopeBlock("pass"))] }, runId: started.id, sandboxName: sandboxNameFor({ role: "deploy-verifier", runId: started.id, accountId, repoId }) });
    const cmdId = await rig.startCommand();
    expect(await insertReader(db.runWriterPool, { accountId, runId: started.id, cmdId })).toBe(true);
    // The re-attach is told the role the command was started as: a verifier's re-attach needs its launch spec, which nothing passes yet.
    const port: SandboxPort = {
      ...rig.port,
      readVerifyAnswer: async () => ANSWER,
      readSlice: async (handle, o) => {
        const result = await rig.port.readSlice!(handle, { ...o, role: "code-reviewer" });
        await meanwhile(target, run);
        return result;
      },
    };
    const target = new SandboxTarget({ ...h.deps, sandboxPort: port });
    const run = { id: started.id, accountId, repoId, role: "deploy-verifier", product: "team" as const, roleCard: "rc", prompt: "p", model: "haiku-4.5", capUsd: 5, spend };
    const step = await target.readSlice(run, { untilMs: Date.now() + 60_000 });
    const { rows } = await db.admin.query<{ status: string }>("SELECT status FROM agent_runs WHERE id = $1", [started.id]);
    return { told: step.status, stored: rows[0]!.status };
  }

  it("a sliced verifier cancelled on this instance answers cancelled", async () => {
    expect(await slicedAfter(async (target, run) => (await elsewhere("cancelled")(run.id), target.cancel(run)))).toEqual({ told: "cancelled", stored: "cancelled" });
  });

  it("a sliced verifier whose row another writer timed out answers timed out", async () => {
    expect(await slicedAfter((_target, run) => elsewhere("timed_out")(run.id))).toEqual({ told: "timed_out", stored: "timed_out" });
  });

});
