import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { DEPLOY_VERIFIER_ROLE } from "@fulcrumaxe/runner-protocol";
import { createTestConnectionStatusPort, endUnstartedRun, type SdkCommand, type SdkSandbox, type VercelSandboxSdk } from "@fx/runner";
import { createPool } from "@fx/db/src/pool.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { saveVerifySettings } from "@fx/core/src/verify/rows.js";
import { getSessionEpochAndRevocation } from "@fx/core/src/auth/identity.js";
import { verifyFirewallRoutes } from "../../api/src/verifyFirewallRoutes.js";
import { buildVerifyPrompt } from "../../pipeline/src/verify/prompt.js";
import { outcomeFromAnswer } from "../../pipeline/src/verify/rules.js";
import { sandboxVerdict } from "../../pipeline/src/verify/sandboxVerdict.js";
import { recordingSdk } from "../../runner/test/helpers/recorderSdk.js";
import { providerRefusal } from "../../runner/test/helpers/sdkError.js";
import { createFakeModelConnectionPort } from "../../runner/test/helpers/sandboxTargetFakes.js";
import { CLAUDE_CLI_VERSION } from "@fx/runner";
import { buildWorker, type BuiltWorker } from "../src/compositionRoot.js";

/**
 * [pg] D#6 P5: the sandbox check as production wires it (`buildWorker`, the real seat, starter, admission, sandbox target, session and verdict), over a fake of the
 * Vercel SDK. It reaches a started sandbox run, and ends a run whose start died: before the create, during it, and after the sandbox was made but before it was
 * recorded. A death is a pass whose database connection is cut while it is held at that point. What it cannot fake: the sandbox, the browser and the app.
 */
const BASE_URL = "https://app.example";
const MERGE = "c".repeat(40);
const SWEEP_LOCK = "fx:verify_stage_sweep";
const AGE_LIMIT_SECONDS = 20 * 60;

type Hang = "none" | "before_create" | "during_create" | "after_create" | "at_command";

/** A provider that keeps what it was asked to make; its agent command never ends, so a started run stays running. */
function provider() {
  const made = new Set<string>();
  const stopped: string[] = [];
  const agents: string[] = [];
  const state = { hang: "none" as Hang, release: () => undefined as void, held: 0, refuse: undefined as number | undefined, rateLimited: undefined as "pin" | "agent" | undefined };
  const gate = () =>
    new Promise<void>((resolve) => {
      state.held++;
      state.release = () => resolve();
    });
  const sandbox = (name: string): SdkSandbox => ({
    name,
    status: "running",
    currentSession: () => ({ sessionId: `sess-${name}` }),
    async runCommand(params): Promise<SdkCommand> {
      const isAgent = params.args?.includes("fx-agent") === true;
      if (isAgent) agents.push(name);
      if (isAgent && state.hang === "at_command") await gate();
      if (state.rateLimited === (isAgent ? "agent" : "pin") && (isAgent || params.args?.[2] === "fx-pin")) throw providerRefusal(429);
      const out = params.args?.[2] === "fx-pin" ? `${CLAUDE_CLI_VERSION}\n` : params.cmd === "sh" && String(params.args?.[1]).includes("proc") ? "12.5 3000 4096\n" : "";
      return {
        cmdId: `cmd-${agents.length}`,
        async *logs() {
          if (out) yield { stream: "stdout", data: out };
          if (isAgent) await new Promise<never>(() => undefined);
        },
        wait: async () => (isAgent ? new Promise<never>(() => undefined) : { exitCode: 0 }),
        kill: async () => undefined,
      } as SdkCommand;
    },
    writeFiles: async () => undefined,
    updateNetworkPolicy: async () => undefined,
    extendTimeout: async () => undefined,
    stop: async () => void stopped.push(name),
    delete: async () => void made.delete(name),
    listSessions: async () => ({ sessions: [{ id: `sess-${name}`, memory: 4096, region: "iad1", duration: 1000, activeCpuDurationMs: 100, networkTransfer: { ingress: 1, egress: 1 } }], pagination: { next: null } }),
  });
  const sdk: VercelSandboxSdk = recordingSdk({
    create: async (p) => {
      if (state.refuse !== undefined) throw providerRefusal(state.refuse);
      if (state.hang === "during_create") await gate();
      made.add(p.name);
      if (state.hang === "after_create") await gate();
      return sandbox(p.name);
    },
    get: async (p) => sandbox(p.name),
  });
  return { sdk, made, stopped, agents, state };
}

