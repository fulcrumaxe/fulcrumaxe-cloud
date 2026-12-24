import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "@fx/db/src/pool.js";
import { seedAccount } from "@fx/db/test/helpers/seed.js";
import { createVerifySandbox } from "../src/verifySandbox.js";

/** [pg] D#6 P5: the conditions a sandbox check's sign-in needs, each one removed in turn. The signing itself is #1956's (verifySession.pg.test.ts). */
describe("createVerifySandbox [pg]", { timeout: 180_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let pool: Pool;
  let platformOpsPool: Pool;
  const accountId = randomUUID();
  const repoId = randomUUID();
  const userId = randomUUID();
  const login = "verify-bot";
  const BASE = "https://app.example.test";

  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    admin = await adminPool.connect();
    pool = createPool(process.env.WORKER_DATABASE_URL_RUN_WRITER!);
    platformOpsPool = createPool(process.env.WORKER_DATABASE_URL_PLATFORM_OPS!);
    await seedAccount(admin, accountId);
    await admin.query("INSERT INTO users (id, email, github_login) VALUES ($1, $2, $3)", [userId, `${userId}@example.test`, login]);
    await admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')", [accountId, userId]);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), pool.end(), platformOpsPool.end()]);
  });

  const env = (over: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
    FX_DEPLOY_KIND: "staging",
    FX_DEPLOY_ENV: "staging",
    FX_VERIFY_SESSION_REPO_IDS: repoId,
    FX_VERIFY_SESSION_USER_ID: userId,
    FX_SESSION_SECRET: "s".repeat(40),
    FX_OPERATOR_ACCOUNT_IDS: accountId,
    FX_OPERATOR_SUBSCRIPTION: "on",
    FX_OPERATOR_CLAUDE_OAUTH_TOKEN: "sk-ant-oat01-FAKE-OPERATOR-TOKEN-FOR-TEST-ONLY",
    FX_SIGNIN_ALLOWLIST: login,
    ...over,
  });
  const sandbox = (over: Record<string, string | undefined> = {}) =>
    createVerifySandbox({ pool, platformOpsPool, env: env(over), hooks: { ownHosts: () => new Set(["app.example.test"]), bypassSecretFor: () => undefined, routes: () => [], excused: () => new Set<string>(), saves: () => false } });

  it("is on only for a listed repository on a staging deployment", () => {
    expect(sandbox().enabled(repoId.toUpperCase())).toBe(true);
    expect(sandbox().enabled(randomUUID())).toBe(false);
    for (const over of [{ FX_VERIFY_SESSION_REPO_IDS: undefined }, { FX_VERIFY_SESSION_USER_ID: undefined }, { FX_DEPLOY_KIND: "production" }]) expect(sandbox(over).enabled(repoId)).toBe(false);
  });

  it.each([
    ["all conditions hold", {}, BASE, null],
    ["another host", {}, "https://elsewhere.example.test", "target_not_allowed"],
    ["a production deployment", { FX_DEPLOY_KIND: "production" }, BASE, "target_not_allowed"],
    ["a user that does not exist", { FX_VERIFY_SESSION_USER_ID: "99999999-9999-4999-8999-999999999999" }, BASE, "test_account_missing"],
    ["an account not marked as ours", { FX_OPERATOR_ACCOUNT_IDS: "" }, BASE, "sandbox_not_set_up"],
    ["no operator token", { FX_OPERATOR_CLAUDE_OAUTH_TOKEN: undefined }, BASE, "sandbox_not_set_up"],
    ["no sign-in list", { FX_SIGNIN_ALLOWLIST: undefined }, BASE, "sandbox_not_set_up"],
    ["a login off the sign-in list", { FX_SIGNIN_ALLOWLIST: "someone-else" }, BASE, "test_account_not_allowed"],
  ] as const)("%s", async (_label, over, baseUrl, want) => {
    expect(await sandbox(over).check(accountId, baseUrl)).toBe(want);
    if (want !== null) expect(await sandbox(over).open({ accountId, runId: randomUUID(), baseUrl })).toBeNull();
  });

  it("ending a run's sign-in puts back what the run changed", async () => {
    const run = randomUUID();
    await admin.query("INSERT INTO agent_runs (id, account_id, role, runtime, status) VALUES ($1, $2, 'deploy-verifier', 'production', 'running')", [run, accountId]);
    const notice = (await admin.query<{ id: string }>("INSERT INTO account_notices (account_id, user_id, kind, ref) VALUES ($1, $2, 'runner.linked', $3) RETURNING id", [accountId, userId, randomUUID()])).rows[0]!.id;
    const dismissed = async (): Promise<boolean> => (await admin.query<{ d: boolean }>("SELECT dismissed_at IS NOT NULL AS d FROM account_notices WHERE id = $1", [notice])).rows[0]!.d;
    await admin.query("BEGIN");
    await admin.query("SELECT set_config('app.verify_run_id', $1, true)", [run]);
    await admin.query("UPDATE account_notices SET dismissed_at = now() WHERE id = $1", [notice]);
    await admin.query("COMMIT");
    expect(await dismissed()).toBe(true);
    await sandbox().revoke(run);
    expect(await dismissed()).toBe(false);
  });

  it("a user who left the workspace", async () => {
    const other = randomUUID();
    await seedAccount(admin, other);
    expect(await sandbox({ FX_OPERATOR_ACCOUNT_IDS: other }).check(other, BASE)).toBe("test_account_not_member");
  });
});
