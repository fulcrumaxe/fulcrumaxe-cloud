import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentRun, type StartAgentRunInput } from "../src/startAgentRun.js";
import { SandboxTarget } from "../src/targets/sandboxTarget.js";
import type { ExecutionRun } from "../src/executionTarget.js";
import type { SandboxPort } from "../src/sandboxPort.js";
import { sliceFactsOf } from "../src/sliceRun.js";
import { configureAgentRunWiring, followSliceBody, type FollowSliceArgs } from "../src/workflows/agentRun.js";
import { createVercelSandboxPort } from "../src/vercelSandboxPort.js";
import { writeRunStatus } from "../src/runStatusWriter.js";
import { describeRunEnd } from "../src/runEndReason.js";
import { seedAccount, seedRepo } from "./helpers/seed.js";
import { createSandboxTargetHarness } from "./helpers/sandboxTargetFakes.js";
import { pgHarness } from "./helpers/pgHarness.js";
import { createRecordingVm, recordFile, recordingSdk, type RecordingVmOptions } from "./helpers/recorderSdk.js";
import { assistantLine, envelopeBlock, resultLine, scriptedAgent, type SliceScript } from "./helpers/sliceRig.js";
import { getRunInsight } from "../../core/src/runs/insight.js";

const SPEND = { plan: "starter" as const, estimateComputeUsd: 1, trigger: "foreground" as const, estimateModelUsd: 0.001, monthlyModelBudgetUsd: 1000, perSpawnCapUsd: 5 };
const init = JSON.stringify({ type: "system", subtype: "init", session_id: "s1" }) + "\n";
const SECRET = "ghp_PRINTEDBYTHEAGENT0000000000000000";

