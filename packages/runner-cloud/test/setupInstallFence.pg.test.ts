import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { harness, type Harness } from "./helpers.js";

/**
 * [pg] D#893 PH-4.4 F2 (migration 1151): setup_install_definer is fenced to the session's account and to the phase moves its functions make.
 * The role is entered directly (SET LOCAL ROLE inside a rolled-back transaction) so the policies and the trigger are tested without a function in between, which is the point: a future function with a slip must not move another account's row.
 */
describe("setup_install_definer fence [pg]", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());

  async function setupAt(who: SeedRefs, phase: string, state = "ok", extra = ""): Promise<string> {
    const id = (await h.admin.query<{ id: string }>("INSERT INTO project_setups (account_id, repo_id, kind, created_by, phase, state) VALUES ($1, $2, 'existing', $3, $4, $5) RETURNING id", [who.accountId, who.repoId, who.userId, phase, state])).rows[0]!.id;
    if (extra) await h.admin.query(`UPDATE project_setups SET ${extra} WHERE id = $1`, [id]);
    return id;
  }
  const row = async (id: string) => (await h.admin.query<{ phase: string; state: string; failure_code: string | null; finish_retries: number }>("SELECT phase, state, failure_code, finish_retries FROM project_setups WHERE id = $1", [id])).rows[0]!;

  /** Runs `sql` as the role with `account` as the session's account, in a transaction that is always rolled back; resolves to the row count or the error code. */
  async function asDefiner(account: string | null, sql: string, args: unknown[]): Promise<{ count: number } | { code: string }> {
    await h.admin.query("BEGIN");
    try {
      await h.admin.query("SET LOCAL ROLE setup_install_definer");
      if (account) await h.admin.query("SELECT set_config('app.account_id', $1, true)", [account]);
      const r = await h.admin.query(sql, args);
      return { count: r.rowCount ?? 0 };
    } catch (e) {
      return { code: (e as { code?: string }).code ?? "?" };
    } finally {
      await h.admin.query("ROLLBACK");
    }
  }
  const MOVE = "UPDATE project_setups SET phase = $2, state = $3 WHERE id = $1";

  it("the cross-account move of the sweep (another account's failed finish row back to install) changes nothing, and a missing account setting reaches no row", async () => {
    const a = await seedAccount(h.admin, randomUUID());
    const b = await seedAccount(h.admin, randomUUID());
    const victim = await setupAt(b, "finish", "failed", "failure_code = 'seed_failed', failure_at = now()");
    expect(await asDefiner(a.accountId, MOVE, [victim, "install", "ok"])).toEqual({ count: 0 });
    expect(await asDefiner(null, MOVE, [victim, "install", "ok"])).toEqual({ count: 0 });
    expect(await asDefiner(a.accountId, MOVE, [victim, "finish", "failed"])).toEqual({ count: 0 });
    expect(await row(victim)).toMatchObject({ phase: "finish", state: "failed", failure_code: "seed_failed" });
  });

  it("a legal move inside the session's own account works: install to await_merge, await_merge to finish, an unfailed finish to failed", async () => {
    const a = await seedAccount(h.admin, randomUUID());
    const inst = await setupAt(a, "install");
    expect(await asDefiner(a.accountId, MOVE, [inst, "await_merge", "ok"])).toEqual({ count: 1 });
    expect(await asDefiner(a.accountId, MOVE, [inst, "finish", "ok"])).toEqual({ count: 1 });
    const wait = await seedAccount(h.admin, randomUUID());
    const w = await setupAt(wait, "await_merge");
    expect(await asDefiner(wait.accountId, MOVE, [w, "finish", "ok"])).toEqual({ count: 1 });
    const fin = await seedAccount(h.admin, randomUUID());
    const f = await setupAt(fin, "finish");
    expect(await asDefiner(fin.accountId, MOVE, [f, "finish", "failed"])).toEqual({ count: 1 });
  });

  it("an illegal move inside the own account is refused: backwards in phase, out of the three phases, and a failed finish made unfailed", async () => {
    const a = await seedAccount(h.admin, randomUUID());
    const wait = await setupAt(a, "await_merge");
    expect(await asDefiner(a.accountId, MOVE, [wait, "install", "ok"])).toEqual({ code: "23514" });
    const b = await seedAccount(h.admin, randomUUID());
    const failedFinish = await setupAt(b, "finish", "failed", "failure_code = 'seed_failed', failure_at = now()");
    expect(await asDefiner(b.accountId, MOVE, [failedFinish, "install", "ok"])).toEqual({ code: "23514" });
    expect(await asDefiner(b.accountId, MOVE, [failedFinish, "await_merge", "ok"])).toEqual({ code: "23514" });
    expect(await asDefiner(b.accountId, MOVE, [failedFinish, "finish", "ok"])).toEqual({ code: "23514" });
    const c = await seedAccount(h.admin, randomUUID());
    const inst = await setupAt(c, "install");
    expect("code" in (await asDefiner(c.accountId, MOVE, [inst, "done", "ok"]))).toBe(true);
    expect(await row(wait)).toMatchObject({ phase: "await_merge" });
    expect(await row(failedFinish)).toMatchObject({ phase: "finish", state: "failed" });
    expect(await row(inst)).toMatchObject({ phase: "install" });
  });

  it("the trigger does not touch any other role: the admin role moves a setup freely", async () => {
    const a = await seedAccount(h.admin, randomUUID());
    const id = await setupAt(a, "finish", "failed", "failure_code = 'seed_failed', failure_at = now()");
    await h.admin.query("UPDATE project_setups SET phase = 'install', state = 'ok', failure_code = NULL, failure_at = NULL WHERE id = $1", [id]);
    expect(await row(id)).toMatchObject({ phase: "install", state: "ok" });
  });

  describe("setup_finish_make_due, the stale branch", () => {
    const makeDue = (who: SeedRefs, id: string) =>
      withTenant(h.appPool, who.accountId, who.userId, async (c) => (await c.query<{ o_result: string }>("SELECT o_result FROM setup_finish_make_due($1::uuid)", [id])).rows[0]!.o_result);
    const stale = (who: SeedRefs) => setupAt(who, "finish", "ok", "finish_retries = 7, updated_at = now() - interval '25 hours', finish_claim_at = NULL");

    it("an active account's stale setup is failed and due, with its retries reset to zero", async () => {
      const who = await seedAccount(h.admin, randomUUID());
      const id = await stale(who);
      expect(await makeDue(who, id)).toBe("due");
      expect(await row(id)).toMatchObject({ phase: "finish", state: "failed", failure_code: "retries_exhausted", finish_retries: 0 });
    });

    it("an inactive (deleted) account's stale setup is not re-queued and keeps its state and retries", async () => {
      const who = await seedAccount(h.admin, randomUUID());
      const id = await stale(who);
      await h.admin.query("UPDATE accounts SET deleted_at = now() WHERE id = $1", [who.accountId]);
      try {
        expect(await makeDue(who, id).then((r) => r, (e: { code?: string }) => e.code ?? "?")).not.toBe("due");
      } finally {
        await h.admin.query("UPDATE accounts SET deleted_at = NULL WHERE id = $1", [who.accountId]);
      }
      expect(await row(id)).toMatchObject({ phase: "finish", state: "ok", failure_code: null, finish_retries: 7 });
    });
  });
});
