import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool, PoolClient } from "pg";
import { createPool } from "@fx/db/src/pool.js";
import { markVerifyTransaction, runAsVerify } from "@fx/db/src/verifyMark.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { SESSION_COOKIE_NAME, signSession } from "@fx/core/src/auth/session.js";
import { restoreDueVerifyRuns, restoreVerifyRun } from "@fx/core/src/verify/changes.js";
import { withPlatformOps } from "@fx/core/src/tenancy/withPlatformOps.js";
import { runningAsVerify } from "../src/access.js";
import { handleApiRequest } from "../src/handler.js";
import type { Principal } from "../src/principal.js";
import { verifyTargetAllowed } from "../src/verifyTargets.js";
import { synthetic } from "../../interview/test/fixtures/syntheticManifest.js";
import { seedAccountWithMember } from "./helpers/seed.js";

/**
 * D#6, migration 1244: a verification run's writes are recorded and put back, or refused. The writes here go through the real
 * routes with the owner's own session, inside `runAsVerify`: the route classes still refuse a verification session every
 * write, so this is what the database does under the mark, not what a session may ask for.
 */
const PASSED = ["audit_log", "discussion_counters", "domain_events", "error_events", "idempotency_keys", "rate_limit_windows", "schema_migrations", "verify_changes"];

interface Account {
  accountId: string;
  userId: string;
  repoId: string;
  cookie: string;
}

