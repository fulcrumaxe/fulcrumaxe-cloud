import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { SandboxPort, StartDetachedOptions } from "../src/sandboxPort.js";
import { DispatchFailedError, DepsUnsupportedError } from "../src/executionTarget.js";
import { DEPS_CAUSE_WORDS, type DepsCause } from "@fx/core/src/runActions/depsCause.js";
import { CloneError, PREVIEW_WORKDIR } from "../src/repoClone.js";
import { startAgentRun, type StartAgentRunInput } from "../src/startAgentRun.js";
import { SandboxTarget } from "../src/targets/sandboxTarget.js";
import { createSandboxTargetHarness } from "./helpers/sandboxTargetFakes.js";
import { pgHarness } from "./helpers/pgHarness.js";
import { seedAccount, seedMember, seedRepo, seedWorkItem } from "./helpers/seed.js";

/**
 * D#2 PREVIEW-RUNNER-EVENTS: a preview run is started with a repository to clone and a workdir. The clone itself is the
 * port's (see vercelSandboxPort.test.ts); this is what the target does with the outcome. [pg]
 */
describe("preview clone through the target [pg]", () => {
  const db = pgHarness();

  async function scenario(extra: Partial<StartAgentRunInput> = {}) {
    const accountId = randomUUID();
    const repoId = randomUUID();
    const workItemId = randomUUID();
    await seedAccount(db.admin, accountId);
    await seedMember(db.admin, accountId, randomUUID());
    await seedRepo(db.admin, accountId, repoId);
    await seedWorkItem(db.admin, accountId, workItemId, repoId, { ghNumber: 5 });
    const input: StartAgentRunInput = {
      accountId,
      repoId,
      workItemId,
      role: "code-reviewer",
      product: "team",
      roleCard: "rc",
      prompt: "p",
      model: "haiku-4.5",
      capUsd: 5,
      workdir: PREVIEW_WORKDIR,
      cloneRepo: { owner: "acme", name: "widgets" },
      spend: { plan: "starter", estimateComputeUsd: 1, trigger: "foreground" },
      ...extra,
    };
    return input;
  }

  function target(wrap: (port: SandboxPort, seen: StartDetachedOptions[]) => SandboxPort) {
    const h = createSandboxTargetHarness(db.runWriterPool);
    const seen: StartDetachedOptions[] = [];
    return { seen, target: new SandboxTarget({ ...h.deps, sandboxPort: wrap(h.deps.sandboxPort, seen) }) };
  }

  const reasonOf = async (runId: string) =>
    (await db.admin.query(`SELECT payload FROM run_events WHERE run_id = $1 AND kind = 'run.status_changed' AND payload->>'to' = 'failed'`, [runId])).rows[0]?.payload.failureReason as string | undefined;
  const stagesOf = async (runId: string) =>
    (await db.admin.query(`SELECT payload->>'stage' AS stage FROM run_events WHERE run_id = $1 AND kind = 'run.stage' ORDER BY seq`, [runId])).rows.map((r: { stage: string }) => r.stage);

  it("hands the repository and the workdir to the launch, and records the sandbox_ready and cloned stages the launch reports", async () => {
    const input = await scenario();
    const t = target((port, seen) => ({
      ...port,
      startDetached(handle, opts) {
        seen.push(opts);
        void opts.onStage?.("sandbox_ready");
        void opts.onStage?.("cloned");
        return port.startDetached(handle, opts);
      },
    }));
    const started = await startAgentRun(db.runWriterPool, { sandbox: t.target }, input);
    if (started.status !== "running") throw new Error("run did not start");
    expect(t.seen[0]).toMatchObject({ workdir: PREVIEW_WORKDIR, clone: { owner: "acme", name: "widgets" } });
    // The recorder's writes run behind the call; the run's finalize waits for them.
    await new Promise((r) => setTimeout(r, 300));
    expect(await stagesOf(started.id)).toEqual(["sandbox_ready", "cloned"]);
  });

  describe("a review is tied to the exact commit it was asked for", () => {
    const HEAD = "a".repeat(40);
    const OTHER = "b".repeat(40);

    /** A reviewer's run through the target over a sandbox whose checkout stands on `standsOn` when the verdict is taken. */
    async function reviewed(standsOn: string | undefined, extra: Partial<StartAgentRunInput> = {}) {
      const input = await scenario({ headSha: HEAD, cloneRepo: { owner: "acme", name: "widgets", reviewBase: "fx/issue-6" }, ...extra });
      const asked: Array<[string, string]> = [];
      const t = target((port, seen) => ({
        ...port,
        startDetached: (handle, opts) => (seen.push(opts), port.startDetached(handle, opts)),
        readCheckoutHead: async (handle, workdir) => (asked.push([handle.sandboxName, workdir]), standsOn),
      }));
      const dispatch = vi.spyOn(t.target, "dispatch");
      const started = await startAgentRun(db.runWriterPool, { sandbox: t.target }, input);
      if (started.status !== "running") throw new Error("run did not start");
      await t.target.finalize(dispatch.mock.calls[0]![0], { status: "succeeded", envelope: { verdict: "pass", findings: [] }, usd: 0 });
      const { rows } = await db.admin.query(`SELECT status, envelope FROM agent_runs WHERE id = $1`, [started.id]);
      const { rows: read } = await db.admin.query(`SELECT payload->>'sha' AS sha FROM run_events WHERE run_id = $1 AND kind = 'run.stage' AND payload->>'stage' = 'review_commit_read'`, [started.id]);
      return { id: started.id, run: rows[0] as { status: string; envelope: { verdict?: string } | null }, read: read.map((r: { sha: string }) => r.sha), asked, clone: t.seen[0]!.clone };
    }

    it("the launch is told to put the checkout on the run's commit; a checkout still on it keeps the verdict, and the commit read is stored", async () => {
      const r = await reviewed(HEAD);
      expect(r.clone).toEqual({ owner: "acme", name: "widgets", reviewAt: HEAD, reviewBase: "fx/issue-6" });
      // A reviewer's start that carried no base branch is still asked for as a review, with an empty one, which the checkout refuses.
      expect((await reviewed(HEAD, { cloneRepo: { owner: "acme", name: "widgets" } })).clone).toEqual({ owner: "acme", name: "widgets", reviewAt: HEAD, reviewBase: "" });
      expect(r.asked).toEqual([[expect.stringContaining(r.id), PREVIEW_WORKDIR]]);
      expect(r.run).toMatchObject({ status: "succeeded", envelope: { verdict: "pass" } });
      expect(r.read).toEqual([HEAD]);
    });

    it.each([
      ["on another commit", OTHER],
      ["on a head that cannot be read", undefined],
    ])("a checkout %s: no verdict counts, the reason is recorded, and nothing is run again here", async (_l, standsOn) => {
      const r = await reviewed(standsOn);
      expect(r.run).toEqual({ status: "failed", envelope: null });
      expect(await reasonOf(r.id)).toBe("review_commit_unconfirmed");
      expect(r.read).toEqual(standsOn === undefined ? [] : [standsOn]);
    });

    it("one failed read is tried once more before a finished review is discarded", async () => {
      const input = await scenario({ headSha: HEAD });
      const answers = [undefined, HEAD];
      let reads = 0;
      const t = target((port) => ({ ...port, readCheckoutHead: async () => answers[reads++] }));
      const dispatch = vi.spyOn(t.target, "dispatch");
      const started = await startAgentRun(db.runWriterPool, { sandbox: t.target }, input);
      if (started.status !== "running") throw new Error("run did not start");
      await t.target.finalize(dispatch.mock.calls[0]![0], { status: "succeeded", envelope: { verdict: "pass", findings: [] }, usd: 0 });
      expect(reads).toBe(2);
      expect((await db.admin.query(`SELECT status FROM agent_runs WHERE id = $1`, [started.id])).rows[0]).toEqual({ status: "succeeded" });
    });

    it("a review with no checkout to read does not count: the check is never skipped", async () => {
      const r = await reviewed(HEAD, { workdir: undefined, cloneRepo: undefined });
      expect(r.run).toEqual({ status: "failed", envelope: null });
      expect(await reasonOf(r.id)).toBe("review_commit_unconfirmed");
      expect(r.asked).toEqual([]);
    });

    it("a run with no recorded head is not cloned as an ordinary run: its review is asked for with nothing to show, which the checkout refuses", async () => {
      const none = await reviewed(OTHER, { headSha: undefined });
      expect(none.asked).toEqual([]);
      expect(none.clone).toEqual({ owner: "acme", name: "widgets", reviewAt: "", reviewBase: "" });
    });
  });

  it("an ordinary run carries no clone", async () => {
    const input = await scenario({ workdir: undefined, cloneRepo: undefined });
    const t = target((port, seen) => ({ ...port, startDetached: (handle, opts) => (seen.push(opts), port.startDetached(handle, opts)) }));
    await startAgentRun(db.runWriterPool, { sandbox: t.target }, input);
    expect(t.seen[0]).not.toHaveProperty("clone");
  });

  it("a failed clone logs its exit code and redacted output tail (operator log only); the run's failure reason stays the fixed code", async () => {
    const input = await scenario();
    const t = target((port) => ({
      ...port,
      startDetached(handle) {
        const failing = Promise.reject(new CloneError("clone_failed", { exitCode: 128, tail: "fatal: repository not found" }));
        failing.catch(() => undefined);
        return { handle, hookFired: failing, launched: failing };
      },
    }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const failure = await startAgentRun(db.runWriterPool, { sandbox: t.target }, input).catch((e: unknown) => e);
      const runId = (failure as DispatchFailedError).runId;
      const logged = warn.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>).find((l) => l.event === "run.agent_start_failed");
      expect(logged).toMatchObject({ run_id: runId, reason: "failed", clone_reason: "clone_failed", clone_exit_code: 128, clone_output_tail: "fatal: repository not found" });
      expect(await reasonOf(runId)).toBe("clone_failed");
      expect(JSON.stringify((await db.admin.query(`SELECT payload FROM run_events WHERE run_id = $1`, [runId])).rows)).not.toContain("repository not found");
    } finally {
      warn.mockRestore();
    }
  });

  it.each([["clone_failed"], ["clone_too_large"]] as const)("a launch that fails with %s fails the run with that reason", async (reason) => {
    const input = await scenario();
    const t = target((port) => ({
      ...port,
      startDetached(handle) {
        const failing = Promise.reject(new CloneError(reason));
        failing.catch(() => undefined);
        return { handle, hookFired: failing, launched: failing };
      },
    }));
    const failure = await startAgentRun(db.runWriterPool, { sandbox: t.target }, input).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(DispatchFailedError);
    expect((failure as DispatchFailedError).failureReason).toBe(reason);
    const runId = (failure as DispatchFailedError).runId;
    expect((await db.admin.query(`SELECT status FROM agent_runs WHERE id = $1`, [runId])).rows[0].status).toBe("failed");
    expect(await reasonOf(runId)).toBe(reason);
  });

  it.each([["npm.corp.example", "npm.corp.example"], ["https://u:p@npm.corp.example/", undefined]])("the package server %s the launch reported is stored with the mark by the time the start fails", async (host, stored) => {
    const input = await scenario();
    const t = target((port) => ({
      ...port,
      startDetached(handle, opts) {
        const failing = (async () => {
          await opts.onStage?.("deps_other_server", host);
          throw new DepsUnsupportedError("deps_other_server");
        })();
        failing.catch(() => undefined);
        return { handle, hookFired: failing, launched: failing };
      },
    }));
    const failure = await startAgentRun(db.runWriterPool, { sandbox: t.target }, input).catch((e: unknown) => e);
    const { rows } = await db.admin.query(`SELECT payload FROM run_events WHERE run_id = $1 AND kind = 'run.stage' AND payload->>'stage' = 'deps_other_server'`, [(failure as DispatchFailedError).runId]);
    expect(rows.map((r: { payload: unknown }) => r.payload)).toEqual([{ stage: "deps_other_server", ...(stored !== undefined && { host: stored }) }]);
  });

  it.each(Object.keys(DEPS_CAUSE_WORDS) as DepsCause[])("a launch refused for %s fails the run with that reason", async (reason) => {
    const input = await scenario();
    const t = target((port) => ({
      ...port,
      startDetached(handle) {
        const failing = Promise.reject(new DepsUnsupportedError(reason));
        failing.catch(() => undefined);
        return { handle, hookFired: failing, launched: failing };
      },
    }));
    const failure = await startAgentRun(db.runWriterPool, { sandbox: t.target }, input).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(DispatchFailedError);
    expect((failure as DispatchFailedError).failureReason).toBe(reason);
    expect(await reasonOf((failure as DispatchFailedError).runId)).toBe(reason);
  });
});