describe("the sandbox check whose start died [pg]", { timeout: 120_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let platformOpsPool: Pool;
  let a: SeedRefs;
  const workers: BuiltWorker[] = [];
  const pools: Pool[] = [];

  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    platformOpsPool = createPool(process.env.WORKER_DATABASE_URL_PLATFORM_OPS!);
  });
  afterEach(async () => {
    await admin.query("UPDATE verify_settings SET enabled = false, enabled_since = NULL WHERE account_id = $1", [a.accountId]);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), writerPool.end(), platformOpsPool.end()]);
  });

  async function world(items = 1): Promise<{ repo: string; items: string[] }> {
    a = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE accounts SET model_budget_usd_month = 777 WHERE id = $1", [a.accountId]);
    await admin.query("UPDATE users SET github_login = $2 WHERE id = $1", [a.userId, `octo-${a.userId.slice(0, 8)}`]);
    await admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets', execution_mode = 'sandbox' WHERE id = $1", [a.repoId]);
    await admin.query(`INSERT INTO verify_settings (repo_id, account_id, enabled, base_url, eligibility, test_account_label) VALUES ($1, $2, true, $3, 'all', 'octo')`, [a.repoId, a.accountId, BASE_URL]);
    await admin.query("ALTER TABLE verify_settings DISABLE TRIGGER verify_settings_stamp_enabled_since");
    try {
      await admin.query("UPDATE verify_settings SET enabled_since = now() - interval '1 hour' WHERE repo_id = $1", [a.repoId]);
    } finally {
      await admin.query("ALTER TABLE verify_settings ENABLE TRIGGER verify_settings_stamp_enabled_since");
    }
    const made: string[] = [];
    for (let i = 0; i < items; i++) {
      const item = randomUUID();
      made.push(item);
      await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage) VALUES ($1, $2, $3, 'feature', 'internal', 'merged')`, [item, a.accountId, a.repoId]);
      await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, at, source, source_ref) VALUES ($1, $2, 'review_passed', 'merged', now(), 'webhook', $3)`, [a.accountId, item, `d-${item}`]);
      await admin.query(`INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, head_sha, pr_number, dedupe_key) VALUES ($1, $2, 'merged_by_gate', 'merged', $3, $4, 'k')`, [a.accountId, item, "1".repeat(40), 7 + i]);
      await admin.query(`INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, '1. [ui] Open the page', encode(sha256(convert_to('1. [ui] Open the page', 'UTF8')), 'hex'), 'agent')`, [a.accountId, item]);
    }
    return { repo: a.repoId, items: made };
  }

  /** A worker process: its own pool, so that a pass of it can be cut off. */
  async function worker(p: ReturnType<typeof provider>, opts: { env?: Record<string, string | undefined>; hangToken?: () => boolean; tokenGate?: (release: () => void) => void; commit?: () => string } = {}): Promise<BuiltWorker> {
    const runnerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    runnerPool.on("error", () => undefined);
    runnerPool.on("connect", (c) => c.on("error", () => undefined));
    pools.push(runnerPool);
    const env: Record<string, string | undefined> = {
      FX_GH_FORWARD_SUFFIX: "fixture.test",
      FX_GH_FORWARD_HOST: "gh-proxy.fixture.test",
      FX_DEPLOY_KIND: "staging",
      FX_DEPLOY_ENV: "staging",
      FX_VERIFY_SESSION_REPO_IDS: a.repoId,
      FX_VERIFY_SESSION_USER_ID: a.userId,
      FX_SESSION_SECRET: "s".repeat(40),
      FX_OPERATOR_ACCOUNT_IDS: a.accountId,
      FX_OPERATOR_SUBSCRIPTION: "on",
      FX_OPERATOR_CLAUDE_OAUTH_TOKEN: "sk-ant-oat01-FAKE-OPERATOR-TOKEN-FOR-TEST-ONLY",
      FX_SIGNIN_ALLOWLIST: `octo-${a.userId.slice(0, 8)}`,
      ...opts.env,
    };
    const built = await buildWorker({
      env,
      vercel: { teamId: "team_1", projectId: "prj_1", getToken: async () => (opts.hangToken?.() ? new Promise<string>((resolve) => opts.tokenGate?.(() => resolve("tok"))) : "tok") },
      ports: { decryptTenantKey: async () => "fake-key", modelConnection: createFakeModelConnectionPort(), connectionStatus: createTestConnectionStatusPort(), hooks: { resume: async () => undefined }, follow: async () => undefined, repoVisibility: { visibility: async () => "private" }, runnerLimits: { runsPerDay: () => null } },
      sdk: p.sdk,
      lookup: async () => [{ address: "140.82.112.3", family: 4 }],
      verifyStage: {
        host: { mergeCommit: async () => MERGE, commit: async () => null, relation: async () => "unknown" },
        health: async () => ({ kind: "ok", commit: opts.commit?.() ?? MERGE }),
        sandbox: { ownHosts: () => new Set(["app.example"]), bypassSecretFor: () => undefined, routes: verifyFirewallRoutes, excused: () => new Set<string>(), saves: () => false },
        run: { prompt: buildVerifyPrompt, outcome: outcomeFromAnswer, limits: () => ({ runUsd: 1.25, perRepoDailyUsd: 10, perRepoDailyRuns: 30 }), sandboxOutcome: sandboxVerdict },
      },
      createPools: async () => ({ runnerPool, platformOpsPool, receiptPool: adminPool, close: async () => void (await runnerPool.end()) }),
    });
    workers.push(built);
    return built;
  }

  const rows = async (repo: string) => (await admin.query(`SELECT id, status, method, run_id, reason_code, pr_number FROM verify_rows WHERE repo_id = $1 ORDER BY pr_number`, [repo])).rows;
  const runs = async () => (await admin.query(`SELECT id, status, sandbox_session_ids FROM agent_runs WHERE account_id = $1 AND role = $2 ORDER BY created_at`, [a.accountId, DEPLOY_VERIFIER_ROLE])).rows;
  const revoked = async (runId: string) => (await getSessionEpochAndRevocation(platformOpsPool, a.userId, runId))!.revoked;
  const detail = async (rowId: string) => (await admin.query(`SELECT unnest(reasons) AS code FROM work_item_driver_events WHERE account_id = $1 AND kind = 'verify_unverified' AND dedupe_key LIKE '%' || $2 || '%'`, [a.accountId, rowId])).rows;

  async function orderSucceeds(repo: string): Promise<void> {
    await admin.query("ALTER TABLE verify_deploy_orders DISABLE TRIGGER verify_deploy_orders_guard");
    try {
      await admin.query(`UPDATE verify_deploy_orders SET state = 'succeeded', exit_code = 0, finished_at = now() WHERE repo_id = $1`, [repo]);
    } finally {
      await admin.query("ALTER TABLE verify_deploy_orders ENABLE TRIGGER verify_deploy_orders_guard");
    }
  }
  /** `created_at` cannot be updated, so the guard is off for this one write. */
  async function age(runId: string, seconds: number): Promise<void> {
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query("UPDATE agent_runs SET created_at = now() - make_interval(secs => $2) WHERE id = $1", [runId, seconds]);
    await admin.query("COMMIT");
  }
  /**
   * Cuts the connection that holds the stage's pass lock: what a killed function leaves behind. It returns only once that backend has exited: the signal alone is answered
   * before the lock is free, and a pass started in between finds the stage busy and does nothing.
   */
  async function cutPass(): Promise<void> {
    const cut = await admin.query(`SELECT pg_terminate_backend(pid, 10000) AS gone FROM pg_locks WHERE locktype = 'advisory' AND objsubid = 1 AND ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)`, [SWEEP_LOCK]);
    expect(cut.rows).toEqual([{ gone: true }]);
  }
  const until = async (what: () => boolean | Promise<boolean>): Promise<void> => {
    for (let i = 0; i < 400; i++) {
      if (await what()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("waited too long");
  };

  it("production wiring takes a merged change to a started sandbox run, and a later pass reads that run", async () => {
    const { repo } = await world();
    const p = provider();
    const w = await worker(p);
    await w.sweepVerifyStage();
    await orderSucceeds(repo);
    await w.sweepVerifyStage();
    const [row] = await rows(repo);
    expect(row).toMatchObject({ status: "running", method: "playwright_sandbox" });
    expect(await runs()).toMatchObject([{ id: row.run_id, status: "running" }]);
    expect(p.made.size).toBe(1);
    expect(p.agents).toHaveLength(1);
    expect(await revoked(row.run_id)).toBe(false);
    await w.sweepVerifyStage();
    expect((await rows(repo))[0]).toMatchObject({ status: "running" });
  });

  /** A failed start waits before the next one; this stands in for the wait having passed. */
  async function waited(runId: string): Promise<void> {
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query("UPDATE agent_runs SET created_at = created_at - interval '1 hour', ended_at = ended_at - interval '1 hour' WHERE id = $1", [runId]);
    await admin.query("COMMIT");
  }

  it.each(["before_create", "during_create", "after_create"] as const)("a start that died %s: held for the bound, then ended for good and started again, and the old one comes up to nothing", async (where) => {
    const { repo } = await world();
    const p = provider();
    let hang = false;
    let tokenHung = false;
    let releaseToken = (): void => undefined;
    const dead = await worker(p, { hangToken: () => (tokenHung ||= hang), tokenGate: (resolve) => (releaseToken = resolve) });
    await dead.sweepVerifyStage();
    await orderSucceeds(repo);
    if (where === "before_create") hang = true;
    else p.state.hang = where;
    void dead.sweepVerifyStage().catch(() => undefined);
    // At the point named, which lies past the run's insert and its holds. Waited for, never slept for.
    await until(async () => (await runs()).length === 1 && (where === "before_create" ? tokenHung : p.state.held === 1));
    await cutPass();
    p.state.hang = "none";
    const [stuck] = await runs();
    expect(stuck).toMatchObject({ status: "pending", sandbox_session_ids: [] });
    expect(p.made.size).toBe(where === "after_create" ? 1 : 0);
    const name = [...p.made][0];

    const next = await worker(p);
    await next.sweepVerifyStage();
    expect((await rows(repo))[0]).toMatchObject({ status: "deploying", run_id: null });
    await age(stuck.id, AGE_LIMIT_SECONDS - 60);
    await next.sweepVerifyStage();
    expect((await runs())).toMatchObject([{ id: stuck.id, status: "pending" }]);

    await age(stuck.id, AGE_LIMIT_SECONDS + 1);
    // Two passes at once: one holds the stage's lock, and the run is ended once.
    const other = await worker(p);
    await Promise.all([next.sweepVerifyStage(), other.sweepVerifyStage()]);
    expect((await rows(repo))[0]).toMatchObject({ status: "deploying", run_id: null });
    expect(await runs()).toMatchObject([{ id: stuck.id, status: "timed_out" }]);
    expect(await revoked(stuck.id)).toBe(true);
    // The model hold is closed. The compute hold has no figures yet, and is the compute sweep's to close.
    expect(await openHolds(stuck.id)).toEqual(["foreground_compute"]);
    // A sandbox that was made and never recorded is stopped by its own name.
    if (where === "after_create") expect(p.stopped).toContain(name);

    // The second start waits, then is made as a run of its own.
    await next.sweepVerifyStage();
    expect(await runs()).toHaveLength(1);
    await waited(stuck.id);
    await next.sweepVerifyStage();
    const [, second] = await runs();
    expect(second).toMatchObject({ status: "running" });
    expect((await rows(repo))[0]).toMatchObject({ status: "running", run_id: second.id });
    const agents = [...p.agents];
    expect(agents).toHaveLength(1);

    // The first start comes up now: it reads that its run is over, stops its sandbox, starts no tester and changes nothing.
    const stopped = p.stopped.length;
    if (where === "before_create") releaseToken();
    else p.state.release();
    if (where === "during_create") await until(() => p.stopped.length > stopped);
    await new Promise((r) => setTimeout(r, 300));
    expect(p.agents).toEqual(agents);
    expect(await runs()).toMatchObject([{ id: stuck.id, status: "timed_out" }, { id: second.id, status: "running" }]);
    expect((await rows(repo))[0]).toMatchObject({ status: "running", run_id: second.id });
  });

  it("a process that dies after the tester command started, before the run is running: no second tester, the check goes to a person", async () => {
    const { repo } = await world();
    const p = provider();
    const dead = await worker(p);
    await dead.sweepVerifyStage();
    await orderSucceeds(repo);
    p.state.hang = "at_command";
    void dead.sweepVerifyStage().catch(() => undefined);
    await until(async () => p.state.held === 1);
    await cutPass();
    p.state.hang = "none";
    const [stuck] = await runs();
    expect(stuck).toMatchObject({ status: "pending" });
    expect(p.agents).toHaveLength(1);

    const next = await worker(p);
    await age(stuck.id, AGE_LIMIT_SECONDS + 1);
    await next.sweepVerifyStage();
    await waited(stuck.id);
    await next.sweepVerifyStage();
    expect(await runs()).toHaveLength(1);
    expect(p.agents).toHaveLength(1);
    const [row] = await rows(repo);
    expect(row).toMatchObject({ status: "unverified", reason_code: "run_failed" });
    expect((await detail(row.id)).map((r) => r.code)).toContain("sandbox_start_unconfirmed");
    expect(await revoked(stuck.id)).toBe(true);
  });

  // Through the real port and the real start, so the status is read from where the SDK's own error keeps it.
  it.each([
    [401, "sandbox_start_not_allowed"],
    [402, "sandbox_start_unpaid"],
    [403, "sandbox_start_not_allowed"],
  ] as const)("a create the provider refuses with %i ends the check at once, with why, and is not repeated", async (status, why) => {
    const { repo } = await world();
    const p = provider();
    p.state.refuse = status;
    const w = await worker(p);
    await w.sweepVerifyStage();
    await orderSucceeds(repo);
    await w.sweepVerifyStage();
    const [row] = await rows(repo);
    expect(row).toMatchObject({ status: "unverified", reason_code: "run_failed" });
    expect((await detail(row.id)).map((r) => r.code)).toContain(why);
    const made = await runs();
    expect(made).toMatchObject([{ status: "failed" }]);
    expect(await revoked(made[0]!.id)).toBe(true);
  });

  it("a 429 on a step before the tester's command leaves the check in line to be tried again", async () => {
    const { repo } = await world();
    const p = provider();
    p.state.rateLimited = "pin";
    const w = await worker(p);
    await w.sweepVerifyStage();
    await orderSucceeds(repo);
    await w.sweepVerifyStage();
    expect((await rows(repo))[0]).toMatchObject({ status: "deploying" });
    expect(await runs()).toMatchObject([{ status: "failed" }]);
    expect(p.agents).toEqual([]);
  });

  it("a 429 on the tester's command, with no attempt seen to judge it by, ends the check and says the tester may never have started", async () => {
    const { repo } = await world();
    const p = provider();
    p.state.rateLimited = "agent";
    const w = await worker(p);
    await w.sweepVerifyStage();
    await orderSucceeds(repo);
    await w.sweepVerifyStage();
    const [row] = await rows(repo);
    expect(row).toMatchObject({ status: "unverified", reason_code: "run_failed" });
    expect((await detail(row.id)).map((r) => r.code)).toContain("sandbox_start_unconfirmed");
    expect(await runs()).toHaveLength(1);
  });

  it("a create the provider fails with 500 is left in line to be repeated", async () => {
    const { repo } = await world();
    const p = provider();
    p.state.refuse = 500;
    const w = await worker(p);
    await w.sweepVerifyStage();
    await orderSucceeds(repo);
    await w.sweepVerifyStage();
    expect((await rows(repo))[0]).toMatchObject({ status: "deploying" });
    expect(await runs()).toMatchObject([{ status: "failed" }]);
  });

  it("two calls at once end a stuck run once; a running run is left alone", async () => {
    const { repo } = await world();
    const p = provider();
    const w = await worker(p);
    await w.sweepVerifyStage();
    await orderSucceeds(repo);
    await w.sweepVerifyStage();
    const run = (await runs())[0]!;
    const registry = { sandbox: { cancel: async () => ({ settled_usd: 0, released_usd: 0 }) } } as never;
    expect(await endUnstartedRun(writerPool, a.accountId, run.id, registry)).toBe(false);
    expect((await runs())[0]).toMatchObject({ status: "running" });
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query("UPDATE agent_runs SET status = 'pending' WHERE id = $1", [run.id]);
    await admin.query("COMMIT");
    const both = await Promise.all([endUnstartedRun(writerPool, a.accountId, run.id, registry), endUnstartedRun(writerPool, a.accountId, run.id, registry)]);
    expect(both.sort()).toEqual([false, true]);
  });

  const set = (repo: string, enabled: boolean) => withTenant(writerPool, a.accountId, a.userId, (c) => saveVerifySettings(c, a.accountId, repo, a.userId, { enabled }));
  const openHolds = async (runId: string) => (await admin.query("SELECT budget FROM spend_reservations WHERE run_id = $1 AND state = 'open' ORDER BY budget", [runId])).rows.map((r) => r.budget);
  /** The compute hold is the compute sweep's to close once due; this stands in for the settle window passing. */
  async function due(runId: string): Promise<void> {
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query("UPDATE agent_runs SET compute_settle_due_at = now() - interval '1 hour', sandbox_stopped_at = CASE WHEN sandbox_stopped_at IS NULL THEN NULL ELSE now() - interval '1 hour' END, compute_settle_retry_at = NULL WHERE id = $1 AND compute_settle_due_at IS NOT NULL", [runId]);
    await admin.query("COMMIT");
  }
  /** A start that died inside the create call: the run is pending, holding both budgets, and nobody is starting it. */
  async function deadStart(p: ReturnType<typeof provider>, commit: () => string = () => MERGE) {
    const { repo } = await world();
    const dead = await worker(p, { commit });
    await dead.sweepVerifyStage();
    await orderSucceeds(repo);
    p.state.hang = "during_create";
    void dead.sweepVerifyStage().catch(() => undefined);
    await until(() => p.state.held === 1);
    await cutPass();
    p.state.hang = "none";
    const [stuck] = await runs();
    expect(stuck).toMatchObject({ status: "pending" });
    return { repo, stuck: stuck as { id: string }, next: await worker(p, { commit }) };
  }
  /**
   * The sweep takes a random batch across every account, and the database is shared with other files that leave rows behind, so one tick need not reach ours:
   * ticks until it has, within a bound.
   */
  async function sweepUntil(w: { sweepComputeSettle(): Promise<unknown> }, what: () => Promise<boolean>): Promise<void> {
    for (let i = 0; i < 60; i++) {
      await w.sweepComputeSettle();
      if (await what()) return;
    }
    throw new Error("the sweep did not reach it");
  }
  const rowEnded = (repo: string) => async () => (await rows(repo))[0]!.status === "unverified";
  const runEnded = async () => !["pending", "paused", "running"].includes((await runs())[0]!.status);
  async function closedInFull(p: ReturnType<typeof provider>, w: { sweepComputeSettle(): Promise<unknown> }, runId: string): Promise<void> {
    expect(await revoked(runId)).toBe(true);
    await due(runId);
    await sweepUntil(w, async () => (await openHolds(runId)).length === 0);
    p.state.release();
    await new Promise((r) => setTimeout(r, 200));
    expect(p.agents).toHaveLength(0);
  }

  it("a start that died, the row still deploying, then switched off: the run is ended with no call from the switch", async () => {
    const p = provider();
    const { repo, stuck, next } = await deadStart(p);
    expect((await rows(repo))[0]).toMatchObject({ status: "deploying" });
    expect((await set(repo, false)).endedRows).toHaveLength(1);
    await sweepUntil(next, runEnded);
    expect((await runs())[0]).toMatchObject({ id: stuck.id, status: "timed_out" });
    await closedInFull(p, next, stuck.id);
  });

  it("a start that died, then the app moved on: the settle sweep ends the run of the finished row", async () => {
    const p = provider();
    let commit = MERGE;
    const { repo, stuck, next } = await deadStart(p, () => commit);
    commit = "d".repeat(40);
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query("UPDATE verify_deploy_orders SET finished_at = now() - interval '1 hour' WHERE repo_id = $1", [repo]);
    await admin.query("COMMIT");
    await next.sweepVerifyStage();
    expect((await rows(repo))[0]).toMatchObject({ status: "unverified", reason_code: "commit_not_deployed" });
    await sweepUntil(next, runEnded);
    expect((await runs())[0]).toMatchObject({ id: stuck.id, status: "timed_out" });
    await closedInFull(p, next, stuck.id);
  });

  it("an unstarted run past the bound is ended by the settle sweep alone, and not before it", async () => {
    const p = provider();
    const { stuck, next } = await deadStart(p);
    await age(stuck.id, AGE_LIMIT_SECONDS - 60);
    await next.sweepComputeSettle();
    expect((await runs())[0]).toMatchObject({ status: "pending" });
    await age(stuck.id, AGE_LIMIT_SECONDS + 1);
    await Promise.all([next.sweepComputeSettle(), next.sweepComputeSettle()]);
    await sweepUntil(next, runEnded);
    expect((await runs())[0]).toMatchObject({ status: "timed_out" });
    await closedInFull(p, next, stuck.id);
  });

  it.each([
    ["switched off", "UPDATE verify_settings SET enabled = false, enabled_since = NULL WHERE repo_id = $1", "verify_disabled", null],
    ["the address removed", "UPDATE verify_settings SET enabled = false, enabled_since = NULL, base_url = NULL WHERE repo_id = $1", "verify_disabled", null],
    ["the GitHub name lost", "UPDATE repos SET gh_owner = NULL, gh_name = NULL WHERE id = $1", "run_failed", "repo_not_reachable"],
    ["the account paused", "UPDATE accounts SET owner_paused_at = now() WHERE id = (SELECT account_id FROM repos WHERE id = $1)", "run_failed", "account_inactive"],
  ])("%s while the run is running: the row ends with that reason, the run and its sign-in with it", async (_what, change, reason, code) => {
    const { repo } = await world();
    const p = provider();
    const w = await worker(p);
    await w.sweepVerifyStage();
    await orderSucceeds(repo);
    await w.sweepVerifyStage();
    const [started] = await runs();
    expect(started).toMatchObject({ status: "running" });
    // A repository still listed keeps its row and run.
    await w.sweepComputeSettle();
    expect((await rows(repo))[0]).toMatchObject({ status: "running" });
    await admin.query(change, [repo]);
    await sweepUntil(w, async () => (await rowEnded(repo)()) && (await runEnded()));
    const [row] = await rows(repo);
    expect(row).toMatchObject({ status: "unverified", reason_code: reason });
    if (code !== null) expect((await detail(row.id)).map((r) => r.code)).toContain(code);
    expect((await runs())[0]).toMatchObject({ status: "cancelled" });
    expect(await revoked(started.id)).toBe(true);
    await due(started.id);
    await sweepUntil(w, async () => (await openHolds(started.id)).length === 0);
    await admin.query("UPDATE accounts SET owner_paused_at = NULL WHERE id = $1", [a.accountId]);
  });

  it("a deploying row the sweep ends takes its open deploy order with it", async () => {
    const { repo } = await world();
    const w = await worker(provider());
    await w.sweepVerifyStage();
    const order = async () => (await admin.query("SELECT state FROM verify_deploy_orders WHERE repo_id = $1", [repo])).rows.map((r) => r.state);
    expect(await order()).toEqual(["pending"]);
    // Not a switch-off, which calls the order off itself: the repository loses its name.
    await admin.query("UPDATE repos SET gh_owner = NULL, gh_name = NULL WHERE id = $1", [repo]);
    await sweepUntil(w, rowEnded(repo));
    expect(await order()).toEqual(["cancelled"]);
  });

  it("the dead-run list never names a runner's run", async () => {
    const { repo } = await world();
    const w = await worker(provider());
    await w.sweepVerifyStage();
    await orderSucceeds(repo);
    await w.sweepVerifyStage();
    const run = (await runs())[0]!.id;
    // In one transaction, rolled back: every other run of the check is out of the way, so the batch cannot miss this one.
    await admin.query("BEGIN");
    try {
      await admin.query("SET LOCAL session_replication_role = replica");
      await admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE role = $1 AND id <> $2", [DEPLOY_VERIFIER_ROLE, run]);
      await admin.query("UPDATE agent_runs SET status = 'pending', created_at = now() - interval '1 hour' WHERE id = $1", [run]);
      const listed = async () => (await admin.query("SELECT run_id FROM verify_run_list_dead(50, 0)")).rows.map((r) => r.run_id);
      expect(await listed()).toEqual([run]);
      await admin.query("UPDATE agent_runs SET runtime = 'runner' WHERE id = $1", [run]);
      expect(await listed()).toEqual([]);
    } finally {
      await admin.query("ROLLBACK");
    }
  });

  it("a paused run is ended past the bound too", async () => {
    const { repo } = await world();
    const p = provider();
    const w = await worker(p);
    await w.sweepVerifyStage();
    await orderSucceeds(repo);
    await w.sweepVerifyStage();
    const run = (await runs())[0]!;
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query("UPDATE agent_runs SET status = 'paused' WHERE id = $1", [run.id]);
    await admin.query("COMMIT");
    await w.sweepVerifyStage();
    expect((await rows(repo))[0]).toMatchObject({ status: "running" });
    await age(run.id, AGE_LIMIT_SECONDS + 1);
    await w.sweepVerifyStage();
    expect((await rows(repo))[0]).toMatchObject({ status: "unverified", reason_code: "run_failed" });
    expect((await runs())[0]).toMatchObject({ status: "cancelled" });
    expect(await revoked(run.id)).toBe(true);
  });

  it.each([["the session secret", { FX_SESSION_SECRET: undefined }], ["the operator subscription", { FX_OPERATOR_SUBSCRIPTION: undefined }]])("sessions on but %s missing: not set up, and no run", async (_what, env) => {
    const { repo } = await world();
    const p = provider();
    const w = await worker(p, { env });
    await w.sweepVerifyStage();
    await orderSucceeds(repo);
    await w.sweepVerifyStage();
    const [row] = await rows(repo);
    expect(row).toMatchObject({ status: "unverified", reason_code: "run_failed", run_id: null });
    expect((await detail(row.id)).map((r) => r.code)).toContain("sandbox_not_set_up");
    expect(await runs()).toEqual([]);
    expect(p.made.size).toBe(0);
  });
});
