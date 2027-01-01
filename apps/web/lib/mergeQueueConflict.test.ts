import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RESERVATION_PAUSE_REASONS, mergeQueue } from "@fx/pipeline";

/**
 * D#519 MQ4-b: the web binding of the conflict round. The review load and the pull request lookup are the real ones' contract as the binding uses them
 * (fakes below); the prompt is the REAL `assembleConflictPrompt`, and the worker's start is a spy that records the request it is given.
 */
const h = vi.hoisted(() => ({
  /** What the read of a round's republish finds. */
  republish: {} as Record<string, unknown>,
  facts: { halt_epoch: 4,u: "user-1", id: "6f1d6c34-7f0d-4a53-8d4c-0a5e8a6b9c11" } as { halt_epoch?: number; u?: string; id?: string },
  ctx: { ok: true, tier: "feature", debaterEnabled: false, repoId: "r", owner: "acme", name: "widgets", issue: 7, branch: "fx/issue-7", specVersion: 3, executionMode: "sandbox" } as Record<string, unknown>,
  /** The driver events the binding wrote (the real writer is replaced by this recorder: its SQL is the core's, covered there). */
  events: [] as Array<{ accountId: string; input: Record<string, unknown> }>,
  pr: { ok: true, number: 41, headSha: "f".repeat(40), baseRef: "main", branch: "fx/issue-7", securityCodes: [] as string[] } as Record<string, unknown>,
}));

vi.mock("@fx/core/src/tenancy/withTenant.js", () => ({
  withTenant: async (_pool: unknown, _account: string, fn: (c: unknown) => unknown) =>
    fn({ query: async (sql: string) => ({ rows: sql.includes("plane.fix_base") ? [h.republish] : sql.includes("halt_epoch") ?[{ halt_epoch: h.facts.halt_epoch }] : h.facts.u === undefined ? [] : [{ u: h.facts.u, id: h.facts.id }] }) }),
}));
vi.mock("@fx/core/src/work-items/driverEvents.js", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  recordDriverEvent: async (_c: unknown, accountId: string, input: Record<string, unknown>) => void h.events.push({ accountId, input }),
}));
vi.mock("./advanceReviewSteps", () => ({
  reviewLoadBody: async () => h.ctx,
  findPrBody: async () => h.pr,
  startReviewerBody: async () => ({ runId: null, reason: null }),
  reviewerOutcomeBody: async () => ({}),
}));

import { CANCEL_NOT_CONFIRMED, conflictCompletionPorts, conflictPorts, entrylessCompletionPorts, runnerStartPorts } from "./mergeQueueConflict";

describe("a paired item's round with no queue entry: its update of the public pull request", () => {
  const ask = (settlePairedBuild: unknown) => entrylessCompletionPorts({ pool: {} as never, worker: { settlePairedBuild } as never, open: (async () => ({})) as never, github: {} as never }).publicOutcome!({} as never, { accountId: "acct", runId: "run-9" } as never);

  it("is asked for by the look that finds it owed, and the look then reads what it did", async () => {
    h.republish = { signed: true, finished: null, outcome: null, refusal: null, managed: false, state: "pr_opened" };
    const settle = vi.fn(async () => void (h.republish = { ...h.republish, finished: true, outcome: "updated" }));
    expect(await ask(settle)).toBe("done");
    expect(settle).toHaveBeenCalledWith({ accountId: "acct", executorRunId: "run-9" });
  });

  it("is not asked for once it ran, and a call that fails leaves it owed for the next look", async () => {
    h.republish = { signed: true, finished: true, outcome: "updated", refusal: null, managed: false, state: "pr_opened" };
    const settle = vi.fn(async () => undefined);
    expect(await ask(settle)).toBe("done");
    expect(settle).not.toHaveBeenCalled();
    h.republish = { signed: true, finished: null, outcome: null, refusal: null, managed: false, state: "pr_opened" };
    expect(await ask(vi.fn(async () => { throw new Error("no sandbox"); }))).toBe("pending");
  });
});

