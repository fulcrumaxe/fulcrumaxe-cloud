import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { createPool } from "@fx/db/src/pool.js";
import { retryFinish } from "../src/setupFinishRetry.js";
import type { RunnerCloudDeps } from "../src/http.js";
import { harness, type Harness } from "./helpers.js";

/** [pg] D#845 FU-390: "Retry finishing". Row security is forced; the hand-off is a recording hook (the real one starts the finish pass, which its own pg suite covers). */
describe("retryFinish [pg]", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());

  async function setupAt(who: SeedRefs, phase: string): Promise<string> {
    return (await h.admin.query<{ id: string }>("INSERT INTO project_setups (account_id, repo_id, kind, created_by, phase, state) VALUES ($1, $2, 'existing', $3, $4, 'failed') RETURNING id", [who.accountId, who.repoId, who.userId, phase])).rows[0]!.id;
  }
  const withHook = (calls: string[], hook?: (id: string) => void): RunnerCloudDeps => ({ ...h.deps(), afterInstallMerge: hook ?? ((id) => void calls.push(id)) });
  const status = async (p: Promise<{ status: number }>): Promise<number> => p.then((r) => r.status, (e: { status?: number }) => e.status ?? -1);

  const mkFailed = async (who: SeedRefs, set = "failure_code = 'seed_failed', failure_at = now(), finish_tries = 96"): Promise<string> => {
    const id = await setupAt(who, "finish");
    await h.admin.query(`UPDATE project_setups SET ${set} WHERE id = $1`, [id]);
    return id;
  };
  const counters = async (id: string) => (await h.admin.query<{ manual_retry_at: Date | null; manual_retry_window_at: Date | null; manual_retry_count: number; finish_tries: number; failure_at: Date }>("SELECT manual_retry_at, manual_retry_window_at, manual_retry_count, finish_tries, failure_at FROM project_setups WHERE id = $1", [id])).rows[0]!;
  const expireSpacing = (id: string) => h.admin.query("UPDATE project_setups SET manual_retry_at = now() - interval '11 seconds' WHERE id = $1", [id]);

  it("starts the finish pass for a setup at finish, and answers 202", async () => {
    const who = await seedAccount(h.admin, randomUUID());
    const id = await setupAt(who, "finish");
    const calls: string[] = [];
    const res = await retryFinish(withHook(calls), who, id);
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ setup_id: id, started: true });
    expect(calls).toEqual([id]);
  });

  it("a second click within ten seconds, from another pool connection, is 429 and changes nothing; the counters do not reset (migration 1148)", async () => {
    const who = await seedAccount(h.admin, randomUUID());
    const id = await mkFailed(who);
    const calls: string[] = [];
    expect((await retryFinish(withHook(calls), who, id)).status).toBe(202);
    const first = await counters(id);
    expect(first.manual_retry_count).toBe(1);
    expect(first.finish_tries).toBe(95);
    // the pass failed again meanwhile: tries are back up and the failure is recent. A refused click must not lower them.
    await h.admin.query("UPDATE project_setups SET finish_tries = 96, failure_at = now() WHERE id = $1", [id]);
    const before = await counters(id);
    const other = createPool(process.env.RUNNER_CLOUD_DATABASE_URL_APP_USER!);
    try {
      const err = await retryFinish({ ...withHook(calls), appUserPool: other }, who, id).then(() => null, (e: { status?: number; code?: string; details?: { retry_after?: number } }) => e);
      expect(err).toMatchObject({ status: 429, code: "rate_limited" });
      expect(calls).toEqual([id]);
      expect(await counters(id)).toEqual(before);
    } finally {
      await other.end();
    }
    // after the spacing it goes again
    await expireSpacing(id);
    expect((await retryFinish(withHook(calls), who, id)).status).toBe(202);
    expect(calls).toEqual([id, id]);
    expect((await counters(id)).manual_retry_count).toBe(2);
  });

  it("two clicks at once make exactly one counted retry", async () => {
    const who = await seedAccount(h.admin, randomUUID());
    const id = await mkFailed(who);
    const other = createPool(process.env.RUNNER_CLOUD_DATABASE_URL_APP_USER!);
    try {
      const rs = await Promise.all([retryFinish(withHook([]), who, id), retryFinish({ ...withHook([]), appUserPool: other }, who, id)].map((p) => status(p)));
      expect(rs.sort()).toEqual([202, 429]);
      expect((await counters(id)).manual_retry_count).toBe(1);
    } finally {
      await other.end();
    }
  });

  it("past twelve counted retries in a day the click is 409 finish_retry_limit and changes nothing; a new window starts after 24 hours", async () => {
    const who = await seedAccount(h.admin, randomUUID());
    const id = await mkFailed(who);
    const calls: string[] = [];
    for (let i = 1; i <= 12; i++) {
      await expireSpacing(id);
      await h.admin.query("UPDATE project_setups SET finish_tries = 96, failure_at = now() WHERE id = $1", [id]);
      expect((await retryFinish(withHook(calls), who, id)).status).toBe(202);
      expect((await counters(id)).manual_retry_count).toBe(i);
    }
    await expireSpacing(id);
    await h.admin.query("UPDATE project_setups SET finish_tries = 96, failure_at = now() WHERE id = $1", [id]);
    const before = await counters(id);
    await expect(retryFinish(withHook(calls), who, id)).rejects.toMatchObject({ status: 409, code: "finish_retry_limit" });
    expect(await counters(id)).toEqual(before);
    expect(before.finish_tries).toBe(96);
    expect(calls).toHaveLength(12);
    // a day later the window is new
    await h.admin.query("UPDATE project_setups SET manual_retry_window_at = now() - interval '25 hours' WHERE id = $1", [id]);
    expect((await retryFinish(withHook(calls), who, id)).status).toBe(202);
    expect((await counters(id)).manual_retry_count).toBe(1);
  });

  it("a setup left stale for more than 24 hours is recorded as retries_exhausted and made due by the first click, which runs the pass (FU-393)", async () => {
    const who = await seedAccount(h.admin, randomUUID());
    const id = await setupAt(who, "finish");
    await h.admin.query("UPDATE project_setups SET state = 'started', failure_code = NULL, updated_at = now() - interval '25 hours' WHERE id = $1", [id]);
    const calls: string[] = [];
    expect((await retryFinish(withHook(calls), who, id)).status).toBe(202);
    expect(calls).toEqual([id]);
    const row = (await h.admin.query<{ state: string; failure_code: string }>("SELECT state, failure_code FROM project_setups WHERE id = $1", [id])).rows[0];
    expect(row).toEqual({ state: "failed", failure_code: "retries_exhausted" });
    expect((await counters(id)).manual_retry_count).toBe(1);
    // the claim takes it now (it would refuse a retries_exhausted setup for six hours otherwise)
    expect(((await h.opsPool.query("SELECT 1 FROM setup_finish_claim($1::uuid)", [id])).rowCount ?? 0)).toBe(1);
  });

  it("a setup that is not stale and not failed is only spaced, not counted", async () => {
    const who = await seedAccount(h.admin, randomUUID());
    const id = await setupAt(who, "finish");
    await h.admin.query("UPDATE project_setups SET state = 'started', failure_code = NULL WHERE id = $1", [id]);
    expect((await retryFinish(withHook([]), who, id)).status).toBe(202);
    const c = await counters(id);
    expect(c.manual_retry_count).toBe(0);
    expect(c.manual_retry_at).not.toBeNull();
    expect((await h.admin.query<{ state: string }>("SELECT state FROM project_setups WHERE id = $1", [id])).rows[0]!.state).toBe("started");
    await expect(retryFinish(withHook([]), who, id)).rejects.toMatchObject({ status: 429 });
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
    await retryFinish(withHook([]), who, stuck).catch(() => undefined); // spaced: changes nothing
    expect(await claimable(stuck)).toBe(true);
    expect(await claimable(wrongCode)).toBe(false);
    expect(await claimable(foreign)).toBe(false);
    const row = (await h.admin.query<{ finish_tries: number }>("SELECT finish_tries FROM project_setups WHERE id = ANY($1)", [[foreign, wrongCode]])).rows;
    expect(row.map((r) => r.finish_tries)).toEqual([96, 96]);
    // a foreign account asking for the stuck setup changes nothing and is a 404
    await h.admin.query("UPDATE project_setups SET failure_at = now(), finish_tries = 96, finish_claim_at = NULL, manual_retry_at = NULL WHERE id = $1", [stuck]);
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
    expect((await withTenant(h.appPool, who.accountId, who.userId, (c) => c.query("SELECT o_result FROM setup_finish_make_due($1::uuid)", [randomUUID()]))).rows[0].o_result).toBe("none");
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