describe("D#6: what a verification run changes", () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let pool: Pool;
  let platformOpsPool: Pool;
  let onePool: Pool;
  let me: Account;
  const saved = { ...process.env };
  let bundleDir: string;

  const one = async (sql: string, values: unknown[] = []): Promise<string> => (await admin.query<{ id: string }>(`${sql} RETURNING id`, values)).rows[0]!.id;

  async function seed(): Promise<Account> {
    const { accountId, userId } = await seedAccountWithMember(admin, { role: "owner" });
    const login = `owner-${userId.slice(0, 8)}`;
    await admin.query("UPDATE users SET github_login = $2, github_user_id = $3 WHERE id = $1", [userId, login, Math.floor(Math.random() * 1e9)]);
    process.env.FX_SIGNIN_ALLOWLIST = [process.env.FX_SIGNIN_ALLOWLIST, login].filter(Boolean).join(",");
    const repoId = await one(`INSERT INTO repos (account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, NULL, $2, 'web', 'acme', 'w')`, [accountId, Math.floor(Math.random() * 1e9)]);
    return { accountId, userId, repoId, cookie: `${SESSION_COOKIE_NAME}=${await signSession({ userId, accountId })}` };
  }

  const newRun = (who: Account = me, status = "running", ageMinutes = 0): Promise<string> =>
    one(`INSERT INTO agent_runs (account_id, role, runtime, status, dispatch_repo_id, created_at) VALUES ($1, 'deploy-verifier', 'production', $2, $3, now() - make_interval(mins => $4))`, [who.accountId, status, who.repoId, ageMinutes]);

  async function call(method: string, path: string, body?: unknown, via: Pool = pool, who: Account = me): Promise<{ status: number; json: Record<string, unknown> }> {
    const headers = new Headers({ cookie: who.cookie, "content-type": "application/json" });
    const res = await handleApiRequest(new Request(`http://localhost/api/v1${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), via, platformOpsPool);
    const text = await res.text();
    return { status: res.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
  }

  /** `call` that must succeed. */
  async function ok(method: string, path: string, body?: unknown, via?: Pool): Promise<Record<string, unknown>> {
    const res = await call(method, path, body, via);
    expect(res.status, `${method} ${path}: ${JSON.stringify(res.json)}`).toBeLessThan(300);
    return res.json;
  }

  const discussion = async (title = "a topic"): Promise<{ id: string; itemId: string }> => {
    const made = await ok("POST", "/discussions", { title, kind: "feature", body: "first body" });
    const id = made.id as string;
    return { id, itemId: (await admin.query<{ id: string }>("SELECT root_work_item_id AS id FROM discussions WHERE id = $1", [id])).rows[0]!.id };
  };
  const comment = async (discussionId: string, body: string): Promise<string> => (await ok("POST", `/discussions/${discussionId}/comments`, { body })).id as string;

  /** One digest per table with an account column, for this account, leaving out what a run is meant to leave behind. */
  async function snapshot(): Promise<Record<string, string>> {
    const tables = (await admin.query<{ t: string }>(`SELECT c.table_name AS t FROM information_schema.columns c JOIN information_schema.tables x USING (table_schema, table_name)
      WHERE c.table_schema = 'public' AND c.column_name = 'account_id' AND x.table_type = 'BASE TABLE' ORDER BY 1`)).rows.map((r) => r.t).filter((t) => !PASSED.includes(t) && t !== "run_events");
    const out: Record<string, string> = {};
    for (const t of tables) {
      out[t] = (await admin.query<{ d: string }>(`SELECT count(*) || ':' || md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS d FROM "${t}" x WHERE x.account_id = $1`, [me.accountId])).rows[0]!.d;
    }
    return out;
  }

  const outcomes = async (runId: string): Promise<string[]> =>
    (await admin.query<{ o: string }>("SELECT DISTINCT table_name || ':' || outcome AS o FROM verify_changes WHERE run_id = $1 AND op <> 'closed' ORDER BY 1", [runId])).rows.map((r) => r.o);
  const recorded = async (runId: string): Promise<number> => Number((await admin.query<{ n: string }>("SELECT count(*) AS n FROM verify_changes WHERE run_id = $1", [runId])).rows[0]!.n);
  const commentBody = async (id: string): Promise<string> => (await admin.query<{ body: string }>("SELECT body FROM discussion_comments WHERE id = $1", [id])).rows[0]!.body;

  beforeAll(async () => {
    process.env.FX_SESSION_SECRET = randomBytes(32).toString("hex");
    process.env.FX_CURSOR_KEY_V1 = randomBytes(32).toString("base64");
    bundleDir = mkdtempSync(path.join(tmpdir(), "fx-verify-interview-"));
    writeFileSync(path.join(bundleDir, "bundle.json"), JSON.stringify([synthetic]));
    process.env.FX_INTERVIEW_MANIFESTS_FILE = path.join(bundleDir, "bundle.json");
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    pool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    onePool = createPool(process.env.API_DATABASE_URL_APP_USER!, { max: 1 });
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    me = await seed();
    // This file uses a priority write on a real item as its ordinary write to put back. Migration 1263 refuses that one write to a marked run (proven in
    // verifyPracticeQueue.pg.test.ts), so the rule is off while these put-back tests run. The files of this package share a database and run one at a time.
    await admin.query("ALTER TABLE work_items DISABLE TRIGGER verify_queue_practice_only");
  });

  afterAll(async () => {
    await admin.query("ALTER TABLE work_items ENABLE TRIGGER verify_queue_practice_only");
    process.env = saved;
    rmSync(bundleDir, { recursive: true, force: true });
    admin.release();
    await adminPool.end();
    await pool.end();
    await onePool.end();
    await platformOpsPool.end();
  });

  // One account makes every request of this file, so its rate window would fill.
  beforeEach(async () => {
    await admin.query("DELETE FROM rate_limit_windows");
  });

  it("every table is guarded or named as passed", async () => {
    const bare = await admin.query<{ t: string }>(`SELECT c.relname AS t FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition
      AND NOT EXISTS (SELECT 1 FROM pg_trigger g WHERE g.tgrelid = c.oid AND g.tgname = 'zz_verify_change' AND g.tgenabled <> 'D') ORDER BY 1`);
    expect(bare.rows.map((r) => r.t)).toEqual([...PASSED].sort());
  });

  /**
   * Tables that would silently lose or unhook rows when a created row is deleted, and that the restore does not look into: each
   * holds only what the platform keeps about that item or discussion. A new one fails here until someone decides which it is.
   */
  const GOES_WITH_THE_ROW = [
    "assistant_conversations", "branch_cleanups", "capacity_queue", "context_budget_overrides", "envelope_pause_asks", "head_refreshes", "merge_conflict_rounds",
    "merge_queue_entries", "parked_work_items", "plane_merge_orders", "plane_pushes", "pr_slot_reconciles", "proposals", "run_handoffs", "spec_versions", "verify_rows",
    "work_item_criteria_verifications", "work_item_deps", "work_item_driver_events", "work_item_follow_ups", "work_item_supersedes",
  ];

  it("looks into every table whose rows a delete would take or unhook, or names why not", async () => {
    const taken = await admin.query<{ t: string }>(`SELECT DISTINCT c.conrelid::regclass::text AS t FROM pg_constraint c
      WHERE c.contype = 'f' AND c.confdeltype IN ('c', 'n') AND c.confrelid IN (SELECT x::regclass FROM unnest(verify_recorded_tables()) x)
        AND c.conrelid::regclass::text <> ALL (verify_recorded_tables() || verify_looked_at_tables()) ORDER BY 1`);
    expect(taken.rows.map((r) => r.t)).toEqual(GOES_WITH_THE_ROW);
  });

  it("a connection carries nothing to the next request, and two requests at once do not mix", async () => {
    const run = await newRun();
    await runAsVerify(run, () => ok("POST", "/discussions", { title: "by the check", kind: "feature", body: "b" }, onePool));
    const before = await recorded(run);
    expect(before).toBeGreaterThan(0);
    // The same single connection, straight after: nothing recorded, and a write no run may make goes through.
    await ok("POST", "/discussions", { title: "by a person", kind: "feature", body: "b" }, onePool);
    await withTenant(onePool, me.accountId, async (client) => {
      expect((await client.query<{ m: string | null }>("SELECT current_setting('app.verify_run_id', true) AS m")).rows[0]!.m ?? "").toBe("");
      await client.query("UPDATE work_items SET title = title WHERE account_id = $1", [me.accountId]);
    });
    expect(await recorded(run)).toBe(before);

    // Many of both at once over two connections.
    const two = createPool(process.env.API_DATABASE_URL_APP_USER!, { max: 2 });
    try {
      await Promise.all(Array.from({ length: 12 }, (_v, i) =>
        i % 2 === 0
          ? runAsVerify(run, () => ok("POST", "/discussions", { title: `check ${i}`, kind: "feature", body: "b" }, two))
          : ok("POST", "/discussions", { title: `person ${i}`, kind: "feature", body: "b" }, two)));
    } finally {
      await two.end();
    }
    const titles = (await admin.query<{ t: string }>("SELECT DISTINCT new_row ->> 'title' AS t FROM verify_changes WHERE run_id = $1 AND table_name = 'discussions' ORDER BY 1", [run])).rows.map((r) => r.t);
    expect(titles).toEqual(["by the check", "check 0", "check 10", "check 2", "check 4", "check 6", "check 8"]);
    await restoreVerifyRun(platformOpsPool, run);
    const left = (await admin.query<{ title: string }>("SELECT title FROM discussions WHERE account_id = $1 ORDER BY title", [me.accountId])).rows.map((r) => r.title);
    expect(left).toEqual(["by a person", "person 1", "person 11", "person 3", "person 5", "person 7", "person 9"]);
  });

  // No route lets a check delete a wallpaper; the record and the put-back still have to hold for one.
  const removeWallpaper = (id: string) => withTenant(pool, me.accountId, me.userId, (c) => c.query("DELETE FROM account_wallpapers WHERE id = $1", [id]));

  const NOTIFY = "INSERT INTO engine_notify_prefs (account_id, user_id, kind, enabled) VALUES ($1, $2, 'gate_failed', true)";

  it("refuses every table it does not record, through both transaction helpers and a definer function", async () => {
    const run = await newRun();
    const refused = (work: () => Promise<unknown>, table: string) => expect(runAsVerify(run, work), table).rejects.toThrow(`verify_write_refused: ${table}`);
    await refused(() => withTenant(pool, me.accountId, me.userId, (c) => c.query(NOTIFY, [me.accountId, me.userId])), "engine_notify_prefs");
    await refused(() => withPlatformOps(platformOpsPool, (c) => c.query("UPDATE users SET github_login = coalesce(github_login, '') || 'x' WHERE id = $1", [me.userId])), "users");
    await refused(() => withTenant(pool, me.accountId, me.userId, (c) => c.query("SELECT * FROM follow_up_setting_write($1::uuid, false)", [me.repoId])), "follow_up_settings");
    expect(await recorded(run)).toBe(0);
    // The same write without the mark is allowed, so the refusal is the mark's.
    await withTenant(pool, me.accountId, me.userId, (c) => c.query(NOTIFY, [me.accountId, me.userId]));
  });

  it("puts back every write on the planned list, to the byte", async () => {
    const own = await discussion("mine before");
    const mine = await comment(own.id, "my words");
    const other = await comment(own.id, "another");
    await one(
      `INSERT INTO account_wallpapers (account_id, image, content_type, width, height, byte_length, sha256, prompt, prompt_source, model) VALUES ($1, '\\x0102', 'image/png', 256, 256, 2, $2, 'sea', 'typed', 'm')`,
      [me.accountId, randomBytes(32)],
    );
    const notice = await one(`INSERT INTO account_notices (account_id, user_id, kind, ref) VALUES ($1, $2, 'runner.linked', $3)`, [me.accountId, me.userId, randomUUID()]);
    const item = await one(`INSERT INTO work_items (account_id, repo_id, kind, provenance, title) VALUES ($1, $2, 'issue', 'internal', 'a real item')`, [me.accountId, me.repoId]);
    const before = await snapshot();
    const startedAt = (await admin.query<{ t: Date }>("SELECT now() AS t")).rows[0]!.t;

    const run = await newRun();
    before.agent_runs = (await snapshot()).agent_runs!;
    await runAsVerify(run, async () => {
      await ok("POST", `/account/notices/${notice}/dismiss`);
      await ok("PATCH", `/comments/${mine}`, { body: "the check's words" });
      await ok("DELETE", `/comments/${other}`);
      await ok("PATCH", `/work-items/${item}/priority`, { priority: "urgent" });
      const made = await discussion("by the check");
      await comment(made.id, "a check comment");
      await ok("POST", `/discussions/${made.id}/revisions`, { body: "second body" });
      await ok("POST", `/work-items/${made.itemId}/close`);
      await ok("POST", `/work-items/${made.itemId}/reopen`);
      const correction = await ok("POST", `/work-items/${made.itemId}/corrections`, { kind: "run_note", body: "a note" });
      await ok("POST", `/corrections/${correction.id as string}/reject`);
    });

    const actors = (await admin.query<{ a: string }>("SELECT DISTINCT actor AS a FROM audit_log WHERE account_id = $1 AND created_at > $2", [me.accountId, startedAt])).rows.map((r) => r.a);
    expect(actors).toEqual([`verify:${run}`]);
    // The fan-out takes only events not yet marked fanned out, so none of these can ever reach a webhook.
    const events = (await admin.query<{ n: string; open: string }>("SELECT count(*) AS n, count(*) FILTER (WHERE fanned_out_at IS NULL) AS open FROM domain_events WHERE account_id = $1 AND created_at > $2", [me.accountId, startedAt])).rows[0]!;
    expect(Number(events.n)).toBeGreaterThan(0);
    expect(events.open).toBe("0");

    const counts = await restoreVerifyRun(platformOpsPool, run);
    expect(counts.left, JSON.stringify(await outcomes(run))).toBe(0);
    expect(await snapshot()).toEqual(before);
    expect(await restoreVerifyRun(platformOpsPool, run)).toEqual({ undone: 0, restored: 0, left: 0 });
    const kept = await admin.query("SELECT 1 FROM verify_changes WHERE run_id = $1 AND (old_row IS NOT NULL OR new_row IS NOT NULL OR (op <> 'closed' AND outcome IS NULL))", [run]);
    expect(kept.rowCount).toBe(0);
  });

  it("says what the tester undid: edited back, tombstoned, and everything of a discussion whose item it closed", async () => {
    const own = await discussion("undo ground");
    const mine = await comment(own.id, "original");
    const run = await newRun();
    await runAsVerify(run, async () => {
      await ok("PATCH", `/comments/${mine}`, { body: "changed" });
      await ok("PATCH", `/comments/${mine}`, { body: "original" });
      const made = await discussion("made and closed");
      await ok("POST", `/work-items/${made.itemId}/close`);
      const posted = await comment(own.id, "posted then removed");
      await ok("DELETE", `/comments/${posted}`);
    });
    const counts = await restoreVerifyRun(platformOpsPool, run);
    expect(counts, JSON.stringify(await outcomes(run))).toMatchObject({ restored: 0, left: 0 });
    expect(counts.undone).toBeGreaterThan(0);
    expect((await admin.query("SELECT 1 FROM discussions WHERE account_id = $1 AND title = 'made and closed'", [me.accountId])).rowCount).toBe(0);
  });

  const workItem = async (title = "the old title"): Promise<string> =>
    one(`INSERT INTO work_items (account_id, repo_id, kind, provenance, title, priority) VALUES ($1, $2, 'issue', 'internal', $3, 2)`, [me.accountId, me.repoId, title]);
  const itemRow = async (id: string): Promise<{ title: string; priority: number }> => (await admin.query<{ title: string; priority: number }>("SELECT title, priority FROM work_items WHERE id = $1", [id])).rows[0]!;
  const rename = (id: string, title: string) => admin.query("UPDATE work_items SET title = $2 WHERE id = $1", [id, title]);
  const priority = (id: string, value: string) => ok("PATCH", `/work-items/${id}/priority`, { priority: value });
  /** How many recorded rows of a run still hold their contents. */
  const copies = async (runId: string): Promise<number> => Number((await admin.query<{ n: string }>("SELECT count(*) AS n FROM verify_changes WHERE run_id = $1 AND (old_row IS NOT NULL OR new_row IS NOT NULL)", [runId])).rows[0]!.n);

  it("a person's write between two writes of the run is not the run's: their column stays", async () => {
    const item = await workItem();
    const run = await newRun();
    await runAsVerify(run, () => priority(item, "urgent"));
    await rename(item, "renamed by a person");
    await runAsVerify(run, () => priority(item, "normal"));
    const counts = await restoreVerifyRun(platformOpsPool, run);
    expect(await itemRow(item)).toEqual({ title: "renamed by a person", priority: 2 });
    expect(counts, JSON.stringify(await outcomes(run))).toMatchObject({ restored: 0, left: 0 });
    expect(await copies(run)).toBe(0);
  });

  it("a person changing the same column the run changed keeps their value, whether between the run's writes or after", async () => {
    const [between, after] = [await workItem(), await workItem()];
    const run = await newRun();
    await runAsVerify(run, async () => {
      await priority(between, "urgent");
      await priority(after, "urgent");
    });
    await admin.query("UPDATE work_items SET priority = 1 WHERE id = ANY ($1)", [[between, after]]);
    await runAsVerify(run, () => priority(between, "low"));
    const counts = await restoreVerifyRun(platformOpsPool, run);
    // Between: the run wrote over the person, so the person's value goes back. After: it is there already, and is reported.
    expect((await itemRow(between)).priority).toBe(1);
    expect((await itemRow(after)).priority).toBe(1);
    expect(counts, JSON.stringify(await outcomes(run))).toMatchObject({ restored: 1, left: 1 });
    expect(await copies(run)).toBe(0);
  });

  /** A statement as a verification request would run it, for writes no route makes. */
  const markedHere = async (sql: string, values: unknown[]): Promise<void> => {
    await admin.query("BEGIN");
    try {
      await markVerifyTransaction(admin);
      await admin.query(sql, values);
      await admin.query("COMMIT");
    } catch (err) {
      await admin.query("ROLLBACK");
      throw err;
    }
  };
  const marked = (run: string, sql: string, values: unknown[]) => runAsVerify(run, () => markedHere(sql, values));

  it("a column the run first writes after a person wrote it goes back to the person's value", async () => {
    const item = await workItem();
    const run = await newRun();
    await marked(run, "UPDATE work_items SET title = 'by the check' WHERE id = $1", [item]);
    await admin.query("UPDATE work_items SET priority = 1 WHERE id = $1", [item]);
    await runAsVerify(run, () => priority(item, "low"));
    expect(await restoreVerifyRun(platformOpsPool, run)).toEqual({ undone: 0, restored: 1, left: 0 });
    expect(await itemRow(item)).toEqual({ title: "the old title", priority: 1 });
  });

  it("one run records at most 300 writes: the next is refused, and all of them are put back", async () => {
    const item = await workItem();
    const run = await newRun();
    await runAsVerify(run, () => priority(item, "urgent"));
    const have = await recorded(run);
    for (let i = have; i < 300; i++) await marked(run, "UPDATE work_items SET title = $2 WHERE id = $1", [item, `write ${i}`]);
    await expect(marked(run, "UPDATE work_items SET title = 'one too many' WHERE id = $1", [item])).rejects.toThrow("verify_write_refused: work_items (write limit)");
    const session = { kind: "session", accountId: me.accountId, userId: me.userId, role: "owner", verify: { runId: run } } as Principal;
    const res = await runningAsVerify({ pool, platformOpsPool }, session, { method: "PATCH", route: "setWorkItemPriority" }, () => markedHere("UPDATE work_items SET title = 'one more' WHERE id = $1", [item]))
      .then(() => null, (err: { code?: string; message?: string }) => err);
    expect(res).toMatchObject({ code: "verify_refused", message: expect.stringContaining("limit of saved changes") });
    await restoreVerifyRun(platformOpsPool, run);
    expect(await itemRow(item)).toEqual({ title: "the old title", priority: 2 });
  });

  /** A delete the database refuses once: of the one row the condition names. */
  async function breakDelete(table: string, when: string): Promise<() => Promise<void>> {
    await admin.query(`CREATE FUNCTION test_no_delete() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'busy' USING ERRCODE = '55P03'; END $f$`);
    await admin.query(`CREATE TRIGGER test_no_delete BEFORE DELETE ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION test_no_delete()`);
    return async () => {
      await admin.query(`DROP TRIGGER test_no_delete ON ${table}`);
      await admin.query("DROP FUNCTION test_no_delete()");
    };
  }

  it("a reply whose delete fails once keeps the comment it answers waiting, and both go on the next try", async () => {
    const own = await discussion("a thread that sticks");
    const run = await newRun();
    const { parent, reply } = await runAsVerify(run, async () => {
      const parent = await comment(own.id, "asked by the check");
      return { parent, reply: (await ok("POST", `/discussions/${own.id}/comments`, { body: "the reply that sticks", reply_to_id: parent })).id as string };
    });
    const there = async () => (await admin.query("SELECT id, reply_to_id FROM discussion_comments WHERE id = ANY ($1) ORDER BY created_at", [[parent, reply]])).rows;
    const repair = await breakDelete("discussion_comments", "OLD.body = 'the reply that sticks'");
    try {
      await restoreVerifyRun(platformOpsPool, run);
      expect(await there()).toEqual([{ id: parent, reply_to_id: null }, { id: reply, reply_to_id: parent }]);
    } finally {
      await repair();
    }
    await due();
    await restoreVerifyRun(platformOpsPool, run);
    expect(await there()).toEqual([]);
    expect(await copies(run)).toBe(0);
  });

  it("an item whose delete fails after its discussion went is still removed on the next try", async () => {
    const run = await newRun();
    const made = await runAsVerify(run, () => discussion("an item that sticks"));
    const item = async () => (await admin.query("SELECT 1 FROM work_items WHERE id = $1", [made.itemId])).rowCount;
    const repair = await breakDelete("work_items", "OLD.title = 'an item that sticks'");
    try {
      await restoreVerifyRun(platformOpsPool, run);
      expect(await item()).toBe(1);
    } finally {
      await repair();
    }
    await due();
    await restoreVerifyRun(platformOpsPool, run);
    expect(await item()).toBe(0);
    expect((await admin.query("SELECT 1 FROM discussions WHERE id = $1", [made.id])).rowCount).toBe(0);
    expect(await copies(run)).toBe(0);
  });

  it.each(["edits", "deletes"])("a comment the run posted, a person edited and the run then %s is kept, not counted as undone", async (then) => {
    const own = await discussion(`posted then ${then}`);
    const run = await newRun();
    const posted = await runAsVerify(run, () => comment(own.id, "posted by the check"));
    await ok("PATCH", `/comments/${posted}`, { body: "the person's words" });
    await runAsVerify(run, () => (then === "edits" ? ok("PATCH", `/comments/${posted}`, { body: "the check again" }) : ok("DELETE", `/comments/${posted}`)));
    const counts = await restoreVerifyRun(platformOpsPool, run);
    expect((await admin.query("SELECT 1 FROM discussion_comments WHERE id = $1", [posted])).rowCount).toBe(1);
    expect(counts.left, JSON.stringify(await outcomes(run))).toBeGreaterThan(0);
    expect(await outcomes(run)).toContain("discussion_comments:left_changed");
    // The person's words are still somewhere: on the row, or in the copy kept for them.
    const found = await admin.query("SELECT 1 FROM discussion_comments WHERE id = $1 AND body = $2 UNION ALL SELECT 1 FROM verify_changes WHERE run_id = $3 AND old_row ->> 'body' = $2", [posted, "the person's words", run]);
    expect(found.rowCount).toBeGreaterThan(0);
  });

  it("a row the run changed and deleted, with a person's write in between, comes back with the person's column and without the run's", async () => {
    const item = await workItem();
    const rule = (await ok("PUT", "/context-rules", { scope: "item", work_item_id: item, kind: "exclude", path: "a/**" })).id as string;
    // The app writes this table through functions only, so the two writes of the run are made directly, marked as a request's are.
    const asRun = (run: string, sql: string) => runAsVerify(run, async () => {
      await admin.query("BEGIN");
      await markVerifyTransaction(admin);
      await admin.query(sql, [rule]);
      await admin.query("COMMIT");
    });
    const run = await newRun();
    await asRun(run, "UPDATE context_rules SET path = 'the-check/**' WHERE id = $1");
    await admin.query("UPDATE context_rules SET kind = 'pin' WHERE id = $1", [rule]);
    await asRun(run, "DELETE FROM context_rules WHERE id = $1");
    expect((await restoreVerifyRun(platformOpsPool, run)).restored).toBe(1);
    expect((await admin.query("SELECT kind, path FROM context_rules WHERE id = $1", [rule])).rows).toEqual([{ kind: "pin", path: "a/**" }]);
  });

  it.each(["the first run", "the second run"])("only one run changes a row at a time, so the value from before comes back when %s ends first", async (first) => {
    const item = await workItem();
    const [one_, two] = [await newRun(), await newRun()];
    await runAsVerify(one_, () => priority(item, "high"));
    const second = await runAsVerify(two, () => call("PATCH", `/work-items/${item}/priority`, { priority: "urgent" }));
    expect(second.status).toBe(500);
    for (const run of first === "the first run" ? [one_, two] : [two, one_]) await restoreVerifyRun(platformOpsPool, run);
    expect((await itemRow(item)).priority).toBe(2);
    // Settled, the row is free again.
    const third = await newRun();
    await runAsVerify(third, () => priority(item, "urgent"));
    await restoreVerifyRun(platformOpsPool, third);
    expect((await itemRow(item)).priority).toBe(2);
  });

  /** A put-back that the database refuses for one wallpaper image, as a full disk would. */
  async function breakWallpaperInsert(marker: string): Promise<() => Promise<void>> {
    await admin.query(`CREATE FUNCTION test_disk_full() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'disk full' USING ERRCODE = '53100'; END $f$`);
    await admin.query(`CREATE TRIGGER test_disk_full BEFORE INSERT ON account_wallpapers FOR EACH ROW WHEN (NEW.prompt = '${marker}') EXECUTE FUNCTION test_disk_full()`);
    return async () => {
      await admin.query("DROP TRIGGER test_disk_full ON account_wallpapers");
      await admin.query("DROP FUNCTION test_disk_full()");
    };
  }
  const wallpaperOf = (prompt: string): Promise<string> =>
    one(`INSERT INTO account_wallpapers (account_id, image, content_type, width, height, byte_length, sha256, prompt, prompt_source, model) VALUES ($1, '\\x0102', 'image/png', 256, 256, 2, $2, $3, 'typed', 'm')`, [me.accountId, randomBytes(32), prompt]);
  const due = () => admin.query("UPDATE verify_changes SET retry_after = now() - interval '1 second' WHERE settled_at IS NULL AND retry_after IS NOT NULL");

  it("a put-back that fails keeps the only copy, holds back no other row, and succeeds on a later try", async () => {
    const wallpaper = await wallpaperOf("fails once");
    const item = await workItem();
    const run = await newRun(me, "failed");
    const live = await newRun();
    await runAsVerify(live, async () => {
      await removeWallpaper(wallpaper);
      await priority(item, "urgent");
    });
    const repair = await breakWallpaperInsert("fails once");
    try {
      expect(await restoreVerifyRun(platformOpsPool, live)).toEqual({ undone: 0, restored: 1, left: 0 });
      expect((await itemRow(item)).priority).toBe(2);
      expect(await copies(live)).toBe(1);
      expect((await admin.query("SELECT attempts, outcome FROM verify_changes WHERE run_id = $1 AND table_name = 'account_wallpapers'", [live])).rows).toEqual([{ attempts: 1, outcome: null }]);
      // Not due yet: nothing is tried.
      await restoreVerifyRun(platformOpsPool, live);
      expect((await admin.query<{ attempts: number }>("SELECT attempts FROM verify_changes WHERE run_id = $1 AND table_name = 'account_wallpapers'", [live])).rows[0]!.attempts).toBe(1);
    } finally {
      await repair();
    }
    await due();
    expect((await restoreVerifyRun(platformOpsPool, live)).restored).toBe(1);
    expect((await admin.query("SELECT 1 FROM account_wallpapers WHERE id = $1", [wallpaper])).rowCount).toBe(1);
    expect(await copies(live)).toBe(0);
    await restoreVerifyRun(platformOpsPool, run);
  });

  it("after ten failed tries the row is left for a person with its copy, which goes after 30 days", async () => {
    const wallpaper = await wallpaperOf("always fails");
    const run = await newRun();
    await runAsVerify(run, () => removeWallpaper(wallpaper));
    const repair = await breakWallpaperInsert("always fails");
    try {
      for (let i = 0; i < 10; i++) {
        await due();
        await restoreVerifyRun(platformOpsPool, run);
      }
    } finally {
      await repair();
    }
    expect((await admin.query("SELECT attempts, outcome, old_row IS NOT NULL AS kept FROM verify_changes WHERE run_id = $1 AND op <> 'closed'", [run])).rows).toEqual([{ attempts: 9, outcome: "left_failed", kept: true }]);
    await restoreDueVerifyRuns(platformOpsPool, () => {});
    expect(await copies(run)).toBe(1);
    await admin.query("UPDATE verify_changes SET settled_at = now() - interval '31 days' WHERE run_id = $1", [run]);
    await restoreDueVerifyRuns(platformOpsPool, () => {});
    expect(await copies(run)).toBe(0);
  });

  it("a row that cannot be looked at, however old the record, does not stop the others", async () => {
    const own = await discussion("locked ground");
    const item = await workItem();
    const run = await newRun();
    const posted = await runAsVerify(run, async () => {
      await priority(item, "urgent");
      return comment(own.id, "a comment behind a lock");
    });
    await admin.query("UPDATE verify_changes SET created_at = now() - interval '3 days' WHERE run_id = $1", [run]);
    const person = await adminPool.connect();
    try {
      await person.query("BEGIN");
      await person.query("SELECT 1 FROM discussion_comments WHERE id = $1 FOR UPDATE", [posted]);
      await withPlatformOps(platformOpsPool, async (client) => {
        await client.query("SET LOCAL lock_timeout = '200ms'");
        await client.query("SELECT verify_restore($1::uuid)", [run]);
      });
      expect((await itemRow(item)).priority).toBe(2);
      expect(await copies(run)).toBeGreaterThan(0);
    } finally {
      await person.query("ROLLBACK");
      person.release();
    }
    await due();
    await restoreVerifyRun(platformOpsPool, run);
    expect((await admin.query("SELECT 1 FROM discussion_comments WHERE id = $1", [posted])).rowCount).toBe(0);
    expect(await copies(run)).toBe(0);
  });

  it("notes a refusal a route swallowed in any marked transaction, not only the two shared helpers", async () => {
    const run = await newRun();
    const refusedTables = new Set<string>();
    const own = createPool(process.env.API_DATABASE_URL_APP_USER!, { max: 1 });
    try {
      await runAsVerify(run, async () => {
        const client = await own.connect();
        try {
          await client.query("BEGIN");
          await markVerifyTransaction(client);
          await client.query("SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)", [me.accountId, me.userId]);
          await client.query("SELECT * FROM follow_up_setting_write($1::uuid, false)", [me.repoId]).catch(() => {});
          await client.query("ROLLBACK");
        } finally {
          client.release();
        }
      }, refusedTables);
    } finally {
      await own.end();
    }
    expect([...refusedTables]).toEqual(["follow_up_settings"]);
  });

  it("pins the keeper's policies and the guard trigger exactly, since other tests leave them out by name", async () => {
    const own = "(account_id = (NULLIF(current_setting('app.verify_restore_account'::text, true), ''::text))::uuid)";
    const policies = (await admin.query<{ tablename: string; roles: string[]; cmd: string; permissive: string; qual: string; with_check: string | null }>(
      "SELECT tablename, roles::text[] AS roles, cmd, permissive, qual, with_check FROM pg_policies WHERE policyname = 'verify_keeper_all' ORDER BY tablename")).rows;
    const recordedWithRls = (await admin.query<{ t: string }>("SELECT c.relname AS t FROM unnest(verify_recorded_tables()) x JOIN pg_class c ON c.oid = x::regclass WHERE c.relrowsecurity ORDER BY 1")).rows.map((r) => r.t);
    const each = (tablename: string, expr: string) => ({ tablename, roles: ["verify_keeper"], cmd: "ALL", permissive: "PERMISSIVE", qual: expr, with_check: expr });
    expect(policies).toEqual([...recordedWithRls.map((t) => each(t, own)), each("verify_changes", "true")].sort((a, b) => a.tablename.localeCompare(b.tablename)));

    const triggers = (await admin.query<{ t: string; def: string; recorded: boolean; pk: string | null }>(
      `SELECT c.relname AS t, pg_get_triggerdef(g.oid) AS def, c.relname = ANY (verify_recorded_tables()) AS recorded,
              (SELECT string_agg(a.attname, ',' ORDER BY a.attnum) FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey) WHERE i.indrelid = c.oid AND i.indisprimary) AS pk
         FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid WHERE g.tgname = 'zz_verify_change' ORDER BY 1`)).rows;
    expect(triggers.length).toBeGreaterThan(100);
    for (const t of triggers) {
      expect(t.def, t.t).toBe(`CREATE TRIGGER zz_verify_change AFTER INSERT OR DELETE OR UPDATE ON public.${t.t} FOR EACH ROW WHEN ((current_setting('app.verify_run_id'::text, true) <> ''::text)) EXECUTE FUNCTION verify_change_guard('${t.recorded ? "record" : "refuse"}', '${t.pk ?? ""}')`);
    }
  });

  it("a row the run created that somebody else changed afterwards stays", async () => {
    const own = await discussion("created then edited");
    const run = await newRun();
    const { posted, made } = await runAsVerify(run, async () => ({ posted: await comment(own.id, "posted by the check"), made: await discussion("made by the check") }));
    await ok("PATCH", `/comments/${posted}`, { body: "the person's words" });
    await rename(made.itemId, "renamed by a person");
    const counts = await restoreVerifyRun(platformOpsPool, run);
    expect(counts.left, JSON.stringify(await outcomes(run))).toBeGreaterThan(0);
    expect(await commentBody(posted)).toBe("the person's words");
    expect((await itemRow(made.itemId)).title).toBe("renamed by a person");
    expect((await admin.query("SELECT 1 FROM discussions WHERE id = $1", [made.id])).rowCount).toBe(1);
  });

  it("a reply that stays keeps the comment it answers", async () => {
    const own = await discussion("thread");
    const run = await newRun();
    const { parent, reply } = await runAsVerify(run, async () => {
      const parent = await comment(own.id, "asked by the check");
      return { parent, reply: (await ok("POST", `/discussions/${own.id}/comments`, { body: "answered by the check", reply_to_id: parent })).id as string };
    });
    await ok("PATCH", `/comments/${reply}`, { body: "rewritten by a person" });
    await restoreVerifyRun(platformOpsPool, run);
    expect((await admin.query<{ reply_to_id: string | null }>("SELECT reply_to_id FROM discussion_comments WHERE id = $1", [reply])).rows).toEqual([{ reply_to_id: parent }]);
    expect((await admin.query("SELECT 1 FROM discussion_comments WHERE id = $1", [parent])).rowCount).toBe(1);
  });

  it("a timer a request set carries its mark, and once the run is put back it can write nothing", async () => {
    const own = await discussion("late timer");
    const run = await newRun();
    let fire = (): void => {};
    let late: Promise<{ status: number }> | undefined;
    await runAsVerify(run, async () => {
      // Node gives a timer the async context it was set in, so this write is still the run's, after the request is over.
      late = new Promise<void>((resolve) => (fire = resolve)).then(() => call("POST", `/discussions/${own.id}/comments`, { body: "from a timer" }));
    });
    await restoreVerifyRun(platformOpsPool, run);
    fire();
    expect((await late!).status).toBe(500);
    expect((await admin.query("SELECT 1 FROM discussion_comments WHERE discussion_id = $1", [own.id])).rowCount).toBe(0);
  });

  it("leaves what a person has changed or used since, and puts back the rest", async () => {
    const own = await discussion("shared ground");
    const mine = await comment(own.id, "original");
    const run = await newRun();
    const made = await runAsVerify(run, async () => {
      await ok("PATCH", `/comments/${mine}`, { body: "the check's" });
      return discussion("check made, then used");
    });
    await ok("PATCH", `/comments/${mine}`, { body: "the person's" });
    const reply = await comment(made.id, "a person answers on the check's discussion");
    const counts = await restoreVerifyRun(platformOpsPool, run);
    expect(counts.left).toBeGreaterThan(0);
    expect(await commentBody(mine)).toBe("the person's");
    expect(await commentBody(reply)).toContain("a person answers");
    expect((await admin.query("SELECT 1 FROM discussions d JOIN work_items w ON w.id = d.root_work_item_id JOIN discussion_revisions r ON r.discussion_id = d.id WHERE d.id = $1", [made.id])).rowCount).toBe(1);
    expect(await outcomes(run)).toEqual(expect.arrayContaining(["discussion_comments:left_changed", "discussions:left_in_use"]));
  });

  it("does not overwrite a change a person is committing while it restores", async () => {
    const own = await discussion("race");
    const mine = await comment(own.id, "original");
    const run = await newRun();
    await runAsVerify(run, () => ok("PATCH", `/comments/${mine}`, { body: "the check's" }));
    const person = await adminPool.connect();
    try {
      await person.query("BEGIN");
      await person.query("UPDATE discussion_comments SET body = 'the person, same second' WHERE id = $1", [mine]);
      const restoring = restoreVerifyRun(platformOpsPool, run);
      await new Promise((r) => setTimeout(r, 300));
      await person.query("COMMIT");
      await restoring;
    } finally {
      person.release();
    }
    expect(await commentBody(mine)).toBe("the person, same second");
  });

  it("writes nothing for a run that has ended, was restored, or belongs to another account", async () => {
    const own = await discussion("closed doors");
    const post = (run: string) => runAsVerify(run, () => call("POST", `/discussions/${own.id}/comments`, { body: "late" }));
    const ended = await newRun(me, "failed");
    const restored = await newRun();
    await restoreVerifyRun(platformOpsPool, restored);
    const stranger = await newRun(await seed());
    for (const run of [ended, restored, stranger, randomUUID()]) expect((await post(run)).status).toBe(500);
    expect((await admin.query("SELECT 1 FROM discussion_comments WHERE discussion_id = $1", [own.id])).rowCount).toBe(0);
  });

  it("the sweep restores runs that ended or outlived a session, and leaves a live one", async () => {
    const own = await discussion("sweep");
    const [ended, old, live] = [await newRun(), await newRun(me, "running", 46), await newRun()];
    for (const run of [ended, old, live]) await runAsVerify(run, () => comment(own.id, run));
    await admin.query("UPDATE agent_runs SET status = 'failed' WHERE id = $1", [ended]);
    await restoreDueVerifyRuns(platformOpsPool, (err) => {
      throw err;
    });
    expect((await admin.query<{ body: string }>("SELECT body FROM discussion_comments WHERE discussion_id = $1", [own.id])).rows.map((r) => r.body)).toEqual([live]);
  });

  it("the app reads its own account's record without the row contents, and writes none of it", async () => {
    const run = await newRun();
    await runAsVerify(run, () => discussion("for the card"));
    const asApp = (accountId: string, sql: string) => withTenant(pool, accountId, (c) => c.query(sql));
    expect((await asApp(me.accountId, "SELECT table_name, outcome FROM verify_changes")).rowCount).toBeGreaterThan(0);
    expect((await asApp((await seed()).accountId, "SELECT table_name FROM verify_changes")).rowCount).toBe(0);
    for (const sql of ["SELECT old_row FROM verify_changes", "SELECT new_row FROM verify_changes", "DELETE FROM verify_changes", "UPDATE verify_changes SET outcome = 'undone'",
      `INSERT INTO verify_changes (account_id, run_id, table_name, row_key, op) VALUES ('${me.accountId}', '${run}', '', '{}', 'closed')`,
      `SELECT verify_restore('${run}')`, "SELECT verify_attach_guard('agent_runs')", "DROP TRIGGER zz_verify_change ON agent_runs", "ALTER TABLE agent_runs DISABLE TRIGGER zz_verify_change"]) {
      await expect(asApp(me.accountId, sql), sql).rejects.toThrow(/permission denied|must be owner/);
    }
    await restoreVerifyRun(platformOpsPool, run);
  });

  it("answers and records a refusal when a route swallowed what the database said", async () => {
    const run = await newRun();
    const principal = { kind: "session", accountId: me.accountId, userId: me.userId, role: "owner", verify: { runId: run } } as unknown as Principal;
    const work = async (): Promise<string> => {
      await withTenant(pool, me.accountId, me.userId, (c) => c.query(NOTIFY.replace("gate_failed", "machine_quiet"), [me.accountId, me.userId])).catch(() => {});
      return "all fine";
    };
    await expect(runningAsVerify({ pool, platformOpsPool }, principal, { method: "PUT", route: "setFollowUpSetting" }, work)).rejects.toMatchObject({ code: "verify_refused" });
    const rows = (await admin.query<{ route: string }>("SELECT payload ->> 'route' AS route FROM run_events WHERE run_id = $1 AND kind = 'verify.refused'", [run])).rows;
    expect(rows.map((r) => r.route)).toEqual(["setFollowUpSetting"]);
  });

  describe("the track, the interview setting and an interview the run starts (migration 1251)", () => {
    beforeEach(async () => {
      for (const table of ["onboarding_tracks", "account_interview_settings", "interview_sessions"]) await admin.query(`DELETE FROM ${table} WHERE account_id = $1`, [me.accountId]);
    });
    const tracks = async (): Promise<string[]> => (await admin.query<{ track: string }>("SELECT track FROM onboarding_tracks WHERE account_id = $1 ORDER BY track", [me.accountId])).rows.map((r) => r.track);
    const membersMayStart = async (): Promise<boolean[]> => (await admin.query<{ v: boolean }>("SELECT members_may_start AS v FROM account_interview_settings WHERE account_id = $1", [me.accountId])).rows.map((r) => r.v);
    const choose = (track: string) => ok("PUT", "/onboarding/track", { track });
    const setting = (enabled: boolean) => ok("PUT", "/interview-settings", { members_may_start: enabled });
    const startInterview = async (): Promise<{ id: string; rev: number }> => (await ok("POST", "/interview-sessions", { manifest_id: "prd", manifest_version: "1", repo_id: me.repoId })) as { id: string; rev: number };
    const answer = (s: { id: string; rev: number }) => ok("POST", `/interview-sessions/${s.id}/answer`, { rev: s.rev, section_id: "alpha", question_id: "alpha_one", text: "by the check" });

    it("are recorded and put back to the byte, a setting that had a value to that value", async () => {
      await setting(true);
      await setting(false);
      const before = await snapshot();
      const run = await newRun();
      before.agent_runs = (await snapshot()).agent_runs!;
      await runAsVerify(run, async () => {
        await choose("engine");
        await setting(true);
        await answer(await startInterview());
      });
      expect(await tracks()).toEqual(["engine"]);
      const counts = await restoreVerifyRun(platformOpsPool, run);
      expect(counts.left, JSON.stringify(await outcomes(run))).toBe(0);
      expect(await snapshot()).toEqual(before);
      expect((await outcomes(run)).map((o) => o.split(":")[0])).toEqual(["account_interview_settings", "interview_sessions", "onboarding_tracks"]);
    });

    it("are put back by the sweep when the check is cut off before it ends", async () => {
      const run = await newRun();
      await runAsVerify(run, async () => {
        await choose("engine");
        await setting(true);
        await answer(await startInterview());
      });
      await admin.query("UPDATE agent_runs SET status = 'failed' WHERE id = $1", [run]);
      await restoreDueVerifyRuns(platformOpsPool, (err) => {
        throw err;
      });
      expect([await tracks(), await membersMayStart()]).toEqual([[], []]);
      expect((await admin.query("SELECT 1 FROM interview_sessions WHERE account_id = $1", [me.accountId])).rowCount).toBe(0);
    });

    it("a track a person chooses while the check holds it stays theirs", async () => {
      const run = await newRun();
      await runAsVerify(run, () => choose("pipeline"));
      await choose("pipeline");
      await restoreVerifyRun(platformOpsPool, run);
      expect(await tracks()).toEqual(["pipeline"]);
      expect(await outcomes(run)).toEqual(["onboarding_tracks:left_changed"]);
      const chosen = await admin.query<{ actor: string }>("SELECT actor FROM audit_log WHERE account_id = $1 AND action = 'onboarding.track_chosen' ORDER BY created_at DESC LIMIT 1", [me.accountId]);
      expect(chosen.rows[0]!.actor).not.toBe(`verify:${run}`);
    });

    it.each([
      ["the value the check left", [true]],
      ["off and on again", [false, true]],
      ["another value", [false]],
    ] as const)("a setting a person sets to %s while the check holds it keeps their value", async (_how, sets) => {
      const run = await newRun();
      await runAsVerify(run, () => setting(true));
      for (const value of sets) await setting(value);
      await restoreVerifyRun(platformOpsPool, run);
      expect(await membersMayStart()).toEqual([sets.at(-1)]);
    });

    it("a check that sets it again after a person did puts the person's value back", async () => {
      const run = await newRun();
      await runAsVerify(run, () => setting(true));
      await setting(true);
      await runAsVerify(run, () => setting(false));
      await restoreVerifyRun(platformOpsPool, run);
      expect(await membersMayStart()).toEqual([true]);
    });

    /** How many of this database's backends are waiting for a lock. */
    const waiting = async (): Promise<number> => Number((await adminPool.query<{ n: string }>("SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rows[0]!.n);
    const blocked = () => expect.poll(waiting, { interval: 10 }).toBe(1);

    /** Another connection's transaction, held open around `held`: a person's request made inside it meets it mid-write. */
    async function holding(held: () => Promise<void>): Promise<void> {
      await admin.query("BEGIN");
      try {
        await held();
        await admin.query("COMMIT");
      } catch (err) {
        await admin.query("ROLLBACK");
        throw err;
      }
    }
    const asCheck = (run: string) => admin.query("SELECT set_config('app.verify_run_id', $1, true)", [run]);

    it.each([
      ["track", "INSERT INTO onboarding_tracks (account_id, track, chosen_by) VALUES ($1, 'pipeline', $2)", "/onboarding/track", { track: "pipeline" }],
      ["setting", "INSERT INTO account_interview_settings (account_id, members_may_start, updated_by) VALUES ($1, true, $2)", "/interview-settings", { members_may_start: true }],
    ] as const)("a person who chooses the same %s while the check's write is still open keeps it", async (what, write, path, body) => {
      const run = await newRun();
      let person!: ReturnType<typeof call>;
      await holding(async () => {
        await asCheck(run);
        await admin.query(write, [me.accountId, me.userId]);
        person = call("PUT", path, body);
        await blocked();
      });
      expect((await person).status).toBe(200);
      await restoreVerifyRun(platformOpsPool, run);
      expect(what === "track" ? await tracks() : await membersMayStart()).toEqual(what === "track" ? ["pipeline"] : [true]);
    });

    it("a person who sets the setting while the check is writing it again is answered, and keeps their value", async () => {
      const run = await newRun();
      await runAsVerify(run, () => setting(true));
      let person!: ReturnType<typeof call>;
      await holding(async () => {
        await asCheck(run);
        await admin.query("SELECT 1 FROM account_interview_settings WHERE account_id = $1 FOR UPDATE", [me.accountId]);
        person = call("PUT", "/interview-settings", { members_may_start: true });
        await blocked();
        await admin.query("UPDATE account_interview_settings SET members_may_start = false WHERE account_id = $1", [me.accountId]);
      });
      expect((await person).status).toBe(200);
      await restoreVerifyRun(platformOpsPool, run);
      expect(await membersMayStart()).toEqual([true]);
    });

    const runLock = (run: string) => admin.query("SELECT pg_advisory_xact_lock(hashtext('fx.verify_changes'), hashtext($1))", [run]);

    /**
     * Makes the person's side the one Postgres ends in a deadlock. A waiter looks for a deadlock once, after its own `deadlock_timeout`: the server's is raised above
     * what `blocked()` allows, so the person's look comes after both sides wait, and the test's own connection (`SET LOCAL` in the test) never looks first.
     */
    async function personLoses(test: () => Promise<void>): Promise<void> {
      await admin.query("ALTER SYSTEM SET deadlock_timeout = '3s'");
      await admin.query("SELECT pg_reload_conf()");
      try {
        await test();
      } finally {
        await admin.query("ALTER SYSTEM RESET deadlock_timeout");
        await admin.query("SELECT pg_reload_conf()");
      }
    }
    const patient = () => admin.query("SET LOCAL deadlock_timeout = '60s'");

    it("a person's setting that deadlocks with the put-back is made once more", async () => {
      const run = await newRun();
      await runAsVerify(run, () => setting(true));
      let person!: ReturnType<typeof call>;
      // The put-back's order: the run's lock, then the row. The person has the row and waits for the lock, so their first try is the one Postgres ends.
      await personLoses(() =>
        holding(async () => {
          await patient();
          await runLock(run);
          person = call("PUT", "/interview-settings", { members_may_start: true });
          await blocked();
          await admin.query("SELECT 1 FROM account_interview_settings WHERE account_id = $1 FOR UPDATE", [me.accountId]);
        }),
      );
      const res = await person;
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      await restoreVerifyRun(platformOpsPool, run);
      expect(await membersMayStart()).toEqual([true]);
    });

    it("a track a person chooses while the put-back is taking it away is there afterwards", async () => {
      const run = await newRun();
      await runAsVerify(run, () => choose("pipeline"));
      let person!: ReturnType<typeof call>;
      await holding(async () => {
        await runLock(run);
        person = call("PUT", "/onboarding/track", { track: "pipeline" });
        await blocked();
        await admin.query("SELECT verify_restore($1)", [run]);
      });
      const res = await person;
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(await tracks()).toEqual(["pipeline"]);
    });

    it("a setting a person sets while the put-back is removing the row is there afterwards, with one line in the audit", async () => {
      const run = await newRun();
      await runAsVerify(run, () => setting(true));
      const audits = async () => (await admin.query("SELECT payload FROM audit_log WHERE account_id = $1 AND action = 'interview.members_may_start_changed' AND actor = $2", [me.accountId, me.userId])).rows.length;
      const before = await audits();
      let person!: ReturnType<typeof call>;
      await holding(async () => {
        await runLock(run);
        await admin.query("SELECT 1 FROM account_interview_settings WHERE account_id = $1 FOR UPDATE", [me.accountId]);
        person = call("PUT", "/interview-settings", { members_may_start: true });
        await blocked();
        await admin.query("SELECT verify_restore($1)", [run]);
      });
      const res = await person;
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(await membersMayStart()).toEqual([true]);
      expect((await audits()) - before).toBe(1);
    });

    it("a track choice that deadlocks is made once more", async () => {
      const run = await newRun();
      await runAsVerify(run, () => choose("pipeline"));
      // The check's record stands and the row does not: the person's insert then holds the row while it asks for the run's lock.
      await admin.query("DELETE FROM onboarding_tracks WHERE account_id = $1", [me.accountId]);
      let person!: ReturnType<typeof call>;
      await personLoses(() =>
        holding(async () => {
          await patient();
          await runLock(run);
          person = call("PUT", "/onboarding/track", { track: "pipeline" });
          await blocked();
          await admin.query("INSERT INTO onboarding_tracks (account_id, track, chosen_by) VALUES ($1, 'pipeline', $2)", [me.accountId, me.userId]);
        }),
      );
      const res = await person;
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(await tracks()).toEqual(["pipeline"]);
    });

    it("an interview a model turn has been run in is left, so the record of what it cost stays", async () => {
      const run = await newRun();
      const mine = await runAsVerify(run, () => startInterview());
      await admin.query("INSERT INTO interview_session_holds (account_id, session_id, held_micro_usd) VALUES ($1, $2, 0)", [me.accountId, mine.id]);
      await restoreVerifyRun(platformOpsPool, run);
      expect(await outcomes(run)).toEqual(["interview_sessions:left_in_use"]);
      expect((await admin.query("SELECT 1 FROM interview_session_holds WHERE session_id = $1", [mine.id])).rowCount).toBe(1);
    });

    it("the check may answer only an interview it started, choose only a track not chosen, and start from no setup", async () => {
      const theirs = await startInterview();
      await choose("engine");
      const run = await newRun();
      const mine = await runAsVerify(run, () => startInterview());
      await runAsVerify(run, () => choose("pipeline"));
      const may = (operationId: string, params: Record<string, string>, body: Record<string, unknown> = {}) => verifyTargetAllowed(pool, me.accountId, operationId, { runId: run, params, body });
      expect([await may("answerInterviewQuestion", { id: mine.id }), await may("answerInterviewQuestion", { id: theirs.id })]).toEqual([true, false]);
      expect([await may("putOnboardingTrack", {}, { track: "engine" }), await may("putOnboardingTrack", {}, { track: "pipeline" })]).toEqual([false, true]);
      expect([await may("startInterviewSession", {}, {}), await may("startInterviewSession", {}, { setup_id: randomUUID() })]).toEqual([true, false]);
      await restoreVerifyRun(platformOpsPool, run);
      expect(await tracks()).toEqual(["engine"]);
      expect((await admin.query("SELECT id FROM interview_sessions WHERE account_id = $1", [me.accountId])).rows).toEqual([{ id: theirs.id }]);
    });
  });
});