const SHA = (c: string) => c.repeat(40);
const entry = { id: "e1", accountId: "acct", workItemId: "item", headSha: SHA("a"), prNumber: 41 } as mergeQueue.MergeQueueEntry;
const round = { id: "r1", round: 2, fromSha: SHA("a"), baseSha: SHA("b"), baseRef: "main", conflictFiles: ["src/a.ts", "docs/x.md"] } as unknown as mergeQueue.ConflictRound;

function build(start: (who: unknown, req: Record<string, unknown>) => unknown = async () => ({ ok: true, runId: "run-9" }), over: Record<string, unknown> = {}) {
  const advanceStartFix = vi.fn(start);
  const ports = conflictPorts({ pool: {} as never, worker: { advanceStartFix } as never, open: (async () => ({})) as never, github: {} as never, ...over });
  return { advanceStartFix, ports };
}

beforeEach(() => {
  h.events = [];
  h.facts = { halt_epoch: 4, u: "user-1", id: "6f1d6c34-7f0d-4a53-8d4c-0a5e8a6b9c11" };
  h.ctx = { ok: true, tier: "feature", debaterEnabled: false, repoId: "r", owner: "acme", name: "widgets", issue: 7, branch: "fx/issue-7", specVersion: 3, executionMode: "sandbox" };
  h.pr = { ok: true, number: 41, headSha: "f".repeat(40), baseRef: "main", branch: "fx/issue-7", securityCodes: [] };
});

describe("startConflictRound", () => {
  it("starts the worker's conflict fix round, as the approver, with the round's facts and no reviewer, failing run or person", async () => {
    const { ports, advanceStartFix } = build();
    expect(await ports.startConflictRound({ entry, round })).toEqual({ ok: true, runId: "run-9" });
    const [who, req] = advanceStartFix.mock.calls[0]!;
    expect(who).toEqual({ accountId: "acct", userId: "user-1", workItemId: "item", haltEpoch: 4 });
    expect(req).toMatchObject({ kind: "conflict", issue: 7, headSha: SHA("a"), round: 2, actionId: h.facts.id, expectedExecutionMode: "sandbox", pr: { number: 41, branch: "fx/issue-7" } });
    expect(req).not.toHaveProperty("reviewer");
    expect(req).not.toHaveProperty("failingRunId");
    expect(req).not.toHaveProperty("person");
    expect(req["prompt"]).toContain("git merge origin/main");
    expect(req["prompt"]).toContain("- src/a.ts");
    expect(req["prompt"]).toContain("round 2 of 2");
  });

  it.each(["refused_spend", ...RESERVATION_PAUSE_REASONS, "model_budget_exceeded"])("a spend refusal (%s) is refused_spend", async (reason) => {
    const { ports } = build(async () => ({ ok: false, reason }));
    expect(await ports.startConflictRound({ entry, round })).toEqual({ ok: false, reason: "refused_spend" });
  });

  it("a wait for capacity keeps its own code, and any other refusal keeps its code", async () => {
    expect(await build(async () => ({ ok: false, reason: "waiting_for_capacity" })).ports.startConflictRound({ entry, round })).toEqual({ ok: false, reason: "waiting_for_capacity" });
    expect(await build(async () => ({ ok: false, reason: "no_session" })).ports.startConflictRound({ entry, round })).toEqual({ ok: false, reason: "no_session" });
  });

  it("an item with no approver on record, or a worker that is not there, is a fixed reason and starts nothing", async () => {
    h.facts.u = undefined;
    const a = build();
    expect(await a.ports.startConflictRound({ entry, round })).toEqual({ ok: false, reason: "invalid_input" });
    expect(a.advanceStartFix).not.toHaveBeenCalled();
    h.facts.u = "user-1";
    const none = conflictPorts({ pool: {} as never, worker: null, open: (async () => ({})) as never, github: {} as never });
    expect(await none.startConflictRound({ entry, round })).toEqual({ ok: false, reason: "worker_unavailable" });
  });

  it("a path the prompt refuses is a closed refusal, not a throw, and starts nothing", async () => {
    const { ports, advanceStartFix } = build();
    expect(await ports.startConflictRound({ entry, round: { ...round, conflictFiles: ["../escape"] } })).toEqual({ ok: false, reason: "invalid_input" });
    expect(advanceStartFix).not.toHaveBeenCalled();
  });
});

