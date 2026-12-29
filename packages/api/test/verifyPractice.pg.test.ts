import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool, PoolClient } from "pg";
import { createPool } from "@fx/db/src/pool.js";
import { SESSION_COOKIE_NAME, signSession } from "@fx/core/src/auth/session.js";
import { signVerifySession } from "@fx/core/src/auth/verifyRunSession.js";
import { readVerifyChanges, restoreDueVerifyRuns, restoreVerifyRun } from "@fx/core/src/verify/changes.js";
import { createPracticeObjects, PRACTICE_PICTURE_LABEL, practiceItemTitle, practiceNeeds } from "@fx/core/src/verify/practice.js";
import { saveShortfall } from "@fx/core/src/verify/saves.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { exportChunks } from "../src/account/export.js";
import { handleApiRequest } from "../src/handler.js";
import { seedAccountWithMember } from "./helpers/seed.js";

/** D#6: each check that may save has its own practice item and picture (migration 1246). Only that check sees them; nothing else counts them; they are gone after it. */
describe("D#6: a check's practice objects", () => {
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
  let wallpaper: string;

  const one = async (sql: string, values: unknown[] = []): Promise<string> => (await admin.query<{ id: string }>(`${sql} RETURNING id`, values)).rows[0]!.id;

  async function call(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
    const headers = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${token}`, "content-type": "application/json" });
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

  async function check(needs = { item: true, wallpaper: true, queue: false }):Promise<{ run: string; token: string; title: string; itemId: string; pictureId: string }> {
    const run = await one(`INSERT INTO agent_runs (account_id, role, runtime, status, dispatch_repo_id) VALUES ($1, 'deploy-verifier', 'production', 'running', $2)`, [accountId, repoId]);
    const signed = await signVerifySession({ pool, platformOpsPool }, { accountId, runId: run }, process.env);
    const title = practiceItemTitle(randomUUID());
    await createPracticeObjects(platformOpsPool, run, repoId, title, needs);
    const id = async (table: string) => (await admin.query<{ id: string }>(`SELECT id FROM ${table} WHERE verify_run_id = $1`, [run])).rows[0]?.id ?? "";
    return { run, token: signed!.token, title, itemId: await id("work_items"), pictureId: await id("account_wallpapers") };
  }

  const list = async (token: string, path: string): Promise<string> => JSON.stringify(await ok(token, "GET", path));
  const state = async (): Promise<unknown> => (await admin.query(`SELECT
      (SELECT coalesce(json_agg(json_build_array(id, title, stage) ORDER BY id), '[]') FROM work_items WHERE account_id = $1) AS items,
      (SELECT count(*) FROM context_rules WHERE account_id = $1) AS rules,
      (SELECT coalesce(json_agg(id ORDER BY id), '[]') FROM account_wallpapers WHERE account_id = $1) AS wallpapers`, [accountId])).rows[0];

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    pool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    ({ accountId, userId } = await seedAccountWithMember(admin, { role: "owner" }));
    const login = `practice-${userId.slice(0, 8)}`;
    await admin.query("UPDATE users SET github_login = $2, github_user_id = $3 WHERE id = $1", [userId, login, Math.floor(Math.random() * 1e9)]);
    repoId = await one(`INSERT INTO repos (account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, NULL, $2, 'web', 'acme', 'w')`, [accountId, Math.floor(Math.random() * 1e9)]);
    await admin.query(`INSERT INTO verify_settings (account_id, repo_id, enabled, base_url) VALUES ($1, $2, true, 'https://staging.example')`, [accountId, repoId]);
    item = await one(`INSERT INTO work_items (account_id, repo_id, kind, provenance, title) VALUES ($1, $2, 'issue', 'internal', 'a real item')`, [accountId, repoId]);
    wallpaper = await one(`INSERT INTO account_wallpapers (account_id, image, content_type, width, height, byte_length, sha256, prompt, prompt_source, model) VALUES ($1, '\\x0102', 'image/png', 256, 256, 2, $2, 'sea', 'typed', 'm')`, [accountId, randomBytes(32)]);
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

  it("are made only when a point asks for them", () => {
    const of = (...texts: string[]) => practiceNeeds(texts.map((text, i) => ({ id: `c${i + 1}`, source: "criterion", text })) as never);
    expect(of("The page opens", "The list sorts by date")).toEqual({ item: false, wallpaper: false, queue: false });
    expect(of("An item can be closed and reopened")).toEqual({ item: true, wallpaper: false, queue: false });
    expect(of("An exclude path added to an item is saved")).toEqual({ item: true, wallpaper: false, queue: false });
    expect(of("A deleted wallpaper is not in the collection after a reload")).toEqual({ item: false, wallpaper: true, queue: false });
  });

  it("only their own check sees them; people, another check and another account do not", async () => {
    const a = await check();
    const b = await check();
    expect(a.itemId).not.toBe("");
    expect(a.title).not.toBe(b.title);
    expect(await list(a.token, "/work-items")).toContain(a.title);
    expect(await list(a.token, "/work-items")).not.toContain(b.title);
    expect(await list(a.token, "/account/wallpapers")).toContain(PRACTICE_PICTURE_LABEL);
    expect((await ok(a.token, "GET", "/account/wallpapers") as { wallpapers: unknown[] }).wallpapers).toHaveLength(2);

    expect(await list(owner, "/work-items")).not.toContain("Practice item");
    expect((await ok(owner, "GET", "/account/wallpapers") as { wallpapers: unknown[] }).wallpapers).toHaveLength(1);
    expect((await call(owner, "GET", `/work-items/${a.itemId}`)).status).toBe(404);
    expect((await call(owner, "POST", `/work-items/${a.itemId}/close`)).status).toBe(404);
    expect((await call(owner, "DELETE", `/account/wallpapers/${a.pictureId}`)).status).toBe(404);
    expect((await call(b.token, "GET", `/work-items/${a.itemId}`)).status).toBe(404);
    await refused(b.token, "POST", `/work-items/${a.itemId}/close`);
    await refused(b.token, "DELETE", `/account/wallpapers/${a.pictureId}`);
    const other = await seedAccountWithMember(admin, { role: "owner" });
    const counted = await withTenant(pool, other.accountId, other.userId, async (c) => (await c.query("SELECT 1 FROM work_items WHERE id = $1", [a.itemId])).rows.length);
    expect(counted).toBe(0);
    // Asked for twice, made once.
    await createPracticeObjects(platformOpsPool, a.run, repoId, a.title, { item: true, wallpaper: true, queue: false });
    expect((await admin.query("SELECT 1 FROM work_items WHERE verify_run_id = $1", [a.run])).rows).toHaveLength(1);
    await restoreVerifyRun(platformOpsPool, a.run);
    await restoreVerifyRun(platformOpsPool, b.run);
  });

  it("the check closes, reopens, excludes on its item and deletes its picture, and nothing is left or counted against it", async () => {
    const before = await state();
    const { run, token, itemId, pictureId } = await check();
    await ok(token, "POST", `/work-items/${itemId}/close`);
    expect((await ok(token, "GET", `/work-items/${itemId}`)).stage).toBe("closed");
    await ok(token, "POST", `/work-items/${itemId}/reopen`);
    const rule = await ok(token, "PUT", "/context-rules", { scope: "item", work_item_id: itemId, kind: "exclude", path: "docs/notes.md" });
    expect(await list(token, `/context-rules?work_item_id=${itemId}`)).toContain("docs/notes.md");
    await ok(token, "DELETE", `/context-rules/${rule.id as string}`);
    await ok(token, "DELETE", `/account/wallpapers/${pictureId}`);

    // Nothing else.
    await refused(token, "PUT", "/context-rules", { scope: "item", work_item_id: item, kind: "exclude", path: "a.md" });
    await refused(token, "PUT", "/context-rules", { scope: "repo", repo_id: repoId, kind: "exclude", path: "a.md" });
    await refused(token, "PUT", "/context-rules", { scope: "item", work_item_id: itemId, kind: "pin", path: "a.md" });
    await refused(token, "DELETE", `/account/wallpapers/${wallpaper}`);
    await refused(token, "POST", `/work-items/${item}/close`);
    await refused(token, "POST", `/work-items/${itemId}/approve`);

    const counts = await restoreVerifyRun(platformOpsPool, run);
    expect(counts, JSON.stringify(counts)).toMatchObject({ left: 0 });
    const changes = await withTenant(pool, accountId, userId, (c) => readVerifyChanges(c, accountId, run));
    expect(changes.length).toBeGreaterThan(0);
    expect(changes.every((c) => c.practice === true && c.outcome === "undone"), JSON.stringify(changes)).toBe(true);
    expect(saveShortfall(changes, 3, 1)).toBeNull();
    expect(await state()).toEqual(before);
  });

  it("nothing outside the check can point a row at its practice item", async () => {
    const { run, itemId } = await check();
    const res = await call(owner, "POST", `/work-items/${itemId}/corrections`, { kind: "run_note", body: "a note" });
    expect([res.status, (res.json.error as { code?: string } | undefined)?.code], JSON.stringify(res.json)).toEqual([404, "not_found"]);
    await restoreVerifyRun(platformOpsPool, run);
  });

  it("is not in the account export", async () => {
    const { run, title, itemId, pictureId } = await check();
    let file = "";
    for await (const chunk of exportChunks(pool, accountId, userId, new Date())) file += chunk;
    for (const named of [title, itemId, pictureId, PRACTICE_PICTURE_LABEL]) expect(file, named).not.toContain(named);
    expect(file).toContain(item);
    await restoreVerifyRun(platformOpsPool, run);
  });

  it("is removed by a later pass when the put-back had to leave it", async () => {
    const before = await state();
    const { run } = await check();
    await admin.query("UPDATE agent_runs SET status = 'failed' WHERE id = $1", [run]);
    await admin.query("UPDATE verify_changes SET outcome = 'left_in_use', settled_at = now() WHERE run_id = $1 AND practice = 'made'", [run]);
    expect(await state()).not.toEqual(before);
    await restoreDueVerifyRuns(platformOpsPool, (err) => {
      throw err;
    });
    expect(await state()).toEqual(before);
  });

  it("a leftover that still cannot be removed goes to the back of the line", async () => {
    const { run } = await check({ item: true, wallpaper: false, queue: false });
    await admin.query("UPDATE agent_runs SET status = 'failed' WHERE id = $1", [run]);
    await admin.query("UPDATE verify_changes SET outcome = 'left_in_use', settled_at = now() - interval '1 day' WHERE run_id = $1 AND practice = 'made'", [run]);
    await admin.query("CREATE FUNCTION zz_hold() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'held'; END $f$");
    await admin.query("CREATE TRIGGER zz_hold BEFORE DELETE ON work_items FOR EACH ROW WHEN (OLD.verify_run_id IS NOT NULL) EXECUTE FUNCTION zz_hold()");
    const tried = async () => (await admin.query<{ fresh: boolean; outcome: string }>("SELECT settled_at > now() - interval '1 hour' AS fresh, outcome FROM verify_changes WHERE run_id = $1 AND practice = 'made'", [run])).rows[0];
    try {
      await restoreDueVerifyRuns(platformOpsPool, (err) => {
        throw err;
      });
      expect(await tried()).toEqual({ fresh: true, outcome: "left_in_use" });
    } finally {
      await admin.query("DROP TRIGGER zz_hold ON work_items; DROP FUNCTION zz_hold()");
    }
    await restoreDueVerifyRuns(platformOpsPool, (err) => {
      throw err;
    });
    expect(await tried()).toMatchObject({ outcome: "restored" });
  });

  it("go with a check that died", async () => {
    const before = await state();
    const { run, itemId } = await check();
    expect(itemId).not.toBe("");
    await admin.query("UPDATE agent_runs SET status = 'failed' WHERE id = $1", [run]);
    await restoreDueVerifyRuns(platformOpsPool, (err) => {
      throw err;
    });
    expect(await state()).toEqual(before);
    // A run that is over gets none.
    await createPracticeObjects(platformOpsPool, run, repoId, "late", { item: true, wallpaper: true, queue: false });
    expect(await state()).toEqual(before);
  });
});
