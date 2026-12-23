import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SandboxTarget } from "../src/targets/sandboxTarget.js";
import { buildExecutionRun } from "../src/startAgentRun.js";
import { DispatchAbortedError, type ExecutionRun } from "../src/executionTarget.js";
import type { CreateSandboxOptions, SandboxHandle, SandboxPort, StartDetachedOptions } from "../src/sandboxPort.js";
import { describeExecutionTargetContract } from "./executionTarget.contract.js";
import { seedAccount, seedRepo } from "./helpers/seed.js";
import { createSandboxTargetHarness } from "./helpers/sandboxTargetFakes.js";
import { writeRunStatus } from "../src/runStatusWriter.js";
import { pgHarness } from "./helpers/pgHarness.js";

describeExecutionTargetContract("SandboxTarget", (pool) => new SandboxTarget(createSandboxTargetHarness(pool).deps));

/**
 * D#2 H09b, correction C10: `SandboxTarget`-specific behavior the
 * target-agnostic contract suite above deliberately doesn't (and
 * shouldn't) assert.
 */
describe("SandboxTarget", () => {
  const db = pgHarness();

  async function seedRun(): Promise<ExecutionRun> {
    const accountId = randomUUID();
    const repoId = randomUUID();
    const runId = randomUUID();
    await seedAccount(db.admin, accountId);
    await seedRepo(db.admin, accountId, repoId);
    await db.admin.query(
      `INSERT INTO agent_runs (id, account_id, role, runtime, status) VALUES ($1, $2, 'code-reviewer', 'production', 'pending')`,
      [runId, accountId],
    );
    return {
      id: runId,
      accountId,
      role: "code-reviewer",
      product: "team",
      repoId,
      roleCard: "fake role card",
      prompt: "fake prompt",
      model: "haiku-4.5",
      capUsd: 5,
      spend: { plan: "starter", estimateComputeUsd: 1, trigger: "foreground" },
    };
  }

  it("Opus 5.6 on a sandbox image with an older CLI is refused before anything is reserved", async () => {
    const harness = createSandboxTargetHarness(db.runWriterPool);
    const run = { ...(await seedRun()), model: "opus-5.6" };
    expect(await new SandboxTarget({ ...harness.deps, cliVersion: "2.1.295" }).admit(run, db.admin)).toEqual({ admitted: false, reason: "model_needs_newer_sandbox" });
    const held = await db.admin.query("SELECT 1 FROM spend_reservations WHERE account_id = $1 AND run_id = $2", [run.accountId, run.id]);
    expect(held.rowCount).toBe(0);
  });

  it("bug 142: a zero model estimate the seat marked as no-model-money is re-priced at the per-run cap for a payer who is not an operator, and kept for an operator", async () => {
    for (const operator of [false, true]) {
      const harness = createSandboxTargetHarness(db.runWriterPool);
      const target = new SandboxTarget({ ...harness.deps, ...(operator ? { operatorToken: () => "sk-ant-oat01-FAKE-OPERATOR-TOKEN-FOR-TEST-ONLY" } : {}) });
      const run = await seedRun();
      await db.admin.query("UPDATE accounts SET model_budget_usd_month = 500 WHERE id = $1", [run.accountId]);
      const seated = { ...run, spend: { ...run.spend, estimateModelUsd: 0, perSpawnCapUsd: 5, monthlyModelBudgetUsd: 500, modelBrokeredBy: "operator_subscription" as const } };
      expect(await target.admit(seated, db.admin)).toEqual({ admitted: true });
      const model = await db.admin.query(`SELECT usd_reserved::float AS usd FROM spend_reservations WHERE account_id = $1 AND run_id = $2 AND budget = 'model'`, [run.accountId, run.id]);
      expect(model.rows.map((r) => r.usd), `operator=${operator}`).toEqual(operator ? [] : [5]);
    }
  });

  it("resumes the hook exactly once, with dispatch's own hookToken and a succeeded report", async () => {
    const harness = createSandboxTargetHarness(db.runWriterPool, [
      { runId: "ignored", role: "code-reviewer", seq: 1, type: "result", ts: new Date().toISOString(), text: "ok", agentOutput: { verdict: "pass" } },
    ]);
    const target = new SandboxTarget(harness.deps);
    const run = await seedRun();

    await target.admit(run, db.admin);
    const { hookToken } = await target.dispatch(run);

    // The stub runtime replays its fixed event list synchronously, then
    // resolves -- give the microtask queue one tick for dispatch's own
    // `.then` to run.
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(harness.hooks.calls).toHaveLength(1);
    expect(harness.hooks.calls[0]!.hookToken).toBe(hookToken);
    expect(harness.hooks.calls[0]!.report.status).toBe("succeeded");
  });

  it("a run whose last event carries no agent output is reported failed with empty_agent_output", async () => {
    const harness = createSandboxTargetHarness(db.runWriterPool, [
      { runId: "ignored", role: "code-reviewer", seq: 1, type: "result", ts: new Date().toISOString(), text: "ok" },
    ]);
    const target = new SandboxTarget(harness.deps);
    const run = await seedRun();

    await target.admit(run, db.admin);
    await target.dispatch(run);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(harness.hooks.calls).toHaveLength(1);
    expect(harness.hooks.calls[0]!.report).toMatchObject({ status: "failed", failureReason: "empty_agent_output" });
  });

  it("resumes the hook exactly once with a failed report when the sandbox produces no terminal event", async () => {
    const harness = createSandboxTargetHarness(db.runWriterPool, []);
    const target = new SandboxTarget(harness.deps);
    const run = await seedRun();

    await target.admit(run, db.admin);
    await target.dispatch(run);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(harness.hooks.calls).toHaveLength(1);
    expect(harness.hooks.calls[0]!.report.status).toBe("failed");
  });

  it("X-1: the extension policy reaches the port only when the composition root supplies one, with the target's own meter and event write", async () => {
    const seen: Array<StartDetachedOptions["extension"]> = [];
    const dispatched = async (withPolicy: boolean) => {
      const harness = createSandboxTargetHarness(db.runWriterPool);
      const port = harness.deps.sandboxPort;
      const deps = {
        ...harness.deps,
        sandboxPort: { ...port, startDetached: (h: SandboxHandle, o: StartDetachedOptions) => (seen.push(o.extension), port.startDetached(h, o)) } as SandboxPort,
        ...(withPolicy
          ? { extensionPolicyFor: () => ({ maxExtensions: 2, roleWrites: false, ceilings: { runMs: 1, modelCalls: 1, usd: 1 }, ghWrites: () => 3, reserveExtension: async () => true }) }
          : {}),
      };
      const run = await seedRun();
      const target = new SandboxTarget(deps);
      await target.admit(run, db.admin);
      await target.dispatch(run);
      return run;
    };
    await dispatched(false);
    expect(seen).toEqual([undefined]);
    const run = await dispatched(true);
    const policy = seen[1]!;
    expect(policy).toMatchObject({ maxExtensions: 2 });
    expect(policy.meteredUsd()).toBe(0);
    expect(policy.ghWrites()).toBe(3);
    await policy.onExtended({ kind: "model_calls", extensionsUsed: 1, newLimit: 450, progress: { usage_rose: true, gh_writes: 0, new_message_ids: 5 } });
    const { rows } = await db.admin.query(`SELECT payload FROM run_events WHERE run_id = $1 AND kind = 'limit_extended'`, [run.id]);
    expect(rows.map((r) => r.payload)).toEqual([{ kind: "model_calls", extensions_used: 1, new_limit: 450, progress: { usage_rose: true, gh_writes: 0, new_message_ids: 5 } }]);
  });

  it("D#221 OM-2b: an ai_gateway run gets a report tag only when the outside meter is on; it is stored on the run and the model rule carries it", async () => {
    const tagsSeen: Array<string | undefined> = [];
    for (const on of [true, false, undefined]) {
      const harness = createSandboxTargetHarness(db.runWriterPool);
      const port = harness.deps.sandboxPort;
      const spied: SandboxPort = {
        ...port,
        startDetached: (h, o) => (tagsSeen.push(o.networkPolicy.find((r) => r.purpose === "model")?.reportTag), port.startDetached(h, o)),
      };
      const target = new SandboxTarget({ ...harness.deps, sandboxPort: spied, ...(on === undefined ? {} : { outsideMeterOn: () => on }) });
      const run = await seedRun();
      await target.admit(run, db.admin);
      await target.dispatch(run);
      const { rows } = await db.admin.query(`SELECT gateway_report_tag AS tag, om_state AS state FROM agent_runs WHERE id = $1`, [run.id]);
      expect(rows[0].tag ?? undefined).toBe(tagsSeen.at(-1));
      expect(rows[0].state ?? null).toBe(on ? "pending" : null);
    }
    expect(tagsSeen[0]).toMatch(/^fxr_[a-z2-7]{26}$/);
    expect(tagsSeen.slice(1)).toEqual([undefined, undefined]);
  });

  it("D#6 C44-6b: the install-phase policy handed to the port holds package-registry rules only (tenant key and operator subscription, start and resume)", async () => {
    const OPERATOR_TOKEN = "sk-ant-oat01-FAKE-OPERATOR-TOKEN-FOR-TEST-ONLY";
    for (const operator of [false, true]) {
      const harness = createSandboxTargetHarness(db.runWriterPool);
      const port = harness.deps.sandboxPort;
      const seen: Array<{ call: string; run: StartDetachedOptions["networkPolicy"]; install: StartDetachedOptions["installPolicy"] }> = [];
      const spied: SandboxPort = {
        ...port,
        startDetached: (h, o) => (seen.push({ call: "startDetached", run: o.networkPolicy, install: o.installPolicy }), port.startDetached(h, o)),
        resume: (h, s, p, o) => (seen.push({ call: "resume", run: o.networkPolicy, install: o.installPolicy }), port.resume(h, s, p, o)),
      };
      const target = new SandboxTarget({ ...harness.deps, sandboxPort: spied, ...(operator ? { operatorToken: () => OPERATOR_TOKEN } : {}) });
      const run = await seedRun();
      await target.admit(run, db.admin);
      await target.dispatch(run);
      await target.resume(run, "sess-1");
      expect(seen.map((s) => s.call)).toEqual(["startDetached", "resume"]);
      for (const s of seen) {
        // The run policy does carry the model host and the proxy: the install policy must not.
        expect(s.run.map((r) => r.purpose)).toEqual(expect.arrayContaining(["model", "github_proxy"]));
        expect(s.install).toBeTypeOf("function");
        const rules = await s.install!();
        expect(rules.length).toBeGreaterThan(0);
        expect(rules.map((r) => r.purpose), `operator=${operator} ${s.call}`).toEqual(rules.map(() => "package_registry"));
        expect(rules.map((r) => r.host)).toContain("registry.npmjs.org");
        for (const forbidden of s.run.filter((r) => r.purpose === "model" || r.purpose === "github_proxy")) expect(rules.map((r) => r.host)).not.toContain(forbidden.host);
      }
    }
  });

  it("H14c-3-2d-1: the run's limits reach startDetached and resume; a run without limits passes none", async () => {
    const limits = { maxTurns: 17, maxModelCalls: 40, maxRunMs: 9 * 60_000, meteringSilenceMs: 11 * 60_000 };
    const seen: Array<{ call: "startDetached" | "resume"; limits: StartDetachedOptions["limits"]; hasKey: boolean }> = [];
    const harness = createSandboxTargetHarness(db.runWriterPool);
    const port = harness.deps.sandboxPort;
    const record = (call: "startDetached" | "resume", o: StartDetachedOptions) => seen.push({ call, limits: o.limits, hasKey: "limits" in o });
    const created: Array<CreateSandboxOptions["limits"]> = [];
    const spied: SandboxPort = {
      ...port,
      createSandbox: (o) => (created.push(o.limits), port.createSandbox(o)),
      startDetached: (h, o) => (record("startDetached", o), port.startDetached(h, o)),
      resume: (h, s, p, o) => (record("resume", o), port.resume(h, s, p, o)),
    };
    const target = new SandboxTarget({ ...harness.deps, sandboxPort: spied });

    const withLimits = { ...(await seedRun()), limits };
    await target.admit(withLimits, db.admin);
    await target.dispatch(withLimits);
    await target.resume(withLimits, "sess-1");
    const without = await seedRun();
    await target.admit(without, db.admin);
    await target.dispatch(without);
    await target.resume(without, "sess-2");

    expect(seen.map((s) => s.call)).toEqual(["startDetached", "resume", "startDetached", "resume"]);
    expect(seen[0]!.limits).toEqual(limits);
    expect(seen[1]!.limits).toEqual(limits);
    expect(seen.slice(2).map((s) => s.hasKey)).toEqual([false, false]);
    // R-CT: the sandbox is created knowing the run's limits, so the port can check its timeout against them.
    expect(created).toEqual([limits, undefined]);
  });

  it("H14c-3-2d-1: startAgentRun's input limits are copied onto the run, and absent stays absent", () => {
    const base = { accountId: "a", repoId: "r", role: "code-reviewer" as const, product: "team" as const, roleCard: "c", prompt: "p", model: "haiku-4.5", capUsd: 5, spend: { plan: "starter" as const, estimateComputeUsd: 1, trigger: "foreground" as const } };
    const limits = { maxTurns: 17, maxModelCalls: 40, maxRunMs: 540_000, meteringSilenceMs: 660_000 };
    expect(buildExecutionRun("run-1", { ...base, limits }).limits).toEqual(limits);
    expect(buildExecutionRun("run-1", base).limits).toBeUndefined();
  });

  it("cancel stops the sandbox exactly once across two calls (fakeSandbox.state.stopped)", async () => {
    const harness = createSandboxTargetHarness(db.runWriterPool);
    const target = new SandboxTarget(harness.deps);
    const run = await seedRun();

    await target.admit(run, db.admin);
    await target.dispatch(run);
    await target.cancel(run);
    await target.cancel(run);

    expect(harness.fakeSandbox.state.stopped).toHaveLength(1);
  });

  it("the sandbox is created with the run's network policy: the forwarding rule and the keyed model rule, never none", async () => {
    const harness = createSandboxTargetHarness(db.runWriterPool);
    const target = new SandboxTarget(harness.deps);
    const run = await seedRun();

    await target.admit(run, db.admin);
    await target.dispatch(run);

    const created = harness.fakeSandbox.state.created;
    expect(created).toHaveLength(1);
    const purposes = (created[0]!.networkPolicy ?? []).map((r) => r.purpose);
    expect(purposes).toContain("github_proxy");
    expect(purposes).toContain("model");
  });

  it("cancel before dispatch: closes the reservation without ever calling createSandbox", async () => {
    const harness = createSandboxTargetHarness(db.runWriterPool);
    const target = new SandboxTarget(harness.deps);
    const run = await seedRun();

    await target.admit(run, db.admin);
    const result = await target.cancel(run);

    expect(harness.fakeSandbox.state.created).toHaveLength(0);
    // CS-2a: never released. No sandbox was ever requested, so the compute row settles $0 ('no_sandbox').
    expect([result.settled_usd, result.released_usd]).toEqual([0, 0]);
  });

  /**
   * PR #85 fix round item 1 (CWE-362/672): a cancel landing WHILE
   * `createSandbox` is still in flight used to have no effect on
   * `dispatch` -- `dispatch` never re-checked anything after
   * `createSandbox` resolved, so it went straight on to `startDetached`
   * regardless of what had happened to the run in the meantime. This
   * gates `createSandbox` on a promise the test resolves ITSELF, after
   * the cancel has already committed its durable status and released
   * the reservation -- "resolves slowly", never "never resolves".
   *
   * Pre-fix (fdc38c4) failure, run against this exact test body:
   *   FAIL  test/sandboxTarget.test.ts > SandboxTarget > PR #85 fix round item 1: ...
   *     AssertionError: expected [Function] to throw an error
   *      - Expected: "DispatchAbortedError"
   *      + Received: nothing thrown -- startDetached ran and the hook
   *        resumed, because `dispatch` never re-checked the run's status
   *        after `createSandbox` resolved.
   *     expect(harness.fakeSandbox.state.deleted).toHaveLength(1)
   *       AssertionError: expected [] to have a length of 1 but got +0
   */
  it("PR #85 fix round item 1: a cancel landing while createSandbox is in flight aborts before startDetached, deletes the sandbox, and settles the compute row (never releasing it) exactly once", async () => {
    const harness = createSandboxTargetHarness(db.runWriterPool);
    let resolveCreate!: (opts: CreateSandboxOptions) => void;
    let inFlight!: () => void;
    const createCalled = new Promise<void>((resolve) => (inFlight = resolve));
    const gatedPort: SandboxPort = {
      ...harness.deps.sandboxPort,
      createSandbox: (opts: CreateSandboxOptions) =>
        new Promise<SandboxHandle>((resolve) => {
          resolveCreate = () => resolve({ runId: "", sandboxName: opts.sandboxName });
          inFlight();
        }),
    };
    const target = new SandboxTarget({ ...harness.deps, sandboxPort: gatedPort });
    const run = await seedRun();

    await target.admit(run, db.admin);
    const dispatchOutcome = target.dispatch(run).catch((err: unknown) => err);
    await createCalled; // the request marker is committed before createSandbox is called

    // "A cancel landing in between": the durable marker commits, and
    // cancel's own release runs, WHILE createSandbox is still unresolved
    // -- mirroring cancelRun.ts's real order (status write, then
    // target.cancel).
    await writeRunStatus(db.runWriterPool, { accountId: run.accountId, runId: run.id, from: "pending", to: "cancelled" });
    await target.cancel(run);

    // CS-2a: the sandbox was requested but no session is known yet, so the compute row cannot be priced and stays open.
    const openBeforeCreateResolves = await db.admin.query(
      `SELECT 1 FROM spend_reservations WHERE account_id = $1 AND run_id = $2 AND state = 'open'`,
      [run.accountId, run.id],
    );
    expect(openBeforeCreateResolves.rows).toHaveLength(1);

    // NOW createSandbox resolves -- slowly, after the cancel landed, not
    // never.
    const stopsBeforeCreate = harness.fakeSandbox.state.stopped.length; // the cancel's own stop came before any VM existed
    expect(stopsBeforeCreate).toBe(1);
    resolveCreate({ sandboxName: "unused", retention: { persistent: false }, timeoutMs: 1 });
    const outcome = await dispatchOutcome;

    expect(outcome).toBeInstanceOf(DispatchAbortedError);
    // The just-created sandbox was stopped AFTER it existed (a second stop, not the cancel's earlier one), never
    // started, and is kept (stopped) until its compute settles.
    expect(harness.fakeSandbox.state.stopped).toHaveLength(stopsBeforeCreate + 1);
    expect(harness.fakeSandbox.state.deleted).toHaveLength(0);
    expect(harness.hooks.calls).toHaveLength(0);

    // Never released. At the deadline the row settles once, at the reservation, on the 'fallback' basis.
    await target.settleRunCompute(run, { deadlinePassed: true });
    const ledger = await db.admin.query(`SELECT usd::float AS usd, compute_basis FROM ledger WHERE account_id = $1 AND run_id = $2`, [run.accountId, run.id]);
    expect(ledger.rows).toEqual([{ usd: 1, compute_basis: "fallback" }]);
    const states = await db.admin.query(`SELECT state FROM spend_reservations WHERE account_id = $1 AND run_id = $2`, [run.accountId, run.id]);
    expect(states.rows).toEqual([{ state: "settled" }]);
    expect(harness.fakeSandbox.state.deleted).toHaveLength(1); // ...and only now deleted
  });
});
