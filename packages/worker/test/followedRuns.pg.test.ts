import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { continueAfterLimit } from "@fx/pipeline";
import { DEFAULT_BACKEND, SandboxTarget, configureAgentRunWiring, readerConfigFromEnv, type ExecutionTargetRegistry, type StartAgentRunInput } from "@fx/runner";
import { createVercelSandboxPort } from "../../runner/src/vercelSandboxPort.js";
import type { SandboxPort } from "../../runner/src/sandboxPort.js";
import { createRecordingVm, recordingSdk } from "../../runner/test/helpers/recorderSdk.js";
import { createSandboxTargetHarness } from "../../runner/test/helpers/sandboxTargetFakes.js";
import { assistantLine, envelopeBlock, resultLine, scriptedAgent, type SliceScript } from "../../runner/test/helpers/sliceRig.js";
import { followSliceBody, followStatusBody, followTimeoutBody } from "../src/index.js";
import { createRunLaunch, createRunStarter, type FollowArgs } from "../src/starter.js";

/**
 * [pg] A run outlasts the invocation that started or continued it. With a deployment's settings and nothing else set, that invocation is dropped while the agent is
 * still talking: the follower reads the run to its end, it is never ended as silent, and its session is on record so it can be continued. The real sandbox target
 * over the real port and a recording VM; only the agent is scripted.
 */
const DEPLOYED = { VERCEL: "1", VERCEL_ENV: "production" };
const SPEND = { plan: "starter" as const, estimateComputeUsd: 1, trigger: "foreground" as const, estimateModelUsd: 0.001, monthlyModelBudgetUsd: 1000, perSpawnCapUsd: 5 };
const init = (): string => JSON.stringify({ type: "system", subtype: "init", session_id: "s1" }) + "\n";
const SCRIPT: SliceScript = { lines: [init(), assistantLine("m1", 10), assistantLine("m2", 1000), assistantLine("m3", 2000), assistantLine("m4", 50), resultLine(envelopeBlock("pass"))] };

