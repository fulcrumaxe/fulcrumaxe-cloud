import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool, PoolClient } from "pg";
import { createPool } from "@fx/db/src/pool.js";
import { SESSION_COOKIE_NAME, signSession } from "@fx/core/src/auth/session.js";
import { signVerifySession } from "@fx/core/src/auth/verifyRunSession.js";
import { readVerifyChanges, restoreDueVerifyRuns, restoreVerifyRun } from "@fx/core/src/verify/changes.js";
import { createPracticeObjects, practiceItemTitle, practiceNeeds, type PracticeNeeds } from "@fx/core/src/verify/practice.js";
import { saveShortfall } from "@fx/core/src/verify/saves.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { handleApiRequest } from "../src/handler.js";
import { seedAccountWithMember } from "./helpers/seed.js";

/** D#6: a check of priority and order gets cards of its own to set and move (migration 1263). It saves on those cards and on no other row. */
describe("D#6: a check's practice cards for priority and order [pg]", () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let pool: Pool;
  let platformOpsPool: Pool;
  const saved = { ...process.env };
  let accountId: string;
  let userId: string;
  let repoId: string;
  let owner: string;
  let ranked: string;
  let older: string;
  let newer: string;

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
  const set = (token: string, id: string, body: unknown) => ok(token, "PATCH", `/work-items/${id}/priority`, body);

  interface Check { run: string; token: string; title: string; cards: Record<"A" | "B" | "C" | "D" | "E", string> }
  async function check(needs: PracticeNeeds = { item: false, wallpaper: false, queue: true }): Promise<Check> {
    const run = await one(`INSERT INTO agent_runs (account_id, role, runtime, status, dispatch_repo_id) VALUES ($1, 'deploy-verifier', 'production', 'running', $2)`, [accountId, repoId]);
    const signed = await signVerifySession({ pool, platformOpsPool }, { accountId, runId: run }, process.env);
    const title = practiceItemTitle(randomUUID());
    await createPracticeObjects(platformOpsPool, run, repoId, title, needs);
    const made = await admin.query<{ id: string; title: string }>(`SELECT id, title FROM work_items WHERE verify_run_id = $1`, [run]);
    const cards = Object.fromEntries(made.rows.filter((r) => / [A-E]$/.test(r.title)).map((r) => [r.title.slice(-1), r.id])) as Check["cards"];
    return { run, token: signed!.token, title, cards };
  }

  /** Every row that is not a check's own: what no check may change. */
  const real = async (): Promise<unknown> =>
    (await admin.query(`SELECT id, stage, priority, queue_rank::text FROM work_items WHERE account_id = $1 AND verify_run_id IS NULL ORDER BY id`, [accountId])).rows;
  /** The ids of the items of one column in queue order, as the check's session reads them. */
  async function column(token: string, stage: string, among: readonly string[]): Promise<string[]> {
    const { data } = (await ok(token, "GET", `/work-items?stage=${stage}&sort=queue&limit=100`)) as { data: { id: string }[] };
    return data.map((i) => i.id).filter((id) => among.includes(id));
  }
  const rowOf = async (id: string) => (await admin.query<{ priority: number; queue_rank: string | null }>(`SELECT priority, queue_rank::text FROM work_items WHERE id = $1`, [id])).rows[0]!;

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    pool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    ({ accountId, userId } = await seedAccountWithMember(admin, { role: "owner" }));
    const login = `queue-${userId.slice(0, 8)}`;
    await admin.query("UPDATE users SET github_login = $2, github_user_id = $3 WHERE id = $1", [userId, login, Math.floor(Math.random() * 1e9)]);
    repoId = await one(`INSERT INTO repos (account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, NULL, $2, 'web', 'acme', 'q')`, [accountId, Math.floor(Math.random() * 1e9)]);
    await admin.query(`INSERT INTO verify_settings (account_id, repo_id, enabled, base_url) VALUES ($1, $2, true, 'https://staging.example')`, [accountId, repoId]);
    const insert = (title: string, rank: number | null, ago: string) =>
      one(`INSERT INTO work_items (account_id, repo_id, kind, provenance, title, stage, queue_rank, created_at) VALUES ($1, $2, 'issue', 'internal', $3, 'spec_ready', $4, now() - $5::interval)`, [accountId, repoId, title, rank, ago]);
    ranked = await insert("a real ranked item", 4096, "9 days");
    older = await insert("a real item with no place", null, "8 days");
    newer = await insert("another real item with no place", null, "7 days");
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

  // Another file of this package switches the rule off for its own tests and on again: everything here is proven with it on.
  it("the database rule is on", async () => {
    expect((await admin.query(`SELECT tgenabled FROM pg_trigger WHERE tgname = 'verify_queue_practice_only' AND tgrelid = 'work_items'::regclass`)).rows).toEqual([{ tgenabled: "O" }]);
  });

  it("are made only for a point about priority or order", () => {
    const of = (text: string) => practiceNeeds([{ id: "c1", source: "criterion", text }] as never).queue;
    for (const text of ["Set an older item to Urgent in its view", "Press \"Move up\" on the second", "Items in Done have no priority choice and no move buttons", "Press Move down on that card"]) expect(of(text), text).toBe(true);
    for (const text of ["The page opens", "An item can be closed and reopened", "The list sorts by date"]) expect(of(text), text).toBe(false);
  });

  it("are two Triaged and three Spec ready, all Normal, with wide places after the real ones and no repository, and only their check sees them", async () => {
    const a = await check();
    const b = await check({ item: true, wallpaper: false, queue: true });
    const rows = (await admin.query(`SELECT right(title, 1) AS name, stage, priority, queue_rank::text, repo_id, provenance FROM work_items WHERE verify_run_id = $1 ORDER BY queue_rank`, [a.run])).rows;
    expect(rows).toEqual(["A", "B", "C", "D", "E"].map((name, i) => ({ name, stage: i < 2 ? "triaged" : "spec_ready", priority: 2, queue_rank: String(4096 + (i + 1) * 1048576), repo_id: null, provenance: "internal" })));
    // With the single practice item of the other points, and asked for twice: six rows.
    await createPracticeObjects(platformOpsPool, b.run, repoId, b.title, { item: true, wallpaper: false, queue: true });
    expect((await admin.query(`SELECT 1 FROM work_items WHERE verify_run_id = $1`, [b.run])).rows).toHaveLength(6);

    const mine = Object.values(a.cards);
    expect(await column(a.token, "spec_ready", [...mine, ranked, older, newer])).toEqual([ranked, a.cards.C, a.cards.D, a.cards.E, older, newer]);
    expect(await column(a.token, "triaged", mine)).toEqual([a.cards.A, a.cards.B]);
    expect(await column(owner, "spec_ready", [...mine, ...Object.values(b.cards)])).toEqual([]);
    expect(await column(b.token, "spec_ready", mine)).toEqual([]);
    expect((await call(owner, "PATCH", `/work-items/${a.cards.C}/priority`, { priority: "urgent" })).status).toBe(404);
    await restoreVerifyRun(platformOpsPool, a.run);
    await restoreVerifyRun(platformOpsPool, b.run);
  });

  it("the check sets priority and moves its cards, the change holds, no other row changes, and nothing is left", async () => {
    const before = await real();
    const { run, token, cards } = await check();
    const { A, C, D, E } = cards;

    await set(token, A, { priority: "urgent" });
    expect((await ok(token, "GET", `/work-items/${A}`)).priority).toBe("urgent");
    await set(token, A, { priority: "normal" });
    expect((await ok(token, "GET", `/work-items/${A}`)).priority).toBe("normal");

    const three = [C, D, E];
    await set(token, D, { move: { before: C } });
    expect(await column(token, "spec_ready", three)).toEqual([D, C, E]);
    await set(token, D, { move: { before: E } });
    expect(await column(token, "spec_ready", three)).toEqual([C, D, E]);
    await set(token, E, { move: "up" });
    await set(token, E, { move: "top" });
    expect((await column(token, "spec_ready", three))[0]).toBe(E);

    expect(await real()).toEqual(before);
    const counts = await restoreVerifyRun(platformOpsPool, run);
    expect(counts, JSON.stringify(counts)).toMatchObject({ left: 0 });
    const changes = await withTenant(pool, accountId, userId, (c) => readVerifyChanges(c, accountId, run));
    expect(changes.filter((c) => c.table === "work_items").length).toBeGreaterThan(5);
    expect(changes.every((c) => c.practice === true && c.outcome === "undone"), JSON.stringify(changes)).toBe(true);
    expect(saveShortfall(changes, 3)).toBeNull();
    expect((await admin.query(`SELECT 1 FROM work_items WHERE verify_run_id = $1`, [run])).rows).toHaveLength(0);
    expect(await real()).toEqual(before);
  });

  it("no other row: not a real item, not an item the check made itself, not another check's card, and no start of work", async () => {
    const before = await real();
    const a = await check();
    const b = await check();
    const own = await ok(a.token, "POST", "/discussions", { title: "a check's own", body: "text", kind: "feature" });
    const ownItem = (await admin.query<{ id: string }>(`SELECT root_work_item_id AS id FROM discussions WHERE id = $1`, [own.id])).rows[0]!.id;
    for (const id of [ranked, older, ownItem]) {
      await refused(a.token, "PATCH", `/work-items/${id}/priority`, { priority: "urgent" });
      await refused(a.token, "PATCH", `/work-items/${id}/priority`, { move: "top" });
    }
    await refused(a.token, "PATCH", `/work-items/${b.cards.C}/priority`, { priority: "urgent" });
    for (const act of ["approve", "cancel"]) await refused(a.token, "POST", `/work-items/${a.cards.C}/${act}`, {});
    expect((await real() as { id: string }[]).filter((r) => r.id !== ownItem)).toEqual(before);
    expect(await rowOf(b.cards.C)).toMatchObject({ priority: 2 });
    await restoreVerifyRun(platformOpsPool, a.run);
    await restoreVerifyRun(platformOpsPool, b.run);
    expect(await real()).toEqual(before);
  });

  it("a move that would renumber real items is refused whole; a person making the same move renumbers them", async () => {
    const before = await real();
    const { run, token, cards } = await check();
    const { A, E } = cards;
    // A card that lost its place sits after the real items with none, so a move to just before it has no room without numbering them all.
    await set(token, A, { priority: "high" });
    await set(token, A, { priority: "normal" });
    expect((await rowOf(A)).queue_rank).toBeNull();
    const rankOfE = (await rowOf(E)).queue_rank;
    await refused(token, "PATCH", `/work-items/${E}/priority`, { move: { before: A } });
    expect(await real()).toEqual(before);
    expect((await rowOf(E)).queue_rank).toBe(rankOfE);
    await restoreVerifyRun(platformOpsPool, run);

    // Ranked first, then the two with no place: moving the ranked one between those two has no room, so both are numbered.
    await set(owner, ranked, { move: { before: newer } });
    expect((await rowOf(older)).queue_rank).not.toBeNull();
    await admin.query(`UPDATE work_items SET queue_rank = CASE WHEN id = $1 THEN 4096 END WHERE account_id = $2 AND verify_run_id IS NULL`, [ranked, accountId]);
  });

  it("what the check is told works: priority on A and B, then moves among C, D and E; a card that gave up its place cannot be moved", async () => {
    const before = await real();
    const { run, token, cards } = await check();
    const { A, B, C, D, E } = cards;
    for (const [id, to] of [[A, "urgent"], [A, "normal"], [B, "high"], [B, "normal"]] as const) await set(token, id, { priority: to });
    const three = [C, D, E];
    await set(token, D, { move: { before: C } });
    expect(await column(token, "spec_ready", three)).toEqual([D, C, E]);
    await set(token, D, { move: { before: E } });
    expect(await column(token, "spec_ready", three)).toEqual([C, D, E]);
    // Moved first, a card can still take another priority.
    await set(token, D, { priority: "urgent" });
    // The other order is the check's own fence: refused, recorded on the run (so the point goes to a person), and nothing changes.
    await refused(token, "PATCH", `/work-items/${A}/priority`, { move: "up" });
    const recorded = await admin.query(`SELECT payload->>'route' AS route FROM run_events WHERE run_id = $1 AND kind = 'verify.refused'`, [run]);
    expect(recorded.rows).toEqual([{ route: "setWorkItemPriority" }]);
    expect(await real()).toEqual(before);
    await restoreVerifyRun(platformOpsPool, run);
  });

  it("go with a check that died after moving them", async () => {
    const before = await real();
    const { run, token, cards } = await check();
    await set(token, cards.D, { move: { before: cards.C } });
    await set(token, cards.A, { priority: "urgent" });
    await admin.query("UPDATE agent_runs SET status = 'failed' WHERE id = $1", [run]);
    await restoreDueVerifyRuns(platformOpsPool, (err) => {
      throw err;
    });
    expect((await admin.query(`SELECT 1 FROM work_items WHERE verify_run_id = $1`, [run])).rows).toHaveLength(0);
    expect(await real()).toEqual(before);
    await createPracticeObjects(platformOpsPool, run, repoId, "late", { item: false, wallpaper: false, queue: true });
    expect((await admin.query(`SELECT 1 FROM work_items WHERE verify_run_id = $1`, [run])).rows).toHaveLength(0);
  });

  it("a card in Spec ready is seen by nothing that picks up work", async () => {
    const { run, cards } = await check();
    const ids = Object.values(cards);
    const seen = async (client: PoolClient | Pool) => (await client.query("SELECT 1 FROM work_items WHERE id = ANY($1::uuid[])", [ids])).rows.length;
    // It is really there, at spec_ready.
    expect(await seen(admin)).toBe(5);
    // The workers' own connections: the platform role, and the tenant connection without the run's mark.
    expect(await seen(platformOpsPool)).toBe(0);
    expect(await withTenant(pool, accountId, userId, (c) => seen(c))).toBe(0);

    // The sweep that starts a build from a Spec ready item. A real item it would take, and then a card made to look just like it: the row rule binds the
    // role the sweep's list runs as, so the card stays out even with a repository.
    const due = async () => (await admin.query<{ id: string }>("SELECT work_item_id AS id FROM work_item_list_spec_build_due(200) WHERE account_id = $1", [accountId])).rows.map((r) => r.id);
    await admin.query("INSERT INTO decision_settings (account_id, repo_id, decision_type, disposition, version, changed_by) VALUES ($1, $2, 'approve_spec_build', 'act', 1, $3)", [accountId, repoId, userId]);
    await admin.query("UPDATE work_items SET repo_id = $2 WHERE id = $1", [cards.C, repoId]);
    expect(await due()).toContain(ranked);
    expect(await due()).not.toContain(cards.C);
    await admin.query("UPDATE work_items SET repo_id = NULL WHERE id = $1", [cards.C]);
    // Every other list a sweep takes work from.
    const listers = (await admin.query<{ name: string; args: number; type: string | null }>(
      `SELECT p.proname AS name, p.pronargs - p.pronargdefaults AS args, (p.proargtypes[0])::regtype::text AS type FROM pg_proc p
        WHERE p.prosecdef AND p.proretset AND p.prosrc ~ 'work_items' AND p.proname ~ '(list|due|sweep)' AND p.pronargs - p.pronargdefaults <= 1 ORDER BY 1`,
    )).rows;
    expect(listers.length).toBeGreaterThan(5);
    // One that does not answer to this argument was not asked: named, so that it is looked at and not passed over.
    const unasked: string[] = [];
    for (const l of listers) {
      // A limit for most; the public board's list takes the repository's name.
      const argument = l.args === 0 ? "" : l.type === "text" ? "'acme/q'" : "100";
      const got = await admin.query(`SELECT to_jsonb(x)::text AS row FROM ${l.name}(${argument}) x`).catch(() => null);
      if (got === null) unasked.push(l.name);
      else for (const id of ids) expect(JSON.stringify(got.rows), l.name).not.toContain(id);
    }
    expect(unasked).toEqual([]);
    // A function that runs as a role the row rule does not bind could still see one: none of those reads items at spec_ready.
    const unbound = (await admin.query<{ name: string }>(
      `SELECT DISTINCT p.proname AS name FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
        WHERE p.prosecdef AND p.prosrc ~ 'work_items' AND p.prosrc ~ 'spec_ready' AND (r.rolsuper OR r.rolbypassrls) ORDER BY 1`,
    )).rows.map((r) => r.name);
    expect(unbound).toEqual([]);
    await restoreVerifyRun(platformOpsPool, run);
  });
});
