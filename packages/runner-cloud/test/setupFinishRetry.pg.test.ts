import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { FINISH_RETRY_SPACING_MS, resetFinishRetrySpacing, retryFinish } from "../src/setupFinishRetry.js";
import type { RunnerCloudDeps } from "../src/http.js";
import { harness, type Harness } from "./helpers.js";

/** [pg] D#845 FU-390: "Retry finishing". Row security is forced; the hand-off is a recording hook (the real one starts the finish pass, which its own pg suite covers). */
describe("retryFinish [pg]", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());
  beforeEach(() => resetFinishRetrySpacing());

  async function setupAt(who: SeedRefs, phase: string): Promise<string> {
    return (await h.admin.query<{ id: string }>("INSERT INTO project_setups (account_id, repo_id, kind, created_by, phase, state) VALUES ($1, $2, 'existing', $3, $4, 'failed') RETURNING id", [who.accountId, who.repoId, who.userId, phase])).rows[0]!.id;
  }
  const withHook = (calls: string[], hook?: (id: string) => void): RunnerCloudDeps => ({ ...h.deps(), afterInstallMerge: hook ?? ((id) => void calls.push(id)) });
  const status = async (p: Promise<{ status: number }>): Promise<number> => p.then((r) => r.status, (e: { status?: number }) => e.status ?? -1);

  it("starts the finish pass for a setup at finish, once per window, and answers 202", async () => {
    const who = await seedAccount(h.admin, randomUUID());
    const id = await setupAt(who, "finish");
    const calls: string[] = [];
    const t0 = 1_000_000;
    const res = await retryFinish(withHook(calls), who, id, () => t0);
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ setup_id: id, started: true });
    expect(calls).toEqual([id]);
    // an immediate second click is limited and starts nothing
    expect(await status(retryFinish(withHook(calls), who, id, () => t0 + 1000))).toBe(429);
    expect(calls).toEqual([id]);
    // after the spacing it goes again
    expect((await retryFinish(withHook(calls), who, id, () => t0 + FINISH_RETRY_SPACING_MS + 1)).status).toBe(202);
    expect(calls).toEqual([id, id]);
  });

  it("a failed finish with a recent failure and 96 failed passes is claimable after the retry; others are untouched (migration 1145)", async () => {
    const who = await seedAccount(h.admin, randomUUID());
    const other = await seedAccount(h.admin, randomUUID());
    const third = await seedAccount(h.admin, randomUUID());
    const mk = async (w: SeedRefs, phase: string, code: string): Promise<string> => {
      const id = await setupAt(w, phase);
      await h.admin.query("UPDATE project_setups SET failure_code = $2, failure_at = now(), finish_tries = 96 WHERE id = $1", [id, code]);
      return id;
    };
    const claimable = async (id: string): Promise<boolean> => ((await h.opsPool.query("SELECT 1 FROM setup_finish_claim($1::uuid)", [id])).rowCount ?? 0) > 0;
    const stuck = await mk(who, "finish", "seed_failed");
    const foreign = await mk(other, "finish", "seed_failed");
    const wrongCode = await mk(third, "finish", "push_denied");
    expect(await claimable(stuck)).toBe(false); // the backoff and the cap hold before the retry
    await retryFinish(withHook([]), who, stuck);
    await retryFinish(withHook([]), third, wrongCode);
    expect(await claimable(stuck)).toBe(true);
    expect(await claimable(wrongCode)).toBe(false);
    expect(await claimable(foreign)).toBe(false);
    const row = (await h.admin.query<{ finish_tries: number }>("SELECT finish_tries FROM project_setups WHERE id = ANY($1)", [[foreign, wrongCode]])).rows;
    expect(row.map((r) => r.finish_tries)).toEqual([96, 96]);
    // a foreign account asking for the stuck setup changes nothing and is a 404
    await h.admin.query("UPDATE project_setups SET failure_at = now(), finish_tries = 96, finish_claim_at = NULL WHERE id = $1", [stuck]);
    await expect(retryFinish(withHook([]), other, stuck)).rejects.toMatchObject({ status: 404 });
    expect(await claimable(stuck)).toBe(false);
  });

  it("the definer itself refuses a caller who is not an owner or admin, and one with no account", async () => {
    const who = await seedAccount(h.admin, randomUUID());
    const id = await setupAt(who, "finish");
    const member = randomUUID();
    await h.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [member, `${member}@example.test`]);
    await h.admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')", [who.accountId, member]);
    const { withTenant } = await import("@fx/db/src/withTenant.js");
    await expect(withTenant(h.appPool, who.accountId, member, (c) => c.query("SELECT setup_finish_make_due($1::uuid)", [id]))).rejects.toMatchObject({ code: "42501" });
    expect((await withTenant(h.appPool, who.accountId, who.userId, (c) => c.query("SELECT setup_finish_make_due($1::uuid) AS r", [randomUUID()]))).rows[0].r).toBe(false);
  });

  it("refuses a setup that is not at finish (409 not_retryable) and starts nothing", async () => {
    const who = await seedAccount(h.admin, randomUUID());
    const calls: string[] = [];
    for (const phase of ["install", "await_merge", "done"]) {
      const id = await setupAt(who, phase);
      await expect(retryFinish(withHook(calls), who, id)).rejects.toMatchObject({ status: 409, code: "not_retryable" });
      await h.admin.query("UPDATE project_setups SET phase = 'removed' WHERE id = $1", [id]);
    }
    expect(calls).toEqual([]);
  });

  it("is 404 for another account's setup and for an unknown or malformed id, and the foreign setup is untouched", async () => {
    const mine = await seedAccount(h.admin, randomUUID());
    const theirs = await seedAccount(h.admin, randomUUID());
    const theirSetup = await setupAt(theirs, "finish");
    const calls: string[] = [];
    await expect(retryFinish(withHook(calls), mine, theirSetup)).rejects.toMatchObject({ status: 404 });
    await expect(retryFinish(withHook(calls), mine, randomUUID())).rejects.toMatchObject({ status: 404 });
    await expect(retryFinish(withHook(calls), mine, "not-a-uuid")).rejects.toMatchObject({ status: 404 });
    expect(calls).toEqual([]);
    const row = (await h.admin.query<{ phase: string; state: string }>("SELECT phase, state FROM project_setups WHERE id = $1", [theirSetup])).rows[0];
    expect(row).toEqual({ phase: "finish", state: "failed" });
  });

  it("is 403 for a member who is not an owner or admin, and starts nothing", async () => {
    const who = await seedAccount(h.admin, randomUUID());
    const id = await setupAt(who, "finish");
    const member = randomUUID();
    await h.admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [member, `${member}@example.test`]);
    await h.admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')", [who.accountId, member]);
    const calls: string[] = [];
    await expect(retryFinish(withHook(calls), { accountId: who.accountId, userId: member }, id)).rejects.toMatchObject({ status: 403, code: "forbidden" });
    expect(calls).toEqual([]);
  });

  it("a hook that throws is logged by code and the answer is still 202", async () => {
    const who = await seedAccount(h.admin, randomUUID());
    const id = await setupAt(who, "finish");
    const logs: string[] = [];
    const deps = { ...withHook([], () => { throw new Error("boom"); }), log: (m: string) => void logs.push(m) } as RunnerCloudDeps;
    expect((await retryFinish(deps, who, id)).status).toBe(202);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("finish_retry_handoff_failed");
    expect(logs[0]).not.toContain("boom");
  });
});