describe("runnerStartPorts (D#519 MQ4-e2-b, C15-20): the round of a runner_local item", () => {
  const subject = { ...entry, entryId: null, roundsUsed: 0 } as mergeQueue.ConflictSubject;
  it("starts through the worker's conflict fix round on the item's own runner target, with a runner prompt; it holds no repository client and opens none", async () => {
    h.ctx = { ...h.ctx, executionMode: "runner_local" };
    const advanceStartFix = vi.fn(async () => ({ ok: true, runId: "run-9" }));
    const open = vi.fn();
    const ports = runnerStartPorts({ pool: {} as never, worker: { advanceStartFix } as never, open: open as never });
    expect(Object.keys(ports).sort()).toEqual(["inTenant", "startConflictRound"]);
    expect(await ports.startConflictRound({ entry: subject, round })).toEqual({ ok: true, runId: "run-9" });
    const [, req] = advanceStartFix.mock.calls[0] as unknown as [unknown, Record<string, unknown>];
    // The worker resolves the run's target from this mode: a runner_local repository's round goes to its runner, never to a hosted sandbox.
    expect(req).toMatchObject({ kind: "conflict", expectedExecutionMode: "runner_local", round: 2, baseSha: SHA("b") });
    expect(req["prompt"]).toContain("- src/a.ts");
    expect(open).not.toHaveBeenCalled();
  });

  it.each(["sandbox", "runner_verified"])("an item whose effective mode is %s is refused execution_mode_changed: advanceStartFix is never called", async (mode) => {
    h.ctx = { ...h.ctx, executionMode: mode };
    const advanceStartFix = vi.fn(async () => ({ ok: true, runId: "run-9" }));
    const ports = runnerStartPorts({ pool: {} as never, worker: { advanceStartFix } as never, open: (async () => ({})) as never });
    expect(await ports.startConflictRound({ entry: subject, round })).toEqual({ ok: false, reason: "execution_mode_changed" });
    expect(advanceStartFix).not.toHaveBeenCalled();
  });

  it("a runner that is offline or a full queue is the worker's own answer (waiting_for_capacity), passed on unchanged: no round is spent and no hosted start is made", async () => {
    h.ctx = { ...h.ctx, executionMode: "runner_local" };
    const advanceStartFix = vi.fn(async () => ({ ok: false, reason: "waiting_for_capacity" }));
    const ports = runnerStartPorts({ pool: {} as never, worker: { advanceStartFix } as never, open: (async () => ({})) as never });
    expect(await ports.startConflictRound({ entry: subject, round })).toEqual({ ok: false, reason: "waiting_for_capacity" });
    expect(advanceStartFix).toHaveBeenCalledTimes(1);
  });
});

