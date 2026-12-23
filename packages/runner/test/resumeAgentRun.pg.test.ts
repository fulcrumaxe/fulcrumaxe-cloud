import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { startAgentRun, buildExecutionRun, type StartAgentRunInput } from "../src/startAgentRun.js";
import { insertAgentRun } from "../src/runStatusWriter.js";
import { NEW_WORKSPACE_LINE, SandboxTarget } from "../src/targets/sandboxTarget.js";
import { WORKSPACE_REMOVED_SENTENCE, WORKSPACE_REPLACED_SENTENCE } from "@fx/core/src/work-items/workspaceReplaced.js";
import { sandboxNameFor } from "../src/sandboxNaming.js";
import { SandboxBusyError, markOldSandboxRemoved } from "../src/sandboxPort.js";
import type { ExecutionTargetRegistry } from "../src/executionTarget.js";
import { seedAccount, seedRepo, seedWorkItem } from "./helpers/seed.js";
import { createSandboxTargetHarness } from "./helpers/sandboxTargetFakes.js";
import { pgHarness } from "./helpers/pgHarness.js";
import type { NormalizedEvent } from "../src/types.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * D#2 H09b2 (C10's revised criterion 5, H09.9): "`resume` uses the same
 * sandbox name and `--resume <cc_session_id>` from `agent_runs`. When the
 * snapshot has expired (fake: `NotFound`), it falls back to a fresh
 * executor seeded with the PR diff." [pg]: real Postgres, zero model
 * tokens.
 */
