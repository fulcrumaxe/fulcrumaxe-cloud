import { generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signMachineJob, type MachineJob } from "@fulcrumaxe/runner-protocol";
import { withTenant } from "@fx/db/src/withTenant.js";
import type { PoolClient } from "pg";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { issueSystemStarts, type SystemStartDeps } from "../src/index.js";
import { harness, newKey, registerKey, type Harness } from "./helpers.js";

const HEAD = "e".repeat(40);
const WHOLE = "d".repeat(64);

/**
 * [pg] D#587 bug 16 item 3(a) (migration 1202): a system start whose job expired undelivered is issued again while its cause still holds, at most three times; a start the machine took (delivered, then failed) is not, a cause that stopped holding is not,
 * and the answer is `engine_start_reissued`. Real Postgres, the real platform_ops role, real Ed25519 signatures, the real issuer and listers. GitHub is a fake that answers the head. The expiry the machine job sweeper makes is played by the same UPDATE it makes
 * (state expired, ended_at, failure_code job_expired; delivered_at stays NULL).
 */
describe("a start that expired undelivered is issued again, bounded [pg]", () => {
  let h: Harness;
  const keys = generateKeyPairSync("ed25519");
  const signer = { keyId: "job-key-1", signMachineJob: (job: MachineJob) => signMachineJob(job, "job-key-1", keys.privateKey) };
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());

  let clock = Date.now();
  const deps = (): SystemStartDeps => ({
    pool: h.opsPool,
    engineCommandSigner: async () => signer,
    pullRequests: () => ({ defaultBranch: async () => "main", branchState: async () => ({ exists: true, headOid: HEAD, aheadBy: 0, defaultBranch: "main" }) }) as unknown as ReturnType<SystemStartDeps["pullRequests"]>,
    now: () => new Date((clock += 60_000)),
    reportError: (e) => {
      throw e instanceof Error ? e : new Error(String(e));
    },
  });

  interface Rig { who: SeedRefs; runnerId: string; ghRepoId: number; carryId?: string }
  /** One repo placed on one machine, a plan of one, operate on (epoch 1), ticked, and a finished install holding `start_pending`; with `carry`, a sealed carry to that machine instead of the pending start. */
  async function rig(o: { carry?: boolean } = {}): Promise<Rig> {
    const who = await seedAccount(h.admin, randomUUID());
    const ghRepoId = Number((await h.admin.query<{ gh_repo_id: string }>("SELECT gh_repo_id FROM repos WHERE id = $1", [who.repoId])).rows[0]!.gh_repo_id);
    await h.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [who.repoId]);
    const runnerId = await registerKey(h.admin, who.accountId, who.userId, newKey());
    await h.admin.query("INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'auto')", [who.repoId, who.accountId, runnerId]);
    await h.admin.query("UPDATE accounts SET engine_quantity = 1, stripe_subscription_status = 'active' WHERE id = $1", [who.accountId]);
    await h.admin.query("INSERT INTO engine_bridge_settings (account_id, watch_enabled, operate_enabled) VALUES ($1, true, true)", [who.accountId]);
    await h.admin.query("INSERT INTO engine_bridge_repos (account_id, repo_id) VALUES ($1, $2)", [who.accountId, who.repoId]);
    const setupId = (await h.admin.query<{ id: string }>("INSERT INTO project_setups (account_id, repo_id, kind, created_by, phase, state, sub_step, engine_version) VALUES ($1, $2, 'existing', $3, 'finish', 'ok', 'done', '1.2.3') RETURNING id", [who.accountId, who.repoId, who.userId])).rows[0]!.id;
    await h.admin.query("UPDATE project_setups SET phase = 'done', start_pending = $2 WHERE id = $1", [setupId, o.carry !== true]);
    if (o.carry !== true) return { who, runnerId, ghRepoId };
    const fromRunner = await registerKey(h.admin, who.accountId, who.userId, newKey());
    const cleanup = (await h.admin.query<{ id: string }>("INSERT INTO machine_cleanups (account_id, repo_id, runner_id, reason, delete_sandbox, requested_by) VALUES ($1, $2, $3, 'move', true, $4) RETURNING id", [who.accountId, who.repoId, fromRunner, who.userId])).rows[0]!.id;
    const carryId = (await h.admin.query<{ id: string }>(
      "INSERT INTO state_carries (account_id, repo_id, from_runner_id, to_runner_id, cleanup_id, requested_by, bytes, chunks, sha256, begun_at, sealed_at) VALUES ($1, $2, $3, $4, $5, $6, 5, 1, $7, now() - interval '1 day', now() - interval '1 day') RETURNING id",
      [who.accountId, who.repoId, fromRunner, runnerId, cleanup, who.userId, WHOLE])).rows[0]!.id;
    return { who, runnerId, ghRepoId, carryId };
  }
  const starts = async (r: Rig) =>
    (await h.admin.query<{ id: string; state: string }>("SELECT id, state FROM machine_jobs WHERE account_id = $1 AND kind = 'engine_session_start' ORDER BY issued_at, id", [r.who.accountId])).rows;
  const newest = async (r: Rig) => (await starts(r)).at(-1)!;
  /** What the sweeper does to a job nobody claimed. */
  const expire = (id: string) => h.admin.query("UPDATE machine_jobs SET state = 'expired', ended_at = now(), failure_code = 'job_expired' WHERE id = $1 AND delivered_at IS NULL", [id]);
  /** The machine took the job and it failed (delivered, then failed). */
  const failDelivered = (id: string) => h.admin.query("UPDATE machine_jobs SET state = 'failed', delivered_at = now(), ended_at = now(), failure_code = 'vm_boot_failed' WHERE id = $1", [id]);
  const startedAudits = async (r: Rig) =>
    (await h.admin.query<{ payload: Record<string, unknown> }>("SELECT payload FROM audit_log WHERE account_id = $1 AND action = 'engine_session.started' ORDER BY created_at, id", [r.who.accountId])).rows.map((x) => x.payload);
  const pass = (r: Rig, cause: "first_start" | "state_carry" | "operate_on" = "first_start") => issueSystemStarts(deps(), { accountId: r.who.accountId, cause });
  const results = (p: Awaited<ReturnType<typeof pass>>) => p.results.map((x) => x.result);

  it("issues the start once, then again after each expiry up to three times, and then leaves the expired start as the last word", async () => {
    const r = await rig();
    expect(results(await pass(r))).toEqual(["issued"]);
    expect(await pass(r)).toMatchObject({ issued: 0, results: [] });
    const ids: string[] = [];
    for (let n = 1; n <= 3; n += 1) {
      const expired = await newest(r);
      ids.push(expired.id);
      await expire(expired.id);
      const p = await pass(r);
      expect({ n, results: results(p), issued: p.issued }).toEqual({ n, results: ["engine_start_reissued"], issued: 1 });
      expect((await newest(r)).state).toBe("issued");
    }
    const audits = await startedAudits(r);
    expect(audits).toHaveLength(4);
    expect(audits[0]).not.toHaveProperty("reissue_of");
    expect(audits.slice(1)).toEqual(ids.map((id, i) => expect.objectContaining({ cause: "first_start", reissue_of: id, attempt: i + 1, outcome: "engine_start_reissued" })));
    // the fourth expiry: nothing is listed, nothing is signed, no GitHub is asked
    await expire((await newest(r)).id);
    const jobsBefore = (await starts(r)).length;
    expect(await pass(r)).toEqual({ not_configured: false, issued: 0, results: [] });
    expect((await starts(r)).length).toBe(jobsBefore);
    expect((await newest(r)).state).toBe("expired");
    // and the issuer itself refuses it, even asked directly
    const asked = await h.opsPool.query<{ result: string }>("SELECT engine_system_start_issue($1::uuid, $2::uuid, $3::uuid, 'first_start', $4::jsonb, now(), now() + interval '10 minutes') AS result", [
      randomUUID(), r.who.accountId, r.who.repoId, JSON.stringify({ job: { kind: "engine_session_start" } })]).then((x) => x.rows[0]!.result, (e: { code?: string }) => e.code);
    expect(["cause_gone", "22023"]).toContain(asked);
    expect((await starts(r)).length).toBe(jobsBefore);
  });

  it("does not re-issue a start the machine took: delivered, then failed", async () => {
    const r = await rig();
    await pass(r);
    await failDelivered((await newest(r)).id);
    expect(await pass(r)).toEqual({ not_configured: false, issued: 0, results: [] });
    expect(await starts(r)).toHaveLength(1);
  });

  it("does not re-issue a start that expired after delivery (job_silent)", async () => {
    const r = await rig();
    await pass(r);
    const id = (await newest(r)).id;
    await h.admin.query("UPDATE machine_jobs SET state = 'expired', delivered_at = now(), ended_at = now(), failure_code = 'job_silent', last_seq = 0 WHERE id = $1", [id]);
    expect(results(await pass(r))).toEqual([]);
  });

  it("does not re-issue once the cause stopped holding: operate off, a plan that no longer covers the repo, a machine that is gone, or another cause asked", async () => {
    const off = await rig();
    await pass(off);
    await expire((await newest(off)).id);
    await h.admin.query("UPDATE engine_bridge_settings SET operate_enabled = false WHERE account_id = $1", [off.who.accountId]);
    expect(results(await pass(off))).toEqual([]);
    const plan = await rig();
    await pass(plan);
    await expire((await newest(plan)).id);
    await h.admin.query("UPDATE accounts SET engine_quantity = 0 WHERE id = $1", [plan.who.accountId]);
    expect(results(await pass(plan))).toEqual([]);
    const gone = await rig();
    await pass(gone);
    await expire((await newest(gone)).id);
    await h.admin.query("DELETE FROM project_placements WHERE repo_id = $1", [gone.who.repoId]);
    expect(results(await pass(gone))).toEqual([]);
    const other = await rig();
    await pass(other);
    await expire((await newest(other)).id);
    expect(results(await pass(other, "operate_on"))).toEqual([]);
    expect(await starts(other)).toHaveLength(1);
  });

  it("gives a cause that fires again after a delivered start a fresh budget", async () => {
    const r = await rig();
    await pass(r);
    await expire((await newest(r)).id);
    expect(results(await pass(r))).toEqual(["engine_start_reissued"]);
    await expire((await newest(r)).id);
    expect(results(await pass(r))).toEqual(["engine_start_reissued"]);
    // the machine takes the next one and it fails; a new cause (the install's flag, back) starts again
    await failDelivered((await newest(r)).id);
    await h.admin.query("UPDATE project_setups SET start_pending = true WHERE repo_id = $1", [r.who.repoId]);
    expect(results(await pass(r))).toEqual(["issued"]);
    for (let n = 1; n <= 3; n += 1) {
      await expire((await newest(r)).id);
      expect(results(await pass(r)), `fresh budget, re-issue ${n}`).toEqual(["engine_start_reissued"]);
    }
    await expire((await newest(r)).id);
    expect(results(await pass(r))).toEqual([]);
  });

  it("reads a cause only from a row the platform wrote: one an account member writes through audit_write is not used", async () => {
    const r = await rig();
    expect(results(await pass(r))).toEqual(["issued"]);
    const first = await newest(r);
    // a second start of the same repo, newer, that expired undelivered; the first was only superseded, so it does not end the run
    await h.admin.query("UPDATE machine_jobs SET state = 'superseded', ended_at = now() WHERE id = $1", [first.id]);
    const forgedId = randomUUID();
    await h.admin.query(
      "INSERT INTO machine_jobs (id, account_id, runner_id, repo_id, setup_id, kind, job, issued_at, expires_at) SELECT $2::uuid, account_id, runner_id, repo_id, setup_id, kind, jsonb_set(jsonb_set(jsonb_set(job, '{job,job_id}', to_jsonb($2::uuid::text)), '{job,issued_at}', to_jsonb(issued_at + interval '1 minute')), '{job,expires_at}', to_jsonb(expires_at + interval '1 minute')), issued_at + interval '1 minute', expires_at + interval '1 minute' FROM machine_jobs WHERE id = $1",
      [first.id, forgedId]);
    await expire(forgedId);
    // the member writes the action with a valid cause for that job
    const forged = { repo_id: r.who.repoId, job_id: forgedId, cause: "first_start", resume: false };
    await withTenant(h.appPool, r.who.accountId, r.who.userId, (c: PoolClient) => c.query("SELECT audit_write('engine_session.started', $1::jsonb)", [JSON.stringify(forged)]));
    const written = await h.admin.query<{ actor: string }>("SELECT actor FROM audit_log WHERE account_id = $1 AND action = 'engine_session.started' AND payload ->> 'job_id' = $2", [r.who.accountId, forgedId]);
    expect(written.rows).toHaveLength(1);
    expect(written.rows[0]!.actor).not.toBe("platform_ops");
    const cause = await h.opsPool.query<{ c: string | null }>("SELECT engine_start_reissue_cause($1::uuid, $2::uuid)::text AS c", [r.who.accountId, forgedId]).then((x) => x.rows[0]!.c, (e: { code?: string }) => `err:${e.code}`);
    expect([null, "err:42501"]).toContain(cause);
    const jobsBefore = (await starts(r)).length;
    const listed = await h.opsPool.query("SELECT * FROM engine_start_reissues_due($1::uuid, NULL, 'first_start', 10)", [r.who.accountId]);
    expect(listed.rows).toHaveLength(0);
    expect(await pass(r)).toEqual({ not_configured: false, issued: 0, results: [] });
    expect((await starts(r)).length).toBe(jobsBefore);
    // control: the same row with the platform's own actor is read, so the test would fail if the filter were gone
    await h.admin.query("INSERT INTO audit_log (account_id, actor, action, payload) VALUES ($1, 'platform_ops', 'engine_session.started', $2::jsonb)", [r.who.accountId, JSON.stringify(forged)]);
    expect(results(await pass(r))).toEqual(["engine_start_reissued"]);
  });

  it("is a person-free, role-gated list: only platform_ops lists the re-issues", async () => {
    const r = await rig();
    for (const [name, pool] of [["app_user", h.appPool], ["admin", h.adminPool]] as const) {
      const code = await pool.query("SELECT * FROM engine_start_reissues_due($1::uuid, NULL, 'first_start', 10)", [r.who.accountId]).then(() => "ok", (e: { code?: string }) => e.code);
      expect({ name, code }).toEqual({ name, code: expect.stringMatching(/^(42501)$/) });
    }
    const bad = await h.opsPool.query("SELECT * FROM engine_start_reissues_due(NULL, NULL, 'state_carry', 10)").then(() => "ok", (e: { code?: string }) => e.code);
    expect(bad).toBe("22023");
  });

  describe("a sealed carry", () => {
    it("is started again after each undelivered expiry up to three times, then dropped from the list", async () => {
      const r = await rig({ carry: true });
      expect(results(await pass(r, "state_carry"))).toEqual(["issued"]);
      for (let n = 1; n <= 3; n += 1) {
        await expire((await newest(r)).id);
        expect(results(await pass(r, "state_carry")), `re-issue ${n}`).toEqual(["engine_start_reissued"]);
      }
      const audits = await startedAudits(r);
      expect(audits.at(-1)).toMatchObject({ cause: "move_carry", attempt: 3, outcome: "engine_start_reissued" });
      await expire((await newest(r)).id);
      const jobsBefore = (await starts(r)).length;
      expect(await pass(r, "state_carry")).toEqual({ not_configured: false, issued: 0, results: [] });
      expect((await starts(r)).length).toBe(jobsBefore);
    });

    it("treats a carry start the machine took and failed as before: a plain issue, not a re-issue", async () => {
      const r = await rig({ carry: true });
      await pass(r, "state_carry");
      await failDelivered((await newest(r)).id);
      expect(results(await pass(r, "state_carry"))).toEqual(["issued"]);
      expect(await starts(r)).toHaveLength(2);
    });
  });
});
