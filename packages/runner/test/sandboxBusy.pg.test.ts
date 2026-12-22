import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { reserve } from "@fx/spend";
import { markNothingCreated, SandboxBusyError, type SandboxHandle, type SandboxPort } from "../src/sandboxPort.js";
import { createVercelSandboxPort, SandboxPortError, type VercelSandboxSdk } from "../src/vercelSandboxPort.js";
import { sweepComputeSettle } from "../src/computeSettleSweep.js";
import { cancelRun } from "../src/cancelRun.js";
import { DispatchFailedError } from "../src/executionTarget.js";
import { startAgentRun, type StartAgentRunInput } from "../src/startAgentRun.js";
import { SandboxTarget, type SandboxTargetDeps } from "../src/targets/sandboxTarget.js";
import { createSandboxTargetHarness } from "./helpers/sandboxTargetFakes.js";
import { buildExecutionRun } from "../src/startAgentRun.js";
import { pgHarness } from "./helpers/pgHarness.js";
import { seedAccount, seedMember, seedRepo, seedWorkItem } from "./helpers/seed.js";

/**
 * A fresh executor build whose persistent sandbox is in use by another session is refused with the fixed reason
 * `sandbox_busy`, and the other session's sandbox is never stopped, measured or deleted by the failed build. [pg]
 */