describe("a run whose starting process dies is still read [pg]", () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let pool: Pool;
  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    pool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, pool]) await p.end();
  });
  afterEach(() => {
    configureAgentRunWiring(undefined);
    vi.restoreAllMocks();
  });

  async function world() {
    const refs: SeedRefs = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE accounts SET model_budget_usd_month = 500 WHERE id = $1", [refs.accountId]);
    await admin.query("UPDATE work_items SET gh_number = 7 WHERE id = $1", [refs.workItemId]);
    const harness = createSandboxTargetHarness(pool);
    const vm = createRecordingVm();
    const sdk = recordingSdk({ create: async (p) => scriptedAgent(SCRIPT, p.name), get: async (p) => scriptedAgent(SCRIPT, p.name) }, vm);
    const port = createVercelSandboxPort({ teamId: "t", projectId: "p", getToken: async () => "tok", sdk, reader: { probeMs: 20, trailerWaitMs: 60, exitWaitMs: 40 } });
    const reader = readerConfigFromEnv(DEPLOYED);
    // The starting process: whatever it would read in-process is never delivered, as for an invocation killed at its limit while the agent goes on.
    const dead = <O extends { onEvent: unknown }>(o: O): O => ({ ...o, onEvent: () => new Promise<never>(() => undefined) });
    const dying: SandboxPort = { ...port, startDetached: (h, o) => port.startDetached(h, dead(o)), resume: (h, s, p, o) => port.resume!(h, s, p, dead(o!)) };
    const target = (sandboxPort: SandboxPort) => new SandboxTarget({ ...harness.deps, sandboxPort, ...(reader && { reader }), lostConfirmDelayMs: 0 });
    const startRegistry: ExecutionTargetRegistry = { sandbox: target(dying) };
    const follows: FollowArgs[] = [];
    const follow = async (a: FollowArgs): Promise<void> => void follows.push(a);
    /** Each follower step is a new invocation: a new target with its own memory, over a port that may be cut to a few records. */
    const fresh = (maxRecords?: number): void => {
      const p: SandboxPort = { ...port, sandboxState: async () => "running", readSlice: (h, o) => port.readSlice!(h, { ...o, checkpointEveryMs: 0, ...(maxRecords !== undefined && { maxRecords }) }) };
      configureAgentRunWiring({ pool, registry: { sandbox: target(p) } });
    };
    const input: StartAgentRunInput = { accountId: refs.accountId, repoId: refs.repoId, workItemId: refs.workItemId, role: "executor", product: "team", pr: 7, roleCard: "card", prompt: "build", model: "haiku-4.5", capUsd: 5, timeoutMs: 14_400_000, spend: SPEND };
    return { refs, input, startRegistry, follows, follow, fresh };
  }
  type World = Awaited<ReturnType<typeof world>>;

  async function start(w: World): Promise<FollowArgs> {
    await createRunStarter({ pool, registry: w.startRegistry, follow: w.follow, queued: "accept" }).start(w.input);
    return w.follows.at(-1)!;
  }

  /** A first build that ended at a limit, then continued the way a deployment continues it. */
  async function continued(w: World): Promise<FollowArgs> {
    const ended = randomUUID();
    await admin.query(
      "INSERT INTO agent_runs (id, account_id, work_item_id, role, runtime, status, execution_mode, dispatch_repo_id, dispatch_pr_number, cc_session_id, backend) VALUES ($1, $2, $3, 'executor', 'production', 'timed_out', 'sandbox', $4, 7, 'cc-owned', $5)",
      [ended, w.refs.accountId, w.refs.workItemId, w.refs.repoId, DEFAULT_BACKEND],
    );
    await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 0, 'run.input', $3)", [w.refs.accountId, ended, JSON.stringify({ prompt: "build", prompt_sha256: createHash("sha256").update("build").digest("hex") })]);
    await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'checkpoint', $3)", [w.refs.accountId, ended, JSON.stringify({ kind: "run_time", ccSessionId: "cc-owned", meteredUsd: 1, extensionsUsed: 0 })]);
    const resumeInput: Partial<StartAgentRunInput> = { ...w.input };
    for (const k of ["accountId", "workItemId", "role"] as const) delete resumeInput[k];
    const { accountId } = w.input;
    const out = await continueAfterLimit(pool, w.startRegistry, { accountId, runId: ended, resumeInput: resumeInput as Parameters<typeof continueAfterLimit>[2]["resumeInput"], launch: createRunLaunch(w.follow) });
    expect(out).toMatchObject({ outcome: "continued" });
    return w.follows.at(-1)!;
  }

  const row = async (runId: string) => (await admin.query("SELECT status, cc_session_id, last_alive_at FROM agent_runs WHERE id = $1", [runId])).rows[0] as { status: string; cc_session_id: string | null; last_alive_at: Date | null };
  const durable = async (runId: string) => (await admin.query("SELECT payload FROM run_events WHERE run_id = $1 AND kind = 'checkpoint'", [runId])).rows.map((r) => r.payload as Record<string, unknown>);
  /** Everything the durable silence limit looks at, half an hour old. */
  async function goQuiet(runId: string): Promise<void> {
    // The request time is set once; only a replica session may move it, to age the run.
    await admin.query("SET session_replication_role = replica");
    await admin.query("UPDATE agent_runs SET sandbox_requested_at = now() - interval '30 minutes', last_alive_at = now() - interval '30 minutes' WHERE id = $1", [runId]);
    await admin.query("UPDATE run_events SET created_at = now() - interval '30 minutes' WHERE run_id = $1", [runId]);
    await admin.query("SET session_replication_role = DEFAULT");
  }
  const slice = (a: FollowArgs) => followSliceBody(a.accountId, a.runId, a.slice);

  it("a piece of a split item: the follower of its start and of its resume is told the key the run is on", async () => {
    const w = await world();
    // A planned piece has no issue number of its own: the caller passes its parent's (7).
    // Only a person's approval may create one; a replica session stands in for that here.
    await admin.query("SET session_replication_role = replica");
    const piece = (await admin.query("INSERT INTO work_items (account_id, repo_id, kind, provenance, planned_pr_key) VALUES ($1, $2, 'feature', 'internal', 'api') RETURNING id", [w.refs.accountId, w.refs.repoId])).rows[0].id as string;
    await admin.query("SET session_replication_role = DEFAULT");
    w.input.workItemId = piece;
    const storedKey = async (runId: string) => Number((await admin.query("SELECT dispatch_pr_number::text AS k FROM agent_runs WHERE id = $1", [runId])).rows[0].k);
    const first = await start(w);
    const key = await storedKey(first.runId);
    expect(key).toBeGreaterThan(2 ** 31);
    expect(first.slice!.run.pr).toBe(key);
    await admin.query("UPDATE agent_runs SET status = 'succeeded', cc_session_id = 's1' WHERE id = $1", [first.runId]);
    const out = await createRunLaunch(w.follow).resume(pool, w.startRegistry, w.input);
    expect(out.status).toBe("running");
    const resumed = w.follows.at(-1)!;
    expect(await storedKey(resumed.runId)).toBe(key);
    expect(resumed.slice!.run.pr).toBe(key);
  });

  for (const [name, begin] of [["a first build", start], ["a continuation", continued]] as const) {
    it(`${name}: read to its end after the starting process died, never ended as silent, its session on record`, async () => {
      const w = await world();
      const a = await begin(w);
      expect(a.slice, "the follower was told to read").toBeDefined();
      // The starting process is gone and the run has been quiet for everything before the follower's first slice.
      await goQuiet(a.runId);
      w.fresh(3);
      expect(await slice(a)).toMatchObject({ sliced: true, held: true, done: false });
      expect((await row(a.runId)).last_alive_at!.getTime()).toBeGreaterThan(Date.now() - 60_000);
      expect(await followStatusBody(a.accountId, a.runId)).toEqual({ status: "running", done: false });
      w.fresh();
      expect(await slice(a)).toMatchObject({ done: true });
      expect(await row(a.runId)).toMatchObject({ status: "succeeded", cc_session_id: "s1" });
    });
  }

  it("a run that does end as silent after its reader was lost keeps its session, so it can be continued", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const w = await world();
    const a = await start(w);
    w.fresh(3);
    await slice(a);
    expect((await row(a.runId)).cc_session_id).toBeNull();
    await goQuiet(a.runId);
    w.fresh();
    expect(await followStatusBody(a.accountId, a.runId)).toEqual({ status: "timed_out", done: true });
    expect((await row(a.runId)).cc_session_id).toBe("s1");
    expect(await durable(a.runId)).toEqual([expect.objectContaining({ kind: "silence", cc_session_id: "s1" })]);
  });

  it("the follower's watchdog ending the run keeps its session and leaves the checkpoint it is continued from", async () => {
    const w = await world();
    const a = await start(w);
    w.fresh(3);
    await slice(a);
    expect(await followTimeoutBody(a.accountId, a.runId)).toEqual({ status: "timed_out", done: true });
    expect((await row(a.runId)).cc_session_id).toBe("s1");
    expect(await durable(a.runId)).toEqual([expect.objectContaining({ kind: "run_time", cc_session_id: "s1", metered_usd: expect.any(Number) })]);
    const rest = { ...w.input, accountId: undefined, workItemId: undefined, role: undefined };
    expect(await continueAfterLimit(pool, w.startRegistry, { accountId: a.accountId, runId: a.runId, resumeInput: rest as never, launch: createRunLaunch(w.follow) })).toMatchObject({ outcome: "continued" });
  });
});
