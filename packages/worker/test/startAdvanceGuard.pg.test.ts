import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { createPool } from "@fx/db/src/pool.js";
import { runMigrations } from "@fx/db/src/migrate.js";
import { provisionEphemeralPostgres, type EphemeralPostgres } from "@fx/db/test/support/ephemeral-pg.js";
import { createRunWriterTestLogin, runWriterUrlFrom } from "@fx/db/test/support/run-writer-login.js";
import { clearSurfaceMemo } from "@fx/features/src/surfaceRead.js";
import { guardStartAdvance } from "../src/startAdvanceGuard.js";

/** [pg] Item 158: the pipeline surface as the runner login reads it, with the surface switched off for the account. */
describe("guardStartAdvance on the runner login [pg]", { timeout: 60_000 }, () => {
  let cluster: EphemeralPostgres;
  let admin: Pool;
  let runner: Pool;
  const account = randomUUID();
  const staff = randomUUID();

  beforeAll(async () => {
    cluster = await provisionEphemeralPostgres({ database: "fx_item158_test", tmpPrefix: "fx-item158-pg-" });
    admin = createPool(cluster.url);
    await runMigrations(admin);
    await createRunWriterTestLogin(cluster.url);
    runner = createPool(runWriterUrlFrom(cluster.appUserUrl));
    await admin.query("INSERT INTO accounts (id, plan, stripe_customer_id, status, hosted_plan_paid) VALUES ($1, 'starter', $2, 'active', true)", [account, `cus_test_${account}`]);
    await admin.query("INSERT INTO platform_staff (id, email, display_name, active) VALUES ($1, $2, 'Test Person', true)", [staff, `${staff}@example.test`]);
    await admin.query("INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, 'pipeline', 'off', $2, 'test')", [account, staff]);
  });
  afterAll(async () => {
    await runner.end();
    await admin.end();
    cluster.cleanup();
  });

  it("surface off, a trigger arrives: no advance starts", async () => {
    // Staging, where a failed read would answer "on": a refusal here can only come from the stored row.
    const before = process.env.FX_DEPLOY_ENV;
    process.env.FX_DEPLOY_ENV = "staging";
    clearSurfaceMemo();
    const warnings: unknown[][] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => void warnings.push(args);
    let started = 0;
    try {
      const who = await runner.query<{ login: string; execute: boolean }>("SELECT session_user::text AS login, has_function_privilege('surface_states()', 'EXECUTE') AS execute");
      process.stdout.write(`runner login ${JSON.stringify(who.rows[0])}\n`);
      await expect(guardStartAdvance(runner, async () => void (started += 1))({ accountId: account } as never)).rejects.toMatchObject({ code: "surface_off" });
    } finally {
      console.warn = warn;
      process.env.FX_DEPLOY_ENV = before;
    }
    expect(started).toBe(0);
    expect(warnings.flat().join(" ")).not.toContain("read failed");
  });
});
