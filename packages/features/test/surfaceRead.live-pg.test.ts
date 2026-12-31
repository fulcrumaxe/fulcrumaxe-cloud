import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { runMigrations } from "@fx/db/src/migrate.js";
import { provisionEphemeralPostgres, type EphemeralPostgres } from "@fx/db/test/support/ephemeral-pg.js";
import { guardPoolTeardown, type PoolTeardownGuard } from "@fx/db/test/support/pool-teardown.js";
import { createSurfaceReader, surfaceFlags } from "../src/surfaceRead.js";

/**
 * D#893 PR-3: the real read, through `surface_states()` (migration 1154) as the app role and as platform_ops, against real Postgres.
 * The unit file fakes the read; this one proves the function's rows map into the right precedence, that one account never sees another's
 * overrides, and that a dead pool falls back to the catalogue defaults.
 */
describe("D#893: getSurfaces through surface_states(), against real Postgres", () => {
  let cluster: EphemeralPostgres;
  let adminPool: ReturnType<typeof createPool>;
  let appUserPool: ReturnType<typeof createPool>;
  let opsPool: ReturnType<typeof createPool>;
  const guards: PoolTeardownGuard[] = [];
  let staff: string;
  let acctA: string;
  let acctB: string;
  let acctC: string;
  const logs: { deployEnv: string; errorName: string }[] = [];

  const reader = (deployEnv: string) => createSurfaceReader({ deployEnv: () => deployEnv, onFallback: (info) => logs.push(info) });
  const onKeys = (flags: Record<string, boolean>): string[] => Object.entries(flags).filter(([, v]) => v).map(([k]) => k).sort();

  const newAccount = async (): Promise<string> => {
    const id = randomUUID();
    await adminPool.query(`INSERT INTO accounts (id, plan, stripe_customer_id, status, hosted_plan_paid) VALUES ($1, 'starter', $2, 'active', true)`, [id, `cus_test_${id}`]);
    return id;
  };
  const envRow = (key: string, state: string) => adminPool.query(`INSERT INTO surface_settings (surface_key, state, changed_by_staff, reason) VALUES ($1, $2, $3, 'test')`, [key, state, staff]);
  const acctRow = (acct: string, key: string, state: string) => adminPool.query(`INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, $2, $3, $4, 'test')`, [acct, key, state, staff]);

  beforeAll(async () => {
    cluster = await provisionEphemeralPostgres({ database: "fx_features_surfaces_test", tmpPrefix: "fx-features-surf-pg-" });
    adminPool = createPool(cluster.url);
    guards.push(guardPoolTeardown(adminPool, "adminPool"));
    await runMigrations(adminPool);
    appUserPool = createPool(cluster.appUserUrl);
    guards.push(guardPoolTeardown(appUserPool, "appUserPool"));
    opsPool = createPool(cluster.platformOpsUrl);
    guards.push(guardPoolTeardown(opsPool, "opsPool"));

    staff = randomUUID();
    await adminPool.query(`INSERT INTO platform_staff (id, email, display_name, active) VALUES ($1, $2, 'Test Person', true)`, [staff, `${staff}@example.test`]);
    acctA = await newAccount();
    acctB = await newAccount();
    acctC = await newAccount();
    // Environment: pipeline on, memory off (memory is on by default in staging, so this row has to beat that default there).
    await envRow("pipeline", "on");
    await envRow("memory", "off");
    // Account A: pipeline off (beats the environment's on), sitekit on (beats the production default of off).
    await acctRow(acctA, "pipeline", "off");
    await acctRow(acctA, "sitekit", "on");
    // Account B: memory on (beats the environment's off).
    await acctRow(acctB, "memory", "on");
  }, 60_000);

  afterAll(async () => {
    try {
      for (const g of guards) g.assertNoCheckedOutClients();
      await Promise.all(guards.map((g) => g.endAndWaitForSockets()));
    } finally {
      cluster?.cleanup();
    }
  }, 30_000);

  it("environment level (no account): the environment rows over the production defaults, as app_user and as platform_ops", async () => {
    for (const pool of [appUserPool, opsPool]) {
      const snap = await reader("production").get(pool);
      expect(snap.fallback).toBe(false);
      expect(onKeys(surfaceFlags(snap))).toEqual(["apps", "engine", "machines", "pipeline"]);
    }
  });

  it("an account override beats the environment row, and the environment row beats the default", async () => {
    const a = await reader("production").get(appUserPool, acctA);
    expect(a.fallback).toBe(false);
    expect(onKeys(surfaceFlags(a))).toEqual(["apps", "engine", "machines", "sitekit"]);
    expect(a.surfaces.find((s) => s.key === "pipeline")).toMatchObject({ on: false, source: "account" });
    expect(a.surfaces.find((s) => s.key === "sitekit")).toMatchObject({ on: true, source: "account" });
    const b = await reader("production").get(appUserPool, acctB);
    expect(onKeys(surfaceFlags(b))).toEqual(["apps", "engine", "machines", "memory", "pipeline"]);
    expect(b.surfaces.find((s) => s.key === "pipeline")).toMatchObject({ on: true, source: "environment" });
  });

  it("an account with no override sees the environment level, and never another account's overrides", async () => {
    const c = await reader("production").get(appUserPool, acctC);
    expect(onKeys(surfaceFlags(c))).toEqual(["apps", "engine", "machines", "pipeline"]);
    const r = reader("production");
    const a = await r.get(appUserPool, acctA);
    const c2 = await r.get(appUserPool, acctC);
    expect(onKeys(surfaceFlags(a))).not.toEqual(onKeys(surfaceFlags(c2)));
  });

  it("staging: a stored off beats the staging default of on, and keys with no row stay on", async () => {
    const env = await reader("staging").get(appUserPool);
    expect(surfaceFlags(env).memory).toBe(false);
    expect(surfaceFlags(env).pipeline).toBe(true);
    expect(surfaceFlags(env).sitekit).toBe(true);
    const b = await reader("staging").get(appUserPool, acctB);
    expect(surfaceFlags(b).memory).toBe(true);
    const a = await reader("staging").get(appUserPool, acctA);
    expect(surfaceFlags(a).pipeline).toBe(false);
  });

  it("a read through a dead pool falls back to the production defaults (engine only), logs, and is not 'all on'", async () => {
    const dead = createPool(cluster.appUserUrl);
    await dead.end();
    logs.length = 0;
    const snap = await reader("production").get(dead, acctA);
    expect(snap.fallback).toBe(true);
    expect(onKeys(surfaceFlags(snap))).toEqual(["apps", "engine", "machines"]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ deployEnv: "production" });
  });
});
