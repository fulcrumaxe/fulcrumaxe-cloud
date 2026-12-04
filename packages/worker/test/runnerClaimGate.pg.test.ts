import { generateKeyPairSync, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BASE_SHA_JOB_MIN_PROTOCOL, BASE_SHA_RUN_BRANCH_JOB_MIN_PROTOCOL, CHILD_BRANCH_JOB_MIN_PROTOCOL, PINS_JOB_MIN_PROTOCOL, CONTINUES_CROSS_SIDE_MIN_PROTOCOL, EXCLUDES_JOB_MIN_PROTOCOL, MEMORY_JOB_MIN_PROTOCOL, SCOPE_JOB_MIN_PROTOCOL, sha256Text, signJob, type Job } from "@fulcrumaxe/runner-protocol";
import { createPool } from "@fx/db/src/pool.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { insertRunner } from "@fx/db/test/helpers/runnerFixtures.js";
import { createRunnerClaimFacade, type RunnerClaimFacade } from "../src/runnerClaims.js";

/**
 * [pg] D#599 PL-2b-1: the claim keeps a job in the cross-side shape away from a runner that predates it. The gate reads the job row's
 * `min_protocol_version` and the runner's stored `protocol_version`, and nothing else in the claim changes. Real Postgres, the real claim query.
 */
