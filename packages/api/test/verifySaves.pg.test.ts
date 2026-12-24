import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool, PoolClient } from "pg";
import { createPool } from "@fx/db/src/pool.js";
import { SESSION_COOKIE_NAME, signSession } from "@fx/core/src/auth/session.js";
import { readVerifyRefusals, signVerifySession } from "@fx/core/src/auth/verifyRunSession.js";
import { restoreVerifyRun } from "@fx/core/src/verify/changes.js";
import { handleApiRequest } from "../src/handler.js";
import { seedAccountWithMember } from "./helpers/seed.js";

/**
 * D#6: the journeys a check may save in, made by a real verification session through the real routes: save, read it back with a
 * new request as a reload does, undo, read again, with a refused approval in between. Then the server's put-back, and the
 * switch: without it the same session saves nothing.
 */
describe("D#6: a verification session saves, reloads and undoes", () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let pool: Pool;
  let platformOpsPool: Pool;
  const saved = { ...process.env };
  let accountId: string;
  let userId: string;
  let repoId: string;
  let owner: string;
  let item: string;

  const one = async (sql: string, values: unknown[] = []): Promise<string> => (await admin.query<{ id: string }>(`${sql} RETURNING id`, values)).rows[0]!.id;

  async function call(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
    const headers = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${token}`, "content-type": "application/json", ...(method === "POST" && /^\/discussions(\/[^/]+\/comments)?$/.test(path) ? { "idempotency-key": randomUUID() } : {}) });
    const res = await handleApiRequest(new Request(`http://localhost/api/v1${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), pool, platformOpsPool);
    const text = await res.text();
    return { status: res.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
  }
  async function ok(token: string, method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
    const res = await call(token, method, path, body);
    expect(res.status, `${method} ${path}: ${JSON.stringify(res.json)}`).toBeLessThan(300);
    return res.json;
  }
  const refused = async (token: string, method: string, path: string, body?: unknown): Promise<void> => {
    const res = await call(token, method, path, body);
    expect([res.status, (res.json.error as { code?: string } | undefined)?.code], `${method} ${path}: ${JSON.stringify(res.json)}`).toEqual([403, "verify_refused"]);
  };

  async function check(): Promise<{ run: string; token: string }> {
    const run = await one(`INSERT INTO agent_runs (account_id, role, runtime, status, dispatch_repo_id) VALUES ($1, 'deploy-verifier', 'production', 'running', $2)`, [accountId, repoId]);
    const signed = await signVerifySession({ pool, platformOpsPool }, { accountId, runId: run }, process.env);
    expect(signed === null).toBe(false);
    return { run, token: signed!.token };
  }

  const records = async (run: string): Promise<number> => Number((await admin.query<{ n: string }>("SELECT count(*) AS n FROM verify_changes WHERE run_id = $1", [run])).rows[0]!.n);
  const state = async (): Promise<unknown> => (await admin.query(`SELECT
      (SELECT coalesce(json_agg(json_build_array(id, title, stage) ORDER BY id), '[]') FROM work_items WHERE account_id = $1) AS items,
      (SELECT count(*) FROM discussions WHERE account_id = $1) AS discussions,
      (SELECT count(*) FROM discussion_comments WHERE account_id = $1) AS comments,
      (SELECT count(*) FROM context_rules WHERE account_id = $1) AS rules,
      (SELECT count(*) FROM account_notices WHERE account_id = $1 AND dismissed_at IS NULL) AS notices,
      (SELECT count(*) FROM account_wallpapers WHERE account_id = $1) AS wallpapers`, [accountId])).rows[0];

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    pool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    ({ accountId, userId } = await seedAccountWithMember(admin, { role: "owner" }));
    const login = `saver-${userId.slice(0, 8)}`;
    await admin.query("UPDATE users SET github_login = $2, github_user_id = $3 WHERE id = $1", [userId, login, Math.floor(Math.random() * 1e9)]);
    repoId = await one(`INSERT INTO repos (account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, NULL, $2, 'web', 'acme', 'w')`, [accountId, Math.floor(Math.random() * 1e9)]);
    await admin.query(`INSERT INTO verify_settings (account_id, repo_id, enabled, base_url) VALUES ($1, $2, true, 'https://staging.example')`, [accountId, repoId]);
    item = await one(`INSERT INTO work_items (account_id, repo_id, kind, provenance, title) VALUES ($1, $2, 'issue', 'internal', 'a real item')`, [accountId, repoId]);
    Object.assign(process.env, {
      FX_DEPLOY_KIND: "staging", FX_DEPLOY_ENV: "staging", FX_VERIFY_SAVES: "1",
      FX_SESSION_SECRET: randomBytes(32).toString("hex"), FX_CURSOR_KEY_V1: randomBytes(32).toString("base64"),
      FX_SIGNIN_ALLOWLIST: login, FX_OPERATOR_ACCOUNT_IDS: accountId, FX_VERIFY_SESSION_REPO_IDS: repoId, FX_VERIFY_SESSION_USER_ID: userId,
    });
    owner = await signSession({ userId, accountId });
  });

  afterAll(async () => {
    process.env = saved;
    admin.release();
    await adminPool.end();
    await pool.end();
    await platformOpsPool.end();
  });

  beforeEach(async () => {
    process.env.FX_VERIFY_SAVES = "1";
    await admin.query("DELETE FROM rate_limit_windows");
  });

  it("an item of its own: comment, close and reopen, with an approval refused in between, and nothing left", async () => {
    const before = await state();
    const { run, token } = await check();
    const made = await ok(token, "POST", "/discussions", { title: "made by the check", kind: "feature", body: "b" });
    const root = (await admin.query<{ id: string }>("SELECT root_work_item_id AS id FROM discussions WHERE id = $1", [made.id])).rows[0]!.id;
    const comment = await ok(token, "POST", `/discussions/${made.id as string}/comments`, { body: "said by the check" });
    await ok(token, "PATCH", `/comments/${comment.id as string}`, { body: "and edited" });
    expect(JSON.stringify(await ok(token, "GET", `/discussions/${made.id as string}/comments`))).toContain("and edited");

    await ok(token, "POST", `/work-items/${root}/close`);
    expect((await ok(token, "GET", `/work-items/${root}`)).stage).toBe("closed");
    await refused(token, "POST", `/work-items/${root}/approve`);
    await ok(token, "POST", `/work-items/${root}/reopen`);
    expect((await ok(token, "GET", `/work-items/${root}`)).stage).not.toBe("closed");
    await ok(token, "DELETE", `/comments/${comment.id as string}`);
    await ok(token, "POST", `/work-items/${root}/close`);

    const counts = await restoreVerifyRun(platformOpsPool, run);
    expect(counts, JSON.stringify(counts)).toMatchObject({ restored: 0, left: 0 });
    expect(await state()).toEqual(before);
    expect((await readVerifyRefusals(pool, { accountId, userId, runId: run })).map((r) => r.route)).toEqual(["approveWorkItem"]);
  });

  it("a notice it dismisses, which the server puts back", async () => {
    const notice = await one(`INSERT INTO account_notices (account_id, user_id, kind, ref) VALUES ($1, $2, 'runner.linked', $3)`, [accountId, userId, randomUUID()]);
    await one(`INSERT INTO account_wallpapers (account_id, image, content_type, width, height, byte_length, sha256, prompt, prompt_source, model) VALUES ($1, '\\x0102', 'image/png', 256, 256, 2, $2, 'sea', 'typed', 'm')`, [accountId, randomBytes(32)]);
    const before = await state();
    const { run, token } = await check();
    await ok(token, "POST", `/account/notices/${notice}/dismiss`);
    // The app has no way back for this: the server puts it back.
    const counts = await restoreVerifyRun(platformOpsPool, run);
    expect(counts, JSON.stringify(counts)).toMatchObject({ restored: 1, left: 0 });
    expect(await state()).toEqual(before);
  });

  it("nothing that was there before the run, and nothing that reaches outside, may be written", async () => {
    const theirs = await ok(owner, "POST", "/discussions", { title: "a person's", kind: "feature", body: "b" });
    const note = await ok(owner, "POST", `/discussions/${theirs.id as string}/comments`, { body: "a person's words" });
    const rule = await ok(owner, "PUT", "/context-rules", { scope: "repo", repo_id: repoId, kind: "exclude", path: "private/**" });
    const before = await state();
    const { run, token } = await check();
    await refused(token, "PATCH", `/discussions/${theirs.id as string}`, { security: true });
    await refused(token, "POST", `/discussions/${theirs.id as string}/comments`, { body: "x" });
    await refused(token, "PATCH", `/comments/${note.id as string}`, { body: "x" });
    await refused(token, "DELETE", `/comments/${note.id as string}`);
    await refused(token, "POST", `/work-items/${item}/close`);
    await refused(token, "DELETE", `/account/wallpapers/${randomUUID()}`);
    await refused(token, "DELETE", `/context-rules/${rule.id as string}`);
    // No exclude rule at all, on the repository or on an item: a real run that starts while one stands keeps it.
    await refused(token, "PUT", "/context-rules", { scope: "repo", repo_id: repoId, kind: "exclude", path: "**" });
    await refused(token, "PUT", "/context-rules", { scope: "item", work_item_id: item, kind: "exclude", path: "a/**" });
    await refused(token, "PUT", "/context-rules", { scope: "repo", repo_id: repoId, kind: "pin", path: "a.ts" });
    // The rules a real item's runs take stay what they were while the check is running.
    expect((await admin.query("SELECT kind, path FROM context_rules WHERE account_id = $1", [accountId])).rows).toEqual([{ kind: "exclude", path: "private/**" }]);
    await refused(token, "POST", "/discussions", { title: "in a repository", kind: "feature", body: "b", repo_id: repoId });
    expect(await records(run)).toBe(0);
    expect(await state()).toEqual(before);
  });

  it("a person's comment in the run's own discussion stays theirs", async () => {
    const { run, token } = await check();
    const made = await ok(token, "POST", "/discussions", { title: "the check's own", kind: "feature", body: "b", visibility: "public" });
    expect(made.visibility).toBe("private");
    const theirs = await ok(owner, "POST", `/discussions/${made.id as string}/comments`, { body: "a person's words" });
    const written = await records(run);
    await refused(token, "PATCH", `/comments/${theirs.id as string}`, { body: "x" });
    await refused(token, "DELETE", `/comments/${theirs.id as string}`);
    expect(await records(run)).toBe(written);
    await restoreVerifyRun(platformOpsPool, run);
    expect((await admin.query("SELECT body, deleted_at FROM discussion_comments WHERE id = $1", [theirs.id])).rows).toEqual([{ body: "a person's words", deleted_at: null }]);
  });

  it("with the setting off, or on production with it on, the session saves nothing", async () => {
    const { run, token } = await check();
    const attempt = () => refused(token, "POST", "/discussions", { title: "not saved", kind: "feature", body: "b" });
    delete process.env.FX_VERIFY_SAVES;
    await attempt();
    process.env.FX_VERIFY_SAVES = "1";
    process.env.FX_DEPLOY_ENV = "production";
    try {
      // No session is accepted on production at all, whatever the setting says.
      expect((await call(token, "POST", "/discussions", { title: "not saved", kind: "feature", body: "b" })).status).toBeGreaterThanOrEqual(401);
    } finally {
      process.env.FX_DEPLOY_ENV = "staging";
    }
    expect(await records(run)).toBe(0);
  });
});
