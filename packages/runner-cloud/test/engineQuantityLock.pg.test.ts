import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { engineCoverageRefusal, readEngineCoverage } from "@fx/core/src/onboarding/engineCoverage.js";
import { lockEngineQuantity } from "@fx/core/src/onboarding/liveEngines.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedF2, type F2Fixture } from "@fx/db/test/helpers/members.js";
import { insertRunner } from "@fx/db/test/helpers/runnerFixtures.js";
import { RunnerHttpError, autoPlaceProject, placeProject, type EngineCoverageCheck } from "../src/index.js";
import { requireEngineCoverage } from "../src/engineSession.js";
import { harness, type Harness } from "./helpers.js";

/**
 * [pg] FU-367: every path that counts the account's live engines against the plan's quantity and then adds one takes the same account-wide lock first. Two connections place on
 * two different machines at quantity 1: exactly one wins. The real coverage check reads the real plan rows; it is slowed after it passes so that, without the lock, both
 * transactions have read "one unit free" before either has inserted.
 */
describe("the engine quantity is held across machines [pg]", () => {
  let h: Harness;
  let f: F2Fixture;
  let ghSeq = 8_800_000 + Math.floor(Math.random() * 100_000);
  const as = <T>(fn: (c: PoolClient) => Promise<T>): Promise<T> => withTenant(h.appPool, f.accountId, f.o1, fn);
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  async function repo(): Promise<string> {
    const id = randomUUID();
    await h.admin.query("INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name, execution_mode) VALUES ($1, $2, $3, 'team', 'acme', $4, 'runner_local')", [id, f.accountId, ++ghSeq, `q${ghSeq}`]);
    return id;
  }
  async function machine(): Promise<string> {
    const id = await insertRunner(h.admin, f.accountId, f.o1, {});
    await h.admin.query("UPDATE runners SET protocol_version = 22, model_auth_present = true, last_seen_at = now() WHERE id = $1", [id]);
    await h.admin.query("INSERT INTO runner_facts (runner_id, account_id, os, arch, mem_gb_bucket, cpus, sandbox_engine, host_mem_avail_mb, host_disk_free_mb, host_setups_running, host_load_at) VALUES ($1, $2, 'linux', 'x64', 16, 8, 'microvm', 9000, 50000, 0, now())", [id, f.accountId]);
    return id;
  }
  /** The plan's real check, then a pause: the window in which an unlocked second writer reads the same count. */
  const coverage: EngineCoverageCheck = async (client, i) => {
    const c = await readEngineCoverage(client, i.accountId, true);
    const refusal = engineCoverageRefusal(c);
    if (refusal) throw new RunnerHttpError(refusal.status, refusal.code, refusal.message);
    await sleep(300);
  };
  const code = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
      return "ok";
    } catch (error) {
      return error instanceof RunnerHttpError ? `${error.status} ${error.code}` : String((error as Error).message);
    }
  };
  const placed = async (): Promise<number> => Number((await h.admin.query("SELECT count(*) AS n FROM project_placements WHERE account_id = $1", [f.accountId])).rows[0].n);
  const actor = () => ({ accountId: f.accountId, userId: f.o1 });

  beforeAll(async () => {
    h = await harness();
    f = await seedF2(h.admin);
  });
  afterAll(() => h.close());

  async function reset(quantity: number): Promise<void> {
    await h.admin.query("DELETE FROM project_placements WHERE account_id = $1", [f.accountId]);
    await h.admin.query("UPDATE accounts SET engine_quantity = $2, stripe_subscription_status = 'active' WHERE id = $1", [f.accountId, quantity]);
  }

  it("two person placements on two different machines at quantity 1: exactly one wins, the other is 402 engine_quantity, one row", async () => {
    await reset(1);
    const [m1, m2, r1, r2] = [await machine(), await machine(), await repo(), await repo()];
    const results = await Promise.all([
      code(as((c) => placeProject(c, actor(), { repoId: r1, runnerId: m1, engineCoverage: coverage }))),
      code(as((c) => placeProject(c, actor(), { repoId: r2, runnerId: m2, engineCoverage: coverage }))),
    ]);
    expect(results.slice().sort()).toEqual(["402 engine_quantity", "ok"]);
    expect(await placed()).toBe(1);
  });

  it("two automatic placements on different machines at quantity 1: exactly one wins", async () => {
    await reset(1);
    await machine();
    await machine();
    const [r1, r2] = [await repo(), await repo()];
    const results = await Promise.all([
      code(as((c) => autoPlaceProject(c, actor(), { repoId: r1, engineCoverage: coverage }))),
      code(as((c) => autoPlaceProject(c, actor(), { repoId: r2, engineCoverage: coverage }))),
    ]);
    expect(results.filter((r) => r === "ok")).toHaveLength(1);
    expect(await placed()).toBe(1);
  });

  it("a person placement and an automatic one at quantity 1 share the same lock: exactly one wins", async () => {
    await reset(1);
    const m1 = await machine();
    await machine();
    const [r1, r2] = [await repo(), await repo()];
    const results = await Promise.all([
      code(as((c) => placeProject(c, actor(), { repoId: r1, runnerId: m1, engineCoverage: coverage }))),
      code(as((c) => autoPlaceProject(c, actor(), { repoId: r2, engineCoverage: coverage }))),
    ]);
    expect(results.filter((r) => r === "ok")).toHaveLength(1);
    expect(await placed()).toBe(1);
  });

  it("at quantity 2 both placements still succeed (the lock serializes, it does not refuse)", async () => {
    await reset(2);
    const [m1, m2, r1, r2] = [await machine(), await machine(), await repo(), await repo()];
    const results = await Promise.all([
      code(as((c) => placeProject(c, actor(), { repoId: r1, runnerId: m1, engineCoverage: coverage }))),
      code(as((c) => placeProject(c, actor(), { repoId: r2, runnerId: m2, engineCoverage: coverage }))),
    ]);
    expect(results).toEqual(["ok", "ok"]);
    expect(await placed()).toBe(2);
  });

  describe("the shared key: a holder of lockEngineQuantity makes each counting path wait", () => {
    /** True when `run` has not finished while another transaction holds the lock, and it does finish once the holder commits. */
    async function waitsForHolder(run: (c: PoolClient) => Promise<unknown>): Promise<boolean> {
      let release!: () => void;
      const hold = new Promise<void>((r) => (release = r));
      let held!: () => void;
      const taken = new Promise<void>((r) => (held = r));
      const holder = as(async (c) => {
        await lockEngineQuantity(c, f.accountId);
        held();
        await hold;
      });
      await taken;
      let done = false;
      const runner = as(run).then(() => { done = true; }, () => { done = true; });
      await sleep(400);
      const waited = !done;
      release();
      await holder;
      await runner;
      return waited;
    }

    it("a person placement waits", async () => {
      await reset(5);
      const [m, r] = [await machine(), await repo()];
      expect(await waitsForHolder((c) => placeProject(c, actor(), { repoId: r, runnerId: m }))).toBe(true);
    });

    it("an automatic placement waits", async () => {
      await reset(5);
      await machine();
      const r = await repo();
      expect(await waitsForHolder((c) => autoPlaceProject(c, actor(), { repoId: r }))).toBe(true);
    });

    it("an engine start's coverage gate waits", async () => {
      await reset(5);
      expect(await waitsForHolder((c) => requireEngineCoverage(c, f.accountId))).toBe(true);
    });

    it("another account's placement does not wait (the key is per account)", async () => {
      await reset(5);
      const other = await seedF2(h.admin);
      await h.admin.query("UPDATE accounts SET engine_quantity = 5, stripe_subscription_status = 'active' WHERE id = $1", [other.accountId]);
      let release!: () => void;
      const hold = new Promise<void>((r) => (release = r));
      let held!: () => void;
      const taken = new Promise<void>((r) => (held = r));
      const holder = as(async (c) => {
        await lockEngineQuantity(c, f.accountId);
        held();
        await hold;
      });
      await taken;
      const start = Date.now();
      await withTenant(h.appPool, other.accountId, other.o1, (c) => requireEngineCoverage(c, other.accountId));
      expect(Date.now() - start).toBeLessThan(300);
      release();
      await holder;
    });
  });
});