describe("the claim's protocol gate [pg]", () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  const key = generateKeyPairSync("ed25519").privateKey;
  const T0 = Math.floor(Date.now() / 1000) * 1000;
  const V = CONTINUES_CROSS_SIDE_MIN_PROTOCOL;
  let A: SeedRefs;
  let facade: RunnerClaimFacade;

  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    facade = createRunnerClaimFacade(writerPool, { visibility: { visibility: async () => "private" }, now: () => T0, randomBetween: (min) => min });
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, writerPool]) await p.end();
  });
  beforeEach(async () => {
    A = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE repos SET execution_mode = 'runner_local' WHERE id = $1", [A.repoId]);
  });

  async function runnerAt(protocolVersion: number | null): Promise<string> {
    const id = await insertRunner(admin, A.accountId, A.userId, { credentialMode: "api_key" });
    await admin.query("UPDATE runners SET allowed_repo_ids = $2::uuid[], allowed_roles = $3::text[], protocol_version = $4 WHERE id = $1", [id, [A.repoId], ["executor"], protocolVersion]);
    return id;
  }

  /** A pending executor run with a real signed job and the given gate (null: any runner). */
  async function pending(minProtocolVersion: number | null, extra: Partial<Job> = {}): Promise<string> {
    const id = randomUUID();
    const job: Job = {
      schema_version: 1,
      job_id: randomUUID(),
      run_id: id,
      repo: { id: A.repoId, owner: "acme", name: "app", private: true },
      role: "executor",
      mode: "local",
      spec: null,
      task: { kind: "implement", prompt: "p", prompt_sha256: sha256Text("p") },
      role_card: { text: "c", sha256: sha256Text("c") },
      role_tools_sha256: "a".repeat(64),
      continues: null,
      branch_prefix: "fx/",
      model_hint: null,
      issued_at: new Date(T0 - 1000).toISOString(),
      expires_at: new Date(T0 + 72 * 3_600_000).toISOString(),
      key_id: "k1",
      ...extra,
    };
    await admin.query(
      `INSERT INTO agent_runs (id, account_id, role, runtime, status, execution_mode, dispatch_repo_id, job_signed, initiated_by, min_protocol_version)
       VALUES ($1, $2, 'executor', 'runner', 'pending', 'runner_local', $3, $4::jsonb, $5, $6)`,
      [id, A.accountId, A.repoId, JSON.stringify(signJob(job, key)), A.userId, minProtocolVersion],
    );
    return id;
  }
  const holder = async (id: string) => (await admin.query<{ status: string; runner_id: string | null }>("SELECT status, runner_id FROM agent_runs WHERE id = $1", [id])).rows[0]!;
  const claim = (runnerId: string) => facade.claimRunnerRun({ pipelineRuns: true, accountId: A.accountId, runnerId });

  it("a runner one version below the job's gets the idle answer, and the job stays pending and unread", async () => {
    const old = await runnerAt(V - 1);
    const job = await pending(V);
    const answer = await claim(old);
    expect(answer.kind).toBe("idle");
    expect(await holder(job)).toEqual({ status: "pending", runner_id: null });
  });

  it("a runner at the job's version claims it", async () => {
    const current = await runnerAt(V);
    const job = await pending(V);
    const answer = await claim(current);
    expect(answer).toMatchObject({ kind: "claimed", runId: job });
    expect(await holder(job)).toEqual({ status: "running", runner_id: current });
  });

  it("a runner above the job's version claims it too", async () => {
    const newer = await runnerAt(V + 4);
    const job = await pending(V);
    expect(await claim(newer)).toMatchObject({ kind: "claimed", runId: job });
  });

  it("D#600 CX-5c: a job gated at the excludes floor waits for a runner that applies excludes: a memory-era runner gets the idle answer, an updated one claims it", async () => {
    const memoryEra = await runnerAt(MEMORY_JOB_MIN_PROTOCOL);
    const job = await pending(EXCLUDES_JOB_MIN_PROTOCOL);
    expect((await claim(memoryEra)).kind).toBe("idle");
    expect(await holder(job)).toEqual({ status: "pending", runner_id: null });
    const updated = await runnerAt(EXCLUDES_JOB_MIN_PROTOCOL);
    expect(await claim(updated)).toMatchObject({ kind: "claimed", runId: job });
  });

  // D#6 R-CHK-1: a job that carries the repo's approved check is refused to a runner below protocol 8 and claimed by one at it.
  it("a job with the repo's check is not given to a runner below the check floor, and is claimed at it", async () => {
    const check = { argv: ["bash", "scripts/check.sh"], dev_shell: true, timeout_s: 5400 };
    // Explicit versions, not the shipped constant: a runner at 7 (before the check step existed) is refused, one at 8 claims.
    const before = await runnerAt(7);
    const job = await pending(8, { check });
    expect((await claim(before)).kind).toBe("idle");
    expect(await holder(job)).toEqual({ status: "pending", runner_id: null });
    const current = await runnerAt(8);
    expect(await claim(current)).toMatchObject({ kind: "claimed", runId: job });
  });

  // FIXROUND-BASE-SYNC R2-b: a continuation that carries the cloud's chosen diff base is never claimed by a runner that predates the field.
  it("a continuation with a signed base_sha is not given to a runner below the base-sha floor, and is claimed at it", async () => {
    const continues = { parent_run_id: randomUUID(), session_id: null, branch: "fx/issue-12", pr_number: 7, base_sha: "a".repeat(40) };
    const older = await runnerAt(PINS_JOB_MIN_PROTOCOL);
    const job = await pending(BASE_SHA_JOB_MIN_PROTOCOL, { continues });
    expect((await claim(older)).kind).toBe("idle");
    expect(await holder(job)).toEqual({ status: "pending", runner_id: null });
    const current = await runnerAt(BASE_SHA_JOB_MIN_PROTOCOL);
    expect(await claim(current)).toMatchObject({ kind: "claimed", runId: job });
  });

  // D#483 S5-b2c-3: a continuation on a planned PR child's branch (fx/<parent#>-<key>) is never claimed by a runner whose strict parse predates that shape.
  it("a continuation on a child's branch is not handed to a runner at the previous version, and is claimed at the child-branch version", async () => {
    const continues = { parent_run_id: randomUUID(), session_id: null, branch: "fx/41-api", pr_number: 52 };
    const previous = await runnerAt(BASE_SHA_RUN_BRANCH_JOB_MIN_PROTOCOL);
    const job = await pending(CHILD_BRANCH_JOB_MIN_PROTOCOL, { continues });
    expect((await claim(previous)).kind).toBe("idle");
    expect(await holder(job)).toEqual({ status: "pending", runner_id: null });
    const current = await runnerAt(CHILD_BRANCH_JOB_MIN_PROTOCOL);
    expect(await claim(current)).toMatchObject({ kind: "claimed", runId: job });
  });

  // D#6 SCOPE-IN-JOB: a job that carries the Spec's scope is never claimed by a runner whose strict parse predates the key (the owner's runner is rebuilt from main to take it).
  it("a job with a signed scope is not given to a runner one version below the scope floor, and is claimed at it", async () => {
    expect(SCOPE_JOB_MIN_PROTOCOL).toBe(15);
    const older = await runnerAt(14);
    const job = await pending(SCOPE_JOB_MIN_PROTOCOL, { scope: ["packages/web/**", "src/a.ts"] });
    expect((await claim(older)).kind).toBe("idle");
    expect(await holder(job)).toEqual({ status: "pending", runner_id: null });
    const current = await runnerAt(SCOPE_JOB_MIN_PROTOCOL);
    expect(await claim(current)).toMatchObject({ kind: "claimed", runId: job });
  });

  it("a job with no gate is claimed by an old runner and by a current one", async () => {
    const old = await runnerAt(1);
    const current = await runnerAt(V);
    const first = await pending(null);
    const second = await pending(null);
    expect(await claim(old)).toMatchObject({ kind: "claimed", runId: first });
    expect(await claim(current)).toMatchObject({ kind: "claimed", runId: second });
  });

  it("a runner that never said hello (no stored version) counts as below every gate, and is not blocked from ungated work", async () => {
    const silent = await runnerAt(null);
    const gated = await pending(V);
    expect((await claim(silent)).kind).toBe("idle");
    expect((await holder(gated)).status).toBe("pending");
    const open = await pending(null);
    expect(await claim(silent)).toMatchObject({ kind: "claimed", runId: open });
  });

  it("is derived from stored rows: the same pending job is claimed as soon as the runner's stored version reaches the gate, with nothing stamped on either row", async () => {
    const runner = await runnerAt(V - 1);
    const job = await pending(V);
    expect((await claim(runner)).kind).toBe("idle");
    await admin.query("UPDATE runners SET protocol_version = $2 WHERE id = $1", [runner, V]);
    expect(await claim(runner)).toMatchObject({ kind: "claimed", runId: job });
  });

  it("an old runner is offered the ungated job queued behind a gated one", async () => {
    const old = await runnerAt(V - 1);
    const gated = await pending(V);
    const open = await pending(null);
    expect(await claim(old)).toMatchObject({ kind: "claimed", runId: open });
    expect((await holder(gated)).status).toBe("pending");
  });
  describe("the claim definer enforces the gate itself (agent_run_runner_claim, migration 0805)", () => {
    /** A run already moved to running with no holder, the state the definer claims from. */
    async function running(minProtocolVersion: number | null): Promise<string> {
      const id = await pending(minProtocolVersion);
      await admin.query("UPDATE agent_runs SET status = 'running' WHERE id = $1", [id]);
      return id;
    }
    const callDefiner = (runId: string, runnerId: string) =>
      withTenant(writerPool, A.accountId, async (client) => (await client.query<{ g: number | null }>("SELECT agent_run_runner_claim($1::uuid, $2::uuid, $3::uuid, now(), 90) AS g", [A.accountId, runId, runnerId])).rows[0]!.g);

    it("answers NULL for a runner one version too old, and leaves the run unclaimed", async () => {
      const old = await runnerAt(V - 1);
      const id = await running(V);
      expect(await callDefiner(id, old)).toBeNull();
      expect((await admin.query("SELECT runner_id, lease_generation FROM agent_runs WHERE id = $1", [id])).rows[0]).toEqual({ runner_id: null, lease_generation: 0 });
    });

    it("answers NULL for a runner with no stored version, and a generation for a runner at the version, above it, or for an ungated run", async () => {
      expect(await callDefiner(await running(V), await runnerAt(null))).toBeNull();
      expect(await callDefiner(await running(V), await runnerAt(V))).toBe(1);
      expect(await callDefiner(await running(V), await runnerAt(V + 2))).toBe(1);
      expect(await callDefiner(await running(null), await runnerAt(1))).toBe(1);
    });
  });

  describe("the claim records the runner's protocol on the run (agent_run_runner_claim, migration 1025)", () => {
    async function running(): Promise<string> {
      const id = await pending(null);
      await admin.query("UPDATE agent_runs SET status = 'running' WHERE id = $1", [id]);
      return id;
    }
    const callDefiner = (runId: string, runnerId: string) =>
      withTenant(writerPool, A.accountId, async (client) => (await client.query<{ g: number | null }>("SELECT agent_run_runner_claim($1::uuid, $2::uuid, $3::uuid, now(), 90) AS g", [A.accountId, runId, runnerId])).rows[0]!.g);
    const recorded = async (runId: string) => (await admin.query<{ v: number | null }>("SELECT runner_protocol_version AS v FROM agent_runs WHERE id = $1", [runId])).rows[0]!.v;

    it("stores the protocol the cloud holds for the claiming runner, and stays at it when the runner says hello again at a higher one", async () => {
      const runner = await runnerAt(18);
      const id = await running();
      expect(await recorded(id)).toBeNull();
      expect(await callDefiner(id, runner)).toBe(1);
      expect(await recorded(id)).toBe(18);
      await admin.query("UPDATE runners SET protocol_version = 19 WHERE id = $1", [runner]);
      expect(await recorded(id)).toBe(18);
    });

    it("records NULL for a runner that has said no hello", async () => {
      const id = await running();
      expect(await callDefiner(id, await runnerAt(null))).toBe(1);
      expect(await recorded(id)).toBeNull();
    });

    it("a claim that is refused records nothing", async () => {
      const id = await pending(V);
      await admin.query("UPDATE agent_runs SET status = 'running' WHERE id = $1", [id]);
      expect(await callDefiner(id, await runnerAt(V - 1))).toBeNull();
      expect(await recorded(id)).toBeNull();
    });

    it("the whole claim path (the facade) records it too", async () => {
      const runner = await runnerAt(19);
      const id = await pending(null);
      expect(await claim(runner)).toMatchObject({ kind: "claimed", runId: id });
      expect(await recorded(id)).toBe(19);
    });

    it("the column is written by nothing else: not on insert, not by a later update, not to a value other than the runner's, not twice", async () => {
      const runner = await runnerAt(19);
      const id = await running();
      await expect(admin.query("INSERT INTO agent_runs (id, account_id, role, runtime, status, execution_mode, runner_protocol_version) VALUES ($1, $2, 'executor', 'runner', 'pending', 'runner_local', 19)", [randomUUID(), A.accountId])).rejects.toMatchObject({ code: "42501" });
      await expect(admin.query("UPDATE agent_runs SET runner_protocol_version = 19 WHERE id = $1", [id])).rejects.toMatchObject({ code: "23514" });
      await expect(withTenant(writerPool, A.accountId, (client) => client.query("UPDATE agent_runs SET runner_protocol_version = 19 WHERE id = $1", [id]))).rejects.toMatchObject({ code: "42501" });
      expect(await callDefiner(id, runner)).toBe(1);
      await expect(admin.query("UPDATE agent_runs SET runner_protocol_version = 25 WHERE id = $1", [id])).rejects.toMatchObject({ code: "23514" });
      await expect(admin.query("UPDATE agent_runs SET runner_protocol_version = NULL WHERE id = $1", [id])).rejects.toMatchObject({ code: "23514" });
      await expect(admin.query("UPDATE agent_runs SET runner_protocol_version = 0 WHERE id = $1", [randomUUID()])).resolves.toBeDefined();
      expect(await recorded(id)).toBe(19);
    });
  });
});
