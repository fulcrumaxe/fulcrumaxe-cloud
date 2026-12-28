import { forgeIntake } from "@fx/db/src/forgeIntake.js";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lockEngineQuantity } from "@fx/core/src/onboarding/liveEngines.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { seedF2, type F2Fixture } from "@fx/db/test/helpers/members.js";
import { insertRunner } from "@fx/db/test/helpers/runnerFixtures.js";
import { RunnerHttpError, moveProject, placeProjectRoute } from "../src/index.js";
import { requireEngineCoverage } from "../src/engineSession.js";
import { harness, type Harness } from "./helpers.js";

/**
 * [pg] FU-367 follow-up: (1) a confirm and a move of the same account take their locks in one global order, so they never deadlock; (2) a confirm is refused (402 `engine_quantity`) when
 * every engine of the plan is placed; (3) a move keeps the project's `placed_at`, so moving the oldest placement and then starting a younger one cannot run two engines on a plan of one.
 */
// These cases are about what the engine does; with nothing new taken (forgeIntake.ts) most could not begin.
forgeIntake.open = true;

describe("the engine quantity: lock order, confirm coverage and the rotation attack [pg]", () => {
  let h: Harness;
  let f: F2Fixture;
  let ghSeq = 8_900_000 + Math.floor(Math.random() * 100_000);
  const as = <T>(fn: (c: PoolClient) => Promise<T>): Promise<T> => withTenant(h.appPool, f.accountId, f.o1, fn);
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  const actor = () => ({ accountId: f.accountId, userId: f.o1 });

  async function repo(): Promise<string> {
    const id = randomUUID();
    await h.admin.query("INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name, execution_mode) VALUES ($1, $2, $3, 'team', 'acme', $4, 'sandbox')", [id, f.accountId, ++ghSeq, `rot${ghSeq}`]);
    return id;
  }
  async function machine(): Promise<string> {
    const id = await insertRunner(h.admin, f.accountId, f.o1, {});
    await h.admin.query("UPDATE runners SET protocol_version = 22, model_auth_present = true, last_seen_at = now() WHERE id = $1", [id]);
    await h.admin.query("INSERT INTO runner_facts (runner_id, account_id, os, arch, mem_gb_bucket, cpus, sandbox_engine, host_mem_avail_mb, host_disk_free_mb, host_setups_running, host_load_at) VALUES ($1, $2, 'linux', 'x64', 16, 8, 'microvm', 9000, 50000, 0, now())", [id, f.accountId]);
    return id;
  }
  /** A placement written straight into the table with a fixed age, so the rank is known. */
  async function placeAt(repoId: string, runnerId: string, placedAt: string): Promise<void> {
    await h.admin.query("INSERT INTO project_placements (account_id, repo_id, runner_id, placed_by, placed_at) VALUES ($1, $2, $3, 'person', $4)", [f.accountId, repoId, runnerId, placedAt]);
  }
  const code = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
      return "ok";
    } catch (error) {
      return error instanceof RunnerHttpError ? `${error.status} ${error.code}` : String((error as Error).message);
    }
  };
  const confirm = (repoId: string, runnerId?: string) =>
    placeProjectRoute(h.deps({ repoVisibility: async () => "private", repoIsNew: async () => "new" }), { accountId: f.accountId, userId: f.o1 }, repoId, { kind: "new", ...(runnerId ? { runner_id: runnerId } : {}) });
  async function reset(quantity: number): Promise<void> {
    await h.admin.query("DELETE FROM project_setups WHERE account_id = $1", [f.accountId]);
    await h.admin.query("DELETE FROM project_placements WHERE account_id = $1", [f.accountId]);
    await h.admin.query("UPDATE accounts SET engine_quantity = $2, stripe_subscription_status = 'active' WHERE id = $1", [f.accountId, quantity]);
  }
  const placements = async (): Promise<number> => Number((await h.admin.query("SELECT count(*) AS n FROM project_placements WHERE account_id = $1", [f.accountId])).rows[0].n);

  beforeAll(async () => {
    h = await harness();
    f = await seedF2(h.admin);
  });
  afterAll(() => h.close());

  it("a confirm and a move of one account at the same moment never deadlock: one wins, the other gets a clean refusal", async () => {
    await reset(5);
    const [mFrom, mTarget, rMoved, rNew] = [await machine(), await machine(), await repo(), await repo()];
    await placeAt(rMoved, mFrom, "2026-01-01T00:00:00Z");
    // The move's order (`moveEngineProject`): the quantity lock inside its coverage check, then `moveProject`. The pause is the window in which a confirm that took the machine's locks first holds them.
    const move = as(async (c) => {
      await lockEngineQuantity(c, f.accountId);
      await sleep(400);
      await moveProject(c, actor(), { repoId: rMoved, toRunnerId: mTarget });
    });
    await sleep(100);
    const results = await Promise.all([code(move), code(confirm(rNew, mTarget))]);
    for (const r of results) expect(r).not.toMatch(/deadlock|40P01|placement_busy/);
    expect(results.filter((r) => r === "ok")).toHaveLength(1);
    expect(results.filter((r) => r === "409 machine_single_project")).toHaveLength(1);
  });

  it("a confirm with the machine picked is refused 402 engine_quantity when every engine of the plan is placed, and writes nothing", async () => {
    await reset(1);
    const [m1, m2, r1, r2] = [await machine(), await machine(), await repo(), await repo()];
    await placeAt(r1, m1, "2026-01-01T00:00:00Z");
    expect(await code(confirm(r2, m2))).toBe("402 engine_quantity");
    expect(await placements()).toBe(1);
    expect(Number((await h.admin.query("SELECT count(*) AS n FROM project_setups WHERE account_id = $1", [f.accountId])).rows[0].n)).toBe(0);
    expect((await h.admin.query("SELECT execution_mode FROM repos WHERE id = $1", [r2])).rows[0].execution_mode).toBe("sandbox");
  });

  it("the same refusal for an automatic placement, and a unit left means the confirm succeeds", async () => {
    await reset(1);
    const [m1, , r1, r2] = [await machine(), await machine(), await repo(), await repo()];
    await placeAt(r1, m1, "2026-01-01T00:00:00Z");
    expect(await code(confirm(r2))).toBe("402 engine_quantity");
    await reset(2);
    await placeAt(r1, m1, "2026-01-01T00:00:00Z");
    expect(await code(confirm(r2))).toBe("ok");
    expect(await placements()).toBe(2);
  });

  it("an account with no plan yet still places a project (the start gate holds the plan, not the placement)", async () => {
    await reset(0);
    const [m1, r1] = [await machine(), await repo()];
    expect(await code(confirm(r1, m1))).toBe("ok");
  });

  it("the rotation attack: moving the oldest placement keeps its age, so a younger project is not started as the oldest", async () => {
    await reset(1);
    const [mA, mB, mC, rA, rB] = [await machine(), await machine(), await machine(), await repo(), await repo()];
    await placeAt(rA, mA, "2026-01-01T00:00:00Z");
    await placeAt(rB, mB, "2026-01-02T00:00:00Z");
    // A is the oldest and the move's own check passes.
    await as((c) => requireEngineCoverage(c, f.accountId, rA));
    await as(async (c) => {
      await lockEngineQuantity(c, f.accountId);
      await moveProject(c, actor(), { repoId: rA, toRunnerId: mC });
    });
    expect(new Date((await h.admin.query("SELECT placed_at FROM project_placements WHERE repo_id = $1", [rA])).rows[0].placed_at).toISOString()).toBe("2026-01-01T00:00:00.000Z");
    // B must still be refused, and A (the oldest, now on mC) may still start.
    expect(await code(as((c) => requireEngineCoverage(c, f.accountId, rB)))).toBe("402 engine_quantity");
    await as((c) => requireEngineCoverage(c, f.accountId, rA));
  });
});
