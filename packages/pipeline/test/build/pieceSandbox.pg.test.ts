import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DuplicateExecutorRunError, SandboxTarget, cancelRun, insertAgentRun, startAgentRun, writeRunStatus,
  type ExecutionTargetRegistry, type SandboxHandle, type SandboxPort, type StartAgentRunInput,
} from "@fx/runner";
import { plannedFixture, type PlannedFixture } from "@fx/db/test/helpers/plannedChildren.js";
import { continueAfterLimit } from "../../src/build/continuation.js";
import { resumeAgentRun } from "../../src/build/resumeAgentRun.js";
import { ForeignSessionError } from "../../src/build/resumeOwnership.js";
import { dispatchSpecReadyExecutor } from "../../src/build/stageMachine.js";
import { createSandboxTargetHarness } from "../../../runner/test/helpers/sandboxTargetFakes.js";
import { pgHarness } from "../helpers/pgHarness.js";

/**
 * [pg] Pieces of one split item (and its follow-ups) have no issue number of their own. Each has its own executor sandbox and its own key in the
 * one-live-executor index (0625), so they build at the same time; the same item twice is still refused by the database. An item with its own issue
 * keeps the key and the sandbox name it always had. A session is never resumed in a sandbox another item has used since.
 */
describe("executor sandboxes of the pieces of one item [pg]", { timeout: 60_000 }, () => {
  const db = pgHarness();
  const PARENT_NUMBER = 41;

  interface World {
    f: PlannedFixture;
    registry: ExecutionTargetRegistry;
    /** Every sandbox name the port was asked about, in order, as `verb:name`. */
    calls: string[];
    name: (suffix: number | string) => string;
  }

  async function world(): Promise<World> {
    const f = await plannedFixture(db.admin, db.pureAppUserPool, { dial: null, weeklyUsd: null, envelopeUsd: null });
    await db.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets', execution_mode = 'sandbox' WHERE id = $1", [f.t.repoId]);
    await db.admin.query("UPDATE work_items SET gh_number = $2 WHERE id = $1", [f.parent, PARENT_NUMBER]);
    await db.admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE account_id = $1 AND status IN ('pending', 'running')", [f.t.accountId]);
    const h = createSandboxTargetHarness(db.runWriterPool);
    const calls: string[] = [];
    const port = h.deps.sandboxPort;
    const spy: SandboxPort = {
      ...port,
      createSandbox: (o) => (calls.push(`create:${o.sandboxName}`), port.createSandbox(o)),
      startDetached: (handle: SandboxHandle, o) => (calls.push(`start:${handle.sandboxName}`), port.startDetached(handle, o)),
      resume: (handle, sessionId, prompt, o) => (calls.push(`resume:${handle.sandboxName}`), port.resume(handle, sessionId, prompt, o)),
      stop: (handle) => (calls.push(`stop:${handle.sandboxName}`), port.stop(handle)),
    };
    const registry = { sandbox: new SandboxTarget({ ...h.deps, sandboxPort: spy }) } as ExecutionTargetRegistry;
    return { f, registry, calls, name: (suffix) => `ex-${f.t.accountId}-${f.t.repoId}-${suffix}` };
  }

  const input = (w: World, workItemId: string, pr = PARENT_NUMBER): StartAgentRunInput => ({
    accountId: w.f.t.accountId, repoId: w.f.t.repoId, workItemId, role: "executor", product: "team", roleCard: "rc", prompt: "p",
    model: "haiku-4.5", capUsd: 5, pr, specVersionId: w.f.specV1, spend: { plan: "starter", estimateComputeUsd: 1, trigger: "foreground" },
  });
  const start = async (w: World, workItemId: string, pr?: number) => {
    const out = await startAgentRun(db.runWriterPool, w.registry, input(w, workItemId, pr));
    expect(out.status).toBe("running");
    return out.id;
  };
  const row = async (runId: string) =>
    (await db.admin.query<{ sandbox_name: string; status: string; key: string }>("SELECT sandbox_name, status, dispatch_pr_number::text AS key FROM agent_runs WHERE id = $1", [runId])).rows[0]!;
  const end = (w: World, runId: string, sessionId?: string) =>
    writeRunStatus(db.runWriterPool, { accountId: w.f.t.accountId, runId, from: "running", to: "succeeded", ...(sessionId ? { result: { sessionId } } : {}) });
  /** A run as the code before this change wrote it: the piece's build on the parent's issue number. */
  async function legacyRun(w: World, workItemId: string, sessionId?: string): Promise<string> {
    const accountId = w.f.t.accountId;
    const { id } = await insertAgentRun(db.runWriterPool, {
      id: randomUUID(), accountId, workItemId, specVersionId: w.f.specV1, role: "executor", runtime: "production", executionMode: "sandbox",
      dispatchRepoId: w.f.t.repoId, dispatchPrNumber: PARENT_NUMBER,
    });
    await db.admin.query("UPDATE agent_runs SET sandbox_requested_at = now(), sandbox_name = $2 WHERE id = $1", [id, w.name(PARENT_NUMBER)]);
    await writeRunStatus(db.runWriterPool, { accountId, runId: id, from: "pending", to: "running", ...(sessionId ? { result: { sessionId } } : {}) });
    return id;
  }

  it("two pieces build at once, each in its own sandbox, neither under the parent's number", async () => {
    const w = await world();
    const api = await row(await start(w, w.f.kids.api!));
    const ui = await row(await start(w, w.f.kids.ui!));
    expect([api.status, ui.status]).toEqual(["running", "running"]);
    expect(api.sandbox_name).not.toBe(ui.sandbox_name);
    for (const r of [api, ui]) {
      expect(r.sandbox_name).toBe(w.name(r.key));
      expect(Number(r.key)).toBeGreaterThan(2 ** 31);
      expect(r.key).toHaveLength(10);
    }
    expect(w.calls.filter((c) => c.startsWith("start:"))).toEqual([`start:${api.sandbox_name}`, `start:${ui.sandbox_name}`]);
  });

  it("piece 1's fix round starts while piece 2 builds, in piece 1's own sandbox", async () => {
    const w = await world();
    const build = await start(w, w.f.kids.api!);
    await end(w, build);
    const sibling = await row(await start(w, w.f.kids.ui!));
    const round = await row(await start(w, w.f.kids.api!));
    expect(round.status).toBe("running");
    expect(round.sandbox_name).toBe((await row(build)).sandbox_name);
    expect(round.sandbox_name).not.toBe(sibling.sandbox_name);
  });

  it("the same piece twice is refused by the database", async () => {
    const w = await world();
    await start(w, w.f.kids.api!);
    await expect(startAgentRun(db.runWriterPool, w.registry, input(w, w.f.kids.api!))).rejects.toBeInstanceOf(DuplicateExecutorRunError);
  });

  it("cancelling one piece stops only its own sandbox", async () => {
    const w = await world();
    const api = await start(w, w.f.kids.api!);
    const ui = await row(await start(w, w.f.kids.ui!));
    const apiName = (await row(api)).sandbox_name;
    await cancelRun({ pool: db.runWriterPool, principal: { accountId: w.f.t.accountId, userId: w.f.t.userId, kind: "session" } }, api, w.registry);
    expect((await row(api)).status).toBe("cancelled");
    const stops = w.calls.filter((c) => c.startsWith("stop:"));
    expect(stops.length).toBeGreaterThan(0);
    expect(new Set(stops)).toEqual(new Set([`stop:${apiName}`]));
    expect(ui.sandbox_name).not.toBe(apiName);
  });

  it("an item with its own issue keeps its key and its sandbox name", async () => {
    const w = await world();
    const own = await row(await start(w, w.f.parent));
    expect(own).toMatchObject({ key: String(PARENT_NUMBER), sandbox_name: w.name(PARENT_NUMBER) });
  });

  it("a piece still building under the old key: the same piece is refused, another piece starts", async () => {
    const w = await world();
    await legacyRun(w, w.f.kids.api!);
    await expect(startAgentRun(db.runWriterPool, w.registry, input(w, w.f.kids.api!))).rejects.toBeInstanceOf(DuplicateExecutorRunError);
    const ui = await row(await start(w, w.f.kids.ui!));
    expect(ui.sandbox_name).not.toBe(w.name(PARENT_NUMBER));
  });

  it("a resume continues a piece's session in the piece's own sandbox, whatever a sibling did since", async () => {
    const w = await world();
    const build = await start(w, w.f.kids.api!);
    await end(w, build, "cc-api");
    await start(w, w.f.kids.ui!);
    const out = await resumeAgentRun(db.runWriterPool, w.registry, input(w, w.f.kids.api!));
    expect(out.status).toBe("running");
    expect(w.calls.filter((c) => c.startsWith("resume:"))).toEqual([`resume:${(await row(build)).sandbox_name}`]);
  });

  it("a session parked in the old shared sandbox resumes there while no sibling has used it", async () => {
    const w = await world();
    await end(w, await legacyRun(w, w.f.kids.api!, "cc-api"));
    const out = await resumeAgentRun(db.runWriterPool, w.registry, input(w, w.f.kids.api!));
    expect(out.status).toBe("running");
    expect(w.calls).toContain(`resume:${w.name(PARENT_NUMBER)}`);
  });

  it("is never resumed once a sibling has had the old shared sandbox: it holds the sibling's checkout", async () => {
    const w = await world();
    await end(w, await legacyRun(w, w.f.kids.api!, "cc-api"));
    await end(w, await legacyRun(w, w.f.kids.ui!, "cc-ui"));
    const before = (await db.admin.query("SELECT count(*)::int AS n FROM agent_runs WHERE work_item_id = $1", [w.f.kids.api])).rows[0].n;
    await expect(resumeAgentRun(db.runWriterPool, w.registry, input(w, w.f.kids.api!))).rejects.toBeInstanceOf(ForeignSessionError);
    expect(w.calls.filter((c) => c.startsWith("resume:"))).toEqual([]);
    expect((await db.admin.query("SELECT count(*)::int AS n FROM agent_runs WHERE work_item_id = $1", [w.f.kids.api])).rows[0].n).toBe(before);
  });

  const liveRuns = async (workItemId: string) =>
    (await db.admin.query("SELECT count(*)::int AS n FROM agent_runs WHERE work_item_id = $1 AND role = 'executor' AND status IN ('pending', 'running')", [workItemId])).rows[0].n;

  it("a resume of an old session is refused while the same piece is live on its own key", async () => {
    const w = await world();
    await end(w, await legacyRun(w, w.f.kids.api!, "cc-api"));
    await start(w, w.f.kids.api!);
    await expect(resumeAgentRun(db.runWriterPool, w.registry, input(w, w.f.kids.api!))).rejects.toBeInstanceOf(DuplicateExecutorRunError);
    expect(await liveRuns(w.f.kids.api!)).toBe(1);
    expect(w.calls.filter((c) => c.startsWith("resume:"))).toEqual([]);
  });

  it("two creates of one piece at the same moment on different keys: the database lets one through", async () => {
    const w = await world();
    for (let i = 0; i < 5; i++) {
      const create = (key: number) =>
        insertAgentRun(db.runWriterPool, {
          id: randomUUID(), accountId: w.f.t.accountId, workItemId: w.f.kids.api!, specVersionId: w.f.specV1, role: "executor", runtime: "production",
          executionMode: "sandbox", dispatchRepoId: w.f.t.repoId, dispatchPrNumber: key,
        });
      const out = await Promise.allSettled([create(PARENT_NUMBER), create(3_000_000_000)]);
      expect(out.map((o) => o.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect((out.find((o) => o.status === "rejected") as PromiseRejectedResult).reason).toBeInstanceOf(DuplicateExecutorRunError);
      expect(await liveRuns(w.f.kids.api!)).toBe(1);
      await db.admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE work_item_id = $1 AND status = 'pending'", [w.f.kids.api]);
    }
  });

  it("a continuation refused for a shared sandbox parks saying so, not that no session was saved", async () => {
    const w = await world();
    await db.admin.query("UPDATE work_items SET stage = 'in_progress' WHERE id = $1", [w.f.kids.api]);
    const ended = await legacyRun(w, w.f.kids.api!, "cc-api");
    await writeRunStatus(db.runWriterPool, { accountId: w.f.t.accountId, runId: ended, from: "running", to: "timed_out" });
    await end(w, await legacyRun(w, w.f.kids.ui!, "cc-ui"));
    await db.admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 900, 'checkpoint', $3)",
      [w.f.t.accountId, ended, JSON.stringify({ kind: "run_time", ccSessionId: "cc-api", meteredUsd: 1, extensionsUsed: 0 })]);
    const { accountId: _a, workItemId: _w, role: _r, ...resumeInput } = input(w, w.f.kids.api!);
    const out = await continueAfterLimit(db.runWriterPool, w.registry, { accountId: w.f.t.accountId, runId: ended, resumeInput });
    expect(out).toMatchObject({ outcome: "parked", reason: "run_limit_reached", refusedBy: "session_overwritten" });
  });

  it("a second build trigger for a building piece is told it is already dispatched", async () => {
    const w = await world();
    const live = await start(w, w.f.kids.api!);
    const out = await dispatchSpecReadyExecutor(db.runWriterPool, w.registry, {
      accountId: w.f.t.accountId, workItemId: w.f.kids.api!,
      executorInput: input(w, w.f.kids.api!),
    });
    expect(out).toEqual({ status: "already_dispatched", id: live });
  });

  it("the reaper ends a merged piece's sandbox and leaves its sibling's", async () => {
    const w = await world();
    const api = await start(w, w.f.kids.api!);
    const ui = await start(w, w.f.kids.ui!);
    await end(w, api);
    await db.admin.query("UPDATE agent_runs SET compute_settle_due_at = NULL WHERE account_id = $1", [w.f.t.accountId]);
    await db.admin.query("UPDATE spend_reservations SET state = 'released' WHERE run_id = $1 AND state = 'open'", [api]);
    await db.admin.query("UPDATE work_items SET stage = 'merged' WHERE id = $1", [w.f.kids.api]);
    const names = (await db.admin.query<{ sandbox_name: string }>("SELECT sandbox_name FROM sandbox_reap_candidates_terminal(50, NULL) WHERE account_id = $1", [w.f.t.accountId])).rows.map((r) => r.sandbox_name);
    expect(names).toEqual([(await row(api)).sandbox_name]);
    expect(names).not.toContain((await row(ui)).sandbox_name);
  });
});