/** A sandbox reviewer run that ends `failed` must say why: a closed code, safe detail and a sentence, never anything the agent printed. [pg] */
describe("why a sandbox run failed is stored and shown [pg]", () => {
  const db = pgHarness();
  afterEach(() => {
    configureAgentRunWiring(undefined);
    vi.restoreAllMocks();
  });

  async function dispatched(script: SliceScript, vmOpts: RecordingVmOptions = {}) {
    const accountId = randomUUID();
    const repoId = randomUUID();
    await seedAccount(db.admin, accountId);
    await seedRepo(db.admin, accountId, repoId);
    const harness = createSandboxTargetHarness(db.runWriterPool);
    const vm = createRecordingVm(vmOpts);
    const sdk = recordingSdk({ create: async (p) => scriptedAgent(script, p.name), get: async (p) => scriptedAgent(script, p.name) }, vm);
    const port = createVercelSandboxPort({ teamId: "t", projectId: "p", getToken: async () => "tok", sdk, reader: { probeMs: 20, trailerWaitMs: 60, exitWaitMs: 40 } });
    const target = (over: (real: SandboxPort) => SandboxPort = (p) => p) => new SandboxTarget({ ...harness.deps, sandboxPort: over(port), reader: { sliceMs: 60_000, faults: {} }, lostConfirmDelayMs: 0 });
    const input: StartAgentRunInput = { accountId, repoId, role: "code-reviewer", product: "team", roleCard: "card", prompt: "prompt", model: "haiku-4.5", capUsd: 5, spend: SPEND, slice: true };
    const started = await startAgentRun(db.runWriterPool, { sandbox: target() }, input);
    if (started.status !== "running") throw new Error(`setup: ${started.status}`);
    const run: ExecutionRun = { id: started.id, accountId, repoId, role: "code-reviewer", product: "team", roleCard: "card", prompt: "prompt", model: "haiku-4.5", capUsd: 5, spend: SPEND };
    const slice: FollowSliceArgs = { startedMs: started.startedMs ?? Date.now(), run: sliceFactsOf(run) };
    const step = async (o: { over?: (real: SandboxPort) => SandboxPort } = {}) => {
      configureAgentRunWiring({ pool: db.runWriterPool, registry: { sandbox: target(o.over) } });
      return followSliceBody(accountId, run.id, slice);
    };
    const finish = async () => {
      for (let i = 0; i < 20 && !(await step()).done; i++);
    };
    return { accountId, run, vm, step, finish };
  }

  const payloads = async (runId: string, kind: string) =>
    (await db.admin.query(`SELECT payload FROM run_events WHERE run_id = $1 AND kind = $2 ORDER BY seq`, [runId, kind])).rows.map((r: { payload: Record<string, unknown> }) => r.payload);
  const ended = async (runId: string) => (await payloads(runId, "run.status_changed")).find((p) => p.to === "failed")!;
  const stages = async (runId: string) => (await payloads(runId, "run.stage")).map((p) => p.stage);

  async function shown(accountId: string, runId: string) {
    const userId = randomUUID();
    await db.admin.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [userId, `${userId}@example.test`]);
    await db.admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'owner')`, [accountId, userId]);
    return getRunInsight({ pool: db.pureAppUserPool, principal: { accountId, userId } as never }, runId);
  }

  it("an agent that exits with an error mid-checks: agent_exited, its exit code, and the time of its last output", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const d = await dispatched({ lines: [init, assistantLine("m1", 10, SECRET)], exit: 1 });
    await d.finish();
    const e = await ended(d.run.id);
    expect(e.failureReason).toBe("agent_exited");
    expect(e.endDetail).toMatchObject({ exit_code: 1, result: "none" });
    expect(typeof (e.endDetail as { last_output_at: string }).last_output_at).toBe("string");
    expect(await stages(d.run.id)).toContain("ended_agent_exited");
    expect(JSON.stringify([e, await payloads(d.run.id, "run.stage")])).not.toContain(SECRET);
    const logged = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("run.failed_why"));
    expect(logged).toHaveLength(1);
    expect(JSON.parse(logged[0]!)).toMatchObject({ run_id: d.run.id, code: "agent_exited", exit_code: 1 });
    expect(logged[0]).not.toContain(SECRET);
    const view = await shown(d.accountId, d.run.id);
    expect(view.failure_reason).toBe("agent_exited");
    expect(view.lines.map((l) => l.text)).toContain("The agent stopped with an error before it finished.");
  }, 60_000);

  it("exit code 137 is a killed process", async () => {
    const d = await dispatched({ lines: [init, assistantLine("m1")], exit: 137 });
    await d.finish();
    expect(await ended(d.run.id)).toMatchObject({ failureReason: "agent_killed", endDetail: { exit_code: 137 } });
  }, 60_000);

  it("a process killed by a signal stores the signal", async () => {
    const d = await dispatched({ lines: [init, assistantLine("m1")], endless: true });
    d.vm.agents[0]!.kill("SIGKILL");
    await d.finish();
    expect(await ended(d.run.id)).toMatchObject({ failureReason: "agent_killed", endDetail: { signal: "SIGKILL" } });
  }, 60_000);

  it("a forged clean trailer on a killed agent: run_log_damaged, and nothing the file claims about the exit is stored", async () => {
    let forged = false;
    const lines = [init, assistantLine("m1")];
    const d = await dispatched(
      { lines, endless: true },
      {
        onRead: (path, vm) => {
          if (forged || !vm.file(path)) return;
          forged = true;
          vm.setFile(path, recordFile(d.run.id, lines.map((l) => l.trimEnd())));
          vm.agents[0]!.kill("SIGKILL");
        },
      },
    );
    await d.finish();
    expect(forged).toBe(true);
    const e = await ended(d.run.id);
    expect(e.failureReason).toBe("run_log_damaged");
    expect((e.endDetail as { reader_flags: string[] }).reader_flags).toContain("record_mismatch");
    // The cause travels beside the flags into the stored facts and the log line.
    expect(["echo_differs", "echo_hidden", "trailer_exit"]).toContain((e.endDetail as { reader_cause?: string }).reader_cause);
    expect(e.endDetail).not.toHaveProperty("exit_code");
    expect(e.endDetail).not.toHaveProperty("signal");
  }, 60_000);

  it("a detail read that fails leaves the status write's transaction usable and stores run_ended_unexplained", async () => {
    const d = await dispatched({ lines: [init], endless: true });
    const client = await db.runWriterPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.account_id', $1, true)", [d.accountId]);
      const broken = new Proxy(client, {
        get: (c, k) => (k === "query" ? (text: string, values?: unknown[]) => c.query(text.includes("FROM run_log_readers") ? "SELECT 1 FROM no_such_table" : text, text.includes("FROM run_log_readers") ? [] : values) : Reflect.get(c, k)),
      });
      const end = await describeRunEnd(broken, { accountId: d.accountId, runId: d.run.id });
      expect(end).toMatchObject({ failureReason: "run_ended_unexplained", detail: {} });
      expect((await client.query("SELECT 1 AS ok")).rows[0]).toEqual({ ok: 1 });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }, 60_000);

  it("a run on a person's machine gets no code, detail or line from here: its runner names the reason", async () => {
    const d = await dispatched({ lines: [init], endless: true });
    const runId = randomUUID(); // a run's runtime cannot be changed, so this one is written as a runner run
    await db.admin.query(`INSERT INTO agent_runs (id, account_id, role, runtime, status) VALUES ($1, $2, 'build', 'runner', 'running')`, [runId, d.accountId]);
    await writeRunStatus(db.runWriterPool, { accountId: d.accountId, runId, from: "running", to: "failed" });
    const e = await ended(runId);
    expect(e.failureReason).toBeUndefined();
    expect(e.endDetail).toBeUndefined();
    expect((await stages(runId)).filter((s) => String(s).startsWith("ended_"))).toEqual([]);
  }, 60_000);

  it("a recorder that is killed leaves no last record: run_log_lost", async () => {
    const d = await dispatched({ lines: [init, assistantLine("m1")], endless: true });
    d.vm.killRecorder(0);
    await d.finish();
    expect(await ended(d.run.id)).toMatchObject({ failureReason: "run_log_lost" });
  }, 60_000);

  it("a result that reports an error with a clean exit: agent_error", async () => {
    const d = await dispatched({ lines: [init, assistantLine("m1"), resultLine(SECRET, { is_error: true, subtype: "error_during_execution" })] });
    await d.finish();
    const e = await ended(d.run.id);
    expect(e).toMatchObject({ failureReason: "agent_error", endDetail: { exit_code: 0, result: "error", result_subtype: "error_during_execution" } });
    expect(JSON.stringify(e)).not.toContain(SECRET);
  }, 60_000);

  it("a clean exit with no result at all: agent_no_result", async () => {
    const d = await dispatched({ lines: [init, assistantLine("m1")] });
    await d.finish();
    expect(await ended(d.run.id)).toMatchObject({ failureReason: "agent_no_result", endDetail: { exit_code: 0, result: "none" } });
  }, 60_000);

  it("a reader that cannot read three times in a row: run_log_unreadable", async () => {
    const d = await dispatched({ lines: [init, assistantLine("m1")], endless: true });
    const dead = (real: SandboxPort): SandboxPort => ({
      ...real,
      readSlice: async (_h, o) => {
        o.onReaderFlag?.("reader_unavailable");
        throw new Error(SECRET);
      },
    });
    expect((await d.step({ over: dead })).done).toBe(true);
    const e = await ended(d.run.id);
    expect(e.failureReason).toBe("run_log_unreadable");
    expect(JSON.stringify(e)).not.toContain(SECRET);
  }, 60_000);

  it("an error nothing classifies still stores a code", async () => {
    const d = await dispatched({ lines: [init], endless: true });
    await d.step({ over: (real) => ({ ...real, readSlice: async () => { throw new Error(SECRET); } }) });
    const e = await ended(d.run.id);
    expect(e.failureReason).toBe("run_ended_unexplained");
    expect(JSON.stringify(e)).not.toContain(SECRET);
    expect(await stages(d.run.id)).toContain("ended_run_ended_unexplained");
  }, 60_000);

  it("a code the writer was given is kept, and gets its own detail and card line", async () => {
    const d = await dispatched({ lines: [init], endless: true });
    await writeRunStatus(db.runWriterPool, { accountId: d.accountId, runId: d.run.id, from: "running", to: "failed", failureReason: "sandbox_error" });
    expect((await ended(d.run.id)).failureReason).toBe("sandbox_error");
    expect(await stages(d.run.id)).toContain("ended_sandbox_error");
  }, 60_000);

  it("a run that succeeds gets none of it", async () => {
    const d = await dispatched({ lines: [init, assistantLine("m1"), resultLine(envelopeBlock("pass"))] });
    await d.finish();
    expect((await stages(d.run.id)).filter((s) => String(s).startsWith("ended_"))).toEqual([]);
  }, 60_000);
});