describe("D#2 H09b2, H09.9: resume [pg]", () => {
  const db = pgHarness();

  async function seedExecutorFixture(): Promise<{ accountId: string; repoId: string; workItemId: string }> {
    const accountId = randomUUID();
    const repoId = randomUUID();
    const workItemId = randomUUID();
    await seedAccount(db.admin, accountId);
    await seedRepo(db.admin, accountId, repoId);
    await seedWorkItem(db.admin, accountId, workItemId, repoId, { ghNumber: 7 });
    return { accountId, repoId, workItemId };
  }

  function executorInput(accountId: string, repoId: string, workItemId: string): StartAgentRunInput {
    return {
      accountId,
      repoId,
      workItemId,
      pr: 7,
      role: "executor",
      product: "team",
      roleCard: "executor role card",
      prompt: "implement it",
      model: "haiku-4.5",
      capUsd: 5,
      spend: { plan: "starter", estimateComputeUsd: 1, trigger: "foreground" },
    };
  }

  it("cc_session_id is persisted on finalize, and a later resume uses the SAME sandbox name plus --resume <cc_session_id>", async () => {
    const { accountId, repoId, workItemId } = await seedExecutorFixture();
    const events: NormalizedEvent[] = [
      { runId: "placeholder", role: "executor", seq: 1, type: "assistant", ts: new Date().toISOString(), sessionId: "cc-session-42", agentOutput: { verdict: "done" } },
    ];
    const harness = createSandboxTargetHarness(db.runWriterPool, events);
    const target = new SandboxTarget(harness.deps);
    const registry: ExecutionTargetRegistry = { sandbox: target };
    const input = executorInput(accountId, repoId, workItemId);

    const first = await startAgentRun(db.runWriterPool, registry, input);
    if (first.status !== "running") throw new Error(`test setup: expected "running", got "${first.status}"`);
    await sleep(20);
    const call = harness.hooks.calls.find((c) => c.hookToken === first.hookToken);
    if (!call) throw new Error("test setup: hook never resumed");
    expect(call.report.sessionId).toBe("cc-session-42");

    const run = buildExecutionRun(first.id, input);
    await target.finalize(run, call.report);

    const row = await db.admin.query(`SELECT cc_session_id, status FROM agent_runs WHERE id = $1`, [first.id]);
    expect(row.rows[0].cc_session_id).toBe("cc-session-42");
    expect(row.rows[0].status).toBe("succeeded"); // a non-error last event -> buildTerminalReport's "succeeded" branch

    // A fix round: a NEW run, resumed against the recorded session id.
    const resumeCalls: { sessionId: string; sandboxName: string }[] = [];
    const wrappedPort = {
      ...harness.deps.sandboxPort,
      resume: (handle: { sandboxName: string }, sessionId: string, prompt: string, opts: unknown) => {
        resumeCalls.push({ sessionId, sandboxName: handle.sandboxName });
        return harness.deps.sandboxPort.resume(
          handle as never,
          sessionId,
          prompt,
          opts as Parameters<typeof harness.deps.sandboxPort.resume>[3],
        );
      },
    };
    const resumeTarget = new SandboxTarget({ ...harness.deps, sandboxPort: wrappedPort });
    const second = await startAgentRun(db.runWriterPool, { sandbox: resumeTarget }, input);
    if (second.status !== "running") throw new Error(`test setup: expected "running" (dispatch), got "${second.status}"`);
    // The 2nd `startAgentRun` still DISPATCHED (fresh); simulate the caller
    // instead calling `resume` for a fix round on a NEW run row by cancelling
    // the dispatched one and building a third run that resumes.
    await resumeTarget.cancel(buildExecutionRun(second.id, input));

    const thirdId = randomUUID();
    const expectedSandboxName = sandboxNameFor({ role: "executor", runId: thirdId, accountId, repoId, pr: 7 });
    const thirdRun = buildExecutionRun(thirdId, input);
    // CS-2a: a resume marks its sandbox request on the run's own (pending) row, so the row must exist.
    await db.admin.query(`UPDATE agent_runs SET status = 'cancelled' WHERE id = $1`, [second.id]);
    await insertAgentRun(db.runWriterPool, {
      id: thirdId,
      accountId,
      workItemId,
      role: "executor",
      runtime: "production",
      executionMode: "sandbox",
      dispatchRepoId: repoId,
      dispatchPrNumber: 7,
    });
    await resumeTarget.resume(thirdRun, "cc-session-42");

    expect(resumeCalls).toHaveLength(1);
    expect(resumeCalls[0]!.sessionId).toBe("cc-session-42");
    expect(resumeCalls[0]!.sandboxName).toBe(expectedSandboxName);
  });

  it("falls back to a fresh dispatch when the sandbox's snapshot is gone (SandboxNotFoundError)", async () => {
    const { accountId, repoId, workItemId } = await seedExecutorFixture();
    const harness = createSandboxTargetHarness(db.runWriterPool);
    const input = executorInput(accountId, repoId, workItemId);
    const sandboxName = sandboxNameFor({ role: "executor", runId: "unused-for-persistent-roles", accountId, repoId, pr: 7 });
    harness.fakeSandbox.failResumeWithNotFound(sandboxName);

    const target = new SandboxTarget(harness.deps);
    const { id: runId } = await insertAgentRun(db.runWriterPool, {
      id: randomUUID(),
      accountId,
      workItemId,
      role: "executor",
      runtime: "production",
      executionMode: "sandbox",
      dispatchRepoId: repoId,
      dispatchPrNumber: 7,
    });
    const run = buildExecutionRun(runId, input);
    // admit first, matching startAgentRun's own order -- resume() does not
    // itself call admit.
    await target.admit(run, db.admin);

    const { hookToken } = await target.resume(run, "some-expired-session-id");
    expect(typeof hookToken).toBe("string");
    // The fallback path is `dispatch`, which DOES call `createSandbox` --
    // proving the fallback actually ran, not just that `resume` itself
    // didn't throw.
    expect(harness.fakeSandbox.state.created.some((c) => c.sandboxName === sandboxName)).toBe(true);
  });

  it("D#600 CX-2: the fresh session a lost snapshot falls back to gets the prompt that carries the Spec body, not the 'unchanged' one", async () => {
    const { accountId, repoId, workItemId } = await seedExecutorFixture();
    const harness = createSandboxTargetHarness(db.runWriterPool);
    const input: StartAgentRunInput = {
      ...executorInput(accountId, repoId, workItemId),
      prompt: "Spec v3 unchanged (sha256 abc)",
      fallbackPrompt: "SPEC (version 3):\nthe whole Spec body",
      fallbackContextSections: [{ code: "spec", bytes: 38, sha256: "d".repeat(64), trimmed_bytes: 0 }],
    };
    const sandboxName = sandboxNameFor({ role: "executor", runId: "unused-for-persistent-roles", accountId, repoId, pr: 7 });
    harness.fakeSandbox.failResumeWithNotFound(sandboxName);
    const target = new SandboxTarget(harness.deps);
    const { id: runId } = await insertAgentRun(db.runWriterPool, {
      id: randomUUID(), accountId, workItemId, role: "executor", runtime: "production", executionMode: "sandbox", dispatchRepoId: repoId, dispatchPrNumber: 7,
    });
    const run = buildExecutionRun(runId, input);
    await target.admit(run, db.admin);
    await target.resume(run, "some-expired-session-id");
    await vi.waitFor(() => expect(harness.runtime.startCalls).toHaveLength(1));
    expect(harness.runtime.startCalls[0]!.prompt).toBe(`${NEW_WORKSPACE_LINE}\n\nSPEC (version 3):\nthe whole Spec body`);
    expect(harness.runtime.startCalls[0]!.prompt).not.toContain("unchanged");
  });

  it("D#600 CX-2: with no fallback prompt the fresh session gets the run's own prompt, as before", async () => {
    const { accountId, repoId, workItemId } = await seedExecutorFixture();
    const harness = createSandboxTargetHarness(db.runWriterPool);
    const input = executorInput(accountId, repoId, workItemId);
    const sandboxName = sandboxNameFor({ role: "executor", runId: "unused-for-persistent-roles", accountId, repoId, pr: 7 });
    harness.fakeSandbox.failResumeWithNotFound(sandboxName);
    const target = new SandboxTarget(harness.deps);
    const { id: runId } = await insertAgentRun(db.runWriterPool, {
      id: randomUUID(), accountId, workItemId, role: "executor", runtime: "production", executionMode: "sandbox", dispatchRepoId: repoId, dispatchPrNumber: 7,
    });
    const run = buildExecutionRun(runId, input);
    await target.admit(run, db.admin);
    await target.resume(run, "some-expired-session-id");
    await vi.waitFor(() => expect(harness.runtime.startCalls).toHaveLength(1));
    expect(harness.runtime.startCalls[0]!.prompt).toBe(`${NEW_WORKSPACE_LINE}\n\nimplement it`);
  });

  it("a kept sandbox made from another image falls back the same way: one run, started once, and the loss of the old workspace is recorded on it", async () => {
    const { accountId, repoId, workItemId } = await seedExecutorFixture();
    const harness = createSandboxTargetHarness(db.runWriterPool);
    const input = executorInput(accountId, repoId, workItemId);
    const sandboxName = sandboxNameFor({ role: "executor", runId: "unused-for-persistent-roles", accountId, repoId, pr: 7 });
    harness.fakeSandbox.failResumeWithStaleImage(sandboxName);
    const target = new SandboxTarget(harness.deps);
    const { id: runId } = await insertAgentRun(db.runWriterPool, {
      id: randomUUID(), accountId, workItemId, role: "executor", runtime: "production", executionMode: "sandbox", dispatchRepoId: repoId, dispatchPrNumber: 7,
    });
    const run = buildExecutionRun(runId, input);
    await target.admit(run, db.admin);
    await target.resume(run, "a-session-from-the-old-image");
    await vi.waitFor(() => expect(harness.runtime.startCalls).toHaveLength(1));
    expect(harness.runtime.startCalls[0]!.prompt).toBe(`${NEW_WORKSPACE_LINE}\n\nimplement it`);
    expect(harness.fakeSandbox.state.created.filter((c) => c.sandboxName === sandboxName)).toHaveLength(1);
    const events = await db.admin.query("SELECT payload FROM run_events WHERE run_id = $1 AND kind = 'run.workspace_replaced'", [runId]);
    expect(events.rows).toEqual([{ payload: { text: WORKSPACE_REPLACED_SENTENCE } }]);
    const runs = await db.admin.query("SELECT count(*)::int AS n FROM agent_runs WHERE account_id = $1 AND work_item_id = $2", [accountId, workItemId]);
    expect(runs.rows[0].n).toBe(1);
  });

  it("when the new sandbox cannot be made, nothing says the round started in one", async () => {
    const { accountId, repoId, workItemId } = await seedExecutorFixture();
    const harness = createSandboxTargetHarness(db.runWriterPool);
    const input = executorInput(accountId, repoId, workItemId);
    const sandboxName = sandboxNameFor({ role: "executor", runId: "unused-for-persistent-roles", accountId, repoId, pr: 7 });
    harness.fakeSandbox.failResumeWithStaleImage(sandboxName);
    const target = new SandboxTarget({
      ...harness.deps,
      sandboxPort: { ...harness.deps.sandboxPort, createSandbox: async () => Promise.reject(new SandboxBusyError(sandboxName)) },
    });
    const { id: runId } = await insertAgentRun(db.runWriterPool, {
      id: randomUUID(), accountId, workItemId, role: "executor", runtime: "production", executionMode: "sandbox", dispatchRepoId: repoId, dispatchPrNumber: 7,
    });
    const run = buildExecutionRun(runId, input);
    await target.admit(run, db.admin);
    await expect(target.resume(run, "a-session-from-the-old-image")).rejects.toMatchObject({ failureReason: "sandbox_busy" });
    const events = await db.admin.query("SELECT 1 FROM run_events WHERE run_id = $1 AND kind = 'run.workspace_replaced'", [runId]);
    expect(events.rows).toEqual([]);
  });

  it("when the old sandbox was deleted and no new one could be made, the loss is still recorded, without saying the round started in one", async () => {
    const { accountId, repoId, workItemId } = await seedExecutorFixture();
    const harness = createSandboxTargetHarness(db.runWriterPool);
    const input = executorInput(accountId, repoId, workItemId);
    const sandboxName = sandboxNameFor({ role: "executor", runId: "unused-for-persistent-roles", accountId, repoId, pr: 7 });
    harness.fakeSandbox.failResumeWithStaleImage(sandboxName);
    const target = new SandboxTarget({
      ...harness.deps,
      sandboxPort: { ...harness.deps.sandboxPort, createSandbox: async () => Promise.reject(markOldSandboxRemoved(new Error("create refused"))) },
    });
    const { id: runId } = await insertAgentRun(db.runWriterPool, {
      id: randomUUID(), accountId, workItemId, role: "executor", runtime: "production", executionMode: "sandbox", dispatchRepoId: repoId, dispatchPrNumber: 7,
    });
    const run = buildExecutionRun(runId, input);
    await target.admit(run, db.admin);
    await expect(target.resume(run, "a-session-from-the-old-image")).rejects.toThrow("create refused");
    const events = await db.admin.query("SELECT payload FROM run_events WHERE run_id = $1 AND kind = 'run.workspace_replaced'", [runId]);
    expect(events.rows).toEqual([{ payload: { text: WORKSPACE_REMOVED_SENTENCE } }]);
  });

  it("a kept sandbox still being put away when the wait ends fails the start as busy, and is not stopped by name", async () => {
    const { accountId, repoId, workItemId } = await seedExecutorFixture();
    const harness = createSandboxTargetHarness(db.runWriterPool);
    const input = executorInput(accountId, repoId, workItemId);
    const sandboxName = sandboxNameFor({ role: "executor", runId: "unused-for-persistent-roles", accountId, repoId, pr: 7 });
    const stop = vi.fn(async () => undefined);
    const busy = Promise.reject(new SandboxBusyError(sandboxName));
    busy.catch(() => undefined);
    const target = new SandboxTarget({
      ...harness.deps,
      sandboxPort: { ...harness.deps.sandboxPort, stop, resume: (handle) => ({ handle, hookFired: busy, launched: busy as unknown as Promise<void> }) },
    });
    const { id: runId } = await insertAgentRun(db.runWriterPool, {
      id: randomUUID(), accountId, workItemId, role: "executor", runtime: "production", executionMode: "sandbox", dispatchRepoId: repoId, dispatchPrNumber: 7,
    });
    const run = buildExecutionRun(runId, input);
    await target.admit(run, db.admin);
    await expect(target.resume(run, "a-session")).rejects.toMatchObject({ failureReason: "sandbox_busy" });
    expect(stop).not.toHaveBeenCalled();
  });
});