describe("the platform commit proof (C10: push records or a verified app commit, never author fields)", () => {
  afterEach(() => mergeQueue.setPlatformCommitProofForTest(null));
  it("MQ4-b0: bound to the push-record reader at import; the empty-sha probe answers readable without opening the pool or any query", async () => {
    // The probe would throw here if it reached the database: DATABASE_URL_APP_USER is unset in this test and withTenant is a fake that records no call.
    const saved = process.env.DATABASE_URL_APP_USER;
    delete process.env.DATABASE_URL_APP_USER;
    try {
      expect(await build().ports.platformCommits(entry, [])).toEqual({ appLogin: null, pushes: [] });
    } finally {
      if (saved !== undefined) process.env.DATABASE_URL_APP_USER = saved;
    }
  });
  it("present: the one module-level source, passed the entry and shas, its answer unchanged, and read at call time by every binding", async () => {
    const early = build().ports;
    const proof = { appLogin: "fulcrumaxe-app[bot]", pushes: [{ oldSha: null, newSha: SHA("c"), startSha: null, runId: "run-1" }] };
    const asked: unknown[] = [];
    mergeQueue.setPlatformCommitProofForTest(async (e, shas) => (asked.push([e.id, shas]), proof));
    expect(await build().ports.platformCommits(entry, [SHA("c")])).toEqual(proof);
    expect(await early.platformCommits(entry, [])).toEqual(proof);
    expect(asked).toEqual([["e1", [SHA("c")]], ["e1", []]]);
    // Dropping the override goes back to the production binding (the push-record reader), not to "unread".
    mergeQueue.setPlatformCommitProofForTest(null);
    expect(await early.platformCommits(entry, [])).toEqual({ appLogin: null, pushes: [] });
  });
  it("production code never sets the source: no file outside the tests names the test-only setter", () => {
    // Every source file under apps/ (routes, workflows, libs) and packages/, tests excluded.
    const roots = [new URL("../../", import.meta.url).pathname, new URL("../../../packages/", import.meta.url).pathname];
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name === "node_modules" || e.name === ".next" || e.name === "dist" || e.name === "test") continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(e.name) && !/\.(test|spec)\.(ts|tsx)$/.test(e.name) && readFileSync(p, "utf8").includes("setPlatformCommitProofForTest")) hits.push(p);
      }
    };
    roots.forEach(walk);
    expect(hits.map((p) => p.split("/").slice(-1)[0])).toEqual(["conflict.ts"]);
  });
  it("MQ4-b0: exactly one production call binds the proof, here, and nothing else binds it", () => {
    const roots = [new URL("../../", import.meta.url).pathname, new URL("../../../packages/", import.meta.url).pathname];
    const calls: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name === "node_modules" || e.name === ".next" || e.name === "dist" || e.name === "test") continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(e.name) && !/\.(test|spec)\.(ts|tsx)$/.test(e.name)) {
          const n = [...readFileSync(p, "utf8").matchAll(/\bbindPlatformCommitProof\(/g)].length;
          for (let i = 0; i < n; i++) calls.push(p.split("/").slice(-1)[0]!);
        }
      }
    };
    roots.forEach(walk);
    // conflict.ts defines it (one match: the declaration); mergeQueueConflict.ts is the one call.
    expect(calls.sort()).toEqual(["conflict.ts", "mergeQueueConflict.ts"]);
  });
});

describe("MQ4-c: the ports for the end of a round", () => {
  const completion = (worker: Record<string, unknown> | null) => conflictCompletionPorts({ pool: {} as never, worker: worker as never, open: (async () => ({})) as never, github: {} as never });

  it("the cancel needs only who acts for the entry: a pull request that is already closed (no open one found) still has its run cancelled, and nothing is recorded", async () => {
    h.pr = { ok: false };
    const advanceCancel = vi.fn(async () => undefined);
    await completion({ advanceCancel }).cancelRun(entry, "run-9");
    expect(advanceCancel).toHaveBeenCalledWith({ accountId: "acct", userId: "user-1", workItemId: "item", haltEpoch: 4 }, "run-9");
    expect(h.events).toEqual([]);
  });

  it.each([
    ["no approver on record", () => void (h.facts.u = undefined), { advanceCancel: vi.fn(async () => undefined) }, "invalid_input"],
    ["no worker", () => undefined, null, "worker_unavailable"],
  ])("review 5: %s - the run cannot be cancelled, and that is recorded for the person (an existing stop code, a fixed reason) and logged, not dropped", async (_name, arrange, worker, why) => {
    arrange();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await completion(worker).cancelRun(entry, "run-9");
      if (worker) expect(worker.advanceCancel).not.toHaveBeenCalled();
      expect(h.events).toEqual([
        { accountId: "acct", input: expect.objectContaining({ workItemId: "item", kind: "stopped", code: "merge_conflict", reasons: [CANCEL_NOT_CONFIRMED], headSha: entry.headSha, prNumber: 41 }) },
      ]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]![0]))).toEqual({ event: "merge_queue.conflict_run_not_cancelled", entry_id: "e1", run_id: "run-9", reason: why });
    } finally {
      warn.mockRestore();
    }
  });

  it("the round's run has ended when the worker says done; an unreachable worker reads as not ended (the round timeout still bounds the wait)", async () => {
    expect(await completion({ advanceRunOutcome: async () => ({ done: true }) }).roundRunEnded(entry, "run-9")).toBe(true);
    expect(await completion({ advanceRunOutcome: async () => ({ done: false }) }).roundRunEnded(entry, "run-9")).toBe(false);
    expect(await completion(null).roundRunEnded(entry, "run-9")).toBe(false);
  });
});
