import { createPublicKey, generateKeyPairSync, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { markRunnerWork, setPendingHooks } from "@fx/core/src/pendingWork.js";
import { JOB_BINDING_PROTOCOL, JOB_BINDING_TTL_SECONDS, bindJob, verifyJob, RUNNER_ELIGIBLE_ROLES, RUNNER_MAX_RUN_WALL_CLOCK_MS, RUNNER_SETUP_DETAILS, jobRefusedText, runnerSetupText, sha256Text, signJob, type Job } from "@fulcrumaxe/runner-protocol";
import { createPool } from "@fx/db/src/pool.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { insertRunner } from "@fx/db/test/helpers/runnerFixtures.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { insertRunnerEvent, type RepoVisibility } from "@fx/runner";
import { resetPlanDataCache } from "@fx/plan-data";
import { runnerLimitsFor } from "@fx/spend";
import { RunActionRefusedError } from "../src/index.js";
import { ENGINE_RUN_ROLES, createRunnerClaimFacade, isEngineRun, type RunnerClaimFacade } from "../src/runnerClaims.js";
import { runnerLimits } from "../src/runnerLimits.js";

/** [pg] D#6 R2b-3: claim, heartbeat and events against the real definers (0754), the real compare-and-set writer and a real run-writer login. */
describe("runner claim, heartbeat and events [pg]", () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let writerPool: Pool;
  let appPool: Pool;
  let opsPool: Pool;
  const key = generateKeyPairSync("ed25519").privateKey;
  // Near the real time: started_at is stamped by the database's own clock when a run first becomes running.
  const T0 = Math.floor(Date.now() / 1000) * 1000;
  let clock = T0;
  let visibility: RepoVisibility = "private";
  let A: SeedRefs;
  let runner: string;
  let facade: RunnerClaimFacade;

  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    writerPool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
    opsPool = createPool(process.env.WORKER_DATABASE_URL_PLATFORM_OPS!);
    facade = createRunnerClaimFacade(writerPool, { visibility: { visibility: async () => visibility }, now: () => clock, randomBetween: (min) => min });
  });
  afterAll(async () => {
    admin.release();
    for (const p of [adminPool, writerPool, appPool, opsPool]) await p.end();
  });
  beforeEach(async () => {
    clock = T0;
    visibility = "private";
    A = await seedAccount(admin, randomUUID());
    await admin.query("UPDATE repos SET execution_mode = 'runner_local' WHERE id = $1", [A.repoId]);
    runner = await newRunner();
  });

  async function newRunner(o: { mode?: string; repos?: string[]; roles?: string[]; registeredBy?: string } = {}): Promise<string> {
    const id = await insertRunner(admin, A.accountId, o.registeredBy ?? A.userId, { credentialMode: o.mode ?? "api_key" });
    await admin.query("UPDATE runners SET allowed_repo_ids = $2::uuid[], allowed_roles = $3::text[] WHERE id = $1", [id, o.repos ?? [A.repoId], o.roles ?? ["executor", "code-reviewer"]]);
    return id;
  }
  /** What a runner's hello stores (0893): the capability row, rewritten each time. */
  async function capable(runnerId: string, capabilities: string[]): Promise<void> {
    await admin.query(
      "INSERT INTO runner_capabilities (runner_id, account_id, capabilities) VALUES ($1, $2, $3::text[]) ON CONFLICT (runner_id) DO UPDATE SET capabilities = EXCLUDED.capabilities",
      [runnerId, A.accountId, capabilities],
    );
  }
  async function user(): Promise<string> {
    const id = randomUUID();
    await admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [id, `${id}@example.test`]);
    return id;
  }
  /** A pending runner run with a real signed job. */
  async function pending(o: { rawPublic?: boolean; isPrivate?: boolean; role?: string; columnRole?: string; repoId?: string; initiatedBy?: string | null; approvedBy?: string | null; parent?: string | null; expiresAt?: number; mode?: string; createdAt?: number; workItemId?: string | null; browserMethod?: Job["browser_method"] | null; rawMethod?: string } = {}): Promise<string> {
    const id = randomUUID();
    const job: Job = {
      schema_version: 1,
      job_id: randomUUID(),
      run_id: id,
      repo: { id: o.repoId ?? A.repoId, owner: "acme", name: "app", private: o.isPrivate ?? true },
      role: (o.role ?? "executor") as Job["role"],
      mode: o.mode === "runner_verified" ? "verified" : "local",
      spec: null,
      task: { kind: o.role === "project-surveyor" ? "survey" : "implement", prompt: "p", prompt_sha256: sha256Text("p") },
      role_card: { text: "c", sha256: sha256Text("c") },
      role_tools_sha256: "a".repeat(64),
      continues: null,
      branch_prefix: "fx/",
      model_hint: null,
      issued_at: new Date(T0 - 1000).toISOString(),
      expires_at: new Date(o.expiresAt ?? T0 + 72 * 3_600_000).toISOString(),
      key_id: "k1",
      // D#749 V2c-1: a deploy verifier job is signed with the browser method it needs; the tests that do not care get the Chrome one (null: signed without one, like a job from before the method existed).
      ...((o.role ?? "executor") === "deploy-verifier" && o.browserMethod !== null ? { browser_method: o.browserMethod ?? "chrome_runner" } : {}),
    };
    await admin.query(
      `INSERT INTO agent_runs (id, account_id, role, runtime, status, execution_mode, dispatch_repo_id, job_signed, initiated_by, approved_by, parent_run_id, created_at, work_item_id)
       VALUES ($1, $2, $3, 'runner', 'pending', $4, $5, $6::jsonb, $7, $8, $9, to_timestamp($10 / 1000.0), $11)`,
      [id, A.accountId, o.columnRole ?? job.role, o.mode ?? "runner_local", o.repoId ?? A.repoId, JSON.stringify(o.rawPublic === true ? { ...signJob(job, key), job: { ...job, repo: { ...job.repo, private: false } } } : o.rawMethod === undefined ? signJob(job, key) : { ...signJob(job, key), job: { ...job, browser_method: o.rawMethod } }), o.initiatedBy === undefined ? A.userId : o.initiatedBy, o.approvedBy ?? null, o.parent ?? null, o.createdAt ?? T0 - 5000, o.workItemId ?? null],
    );
    return id;
  }
  /** An item of the account's repo with the given placement (null follows the repo). */
  async function item(placement: "cloud" | "runner" | null): Promise<string> {
    const id = randomUUID();
    await admin.query("INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number, placement) VALUES ($1, $2, $3, 'issue', 'internal', 'triaged', $4, $5)", [id, A.accountId, A.repoId, 8000 + Math.floor(Math.random() * 100000), placement]);
    return id;
  }
  const row = async (id: string) => (await admin.query("SELECT status, runner_id, lease_generation, lease_expires_at, started_at FROM agent_runs WHERE id = $1", [id])).rows[0];
  const claim = (runnerId = runner) => facade.claimRunnerRun({ pipelineRuns: true, accountId: A.accountId, runnerId });
  const events = async (id: string, kind: string) => (await admin.query("SELECT payload, runner_seq FROM run_events WHERE run_id = $1 AND kind = $2 ORDER BY seq", [id, kind])).rows;
  const statusEvents = (id: string) => events(id, "run.status_changed");
  /** Claims `id` for `runner` and returns its generation. */
  async function claimed(id: string): Promise<number> {
    const result = await claim();
    if (result.kind !== "claimed" || result.runId !== id) throw new Error("not claimed");
    return result.leaseGeneration;
  }
  const hb = (runId: string, leaseGeneration: number, runnerId = runner) => facade.heartbeatRunnerRun({ accountId: A.accountId, runnerId, runId, leaseGeneration });

  describe("a check-only run (stored as check-runner, signed as an executor job)", () => {
    const checkRun = () => pending({ columnRole: "check-runner" });

    it("is offered to a runner that lists check_only_v1 and may run executor work, and takes the heavy slot", async () => {
      await capable(runner, ["check_only_v1"]);
      const id = await checkRun();
      await claimed(id);
      expect((await row(id)).runner_id).toBe(runner);
    });

    it.each([
      ["a runner that does not list the capability", [], ["executor"]],
      ["a runner that may not run executor work", ["check_only_v1"], ["code-reviewer"]],
    ])("is not offered to %s", async (_n, capabilities, roles) => {
      const other = await newRunner({ roles });
      await capable(other, capabilities);
      const id = await checkRun();
      expect((await claim(other)).kind).not.toBe("claimed");
      expect((await row(id)).status).toBe("pending");
    });
  });

  describe("the runner-work hint: the claim re-derives the next due time", () => {
    const marks = new Map<string, number>();
    const due = () => marks.get(`wake-due:acct:${A.accountId}`);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
    beforeEach(() => {
      marks.clear();
      setPendingHooks({ store: { get: async (k) => marks.get(k), set: async (k, v) => void marks.set(k, v), delete: async (k) => void marks.delete(k) } });
    });
    afterEach(() => setPendingHooks(null));
    const waitsUntil = (id: string, ms: number) => admin.query("UPDATE agent_runs SET claimable_after = $2 WHERE id = $1", [id, new Date(ms)]);

    it("two follow-ups with different resets: the earlier due time is kept, and once a claim has taken the first the later one is set again", async () => {
      const T1 = T0 + 60_000;
      const T2 = T0 + 120_000;
      const first = await pending();
      const second = await pending();
      await waitsUntil(first, T1);
      await waitsUntil(second, T2);
      await markRunnerWork(A.accountId, { since: T2, now: T0 });
      await markRunnerWork(A.accountId, { since: T1, now: T0 });
      await markRunnerWork(A.accountId, { since: T2, now: T0 }); // the later one does not displace the earlier
      await settle();
      expect(due()).toBe(T1);
      expect((await claim()).kind).toBe("idle"); // not due yet, and the stored time has not passed: nothing re-derived
      await settle();
      expect(due()).toBe(T1);
      clock = T1 + 1;
      expect(await claim()).toMatchObject({ kind: "claimed", runId: first });
      await settle();
      expect(due()).toBe(T2);
    });

    it("an idle claim whose stored due time has passed re-derives the next one from the rows", async () => {
      const later = await pending();
      await waitsUntil(later, T0 + 600_000);
      marks.set(`wake-due:acct:${A.accountId}`, T0 - 1);
      expect((await claim()).kind).toBe("idle");
      await settle();
      expect(due()).toBe(T0 + 600_000);
    });

    it("when nothing is left in the future the stored due time is deleted, and the next idle claim runs no claimable_after query", async () => {
      marks.set(`wake-due:acct:${A.accountId}`, T0 - 1); // passed, and no run waits for a later time
      let connects = 0;
      const realConnect = writerPool.connect.bind(writerPool);
      (writerPool as unknown as { connect: unknown }).connect = (...args: unknown[]) => {
        connects++;
        return (realConnect as (...a: unknown[]) => unknown)(...args);
      };
      try {
        expect((await claim()).kind).toBe("idle");
        await settle();
        expect(due()).toBeUndefined();
        const afterFirst = connects;
        expect((await claim()).kind).toBe("idle");
        const second = connects - afterFirst;
        connects = 0;
        marks.set(`wake-due:acct:${A.accountId}`, T0 - 1);
        expect((await claim()).kind).toBe("idle");
        // The first idle claim (stale due) did one more database round trip than an idle claim with no stored due time.
        expect(connects).toBe(second + 1);
      } finally {
        (writerPool as unknown as { connect: unknown }).connect = realConnect;
      }
    });

    it("a failing cache never changes the claim's answer", async () => {
      setPendingHooks({ store: { get: async () => { throw new Error("down"); }, set: async () => { throw new Error("down"); }, delete: async () => undefined } });
      const id = await pending();
      expect(await claim()).toMatchObject({ kind: "claimed", runId: id });
    });
  });

  describe("claim", () => {
    // D#6 R5b-1 (C38): a run whose own mode is runner_verified is claimable while its repo is on either runner mode, and never on sandbox.
    it("hands a verified run to an eligible runner, its job still saying verified, whether the repo is verified or has moved to runner_local", async () => {
      await admin.query("UPDATE repos SET execution_mode = 'runner_verified' WHERE id = $1", [A.repoId]);
      const id = await pending({ mode: "runner_verified" });
      const first = await claim();
      expect(first).toMatchObject({ kind: "claimed", runId: id, leaseGeneration: 1 });
      expect(first.kind === "claimed" && first.signedJob.job.mode).toBe("verified");
      expect(await row(id)).toMatchObject({ status: "running", runner_id: runner });
      await admin.query("UPDATE repos SET execution_mode = 'runner_local' WHERE id = $1", [A.repoId]);
      const moved = await pending({ mode: "runner_verified" });
      const second = await claim(await newRunner()); // the first runner still holds its job, and one declaring no capacity holds one at a time
      expect(second).toMatchObject({ kind: "claimed", runId: moved });
      expect(second.kind === "claimed" && second.signedJob.job.mode).toBe("verified");
    });

    // D#599 PL-2 (R-599-PL2c, M1): the claim keys on the effective mode of the run item and repo. An item placed on a runner makes a
    // runner_local run on a repo still in sandbox, which stays claimable; the account fence, repo coverage and the other guards stay.
    it("hands a runner_local run for an item placed on a runner, on a sandbox repo, to a covering runner of the same account, and to no other", async () => {
      await admin.query("UPDATE repos SET execution_mode = 'sandbox' WHERE id = $1", [A.repoId]);
      const id = await pending({ mode: "runner_local", workItemId: await item("runner") });
      const other = await seedAccount(admin, randomUUID());
      const stranger = await insertRunner(admin, other.accountId, other.userId, { credentialMode: "api_key" });
      await admin.query("UPDATE runners SET allowed_repo_ids = $2::uuid[], allowed_roles = $3::text[] WHERE id = $1", [stranger, [other.repoId, A.repoId], ["executor", "code-reviewer"]]);
      expect((await facade.claimRunnerRun({ pipelineRuns: true, accountId: other.accountId, runnerId: stranger })).kind).toBe("idle"); // another account's runner
      const elsewhere = await newRunner({ repos: [randomUUID()] });
      expect((await claim(elsewhere)).kind).toBe("idle"); // a runner that does not cover the repo
      expect((await row(id)).status).toBe("pending");
      expect(await claim()).toMatchObject({ kind: "claimed", runId: id });
      expect(await row(id)).toMatchObject({ status: "running", runner_id: runner });
    });

    it("never hands a runner a run whose recorded mode is sandbox, whatever its repo's mode", async () => {
      const id = await pending({ mode: "sandbox" });
      expect((await claim()).kind).toBe("idle");
      await admin.query("UPDATE repos SET execution_mode = 'sandbox' WHERE id = $1", [A.repoId]);
      expect((await claim()).kind).toBe("idle");
      expect((await row(id)).status).toBe("pending");
    });

    it("still refuses a placed runner_local run on a sandbox repo when the repository is not private", async () => {
      await admin.query("UPDATE repos SET execution_mode = 'sandbox' WHERE id = $1", [A.repoId]);
      const id = await pending({ mode: "runner_local", workItemId: await item("runner") });
      visibility = "public";
      expect((await claim()).kind).toBe("idle");
      expect((await row(id)).status).not.toBe("running"); // never handed out; the claim's visibility guard ends it
    });

    // M1 (CWE-362): the backstop for a repo switched off a runner while a run was being created, and for an item moved to the cloud.
    it("hands out nothing for a verified run whose repo is on sandbox", async () => {
      const id = await pending({ mode: "runner_verified" });
      await admin.query("UPDATE repos SET execution_mode = 'sandbox' WHERE id = $1", [A.repoId]);
      expect((await claim()).kind).toBe("idle");
      expect((await row(id)).status).toBe("pending");
    });

    it("hands out nothing for a runner_local run with no placement once its repo is on sandbox, but a move between the runner modes still hands it out", async () => {
      const id = await pending({ mode: "runner_local", workItemId: await item(null) });
      await admin.query("UPDATE repos SET execution_mode = 'sandbox' WHERE id = $1", [A.repoId]);
      expect((await claim()).kind).toBe("idle");
      await admin.query("UPDATE repos SET execution_mode = 'runner_verified' WHERE id = $1", [A.repoId]);
      expect(await claim()).toMatchObject({ kind: "claimed", runId: id });
    });

    it("hands out a run for an item placed on a runner on a sandbox repo, and nothing once the item is placed in the cloud", async () => {
      await admin.query("UPDATE repos SET execution_mode = 'sandbox' WHERE id = $1", [A.repoId]);
      const wi = await item("runner");
      const id = await pending({ mode: "runner_local", workItemId: wi });
      await admin.query("UPDATE work_items SET placement = 'cloud' WHERE id = $1", [wi]);
      expect((await claim()).kind).toBe("idle");
      expect((await row(id)).status).toBe("pending");
      await admin.query("UPDATE work_items SET placement = 'runner' WHERE id = $1", [wi]);
      expect(await claim()).toMatchObject({ kind: "claimed", runId: id });
    });

    it("hands out nothing for a pending runner run whose item moved to the cloud on a repo that is on a runner", async () => {
      const id = await pending({ mode: "runner_local", workItemId: await item("cloud") });
      expect((await claim()).kind).toBe("idle");
      expect((await row(id)).status).toBe("pending");
    });

    it("a verified run for an item placed on a runner is not handed out while its repo is on sandbox (consent was withdrawn)", async () => {
      await admin.query("UPDATE repos SET execution_mode = 'sandbox' WHERE id = $1", [A.repoId]);
      const id = await pending({ mode: "runner_verified", workItemId: await item("runner") });
      expect((await claim()).kind).toBe("idle");
      expect((await row(id)).status).toBe("pending");
    });

    it("race: a run inserted AFTER the switch to sandbox (from a read made before it) is never claimed", async () => {
      await admin.query("UPDATE repos SET execution_mode = 'sandbox' WHERE id = $1", [A.repoId]); // the switch commits first, with nothing pending to cancel
      const late = await pending({ mode: "runner_local" }); // then the dispatch that read the old side inserts its row
      const lateVerified = await pending({ mode: "runner_verified" });
      expect((await claim()).kind).toBe("idle");
      expect((await claim(await newRunner())).kind).toBe("idle");
      for (const id of [late, lateVerified]) expect((await row(id)).status).toBe("pending"); // the sweep cancels them (runnerQueueSweep.pg.test.ts)
    });

    it("hands out a pending run: running, this runner, generation 1, lease 90 s, one status event", async () => {
      const id = await pending();
      const result = await claim();
      expect(result).toMatchObject({ kind: "claimed", runId: id, leaseGeneration: 1 });
      const r = await row(id);
      expect(r).toMatchObject({ status: "running", runner_id: runner, lease_generation: 1 });
      expect(r.started_at).not.toBeNull();
      expect(r.lease_expires_at.getTime()).toBe(T0 + 90_000);
      expect((await statusEvents(id)).map((e) => e.payload)).toEqual([{ from: "pending", to: "running" }]);
      expect(result.kind === "claimed" && result.signedJob.job.run_id).toBe(id);
    });

    it("never gives one run to two concurrent claimers", async () => {
      const id = await pending();
      const second = await newRunner();
      const results = await Promise.all([claim(runner), claim(second)]);
      expect(results.filter((r) => r.kind === "claimed")).toHaveLength(1);
      expect((await row(id)).lease_generation).toBe(1);
    });

    it("hands out nothing while the account already has the plan's limit of running runner runs", async () => {
      // The figure is the runner plan's (the public fixture's here), read through the one limits function: N claims succeed and the (N+1)th gets no run.
      const limit = runnerLimitsFor('runner').maxConcurrentRunnerJobs;
      expect(limit).toBeGreaterThan(0);
      const ids: string[] = [];
      for (let i = 0; i <= limit; i++) ids.push(await pending({ createdAt: T0 - 9000 + i }));
      // One runner holds one job at a time when it declares no capacity, so each claim comes from its own runner.
      for (let i = 0; i < limit; i++) expect(await claim(await newRunner()), ids[i]).toMatchObject({ kind: "claimed", runId: ids[i] });
      expect((await claim(await newRunner())).kind).toBe("idle");
      expect((await row(ids[limit]!)).status).toBe("pending");
    });

    it("answers retry_after 60 with nothing queued and 5 to 15 with work queued that it cannot take", async () => {
      expect(await claim()).toEqual({ kind: "idle", retryAfter: 60 });
      await pending({ repoId: A.repoId, role: "debater" }); // a role this runner may not run
      expect(await claim()).toEqual({ kind: "idle", retryAfter: 5 });
      const range = createRunnerClaimFacade(writerPool, { visibility: { visibility: async () => "private" }, now: () => clock });
      for (let i = 0; i < 20; i++) {
        const r = await range.claimRunnerRun({ pipelineRuns: true, accountId: A.accountId, runnerId: runner });
        expect(r.kind === "idle" && r.retryAfter >= 5 && r.retryAfter <= 15).toBe(true);
      }
    });

    it("respects the runner's repos and roles and the runner-eligible set (the repo's mode no longer matters, R-599-PL2c)", async () => {
      const other = await newRunner({ repos: [randomUUID()] });
      const outsider = await newRunner({ roles: ["not-a-role"] });
      const id = await pending();
      for (const r of [other, outsider]) expect((await claim(r)).kind, r).toBe("idle");
      await admin.query("UPDATE repos SET execution_mode = 'runner_local' WHERE id = $1", [A.repoId]);
      expect(RUNNER_ELIGIBLE_ROLES).toContain("code-reviewer");
      expect((await claim()).kind).toBe("claimed");
      expect((await row(id)).status).toBe("running");
    });

    describe("allowed_roles (C21 section 3)", () => {
      it("an empty allowed_roles means every runner-eligible role: a fresh runner claims each of them", async () => {
        const fresh = await newRunner({ roles: [] });
        expect((await admin.query("SELECT allowed_roles FROM runners WHERE id = $1", [fresh])).rows[0].allowed_roles).toEqual([]);
        // D#483 S4-b2c: the claim verifier also needs the capability on the runner's latest hello (its own tests are below).
        await capable(fresh, ["proposal_verifier", "discovery_analyst", "browser_chrome_v1", "survey_v1", "ux_designer_v1", "researcher_web_v1"]);
        for (const role of RUNNER_ELIGIBLE_ROLES) {
          const id = await pending({ role });
          // D#845 ON-10b1: a survey is offered only to the machine its repo is placed on, with its setup waiting for exactly this run.
          if (role === "project-surveyor") {
            await admin.query("DELETE FROM project_placements WHERE account_id = $1 AND (repo_id = $2 OR runner_id = $3)", [A.accountId, A.repoId, fresh]);
            await admin.query("INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')", [A.repoId, A.accountId, fresh]);
            await admin.query("INSERT INTO project_setups (id, account_id, repo_id, kind, phase, created_by, survey_run_id) VALUES ($1, $2, $3, 'existing', 'survey', $4, $5)", [randomUUID(), A.accountId, A.repoId, A.userId, id]);
            await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'run.input', $3::jsonb)", [A.accountId, id, JSON.stringify({ meta: { survey_runner_id: fresh } })]);
          }
          const result = await claim(fresh);
          expect(result, role).toMatchObject({ kind: "claimed", runId: id });
          // The account's one slot is free again for the next role.
          await admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE id = $1", [id]);
        }
      });

      // D#483 S4-b2c: the claim verifier is offered only to a runner whose latest hello advertised `proposal_verifier`.
      it("a capability-gated role: a runner without the capability is not offered it, one with it is, and losing it on a later hello takes it away", async () => {
        const plain = await newRunner({ roles: [] });
        const id = await pending({ role: "proposal-verifier", mode: "runner_verified" });
        await admin.query("UPDATE repos SET execution_mode = 'runner_verified' WHERE id = $1", [A.repoId]);
        expect((await claim(plain)).kind).toBe("idle");
        expect((await row(id)).status).toBe("pending");
        // A runner of the same account that does advertise it takes the run.
        const updated = await newRunner({ roles: [] });
        await capable(updated, ["proposal_verifier"]);
        expect(await claim(updated)).toMatchObject({ kind: "claimed", runId: id });
        // A downgrade: a later hello with no capability rewrites the row, and the next verifier run is not offered to it.
        await capable(updated, []);
        await admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE id = $1", [id]);
        const next = await pending({ role: "proposal-verifier", mode: "runner_verified" });
        expect((await claim(updated)).kind).toBe("idle");
        expect((await row(next)).status).toBe("pending");
      });

      // D#483 S4-f4 (C25-f4-3, claim step): the discovery analyst is gated by its own capability, not by the verifier's.
      it("the discovery analyst is offered only to a runner whose latest hello advertised discovery_analyst, and the verifier's capability does not stand in for it", async () => {
        await admin.query("UPDATE repos SET execution_mode = 'runner_verified' WHERE id = $1", [A.repoId]);
        const id = await pending({ role: "discovery-analyst", mode: "runner_verified" });
        const verifierOnly = await newRunner({ roles: [] });
        await capable(verifierOnly, ["proposal_verifier"]);
        const none = await newRunner({ roles: [] });
        expect((await claim(none)).kind).toBe("idle");
        expect((await claim(verifierOnly)).kind).toBe("idle");
        expect((await row(id)).status).toBe("pending");
        const analyst = await newRunner({ roles: [] });
        await capable(analyst, ["discovery_analyst"]);
        expect(await claim(analyst)).toMatchObject({ kind: "claimed", runId: id });
        // The capability withdrawn on a later hello: the next analyst run is not offered to it.
        await capable(analyst, []);
        await admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE id = $1", [id]);
        const next = await pending({ role: "discovery-analyst", mode: "runner_verified" });
        expect((await claim(analyst)).kind).toBe("idle");
        expect((await row(next)).status).toBe("pending");
      });

      // Bug 135: the UX designer seat is gated by `ux_designer_v1`. A runner built before the role parses the claim reply strictly and would fail the whole reply on such a job (`invalid_reply`),
      // so the cloud never offers it to a runner that did not list the capability, and the other gated roles' capabilities do not stand in for it.
      it.each([["ux-designer", "ux_designer_v1"], ["researcher", "researcher_web_v1"]] as const)("the %s seat is offered only to a runner whose latest hello advertised %s; no other role's capability stands in for it, and losing it on a later hello takes it away", async (ROLE, CAP) => {
        const id = await pending({ role: ROLE });
        const older = await newRunner({ roles: [] });
        await capable(older, ["proposal_verifier", "discovery_analyst", "survey_v1", "engine_token_login_v1", ...(ROLE === "researcher" ? ["ux_designer_v1"] : ["researcher_web_v1"])]);
        const none = await newRunner({ roles: [] });
        expect((await claim(none)).kind).toBe("idle");
        expect((await claim(older)).kind).toBe("idle");
        expect((await row(id)).status).toBe("pending");
        const updated = await newRunner({ roles: [] });
        await capable(updated, [CAP]);
        expect(await claim(updated)).toMatchObject({ kind: "claimed", runId: id });
        await capable(updated, []);
        await admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE id = $1", [id]);
        const next = await pending({ role: ROLE });
        expect((await claim(updated)).kind).toBe("idle");
        expect((await row(next)).status).toBe("pending");
      });

      // D#749 V2a: the deploy verifier is a browser job, gated by browser_chrome_v1 alone, and a runner holds one at a time whatever capacity it declares.
      it("the deploy verifier is offered only to a runner whose latest hello advertised browser_chrome_v1; deploy_order_v1 and the verifier's capability do not stand in for it", async () => {
        const id = await pending({ role: "deploy-verifier" });
        const orderOnly = await newRunner({ roles: [] });
        await capable(orderOnly, ["deploy_order_v1", "proposal_verifier"]);
        const none = await newRunner({ roles: [] });
        expect((await claim(none)).kind).toBe("idle");
        expect((await claim(orderOnly)).kind).toBe("idle");
        expect((await row(id)).status).toBe("pending");
        const browser = await newRunner({ roles: [] });
        await capable(browser, ["browser_chrome_v1"]);
        expect(await claim(browser)).toMatchObject({ kind: "claimed", runId: id });
        // Withdrawn on a later hello: the next one is not offered to it.
        await capable(browser, []);
        await admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE id = $1", [id]);
        const next = await pending({ role: "deploy-verifier" });
        expect((await claim(browser)).kind).toBe("idle");
        expect((await row(next)).status).toBe("pending");
      });

      // D#749 V2c-1: the capability a deploy verifier job needs is the one of its own signed browser method; the role alone is not enough, and neither is the other method's capability.
      it("a deploy verifier job is offered only to a runner that lists the capability of its signed method: playwright_runner needs browser_playwright_v1, chrome_runner needs browser_chrome_v1", async () => {
        const chromeJob = await pending({ role: "deploy-verifier", browserMethod: "chrome_runner", createdAt: T0 - 5000 });
        const playwrightJob = await pending({ role: "deploy-verifier", browserMethod: "playwright_runner", createdAt: T0 - 4000 });
        const chromeOnly = await newRunner({ roles: [] });
        await capable(chromeOnly, ["browser_chrome_v1"]);
        const playwrightOnly = await newRunner({ roles: [] });
        await capable(playwrightOnly, ["browser_playwright_v1"]);
        const noBrowser = await newRunner({ roles: [] });
        await capable(noBrowser, ["deploy_order_v1", "proposal_verifier"]);
        // A runner with neither browser capability sees neither job; the playwright job is not the chrome runner's even though it is the older job's neighbour.
        expect((await claim(noBrowser)).kind).toBe("idle");
        expect(await claim(playwrightOnly)).toMatchObject({ kind: "claimed", runId: playwrightJob });
        expect((await row(chromeJob)).status).toBe("pending");
        expect((await claim(playwrightOnly)).kind).toBe("idle");
        expect(await claim(chromeOnly)).toMatchObject({ kind: "claimed", runId: chromeJob });
        expect((await row(playwrightJob)).runner_id).toBe(playwrightOnly);
      });

      it("a runner that lists both browser capabilities takes either method's job, and a job that names a method the cloud does not know is offered to nobody", async () => {
        // (The unknown-method job is stored as the signer would never write it; the claim's query and its parse both leave it.)
        const both = await newRunner({ roles: [] });
        await capable(both, ["browser_chrome_v1", "browser_playwright_v1"]);
        // A method the cloud does not know (stored bytes that no signer would produce) matches no capability: the query leaves it, and it is the oldest job here.
        const odd = await pending({ role: "deploy-verifier", createdAt: T0 - 5000, rawMethod: "playwright_sandbox" });
        expect((await claim(both)).kind).toBe("idle");
        expect((await row(odd)).status).toBe("pending");
        const playwrightJob = await pending({ role: "deploy-verifier", browserMethod: "playwright_runner" });
        expect(await claim(both)).toMatchObject({ kind: "claimed", runId: playwrightJob });
        await admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE id = $1", [playwrightJob]);
        const chromeJob = await pending({ role: "deploy-verifier", browserMethod: "chrome_runner", createdAt: T0 - 3000 });
        expect(await claim(both)).toMatchObject({ kind: "claimed", runId: chromeJob });
      });

      it("a runner's other jobs are untouched by the method gate: a job with no browser method is claimed by a runner with no browser capability", async () => {
        const plain = await newRunner({ roles: [] });
        await capable(plain, []);
        const id = await pending({ role: "executor" });
        expect(await claim(plain)).toMatchObject({ kind: "claimed", runId: id });
      });

      it("a runner holds one browser job at a time, however much capacity it declares: two concurrent claims give exactly one, and a second after the first still waits", async () => {
        const wide = { light: { limit: 4, in_use: 0 }, heavy: { limit: 4, in_use: 0 }, limited_by: null } as const;
        const browser = await newRunner({ roles: [] });
        await capable(browser, ["browser_chrome_v1"]);
        const first = await pending({ role: "deploy-verifier", createdAt: T0 - 5000 });
        const second = await pending({ role: "deploy-verifier", createdAt: T0 - 4000 });
        const results = await Promise.all([facade.claimRunnerRun({ pipelineRuns: true, accountId: A.accountId, runnerId: browser, capacity: wide }), facade.claimRunnerRun({ pipelineRuns: true, accountId: A.accountId, runnerId: browser, capacity: wide })]);
        expect(results.filter((r) => r.kind === "claimed")).toHaveLength(1);
        const running = (await admin.query("SELECT id FROM agent_runs WHERE runner_id = $1 AND status = 'running' AND role = 'deploy-verifier'", [browser])).rows;
        expect(running).toHaveLength(1);
        expect((await facade.claimRunnerRun({ pipelineRuns: true, accountId: A.accountId, runnerId: browser, capacity: wide })).kind).toBe("idle");
        // Another job class is not held back by the browser job, and the next browser job goes once the first has ended.
        const reviewer = await pending({ role: "code-reviewer" });
        const other = await newRunner({ roles: ["code-reviewer"] });
        expect(await claim(other)).toMatchObject({ kind: "claimed", runId: reviewer });
        await admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE id = $1", [running[0]!.id]);
        const again = await facade.claimRunnerRun({ pipelineRuns: true, accountId: A.accountId, runnerId: browser, capacity: wide });
        expect(again.kind).toBe("claimed");
        expect([first, second]).toContain(again.kind === "claimed" ? again.runId : "");
      });

      // D#749 V3a: the test above makes both claims reach for the SAME run first, so the row lock decides. Here the two claims pick DIFFERENT browser runs (each one's candidate read
      // happened while the runner held none), so only the count made under the account's claim lock can stop the second: this is the test of that count.
      it("two concurrent claims of one runner that picked DIFFERENT browser runs give exactly one: the in-lock browser count stops the second, not the row lock", async () => {
        const wide = { light: { limit: 4, in_use: 0 }, heavy: { limit: 4, in_use: 0 }, limited_by: null } as const;
        const browser = await newRunner({ roles: [] });
        await capable(browser, ["browser_chrome_v1"]);
        const first = await pending({ role: "deploy-verifier", createdAt: T0 - 5000 });
        const second = await pending({ role: "deploy-verifier", createdAt: T0 - 4000 });
        // Only `first` is claimable while claim one reads its candidates; then `second` alone is while claim two reads its own.
        const later = "now() + interval '1 hour'";
        await admin.query(`UPDATE agent_runs SET claimable_after = ${later} WHERE id = $1`, [second]);
        const defer = (): { promise: Promise<void>; resolve: () => void } => {
          let resolve!: () => void;
          const promise = new Promise<void>((r) => (resolve = r));
          return { promise, resolve };
        };
        const gates = [defer(), defer()];
        const picked = [defer(), defer()];
        const via = (n: 0 | 1) => createRunnerClaimFacade(writerPool, { visibility: { visibility: async () => { picked[n]!.resolve(); await gates[n]!.promise; return "private"; } }, now: () => clock, randomBetween: (min) => min });
        const one = via(0).claimRunnerRun({ pipelineRuns: true, accountId: A.accountId, runnerId: browser, capacity: wide });
        await picked[0]!.promise;
        await admin.query(`UPDATE agent_runs SET claimable_after = ${later} WHERE id = $1`, [first]);
        await admin.query(`UPDATE agent_runs SET claimable_after = NULL WHERE id = $1`, [second]);
        const two = via(1).claimRunnerRun({ pipelineRuns: true, accountId: A.accountId, runnerId: browser, capacity: wide });
        await picked[1]!.promise;
        // Both have chosen (one: first, two: second) and neither holds a lease yet. Both runs are claimable again (the database refuses a claim of one held back), and both go to claim.
        await admin.query("UPDATE agent_runs SET claimable_after = NULL WHERE id = ANY($1::uuid[])", [[first, second]]);
        gates[0]!.resolve();
        gates[1]!.resolve();
        const results = await Promise.all([one, two]);
        expect(results.filter((r) => r.kind === "claimed")).toHaveLength(1);
        const running = (await admin.query("SELECT id FROM agent_runs WHERE runner_id = $1 AND status = 'running' AND role = 'deploy-verifier'", [browser])).rows;
        expect(running).toHaveLength(1);
        expect([first, second]).toContain(running[0]!.id);
        // The loser was left pending, untouched.
        const other = running[0]!.id === first ? second : first;
        expect((await row(other)).status).toBe("pending");
        expect((await row(other)).runner_id).toBeNull();
      });

      it("a capability-gated role: a runner without the capability still claims every other role", async () => {
        const plain = await newRunner({ roles: [] });
        const id = await pending({ role: "code-reviewer" });
        expect(await claim(plain)).toMatchObject({ kind: "claimed", runId: id });
      });

      it("a non-empty allowed_roles narrows the set: { executor } claims no reviewer run", async () => {
        const executorOnly = await newRunner({ roles: ["executor"] });
        const reviewer = await pending({ role: "code-reviewer" });
        expect((await claim(executorOnly)).kind).toBe("idle");
        expect((await row(reviewer)).status).toBe("pending");
        const executor = await pending({ role: "executor", createdAt: T0 - 1000 });
        expect(await claim(executorOnly)).toMatchObject({ kind: "claimed", runId: executor });
      });

      it("a role outside the eligible set is never claimed, whether allowed_roles is empty or names it", async () => {
        // The job schema admits only eligible roles, so the run's own role column is what differs from the job here.
        expect(RUNNER_ELIGIBLE_ROLES as readonly string[]).not.toContain("tester");
        const empty = await newRunner({ roles: [] });
        const naming = await newRunner({ roles: ["tester"] });
        const id = await pending({ role: "executor", columnRole: "tester" });
        expect((await claim(empty)).kind).toBe("idle");
        expect((await claim(naming)).kind).toBe("idle");
        expect((await row(id)).status).toBe("pending");
      });
    });

    it("binds a subscription runner to runs its registrant started or approved; an api_key runner needs no approval", async () => {
      const teammate = await user();
      const sub = await newRunner({ mode: "subscription" });
      const id = await pending({ initiatedBy: teammate });
      expect((await claim(sub)).kind).toBe("idle");
      await admin.query("UPDATE agent_runs SET approved_by = $2 WHERE id = $1", [id, A.userId]);
      expect(await claim(sub)).toMatchObject({ kind: "claimed", runId: id });
      const id2 = await pending({ initiatedBy: teammate });
      // The first run still holds the account's one slot; finish it so the api_key runner can show the other half.
      await admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE id = $1", [id]);
      expect(await claim(runner)).toMatchObject({ kind: "claimed", runId: id2 });
    });

    it("fails a run whose repo is public, or whose visibility is unknown, instead of handing it out", async () => {
      const a = await pending();
      visibility = "public";
      expect((await claim()).kind).toBe("idle");
      expect((await row(a)).status).toBe("failed");
      expect((await statusEvents(a)).map((e) => e.payload)).toEqual([{ from: "pending", to: "failed", failureReason: "public_repo" }]);
      const b = await pending();
      visibility = "unknown";
      expect((await claim()).kind).toBe("idle");
      expect((await statusEvents(b)).map((e) => e.payload)).toEqual([{ from: "pending", to: "failed", failureReason: "repo_visibility_unknown" }]);
    });

    // D#845 ON-10e1: the claim's public-repo gate. The survey role on a survey task is the one public job, offered only to a runner that lists survey_public_v1.
    describe("a public survey (D#845 ON-10e1)", () => {
      async function surveyOn(runnerId: string, o: { isPrivate: boolean }): Promise<string> {
        const id = await pending({ role: "project-surveyor", isPrivate: o.isPrivate });
        await admin.query("DELETE FROM project_setups WHERE account_id = $1 AND repo_id = $2", [A.accountId, A.repoId]);
        await admin.query("DELETE FROM project_placements WHERE account_id = $1 AND (repo_id = $2 OR runner_id = $3)", [A.accountId, A.repoId, runnerId]);
        await admin.query("INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')", [A.repoId, A.accountId, runnerId]);
        await admin.query("INSERT INTO project_setups (id, account_id, repo_id, kind, phase, created_by, survey_run_id) VALUES ($1, $2, $3, 'existing', 'survey', $4, $5)", [randomUUID(), A.accountId, A.repoId, A.userId, id]);
        await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'run.input', $3::jsonb)", [A.accountId, id, JSON.stringify({ meta: { survey_runner_id: runnerId } })]);
        return id;
      }

      it("goes to a runner that lists survey_public_v1 and never to one that lists only survey_v1, which keeps the job pending", async () => {
        const old = await newRunner({ roles: [] });
        await capable(old, ["survey_v1"]);
        const id = await surveyOn(old, { isPrivate: false });
        visibility = "public";
        expect((await claim(old)).kind).toBe("idle");
        expect((await row(id)).status).toBe("pending");
        await capable(old, ["survey_v1", "survey_public_v1"]);
        expect(await claim(old)).toMatchObject({ kind: "claimed", runId: id });
      });

      it("is failed, not handed out, when the repo reads unknown, and when it is public but the job was signed private", async () => {
        const fresh = await newRunner({ roles: [] });
        await capable(fresh, ["survey_v1", "survey_public_v1"]);
        const id = await surveyOn(fresh, { isPrivate: false });
        visibility = "unknown";
        expect((await claim(fresh)).kind).toBe("idle");
        expect((await statusEvents(id)).map((e) => e.payload)).toEqual([{ from: "pending", to: "failed", failureReason: "repo_visibility_unknown" }]);
        const second = await surveyOn(fresh, { isPrivate: true });
        visibility = "public";
        expect((await claim(fresh)).kind).toBe("idle");
        expect((await statusEvents(second)).map((e) => e.payload)).toEqual([{ from: "pending", to: "failed", failureReason: "public_repo" }]);
      });

      it("a stored job of any other role that names a public repo is never claimed, whatever the runner lists", async () => {
        const fresh = await newRunner({ roles: [] });
        await capable(fresh, ["survey_v1", "survey_public_v1", "proposal_verifier", "discovery_analyst", "browser_chrome_v1"]);
        const id = await pending({ rawPublic: true });
        visibility = "public";
        expect((await claim(fresh)).kind).toBe("idle");
        expect((await row(id)).status).toBe("pending");
      });
    });

    // D#893: the run-kind gate. An account without the pipeline surface is handed runs of an engine kind (a survey) and nothing else; the gate is on the START only.
    describe("the run-kind gate (D#893)", () => {
      /** Places the repo on `runnerId` and makes its setup wait for exactly run `id`, the survey's own claim condition. */
      async function awaitSurvey(id: string, runnerId: string): Promise<void> {
        await admin.query("DELETE FROM project_setups WHERE account_id = $1 AND repo_id = $2", [A.accountId, A.repoId]);
        await admin.query("DELETE FROM project_placements WHERE account_id = $1 AND (repo_id = $2 OR runner_id = $3)", [A.accountId, A.repoId, runnerId]);
        await admin.query("INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')", [A.repoId, A.accountId, runnerId]);
        await admin.query("INSERT INTO project_setups (id, account_id, repo_id, kind, phase, created_by, survey_run_id) VALUES ($1, $2, $3, 'existing', 'survey', $4, $5)", [randomUUID(), A.accountId, A.repoId, A.userId, id]);
        await admin.query("INSERT INTO run_events (account_id, run_id, seq, kind, payload) VALUES ($1, $2, 1, 'run.input', $3::jsonb)", [A.accountId, id, JSON.stringify({ meta: { survey_runner_id: runnerId } })]);
      }
      const withSurfaces = (runnerId: string, pipelineRuns: boolean) => facade.claimRunnerRun({ accountId: A.accountId, runnerId, pipelineRuns });

      it("hands a pipeline run to an account that has the surface and to nobody else", async () => {
        const job = await pending();
        expect((await withSurfaces(runner, false)).kind).toBe("idle");
        expect(await row(job)).toMatchObject({ status: "pending", runner_id: null });
        expect(await statusEvents(job)).toEqual([]);
        expect(await withSurfaces(runner, true)).toMatchObject({ kind: "claimed", runId: job });
      });

      it("an engine-only runner with only stranded pipeline runs queued gets the idle poll (60 s), not the short queued one", async () => {
        const stranded = await pending();
        expect(await withSurfaces(runner, false)).toEqual({ kind: "idle", retryAfter: 60 });
        expect(await row(stranded)).toMatchObject({ status: "pending" });
        expect(await withSurfaces(runner, true)).toMatchObject({ kind: "claimed", runId: stranded });
      });

      it("refuses every cloud-only role by name, and only the survey role on a survey task is an engine kind", () => {
        for (const role of RUNNER_ELIGIBLE_ROLES) expect(isEngineRun(role, "implement"), role).toBe(false);
        for (const role of RUNNER_ELIGIBLE_ROLES) expect(isEngineRun(role, "survey"), role).toBe(role === "project-surveyor");
        expect(isEngineRun("not-a-role", "survey")).toBe(false);
        expect(ENGINE_RUN_ROLES).toEqual(["project-surveyor"]);
      });

      it("still hands the engine's survey to an account without the pipeline surface, and leaves the older executor run pending", async () => {
        const machine = await newRunner({ roles: [] });
        await capable(machine, ["survey_v1"]);
        const older = await pending({ createdAt: T0 - 9000 });
        const survey = await pending({ role: "project-surveyor", createdAt: T0 - 1000 });
        await awaitSurvey(survey, machine);
        expect(await withSurfaces(machine, false)).toMatchObject({ kind: "claimed", runId: survey });
        expect(await row(older)).toMatchObject({ status: "pending", runner_id: null });
        expect((await withSurfaces(machine, false)).kind).toBe("idle");
        expect(await row(older)).toMatchObject({ status: "pending", runner_id: null });
      });

      it("narrows the candidate query itself, so more cloud-only runs than one poll looks at never starve the survey behind them", async () => {
        const machine = await newRunner({ roles: [] });
        await capable(machine, ["survey_v1"]);
        const queue: string[] = [];
        for (let i = 0; i < 7; i++) queue.push(await pending({ createdAt: T0 - 90_000 + i }));
        const survey = await pending({ role: "project-surveyor", createdAt: T0 - 1000 });
        await awaitSurvey(survey, machine);
        expect(await withSurfaces(machine, false)).toMatchObject({ kind: "claimed", runId: survey });
        for (const id of queue) expect((await row(id)).status).toBe("pending");
      });

      it("checks the signed job too: a stored run whose column says survey but whose job is an executor's is never handed to an account without the pipeline surface", async () => {
        const machine = await newRunner({ roles: [] });
        await capable(machine, ["survey_v1"]);
        const disguised = await pending({ role: "executor", columnRole: "project-surveyor" });
        await awaitSurvey(disguised, machine);
        expect((await withSurfaces(machine, false)).kind).toBe("idle");
        expect(await row(disguised)).toMatchObject({ status: "pending", runner_id: null });
      });
    });

    it("prefers the runner that ran the parent run, and skips a job past its expiry", async () => {
      const parentRunner = await newRunner();
      const parent = await pending();
      await admin.query("UPDATE agent_runs SET status = 'failed', runner_id = $2, lease_generation = 1 WHERE id = $1", [parent, parentRunner]);
      const older = await pending({ createdAt: T0 - 9000 });
      const child = await pending({ parent, createdAt: T0 - 1000 });
      expect(await claim(parentRunner)).toMatchObject({ kind: "claimed", runId: child });
      await admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE id = $1", [child]);
      await admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE id = $1", [older]);
      const stale = await pending({ expiresAt: T0 - 1 });
      expect((await claim()).kind).toBe("idle");
      expect((await row(stale)).status).toBe("pending");
    });

    it("refuses a revoked or unknown runner", async () => {
      await admin.query("UPDATE runners SET revoked_at = now() WHERE id = $1", [runner]);
      await expect(claim()).rejects.toBeInstanceOf(RunActionRefusedError);
      await expect(claim(randomUUID())).rejects.toBeInstanceOf(RunActionRefusedError);
    });
  });

  describe("the lease fence", () => {
    it("a heartbeat extends the lease to 90 s from now", async () => {
      const id = await pending();
      const g = await claimed(id);
      clock = T0 + 60_000;
      expect(await hb(id, g)).toEqual({ verdict: "ok", leaseExpiresAt: new Date(T0 + 150_000) });
      expect((await row(id)).lease_expires_at.getTime()).toBe(T0 + 150_000);
    });

    it("a wrong generation or a wrong runner is stale and writes nothing", async () => {
      const id = await pending();
      const g = await claimed(id);
      const before = await row(id);
      const other = await newRunner();
      expect(await hb(id, g + 1)).toEqual({ verdict: "stale", reason: "stale_generation" });
      expect(await hb(id, g - 1)).toEqual({ verdict: "stale", reason: "stale_generation" });
      expect(await hb(id, g, other)).toEqual({ verdict: "stale", reason: "stale_generation" });
      expect(await hb(randomUUID(), g)).toEqual({ verdict: "unknown", reason: "stale_generation" });
      expect(await row(id)).toEqual(before);
    });

    it("the lease is lost AT lease_expires_at, with no sweep run, and an expired lease is never revived", async () => {
      const id = await pending();
      const g = await claimed(id);
      clock = T0 + 90_000 - 1;
      expect(await hb(id, g)).toMatchObject({ verdict: "ok" }); // 1 ms before: held (and extended)
      clock = T0 + 90_000 - 1 + 90_000;
      expect(await hb(id, g)).toEqual({ verdict: "expired", reason: "lease_expired" }); // exactly at the end: lost
      const after = await row(id);
      expect(after.lease_expires_at.getTime()).toBe(T0 + 90_000 - 1 + 90_000);
      clock += 1;
      expect(await hb(id, g)).toEqual({ verdict: "expired", reason: "lease_expired" });
      expect((await row(id)).lease_expires_at).toEqual(after.lease_expires_at);
      expect((await row(id)).status).toBe("running");
    });

    it("a run past the plan's wall clock from its start is answered wall_clock", async () => {
      const id = await pending();
      const g = await claimed(id);
      const started = (await row(id)).started_at.getTime();
      await admin.query("UPDATE agent_runs SET lease_expires_at = to_timestamp($2 / 1000.0) WHERE id = $1", [id, started + 3 * 3_600_000]);
      const wall = runnerLimitsFor('runner').maxRunWallClockMs;
      clock = started + wall - 1;
      expect(await hb(id, g)).toMatchObject({ verdict: "ok" });
      clock = started + wall + 1; // started_at has microseconds; getTime() truncates them
      expect(await hb(id, g)).toEqual({ verdict: "wall_clock", reason: "wall_clock_limit" });
    });

    it("a finished, cancelled or revoked-runner run is not held", async () => {
      const id = await pending();
      const g = await claimed(id);
      await admin.query("UPDATE runners SET revoked_at = now() WHERE id = $1", [runner]);
      expect(await hb(id, g)).toEqual({ verdict: "revoked", reason: "run_terminal" });
      await admin.query("UPDATE agent_runs SET status = 'cancelled' WHERE id = $1", [id]);
      expect(await hb(id, g)).toEqual({ verdict: "not_running", reason: "run_terminal" });
    });
  });

  describe("events", () => {
    const ev = (seq: number, extra: object = {}) => ({ seq, ts: "2026-10-10T12:00:00.000Z", type: "tool_use" as const, tool_name: "Edit", ...extra });
    const send = (id: string, g: number, list: object[]) => facade.ingestRunnerEvents({ accountId: A.accountId, runnerId: runner, runId: id, leaseGeneration: g, events: list as never });

    it("stores a batch, keyed by the runner's seq, and extends the lease", async () => {
      const id = await pending();
      const g = await claimed(id);
      clock = T0 + 30_000;
      expect(await send(id, g, [ev(0), ev(1, { file_path: "src/a.ts" })])).toEqual({ outcome: "accepted", stored: 2, duplicates: 0, conflicts: 0, ended: null, leaseExpiresAt: new Date(T0 + 120_000) });
      expect((await events(id, "runner.event")).map((e) => e.runner_seq)).toEqual(["0", "1"]);
      expect((await row(id)).lease_expires_at.getTime()).toBe(T0 + 120_000);
    });

    it("answers a batch that starts at or below the last accepted seq with seq_not_increasing, naming it, and stores nothing", async () => {
      const id = await pending();
      const g = await claimed(id);
      await send(id, g, [ev(0), ev(1)]);
      const lease = (await row(id)).lease_expires_at;
      clock = T0 + 10_000;
      expect(await send(id, g, [ev(1)])).toEqual({ outcome: "seq_not_increasing", lastAcceptedSeq: 1 });
      expect(await send(id, g, [ev(0), ev(1), ev(2)])).toEqual({ outcome: "seq_not_increasing", lastAcceptedSeq: 1 });
      expect(await events(id, "runner.event")).toHaveLength(2);
      expect((await row(id)).lease_expires_at).toEqual(lease);
      // The recovery the reply exists for: drop what is at or below the number and send the rest.
      expect(await send(id, g, [ev(2)])).toMatchObject({ outcome: "accepted", stored: 1, duplicates: 0 });
    });

    it("refuses a batch whose own numbers do not strictly increase as seq_order, before it reads or writes anything", async () => {
      const id = await pending();
      const g = await claimed(id);
      const lease = (await row(id)).lease_expires_at;
      for (const list of [[ev(1), ev(1)], [ev(2), ev(1)], [ev(0), ev(3), ev(3)]]) expect(await send(id, g, list), JSON.stringify(list.map((e) => e.seq))).toEqual({ outcome: "seq_order" });
      // Not even a fenced run is told anything else first: the order is a property of the body.
      expect(await send(id, g + 1, [ev(1), ev(1)])).toEqual({ outcome: "seq_order" });
      expect(await events(id, "runner.event")).toHaveLength(0);
      expect((await row(id)).lease_expires_at).toEqual(lease);
    });

    it("the database guard drops a direct duplicate insert, and counts it as a conflict when the body differs", async () => {
      const id = await pending();
      await claimed(id);
      const insert = (body: string, payload: Record<string, unknown>) =>
        withTenant(writerPool, A.accountId, (client) => insertRunnerEvent(client, { accountId: A.accountId, runId: id, runnerSeq: 5, bodySha256: body, payload }));
      expect(await insert("a".repeat(64), { type: "tool_use" })).toBe("stored");
      expect(await insert("a".repeat(64), { type: "tool_use" })).toBe("duplicate");
      expect(await insert("b".repeat(64), { type: "usage" })).toBe("conflict");
      expect(await events(id, "runner.event")).toHaveLength(1);
      expect((await events(id, "runner.event_conflict")).map((e) => e.payload)).toEqual([{ runner_seq: 5 }]);
    });

    it("is fenced like a heartbeat: a stale generation or an expired lease stores nothing", async () => {
      const id = await pending();
      const g = await claimed(id);
      expect(await send(id, g + 1, [ev(0)])).toEqual({ outcome: "fenced", verdict: "stale", reason: "stale_generation" });
      clock = T0 + 90_000;
      expect(await send(id, g, [ev(0)])).toEqual({ outcome: "fenced", verdict: "expired", reason: "lease_expired" });
      expect(await events(id, "runner.event")).toHaveLength(0);
    });

    it("redacts a credential-shaped value before it is stored", async () => {
      const id = await pending();
      const g = await claimed(id);
      const secret = `sk-ant-${"api03"}-${"A".repeat(30)}`;
      await send(id, g, [ev(0, { file_path: `notes/${secret}.txt` })]);
      const stored = JSON.stringify((await events(id, "runner.event"))[0].payload);
      expect(stored).not.toContain(secret);
    });

    it("a taken_over event is stored and ends nothing: the run goes on until its done decides (D#6 R4a-7)", async () => {
      const id = await pending();
      const g = await claimed(id);
      expect(await send(id, g, [{ seq: 0, ts: "2026-10-10T12:00:00.000Z", type: "taken_over" }])).toMatchObject({ outcome: "accepted", stored: 1, ended: null });
      expect((await row(id)).status).toBe("running");
      expect((await events(id, "runner.event")).map((e) => e.payload)).toEqual([{ seq: 0, ts: "2026-10-10T12:00:00.000Z", type: "taken_over" }]);
    });

    it("usage_limit_reached ends the run failed with usage_limit, credential_mismatch with credential_mismatch", async () => {
      const a = await pending();
      const g = await claimed(a);
      expect(await send(a, g, [ev(0), ev(1, { type: "usage_limit_reached", reset_at: "2026-10-10T17:00:00.000Z" })])).toMatchObject({ outcome: "accepted", ended: "usage_limit" });
      expect((await row(a)).status).toBe("failed");
      expect((await statusEvents(a)).map((e) => e.payload)).toEqual([{ from: "pending", to: "running" }, { from: "running", to: "failed", failureReason: "usage_limit" }]);
      const b = await pending();
      const g2 = await claimed(b);
      expect(await send(b, g2, [ev(0, { type: "credential_mismatch" })])).toMatchObject({ ended: "credential_mismatch" });
      expect((await statusEvents(b)).at(-1)?.payload).toEqual({ from: "running", to: "failed", failureReason: "credential_mismatch" });
    });

    describe("run_ended (D#6 R4a-2, C24 section 1)", () => {
      const bare = (seq: number, extra: object) => ({ seq, ts: "2026-10-10T12:00:00.000Z", ...extra });
      const ended = (seq: number, reason: string, detail?: string) => bare(seq, { type: "run_ended", reason, ...(detail === undefined ? {} : { detail }) });
      const children = async (id: string) => (await admin.query("SELECT id FROM agent_runs WHERE parent_run_id = $1", [id])).rows;
      /** What each reason records, exactly as the correction's table lists it. `runner_shutdown` is in the follow-up test file, where the work item it needs is seeded. */
      const TABLE: Array<[reason: string, detail: string | undefined, status: string, failureReason: string]> = [
        ["job_refused", "job_signature_invalid", "failed", "job_refused"],
        ["job_refused", "duplicate_job", "failed", "job_refused"],
        // D#6 R4d-4a (C33 section 1.1): a review job the runner refused. (`review_sha_not_in_mirror` is a setup detail, in the slice below.)
        ["job_refused", "review_sha_missing", "failed", "job_refused"],
        ["job_refused", "review_wrong_role", "failed", "job_refused"],
        ["repo_not_private", undefined, "failed", "public_repo"],
        ["agent_failed", undefined, "failed", "agent_failed"],
        // The job's own memory limit ended the agent: a reason of its own, not agent_failed.
        ["resource_limit", undefined, "failed", "resource_limit"],
        ["turn_limit", undefined, "failed", "turn_limit"],
        ["wall_clock", undefined, "timed_out", "wall_clock_limit"],
        ["runner_setup", "claude_binary_missing", "failed", "runner_setup_failed"],
        ["runner_setup", "other", "failed", "runner_setup_failed"],
        ["runner_setup", "continuation_branch_missing", "failed", "runner_setup_failed"],
        ["push_rejected", undefined, "failed", "push_rejected"],
        // D#6 R4d-2 (C32 section 3): every closed detail the runner's git path can send. The strict event accepts each, and each ends the run like any setup failure.
        ...[...RUNNER_SETUP_DETAILS.slice(RUNNER_SETUP_DETAILS.indexOf("model_unsupported") + 1)].map((detail): [string, string, string, string] => ["runner_setup", detail, "failed", "runner_setup_failed"]),
      ];

      for (const [reason, detail, status, failureReason] of TABLE) {
        it(`${reason}${detail === undefined ? "" : ` (${detail})`} ends the run ${status} with ${failureReason}, in one status event, and makes no follow-up`, async () => {
          const id = await pending();
          const g = await claimed(id);
          expect(await send(id, g, [ended(0, reason, detail)])).toMatchObject({ outcome: "accepted", stored: 1, ended: failureReason });
          expect((await row(id)).status).toBe(status);
          expect((await statusEvents(id)).map((e) => e.payload)).toEqual([{ from: "pending", to: "running" }, { from: "running", to: status, failureReason }]);
          expect(await children(id)).toEqual([]);
          // The closed code the runner sent is on the stored event, which is where the dashboard reads it from.
          expect((await events(id, "runner.event"))[0]!.payload).toMatchObject({ type: "run_ended", reason, ...(detail === undefined ? {} : { detail }) });
        });
      }

      // D#599 HO-1: the cloud accepts `handed_off` before any runner sends it, and until HO-2b it ends nothing.
      for (const detail of ["pushed", "push_failed", "deadline"]) {
        it(`handed_off (${detail}) is stored as the closed code and ends nothing: the run keeps running, with no status change and no child`, async () => {
          const id = await pending();
          const g = await claimed(id);
          expect(await send(id, g, [ended(0, "handed_off", detail)])).toMatchObject({ outcome: "accepted", stored: 1, ended: null });
          expect((await row(id)).status).toBe("running");
          expect((await statusEvents(id)).map((e) => e.payload)).toEqual([{ from: "pending", to: "running" }]);
          expect(await children(id)).toEqual([]);
          expect((await events(id, "runner.event"))[0]!.payload).toMatchObject({ type: "run_ended", reason: "handed_off", detail });
        });
      }

      it("G9: the stored review details are the ones the Needs-human notice has a line for", async () => {
        for (const [reason, detail, line] of [
          ["runner_setup", "review_sha_not_in_mirror", runnerSetupText("review_sha_not_in_mirror")],
          ["job_refused", "review_sha_missing", jobRefusedText("review_sha_missing")],
          ["job_refused", "review_wrong_role", jobRefusedText("review_wrong_role")],
        ] as const) {
          const id = await pending();
          const g = await claimed(id);
          expect(await send(id, g, [ended(0, reason, detail)])).toMatchObject({ outcome: "accepted", stored: 1 });
          const stored = (await events(id, "runner.event"))[0]!.payload as { reason: string; detail: string };
          expect(stored).toMatchObject({ type: "run_ended", reason, detail });
          const shown = reason === "runner_setup" ? runnerSetupText(stored.detail) : jobRefusedText(stored.detail);
          expect(shown).toBe(line);
          expect(shown).not.toContain(detail);
        }
      });

      it("is fenced like every other event: a stale generation or a finished run stores nothing and changes nothing", async () => {
        const id = await pending();
        const g = await claimed(id);
        expect(await send(id, g + 1, [ended(0, "agent_failed")])).toMatchObject({ outcome: "fenced", reason: "stale_generation" });
        expect((await row(id)).status).toBe("running");
        expect(await send(id, g, [ended(0, "agent_failed")])).toMatchObject({ outcome: "accepted" });
        expect(await send(id, g, [ended(1, "job_refused", "duplicate_job")])).toMatchObject({ outcome: "fenced", reason: "run_terminal" });
        expect((await statusEvents(id)).at(-1)?.payload).toEqual({ from: "running", to: "failed", failureReason: "agent_failed" });
      });

      it("follows the seq rule: a run_ended at or below the last accepted number is seq_not_increasing and ends nothing", async () => {
        const id = await pending();
        const g = await claimed(id);
        await send(id, g, [ev(0), ev(1)]);
        expect(await send(id, g, [ended(1, "agent_failed")])).toEqual({ outcome: "seq_not_increasing", lastAcceptedSeq: 1 });
        expect((await row(id)).status).toBe("running");
        expect(await send(id, g, [ended(2, "agent_failed")])).toMatchObject({ outcome: "accepted", ended: "agent_failed" });
      });

      it("after a usage limit in the same batch, the usage limit is what is recorded (the first ending event wins)", async () => {
        const id = await pending();
        const g = await claimed(id);
        expect(await send(id, g, [bare(0, { type: "usage_limit_reached" }), ended(1, "agent_failed")])).toMatchObject({ outcome: "accepted", stored: 2, ended: "usage_limit" });
        expect((await statusEvents(id)).at(-1)?.payload).toEqual({ from: "running", to: "failed", failureReason: "usage_limit" });
      });

      it("after a credential mismatch in the same batch, the mismatch is what is recorded", async () => {
        const id = await pending();
        const g = await claimed(id);
        expect(await send(id, g, [bare(0, { type: "credential_mismatch" }), ended(1, "runner_setup", "other")])).toMatchObject({ ended: "credential_mismatch" });
        expect((await statusEvents(id)).at(-1)?.payload).toEqual({ from: "running", to: "failed", failureReason: "credential_mismatch" });
      });

      /**
       * A pool whose clients, right after the batch reads the last accepted number, store a row under `runnerSeq` with another body.
       * The run row's lock normally keeps that from happening; this puts the row in the one window the database guard exists for,
       * so the batch's own event for that number reaches `insertRunnerEvent` as a duplicate or a conflict.
       */
      const racingPool = (runId: string, runnerSeq: number, bodySha256: string): Pool =>
        new Proxy(writerPool, {
          get(target, prop) {
            if (prop !== "connect") {
              const value: unknown = Reflect.get(target, prop);
              return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
            }
            return async () => {
              const client = await target.connect();
              const query = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
              const release = client.release.bind(client);
              (client as unknown as { query: unknown }).query = async (...args: unknown[]) => {
                const result = await query(...args);
                if (typeof args[0] === "string" && args[0].includes("max(runner_seq)")) {
                  await insertRunnerEvent(client, { accountId: A.accountId, runId, runnerSeq, bodySha256, payload: { type: "usage" } });
                }
                return result;
              };
              (client as unknown as { release: unknown }).release = (...args: unknown[]) => {
                (client as unknown as { query: unknown }).query = query;
                (client as unknown as { release: unknown }).release = release;
                return (release as (...a: unknown[]) => void)(...args);
              };
              return client;
            };
          },
        });
      const racingSend = (pool: Pool, id: string, g: number, list: object[]) =>
        createRunnerClaimFacade(pool, { visibility: { visibility: async () => visibility }, now: () => clock, randomBetween: (min) => min }).ingestRunnerEvents({
          accountId: A.accountId,
          runnerId: runner,
          runId: id,
          leaseGeneration: g,
          events: list as never,
        });

      it("a run_ended whose number is already stored with another body is a conflict, is dropped and ends nothing", async () => {
        const id = await pending();
        const g = await claimed(id);
        // Number 0 is stored by another writer after the batch read the last accepted number: the run_ended that reuses it is dropped.
        expect(await racingSend(racingPool(id, 0, "c".repeat(64)), id, g, [ended(0, "agent_failed")])).toMatchObject({ outcome: "accepted", stored: 0, duplicates: 1, conflicts: 1, ended: null });
        expect((await row(id)).status).toBe("running");
        expect((await statusEvents(id)).map((e) => e.payload)).toEqual([{ from: "pending", to: "running" }]);
        expect(await children(id)).toEqual([]);
        // The same for the events that end a run without a reason.
        expect(await racingSend(racingPool(id, 1, "d".repeat(64)), id, g, [bare(1, { type: "usage_limit_reached" })])).toMatchObject({ outcome: "accepted", stored: 0, conflicts: 1, ended: null });
        expect((await row(id)).status).toBe("running");
        expect(await children(id)).toEqual([]);
      });

      it("a reason that is not a key of the ending table, such as an inherited property name, ends nothing", async () => {
        const id = await pending();
        const g = await claimed(id);
        // The protocol schema refuses these on the events route; the table lookup must hold on its own too.
        expect(await send(id, g, [ended(0, "constructor"), ended(1, "toString"), ended(2, "__proto__")])).toMatchObject({ outcome: "accepted", stored: 3, ended: null });
        expect((await row(id)).status).toBe("running");
      });

      it("a usage limit that arrives first ends the run, so the run_ended sent after it is answered run_terminal", async () => {
        const id = await pending();
        const g = await claimed(id);
        await send(id, g, [bare(0, { type: "usage_limit_reached" })]);
        expect(await send(id, g, [ended(1, "agent_failed")])).toMatchObject({ outcome: "fenced", reason: "run_terminal" });
      });
    });
  });

  describe("who may write the lease columns", () => {
    it("neither the web tier's logins nor a direct platform_ops session can", async () => {
      const id = await pending();
      await claimed(id);
      await expect(appPool.query("UPDATE agent_runs SET lease_expires_at = now() + interval '1 day' WHERE id = $1", [id])).rejects.toThrow(/permission denied/);
      await expect(appPool.query("SELECT agent_run_runner_lease($1, $2, $3, 1, now(), 90, 7200000)", [A.accountId, id, runner])).rejects.toThrow(/permission denied/);
      const ops = await opsPool.connect();
      try {
        await ops.query("SELECT set_config('app.account_id', $1, false)", [A.accountId]);
        await expect(ops.query("UPDATE agent_runs SET lease_expires_at = now() + interval '1 day' WHERE id = $1", [id])).rejects.toThrow(/permission denied/);
      } finally {
        ops.release();
      }
    });

    it("lease_generation never goes down and a claimed run's runner never changes", async () => {
      const id = await pending();
      await claimed(id);
      await expect(admin.query("UPDATE agent_runs SET lease_generation = 0 WHERE id = $1", [id])).rejects.toThrow(/never goes down/);
      await expect(admin.query("UPDATE agent_runs SET runner_id = $2 WHERE id = $1", [id, await newRunner()])).rejects.toThrow(/write-once/);
    });

    it("only the run-writer login may write run_events.runner_seq", async () => {
      const id = await pending();
      await expect(
        appPool.query("SELECT set_config('app.account_id', $1, false)", [A.accountId]).then(() =>
          appPool.query("INSERT INTO run_events (account_id, run_id, seq, kind, runner_seq, runner_body_sha256) VALUES ($1, $2, 99, 'runner.event', 1, $3)", [A.accountId, id, "a".repeat(64)]),
        ),
      ).rejects.toThrow();
    });
  });

  describe("the claim throttle", () => {
    it("lets a runner claim once in 4 s and tells it how long to wait", async () => {
      const c = await appPool.connect();
      try {
        const call = async () => {
          await c.query("BEGIN");
          await c.query("SELECT set_config('app.account_id', $1, true), set_config('app.runner_id', $2, true)", [A.accountId, runner]);
          const { rows } = await c.query("SELECT runner_claim_throttle(4000) AS wait");
          await c.query("COMMIT");
          return rows[0].wait as number;
        };
        expect(await call()).toBe(0);
        const wait = await call();
        expect(wait).toBeGreaterThan(0);
        expect(wait).toBeLessThanOrEqual(4000);
        await admin.query("UPDATE runner_claim_stamps SET last_claim_at = now() - interval '4 seconds' WHERE runner_id = $1", [runner]);
        expect(await call()).toBe(0);
      } finally {
        c.release();
      }
    });
  });

  describe("limits come from one function (C21 section 8)", () => {
    it("with a figure of N concurrent jobs, the (N+1)th claim gets no run", async () => {
      const three = createRunnerClaimFacade(writerPool, { visibility: { visibility: async () => "private" }, now: () => clock, randomBetween: (min) => min, limits: () => ({ maxConcurrentRunnerJobs: 3, maxConcurrentHeavyRunnerJobs: 3, maxRunWallClockMs: 7_200_000 }) });
      const ids = [await pending({ createdAt: T0 - 4000 }), await pending({ createdAt: T0 - 3000 }), await pending({ createdAt: T0 - 2000 }), await pending({ createdAt: T0 - 1000 })];
      const mine = (r: string) => three.claimRunnerRun({ pipelineRuns: true, accountId: A.accountId, runnerId: r });
      for (const id of ids.slice(0, 3)) expect(await mine(await newRunner()), id).toMatchObject({ kind: "claimed", runId: id });
      expect((await mine(await newRunner())).kind).toBe("idle");
      expect((await row(ids[3]!)).status).toBe("pending");
      // One job ends, and the slot is free again.
      await admin.query("UPDATE agent_runs SET status = 'succeeded' WHERE id = $1", [ids[0]]);
      expect(await mine(await newRunner())).toMatchObject({ kind: "claimed", runId: ids[3] });
    });

    describe("the default reads the runner plan's data and fails closed without it", () => {
      const saved = process.env.FX_PLAN_DATA;
      afterEach(() => {
        if (saved === undefined) delete process.env.FX_PLAN_DATA;
        else process.env.FX_PLAN_DATA = saved;
        resetPlanDataCache();
      });
      const withFigures = (over: Record<string, number>) => {
        const data = JSON.parse(saved!);
        data.runnerPlan.limits = { ...data.runnerPlan.limits, ...over };
        process.env.FX_PLAN_DATA = JSON.stringify(data);
        resetPlanDataCache();
      };

      it("gives the plan's two figures, and follows the data when it changes", () => {
        const plan = runnerLimitsFor('runner');
        // The fixture has no heavy figure, so it reads as 1 (fail closed); one with the figure is followed.
        expect(runnerLimits(A.accountId)).toEqual({ maxConcurrentRunnerJobs: plan.maxConcurrentRunnerJobs, maxConcurrentHeavyRunnerJobs: plan.maxConcurrentHeavyRunnerJobs ?? 1, maxRunWallClockMs: plan.maxRunWallClockMs });
        withFigures({ maxConcurrentRunnerJobs: 7, maxConcurrentHeavyRunnerJobs: 3, maxRunWallClockMs: 123_456 });
        expect(runnerLimits(A.accountId)).toEqual({ maxConcurrentRunnerJobs: 7, maxConcurrentHeavyRunnerJobs: 3, maxRunWallClockMs: 123_456 });
      });

      it("with a figure of N, the (N+1)th claim of the real facade gets no run", async () => {
        withFigures({ maxConcurrentRunnerJobs: 2, maxConcurrentHeavyRunnerJobs: 2 });
        const ids = [await pending({ createdAt: T0 - 3000 }), await pending({ createdAt: T0 - 2000 }), await pending({ createdAt: T0 - 1000 })];
        for (const id of ids.slice(0, 2)) expect(await claim(await newRunner()), id).toMatchObject({ kind: "claimed", runId: id });
        expect((await claim(await newRunner())).kind).toBe("idle");
        expect((await row(ids[2]!)).status).toBe("pending");
      });

      it("with no plan data, or none for the runner tier, nothing is handed out and the wall clock stays at the class constant", async () => {
        delete process.env.FX_PLAN_DATA;
        resetPlanDataCache();
        expect(runnerLimits(A.accountId)).toEqual({ maxConcurrentRunnerJobs: 0, maxConcurrentHeavyRunnerJobs: 0, maxRunWallClockMs: RUNNER_MAX_RUN_WALL_CLOCK_MS });
        const id = await pending({ createdAt: T0 - 1000 });
        expect((await claim(await newRunner())).kind).toBe("idle");
        expect((await row(id)).status).toBe("pending");
        const data = JSON.parse(saved!);
        delete data.runnerPlan;
        process.env.FX_PLAN_DATA = JSON.stringify(data);
        resetPlanDataCache();
        expect(runnerLimits(A.accountId)).toEqual({ maxConcurrentRunnerJobs: 0, maxConcurrentHeavyRunnerJobs: 0, maxRunWallClockMs: RUNNER_MAX_RUN_WALL_CLOCK_MS });
      });
    });

    it("the wall clock the fence uses is the one the limits function gives for the account", async () => {
      const id = await pending();
      const g = await claimed(id);
      const started = (await row(id)).started_at.getTime();
      await admin.query("UPDATE agent_runs SET lease_expires_at = to_timestamp($2 / 1000.0) WHERE id = $1", [id, started + 3 * 3_600_000]);
      const short = createRunnerClaimFacade(writerPool, { visibility: { visibility: async () => "private" }, now: () => started + 600_001, limits: () => ({ maxConcurrentRunnerJobs: 2, maxConcurrentHeavyRunnerJobs: 2, maxRunWallClockMs: 600_000 }) });
      expect(await short.heartbeatRunnerRun({ accountId: A.accountId, runnerId: runner, runId: id, leaseGeneration: g })).toEqual({ verdict: "wall_clock", reason: "wall_clock_limit" });
      clock = started + 600_001;
      expect(await hb(id, g)).toMatchObject({ verdict: "ok" });
    });
  });

  describe("concurrent event batches", () => {
    const ev = (seq: number) => ({ seq, ts: "2026-10-10T12:00:00.000Z", type: "tool_use" as const, tool_name: "Edit" });

    it("a batch resent while the first is still being written is told seq_not_increasing, never stored twice", async () => {
      const id = await pending();
      const g = await claimed(id);
      const send = () => facade.ingestRunnerEvents({ accountId: A.accountId, runnerId: runner, runId: id, leaseGeneration: g, events: [ev(0), ev(1), ev(2)] });
      const results = await Promise.all([send(), send(), send()]);
      expect(results.filter((r) => r.outcome === "accepted")).toHaveLength(1);
      expect(results.filter((r) => r.outcome === "seq_not_increasing")).toEqual([{ outcome: "seq_not_increasing", lastAcceptedSeq: 2 }, { outcome: "seq_not_increasing", lastAcceptedSeq: 2 }]);
      expect(await events(id, "runner.event")).toHaveLength(3);
    });
  });
  /** PH-4.10x: the claim-time binding, against the real claim and the real lease generation. */
  describe("a claim binds the signed job to the claiming runner (PH-4.10x)", () => {
    const publicKey = createPublicKey(key);
    const keyring = { k1: publicKey };
    const binding = () => createRunnerClaimFacade(writerPool, { visibility: { visibility: async () => visibility }, now: () => clock, randomBetween: (min) => min, bindJob: (signed, input) => bindJob(signed, input, key) });
    const setVersion = (id: string, version: number | null) => admin.query("UPDATE runners SET protocol_version = $2 WHERE id = $1", [id, version]);

    it("a runner at the binding protocol is handed the job bound to its own runner, account, run and lease generation, for one lease and a margin", async () => {
      await setVersion(runner, JOB_BINDING_PROTOCOL);
      const id = await pending();
      const result = await binding().claimRunnerRun({ pipelineRuns: true, accountId: A.accountId, runnerId: runner });
      if (result.kind !== "claimed") throw new Error("not claimed");
      expect(result.runId).toBe(id);
      const bound = result.signedJob.binding;
      expect(bound).toMatchObject({ purpose: "job_claim_v1", runner_id: runner, account_id: A.accountId, run_id: id, lease_generation: result.leaseGeneration, key_id: "k1" });
      expect(Date.parse(bound!.expires_at) - Date.parse(bound!.issued_at)).toBe(JOB_BINDING_TTL_SECONDS * 1000);
      expect(Date.parse(bound!.issued_at)).toBe(clock);
      // the runner's own check accepts it, and another runner of the same account, or another account's runner, refuses it
      const mine = { runnerId: runner, accountId: A.accountId, runId: id, leaseGeneration: result.leaseGeneration };
      expect(verifyJob(result.signedJob, keyring, { now: new Date(clock), binding: mine }).run_id).toBe(id);
      expect(() => verifyJob(result.signedJob, keyring, { now: new Date(clock), binding: { ...mine, runnerId: randomUUID() } })).toThrow();
      expect(() => verifyJob(result.signedJob, keyring, { now: new Date(clock), binding: { ...mine, accountId: randomUUID() } })).toThrow();
      expect(() => verifyJob(result.signedJob, keyring, { now: new Date(clock + JOB_BINDING_TTL_SECONDS * 1000), binding: mine })).toThrow();
    });

    it("a runner below the binding protocol, or one that never said hello, still gets the old shape: no binding key", async () => {
      for (const version of [JOB_BINDING_PROTOCOL - 1, null]) {
        const old = await newRunner();
        await setVersion(old, version);
        const id = await pending();
        const result = await binding().claimRunnerRun({ pipelineRuns: true, accountId: A.accountId, runnerId: old });
        if (result.kind !== "claimed") throw new Error("not claimed");
        expect(result.runId).toBe(id);
        expect(Object.keys(result.signedJob).sort()).toEqual(["job", "signature"]);
      }
    });

    it("a runner at the binding protocol is offered nothing while this worker cannot sign a binding: the run stays pending", async () => {
      await setVersion(runner, JOB_BINDING_PROTOCOL);
      const id = await pending();
      expect((await claim()).kind).toBe("idle");
      expect((await row(id)).status).toBe("pending");
    });
  });
});