/**
 * A resumed round cancelled by another server while its stopped sandbox is being woken. The provider behaviour assumed: `stop` on a sandbox with no session yet does
 * nothing (the SDK answers "No active session to stop.", which the port treats as stopped), the wake then completes, and commands run in the new session.
 */
describe("a resumed round cancelled between the wake request and its answer [pg]", () => {
  const db = pgHarness();

  async function scenario(o: { cancelAt: "waking" | "awake" | "started" | "never"; newerSibling?: boolean; spend?: boolean; lookFails?: number; ownerFails?: boolean; startFails?: boolean }) {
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
    const vm = { awake: false, agentRunning: false, agentStarts: 0, abandoned: 0, stops: [] as boolean[] };
    const otherServer = new SandboxTarget({ ...harness.deps, sandboxPort: undefined as never });
    let cancel = async (): Promise<void> => undefined;
    const port: typeof harness.deps.sandboxPort = {
      ...harness.deps.sandboxPort,
      async stop() {
        vm.stops.push(vm.awake);
        if (!vm.awake) return;
        vm.awake = false;
        vm.agentRunning = false;
      },
      resume(handle, _sessionId, _prompt, opts) {
        const launched = (async () => {
          if (o.cancelAt === "waking") await cancel(); // the wake is requested and not yet answered
          vm.awake = true;
          await opts.onSession?.("sess-woken");
          if (o.cancelAt === "awake") await cancel();
          vm.awake = true; // a command on a stopped sandbox wakes it
          vm.agentRunning = true;
          vm.agentStarts++;
          if (o.startFails) throw new Error("no agent");
          if (o.spend) await opts.onEvent({ runId: run.id, role: "executor", seq: 1, type: "assistant", ts: new Date().toISOString(), messageId: "m1", messageModel: "haiku-4.5", usage: { inputTokens: 100_000, outputTokens: 1_000 } });
          if (o.cancelAt === "started") await cancel();
        })();
        launched.catch(() => undefined);
        const abandon = async (): Promise<void> => {
          vm.abandoned++;
          vm.agentRunning = false;
        };
        return { handle, launched, abandon, hookFired: launched.then(() => new Promise<never>(() => undefined)) };
      },
    };
    const target = new SandboxTarget({ ...harness.deps, sandboxPort: port });
    Object.assign(otherServer, { deps: { ...harness.deps, sandboxPort: port } });
    cancel = async () => {
      await db.admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE id = $1", [run.id]);
      if (o.newerSibling) await db.admin.query("UPDATE agent_runs SET sandbox_requested_at = now() WHERE id = $1", [(await newRun()).id]);
      await otherServer.cancel(run);
    };
    await target.admit(run, db.admin); // the reservation a cancel on another server finds open, and stops by
    // The durable reads the round makes after the wake, failed on demand: the nth look at the run's status, and the look for a newer owner of the name.
    const reads = target as unknown as { isRunStillPending: (a: string, r: string) => Promise<boolean>; hasNewerLiveSibling: () => Promise<boolean> };
    const look = reads.isRunStillPending.bind(target);
    let looks = 0;
    reads.isRunStillPending = async (a, r) => {
      if (++looks === o.lookFails) throw new Error("db down");
      return look(a, r);
    };
    if (o.ownerFails) reads.hasNewerLiveSibling = async () => Promise.reject(new Error("db down"));
    const settled = await target.resume(run, "cc-session-42").then(() => "started", (e: Error) => (e.message === "db down" ? "db down" : e.name));
    // What `resumeAgentRun` does with a round that threw.
    if (settled !== "started") {
      if (settled !== "DispatchAbortedError") await db.admin.query("UPDATE agent_runs SET status = 'failed' WHERE id = $1 AND status = 'pending'", [run.id]);
      await target.cancel(run);
    }
    const booked = await db.admin.query<{ usd: string }>("SELECT usd::text AS usd FROM ledger WHERE run_id = $1 AND budget = 'model'", [run.id]);
    return { vm, settled, booked: booked.rows.map((r) => Number(r.usd)) };
  }

  it("cancel while waking: the sandbox is stopped after the wake answers, and no agent starts", async () => {
    const { vm, settled } = await scenario({ cancelAt: "waking" });
    expect(settled).toBe("DispatchAbortedError");
    expect(vm.agentStarts).toBe(0);
    expect(vm.awake).toBe(false);
    expect(vm.stops).toContain(false); // the other server's stop came too early
    expect(vm.stops.at(-1)).toBe(true);
  });

  it("cancel after the wake and before the agent's command: the agent that started is stopped", async () => {
    const { vm, settled } = await scenario({ cancelAt: "awake" });
    expect(settled).toBe("DispatchAbortedError");
    expect(vm.agentRunning).toBe(false);
    expect(vm.awake).toBe(false);
  });

  it("a newer run of the same sandbox name owns it by then: it is not stopped, and the cancelled round starts no agent", async () => {
    const { vm, settled } = await scenario({ cancelAt: "waking", newerSibling: true });
    expect(settled).toBe("DispatchAbortedError");
    expect(vm.agentStarts).toBe(0);
    expect(vm.stops).not.toContain(true);
  });

  it("no cancel: the resumed agent runs and nothing is stopped", async () => {
    const { vm, settled } = await scenario({ cancelAt: "never" });
    expect(settled).toBe("started");
    expect(vm.agentRunning).toBe(true);
    expect(vm.stops).toEqual([]);
  });

  it.each([false, true])("a round cancelled once its agent runs has its command killed and its spend booked once (newer run owns the name: %s)", async (newerSibling) => {
    const { vm, settled, booked } = await scenario({ cancelAt: "started", spend: true, newerSibling });
    expect(settled).toBe("DispatchAbortedError");
    expect(vm.agentRunning).toBe(false);
    expect(vm.abandoned).toBe(1);
    expect(vm.stops.includes(true)).toBe(!newerSibling); // a newer run's sandbox is never stopped
    expect(booked).toHaveLength(1);
    expect(booked[0]).toBeGreaterThan(0);
  });

  it.each(["never", "awake"] as const)("the second look at the run cannot be read: the round is ended, its command killed and its sandbox stopped (cancelled: %s)", async (cancelAt) => {
    // Cancelled elsewhere, that server has already closed the round's reservations: nothing but this round itself would stop the sandbox the agent woke.
    const { vm, settled, booked } = await scenario({ cancelAt, spend: true, lookFails: 2 });
    expect(settled).toBe("db down");
    expect(vm.agentRunning).toBe(false);
    expect(vm.awake).toBe(false);
    expect(booked).toHaveLength(1);
    expect(booked[0]).toBeGreaterThan(0);
  });

  it.each([{ cancelAt: "awake", newerSibling: true }, { cancelAt: "never", ownerFails: true }] as const)("the second look cannot be read and the name is, or may be, a newer run's (%o): only the command is killed", async (owner) => {
    const { vm, settled, booked } = await scenario({ spend: true, lookFails: 2, ...owner });
    expect(settled).toBe("db down");
    expect(vm.agentRunning).toBe(false);
    expect(vm.abandoned).toBe(1);
    expect(vm.stops).not.toContain(true);
    expect(booked).toHaveLength(1);
  });

  it.each([{ cancelAt: "awake", startFails: true }, { cancelAt: "waking", lookFails: 1 }] as const)("an older run that fails to start while a newer run owns the name leaves the newer run's sandbox on (%o)", async (failure) => {
    const { vm, settled } = await scenario({ newerSibling: true, ...failure });
    expect(settled).toBe("AgentStartError");
    expect(vm.stops).not.toContain(true);
    expect(vm.awake).toBe(true);
    expect(vm.abandoned).toBe(1); // only its own command is ended
  });

  it("a run that fails to start and owns the name has its sandbox stopped", async () => {
    const { vm, settled } = await scenario({ cancelAt: "never", startFails: true });
    expect(settled).toBe("AgentStartError");
    expect(vm.awake).toBe(false);
  });
});