describe("a build refused because its sandbox is busy [pg]", () => {
  const db = pgHarness();

  async function scenario(): Promise<StartAgentRunInput> {
    const accountId = randomUUID();
    const repoId = randomUUID();
    const workItemId = randomUUID();
    await seedAccount(db.admin, accountId);
    await seedMember(db.admin, accountId, randomUUID());
    await seedRepo(db.admin, accountId, repoId);
    await seedWorkItem(db.admin, accountId, workItemId, repoId, { ghNumber: 64 });
    return {
      accountId,
      repoId,
      workItemId,
      role: "executor",
      product: "team",
      roleCard: "rc",
      prompt: "p",
      model: "haiku-4.5",
      capUsd: 5,
      pr: 64,
      spend: { plan: "starter", estimateComputeUsd: 1, trigger: "foreground" },
    };
  }

  it("fails the run with sandbox_busy and leaves the other session's sandbox alone", async () => {
    const input = await scenario();
    const h = createSandboxTargetHarness(db.runWriterPool);
    const touched: string[] = [];
    const busyPort: SandboxPort = {
      ...h.deps.sandboxPort,
      async createSandbox(opts): Promise<SandboxHandle> {
        throw new SandboxBusyError(opts.sandboxName);
      },
      async stop(handle) {
        touched.push(`stop:${handle.sandboxName}`);
      },
      async measure(handle) {
        touched.push(`measure:${handle.sandboxName}`);
        return [];
      },
      async deleteSandbox(handle) {
        touched.push(`delete:${handle.sandboxName}`);
      },
    };
    const target = new SandboxTarget({ ...h.deps, sandboxPort: busyPort });

    const failure = await startAgentRun(db.runWriterPool, { sandbox: target }, input).catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(DispatchFailedError);
    expect((failure as DispatchFailedError).failureReason).toBe("sandbox_busy");
    const runId = (failure as DispatchFailedError).runId;
    expect((await db.admin.query(`SELECT status FROM agent_runs WHERE id = $1`, [runId])).rows[0].status).toBe("failed");
    const event = await db.admin.query(`SELECT payload FROM run_events WHERE run_id = $1 AND kind = 'run.status_changed' AND payload->>'to' = 'failed'`, [runId]);
    expect(event.rows[0]?.payload.failureReason).toBe("sandbox_busy");
    expect(touched).toEqual([]);
    // Both holds the refused build took are given back at once.
    const open = await db.admin.query(`SELECT 1 FROM spend_reservations WHERE run_id = $1 AND state = 'open'`, [runId]);
    expect(open.rows).toHaveLength(0);
  });

  /**
   * One failed start, then the settle sweep long after its deadline. The other session's sandbox exists throughout, as a persistent executor name does:
   * that must not be read as this run having made one.
   */
  async function failedStart(broken: (deps: SandboxTargetDeps) => Partial<SandboxTargetDeps>, runRow?: (runId: string) => Promise<void>) {
    const input = { ...(await scenario()), runId: randomUUID() };
    const h = createSandboxTargetHarness(db.runWriterPool);
    const stops: string[] = [];
    const base: SandboxPort = {
      ...h.deps.sandboxPort,
      async sandboxExists() {
        return true;
      },
      async stop(handle) {
        stops.push(handle.sandboxName);
      },
    };
    const deps = { ...h.deps, sandboxPort: base };
    const target = new SandboxTarget({ ...deps, ...broken(deps) });
    await runRow?.(input.runId);
    await db.admin.query(`UPDATE agent_runs SET compute_settle_due_at = NULL WHERE compute_settle_due_at IS NOT NULL`);
    await startAgentRun(db.runWriterPool, { sandbox: target }, input).catch(() => undefined);
    const held = async () => (await db.admin.query(`SELECT state FROM spend_reservations WHERE run_id = $1 AND budget <> 'model'`, [input.runId])).rows[0].state as string;
    const atOnce = await held();
    await sweepComputeSettle({ pool: db.runWriterPool, target, now: () => new Date(Date.now() + 60 * 60_000) });
    const ledger = (await db.admin.query(`SELECT usd::float AS usd, compute_basis AS basis FROM ledger WHERE run_id = $1 AND kind = 'compute'`, [input.runId])).rows;
    return { atOnce, ledger, stops };
  }

  const creating = (err: (name: string) => Error) => (deps: SandboxTargetDeps) => ({
    sandboxPort: {
      ...deps.sandboxPort,
      async createSandbox(opts: { sandboxName: string }): Promise<SandboxHandle> {
        throw err(opts.sandboxName);
      },
    },
  });
  const FREE = [{ usd: 0, basis: "no_sandbox" }];

  it.each([
    ["the sandbox is busy", creating((n) => new SandboxBusyError(n))],
    ["the provider refused the create", creating(() => markNothingCreated(new SandboxPortError("createSandbox", 403)))],
    ["the provider had no room", creating(() => markNothingCreated(new SandboxPortError("createSandbox", 429)))],
    ["the run's materials were refused", () => ({ modelConnection: { get: async () => Promise.reject(new Error("no model key")) } })],
  ])("books $0 at once and stops nothing by name when %s", async (_label, broken) => {
    expect(await failedStart(broken)).toEqual({ atOnce: "settled", ledger: FREE, stops: [] });
  });

  it("books $0 when the run was cancelled after the request marker and before the create", async () => {
    let cancel: () => Promise<unknown> = async () => undefined;
    const result = await failedStart(
      (deps) => ({ modelConnection: { get: async (...args) => (await cancel(), deps.modelConnection.get(...args)) } }),
      async (runId) => {
        cancel = () => db.admin.query(`UPDATE agent_runs SET status = 'cancelled' WHERE id = $1`, [runId]);
      },
    );
    expect(result).toEqual({ atOnce: "settled", ledger: FREE, stops: [] });
  });

  it.each([
    ["the create failed with a server error", creating(() => new SandboxPortError("createSandbox", 500))],
    ["the busy sandbox may be this create's own", creating((n) => new SandboxBusyError(n, { mayBeOwn: true }))],
  ])("keeps the hold, and books it in full after the deadline, when %s: a sandbox may exist with its session id lost", async (_label, broken) => {
    const result = await failedStart(broken);
    expect(result.atOnce).toBe("open");
    expect(result.ledger).toHaveLength(1);
    expect(result.ledger[0].usd).toBe(1);
  });

  /** The real port over a kept sandbox that only the wake brings up: the answer is lost, and the look then shows it running. */
  function lostWake(): VercelSandboxSdk {
    let kept: Record<string, unknown> | undefined;
    let status = "stopped";
    return {
      async create(params: Record<string, unknown> & { resources: { vcpus: number }; keepLastSnapshots?: { count: number } }) {
        kept = { name: params.name, persistent: params.persistent, image: params.image, vcpus: params.resources.vcpus, timeout: params.timeout, keepLastSnapshots: params.keepLastSnapshots, createdAt: new Date(Date.now() - 60 * 60_000) };
        throw Object.assign(new Error("taken"), { response: { status: 409 } });
      },
      async get(params: { resume?: boolean }) {
        if (params.resume) {
          status = "running";
          throw new Error("the answer did not come in time");
        }
        return { ...kept, status };
      },
    } as unknown as VercelSandboxSdk;
  }

  it("keeps the hold when a wake may have started a session before the sandbox was found busy", async () => {
    const real = createVercelSandboxPort({ teamId: "t", projectId: "p", getToken: async () => "tok", sdk: lostWake() });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const result = await failedStart((deps) => ({ sandboxPort: { ...deps.sandboxPort, createSandbox: (opts) => real.createSandbox(opts) } }));
    warn.mockRestore();
    expect(result.atOnce).toBe("open");
    expect(result.ledger.map((l) => l.usd)).toEqual([1]);
    expect(result.stops).toEqual([]);
  });

  it("still stops a run-unique sandbox by name after a refusal, while booking $0", async () => {
    const input = { ...(await scenario()), runId: randomUUID(), role: "code-reviewer" as const };
    const h = createSandboxTargetHarness(db.runWriterPool);
    const stops: string[] = [];
    const port: SandboxPort = {
      ...h.deps.sandboxPort,
      async createSandbox(): Promise<SandboxHandle> {
        throw markNothingCreated(new SandboxPortError("createSandbox", 429));
      },
      async stop(handle) {
        stops.push(handle.sandboxName);
      },
    };
    await startAgentRun(db.runWriterPool, { sandbox: new SandboxTarget({ ...h.deps, sandboxPort: port }) }, input).catch(() => undefined);
    expect(stops).toEqual([expect.stringMatching(/^rn-/)]);
    expect((await db.admin.query(`SELECT usd::float AS usd, compute_basis AS basis FROM ledger WHERE run_id = $1 AND kind = 'compute'`, [input.runId])).rows).toEqual(FREE);
  });

  /**
   * A cancel handled by an instance that never dispatched the run (fresh bookkeeping), while the run still holds its money. The other run of the
   * same executor name is newer (the database allows one live run per name), and has or has not asked for a sandbox.
   */
  async function cancelElsewhere(o: { newer?: "asked" | "not asked"; ownSession?: boolean }) {
    const input = await scenario();
    const h = createSandboxTargetHarness(db.runWriterPool);
    const stops: string[] = [];
    const port: SandboxPort = {
      ...h.deps.sandboxPort,
      async stop(handle) {
        stops.push(handle.sandboxName);
      },
    };
    const id = randomUUID();
    const insert = (runId: string, status: string, age: string, sessions: string[], asked = true) =>
      db.admin.query(
        `INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, dispatch_repo_id, dispatch_pr_number, created_at, sandbox_requested_at, sandbox_session_ids)
         VALUES ($1, $2, $3, 'executor', 'production', $4, $5, 64, now() - $6::interval, CASE WHEN $8 THEN now() END, $7)`,
        [runId, input.accountId, input.workItemId, status, input.repoId, age, sessions, asked],
      );
    await insert(id, "cancelled", "1 minute", o.ownSession ? ["s-own"] : []);
    if (o.newer) await insert(randomUUID(), "running", "0 seconds", o.newer === "asked" ? ["s-other"] : [], o.newer === "asked");
    expect((await reserve(db.runWriterPool, { accountId: input.accountId, runId: id, plan: "starter", trigger: "foreground", estimateComputeUsd: 1 })).decision).toBe("admit");
    await new SandboxTarget({ ...h.deps, sandboxPort: port }).cancel(buildExecutionRun(id, input));
    return stops.length;
  }

  it.each([
    ["no session of its own and a newer run that asked for a sandbox", 0, { newer: "asked" as const }],
    ["no session of its own and a newer run that asked for nothing", 0, { newer: "not asked" as const }],
    ["its own session and a newer run that asked for a sandbox", 0, { newer: "asked" as const, ownSession: true }],
    ["its own session and a newer run that asked for nothing", 1, { newer: "not asked" as const, ownSession: true }],
    ["its own session and no other run", 1, { ownSession: true }],
    ["no session on record and no other run", 1, {}],
  ])("a cancel on another instance, with %s, stops the sandbox %i time(s)", async (_label, times, setup) => {
    expect(await cancelElsewhere(setup)).toBe(times);
  });

  /** Runs `cancelRun` once, at the point `at` of a dispatch, on the dispatching instance or on a second one. */
  async function cancelDuring(at: "before the create" | "during the create", where: "the dispatching" | "another") {
    const input = { ...(await scenario()), runId: randomUUID() };
    const userId = randomUUID();
    await seedMember(db.admin, input.accountId, userId);
    const h = createSandboxTargetHarness(db.runWriterPool);
    let creates = 0;
    let cancelled = false;
    const stops: string[] = [];
    let cancel: () => Promise<void> = async () => {};
    const port: SandboxPort = {
      ...h.deps.sandboxPort,
      async createSandbox(o) {
        creates += 1;
        if (at === "during the create") await cancel();
        return h.deps.sandboxPort.createSandbox(o);
      },
      sandboxExists: async () => true, // another session holds the shared name
      async stop(handle) {
        stops.push(handle.sandboxName);
      },
    };
    const modelConnection: SandboxTargetDeps["modelConnection"] = {
      get: async (...args) => {
        if (at === "before the create") await cancel();
        return h.deps.modelConnection.get(...args);
      },
    };
    const target = new SandboxTarget({ ...h.deps, sandboxPort: port, modelConnection });
    const canceller = where === "the dispatching" ? target : new SandboxTarget({ ...h.deps, sandboxPort: port });
    cancel = async () => {
      if (cancelled) return;
      cancelled = true;
      await cancelRun({ pool: db.runWriterPool, principal: { accountId: input.accountId, userId, role: "owner" } as never }, input.runId, { sandbox: canceller });
    };
    await startAgentRun(db.runWriterPool, { sandbox: target }, input).catch(() => undefined);
    expect(cancelled).toBe(true);
    await sweepComputeSettle({ pool: db.runWriterPool, target, now: () => new Date(Date.now() + 24 * 3600_000) });
    const open = (await db.admin.query(`SELECT budget FROM spend_reservations WHERE run_id = $1 AND state = 'open'`, [input.runId])).rows;
    const booked = (await db.admin.query(`SELECT usd::float AS usd FROM ledger WHERE run_id = $1 AND kind = 'compute'`, [input.runId])).rows;
    return { creates, stops: stops.length, open: open.length, usd: booked.reduce((sum, r) => sum + r.usd, 0) };
  }

  it.each(["the dispatching", "another"] as const)("a cancelRun before the create, on %s instance, stops nothing by name and books $0", async (where) => {
    expect(await cancelDuring("before the create", where)).toEqual({ creates: 0, stops: 0, open: 0, usd: 0 });
  });

  it.each(["the dispatching", "another"] as const)("a cancelRun while the create is in flight, on %s instance, leaves this run's sandbox stopped", async (where) => {
    const { creates, stops, open } = await cancelDuring("during the create", where);
    expect({ creates, open }).toEqual({ creates: 1, open: 0 });
    expect(stops).toBeGreaterThan(0);
  });
});
