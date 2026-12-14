import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signMachineJob, type MachineJob } from "@fulcrumaxe/runner-protocol";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { setEngineHalt } from "@fx/db/src/engineHalt.js";
import { harness, newKey, registerKey, type Harness } from "./helpers.js";

const HEAD = "e".repeat(40);
const MIGRATION = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "db", "migrations", "1220_engine_start_halt_gate.sql"), "utf8");

/**
 * [pg] D#587 bug 102 (migration 1220): no engine start is written for a halted repo, by any path. The system issuers answer `halted` with the cause left in place, the listers skip a halted repo (all but
 * `operate_on`'s, whose queue keeps its row for a retry), the BEFORE INSERT trigger on machine_jobs refuses a start row whoever writes it, and the halt route's order (marker FOR UPDATE, then the repo's session
 * lock) never deadlocks against a system issuer (session lock, then a plain read of the marker). Real Postgres, the real roles, row security forced, real Ed25519 signatures. No network.
 */
describe("a halted repo is never started [pg]", () => {
  let h: Harness;
  const keys = generateKeyPairSync("ed25519");
  const sign = (job: MachineJob) => signMachineJob(job, "job-key-1", keys.privateKey);
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());

  interface Rig { who: SeedRefs; runnerId: string; ghRepoId: number }
  /** A fresh account with one repo placed on one machine, a plan of one, watch and operate on (epoch 1), the repo ticked, and its finished install holding `start_pending` (the first start's cause). */
  async function rig(): Promise<Rig> {
    const who = await seedAccount(h.admin, randomUUID());
    const ghRepoId = Number((await h.admin.query<{ gh_repo_id: string }>("SELECT gh_repo_id FROM repos WHERE id = $1", [who.repoId])).rows[0]!.gh_repo_id);
    await h.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [who.repoId]);
    const runnerId = await registerKey(h.admin, who.accountId, who.userId, newKey());
    await h.admin.query("INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'auto')", [who.repoId, who.accountId, runnerId]);
    await h.admin.query("UPDATE accounts SET engine_quantity = 1, stripe_subscription_status = 'active' WHERE id = $1", [who.accountId]);
    await h.admin.query("INSERT INTO engine_bridge_settings (account_id, watch_enabled, operate_enabled) VALUES ($1, true, true)", [who.accountId]);
    await h.admin.query("INSERT INTO engine_bridge_repos (account_id, repo_id) VALUES ($1, $2)", [who.accountId, who.repoId]);
    const setupId = (await h.admin.query<{ id: string }>("INSERT INTO project_setups (account_id, repo_id, kind, created_by, phase, state, sub_step, engine_version) VALUES ($1, $2, 'existing', $3, 'finish', 'ok', 'pr_merged', '1.2.3') RETURNING id", [who.accountId, who.repoId, who.userId])).rows[0]!.id;
    await h.admin.query("UPDATE project_setups SET phase = 'done', start_pending = true WHERE id = $1", [setupId]);
    return { who, runnerId, ghRepoId };
  }
  /** The person's halt, as the route runs it: the marker under FOR UPDATE, then (in the route) the repo's session lock. */
  const halt = (r: Rig) => withTenant(h.appPool, r.who.accountId, r.who.userId, (c) => setEngineHalt(c, r.who.repoId));
  const startJob = (r: Rig, id: string) => {
    const issued = new Date();
    return {
      issued, expires: new Date(issued.getTime() + 1_800_000),
      job: sign({ v: 1, job_id: id, runner_id: r.runnerId, repo_gh_id: r.ghRepoId, requires_engine: "any", issued_at: issued.toISOString(), expires_at: new Date(issued.getTime() + 1_800_000).toISOString(), kind: "engine_session_start", args: { at_sha: HEAD, resume: false, operate_epoch: 1 } } as unknown as MachineJob),
    };
  };
  const issueSql = "SELECT engine_system_start_issue($1::uuid, $2::uuid, $3::uuid, 'first_start', $4::jsonb, $5, $6) AS result";
  async function issue(r: Rig, client: { query: Harness["opsPool"]["query"] } = h.opsPool): Promise<string> {
    const id = randomUUID();
    const s = startJob(r, id);
    return (await client.query<{ result: string }>(issueSql, [id, r.who.accountId, r.who.repoId, JSON.stringify(s.job), s.issued, s.expires])).rows[0]!.result;
  }
  const starts = async (r: Rig) => (await h.admin.query<{ id: string }>("SELECT id FROM machine_jobs WHERE account_id = $1 AND kind = 'engine_session_start'", [r.who.accountId])).rows;
  const pending = async (r: Rig) => (await h.admin.query<{ p: boolean }>("SELECT bool_or(start_pending) AS p FROM project_setups WHERE repo_id = $1", [r.who.repoId])).rows[0]!.p;
  const due = async (r: Rig) => (await h.opsPool.query<{ o_repo: string }>("SELECT o_repo FROM engine_system_starts_due($1::uuid, NULL, 500)", [r.who.accountId])).rows.map((x) => x.o_repo);
  const code = async (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: string; message?: string }) => `${e.code} ${e.message}`);

  it("the first start's lister names a halted repo no longer, and its issuer answers `halted` with no job, no audit row, and the cause left for after the clear", async () => {
    const r = await rig();
    expect(await due(r)).toEqual([r.who.repoId]);
    await halt(r);
    expect(await due(r)).toEqual([]);
    expect(await issue(r)).toBe("halted");
    expect(await starts(r)).toEqual([]);
    expect(await pending(r)).toBe(true);
    expect((await h.admin.query("SELECT 1 FROM audit_log WHERE account_id = $1 AND action = 'engine_session.started'", [r.who.accountId])).rows).toEqual([]);
    // Cleared, the same cause starts it.
    await withTenant(h.appPool, r.who.accountId, r.who.userId, (c) => c.query("SELECT engine_halt_clear($1::uuid)", [r.who.repoId]));
    expect(await due(r)).toEqual([r.who.repoId]);
    expect(await issue(r)).toBe("issued");
    expect(await starts(r)).toHaveLength(1);
  });

  it("the carry start's issuer answers `halted` before it reads the carry: no job, and the carry is not touched", async () => {
    const r = await rig();
    await halt(r);
    const id = randomUUID();
    const s = startJob(r, id);
    const out = (await h.opsPool.query<{ result: string }>("SELECT state_carry_start_issue($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::jsonb, $6, $7) AS result", [id, r.who.accountId, r.who.repoId, randomUUID(), JSON.stringify(s.job), s.issued, s.expires])).rows[0]!.result;
    expect(out).toBe("halted");
    expect(await starts(r)).toEqual([]);
  });

  it("the gate of record: a start row for a halted repo is refused at the insert (HX409 engine_halted) whoever writes it, the table owner included; a stop row is not", async () => {
    const r = await rig();
    await halt(r);
    const id = randomUUID();
    const s = startJob(r, id);
    const insert = (kind: string, job: unknown, jobId: string) => h.admin.query(
      "INSERT INTO machine_jobs (id, account_id, runner_id, repo_id, kind, job, state, issued_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'issued', $7, $8)",
      [jobId, r.who.accountId, r.runnerId, r.who.repoId, kind, JSON.stringify(job), s.issued, s.expires]);
    expect(await code(insert("engine_session_start", s.job, id))).toBe("HX409 engine_halted");
    expect(await starts(r)).toEqual([]);
    const stopId = randomUUID();
    const stop = sign({ v: 1, job_id: stopId, runner_id: r.runnerId, repo_gh_id: r.ghRepoId, requires_engine: "any", issued_at: s.issued.toISOString(), expires_at: s.expires.toISOString(), kind: "engine_session_stop", args: { reason: "halt", operate_epoch: 1 } } as unknown as MachineJob);
    expect(await code(insert("engine_session_stop", stop, stopId))).toBe("ok");
  });

  it("the lock order: the halt holds the marker FOR UPDATE and then asks for the repo's session lock while a system issuer holds that lock and reads the marker; neither deadlocks (no 40P01)", async () => {
    const r = await rig();
    await withTenant(h.appPool, r.who.accountId, r.who.userId, (c) => c.query("SELECT engine_halt_set($1::uuid)", [r.who.repoId]).then(() => c.query("SELECT engine_halt_clear($1::uuid)", [r.who.repoId])));
    const issuer = await h.opsPool.connect();
    try {
      const pid = (await issuer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      let issued: Promise<string> | null = null;
      const haltOut = await withTenant(h.appPool, r.who.accountId, r.who.userId, async (c) => {
        await setEngineHalt(c, r.who.repoId); // conn 1: the marker row, FOR UPDATE, held to commit
        // conn 2: the issuer takes the session lock, then reads the marker. A share lock there would wait on conn 1's row lock here.
        issued = code(issue(r, issuer).then((v) => {
          throw Object.assign(new Error(v), { code: "result" });
        }));
        let settled = false;
        void issued.then(() => { settled = true; });
        for (let i = 0; i < 100 && !settled; i += 1) {
          const w = (await h.admin.query<{ w: string | null }>("SELECT wait_event_type AS w FROM pg_stat_activity WHERE pid = $1", [pid])).rows[0]?.w;
          if (w === "Lock") break;
          await new Promise((res) => setTimeout(res, 20));
        }
        // conn 1: the halt route's next step, the repo's session lock.
        return code(c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`engine_session:${r.who.accountId}:${r.who.repoId}`]));
      });
      expect(haltOut).toBe("ok");
      const out = await issued!;
      expect(out).not.toMatch(/^40P01/);
      // The issuer read the marker before the halt committed, so its start went in; the halt's stop follows it. A start asked for now is refused.
      expect(out).toBe("result issued");
      expect(await issue(r)).toBe("halted");
    } finally {
      issuer.release();
    }
  });

  it("the migration carries each restated body forward with only the halt line added, and leaves operate_on's lister unfiltered (its queue would drop the row)", async () => {
    const restated = ["engine_system_starts_due", "engine_update_starts_due", "engine_identity_switch_starts_due", "engine_start_reissues_due", "state_carry_starts_due", "engine_system_start_issue", "state_carry_start_issue"];
    for (const fn of restated) {
      const def = (await h.admin.query<{ d: string }>("SELECT pg_get_functiondef(p.oid) AS d FROM pg_proc p WHERE p.proname = $1 AND p.pronamespace = 'public'::regnamespace", [fn])).rows[0]!.d;
      expect(def, fn).toContain("engine_start_halted(");
    }
    const operate = (await h.admin.query<{ d: string }>("SELECT pg_get_functiondef('public.engine_operate_on_starts_due'::regproc) AS d")).rows[0]!.d;
    expect(operate).not.toContain("engine_start_halted(");
    expect(MIGRATION).not.toMatch(/CREATE OR REPLACE FUNCTION public\.engine_operate_on_starts_due/);
    // The read is plain in every body: never a row lock on the marker.
    expect(MIGRATION).not.toMatch(/engine_repo_controls[^;]*FOR (SHARE|UPDATE|KEY SHARE|NO KEY UPDATE)/);
    // In the issuers the check comes after the three locks and before the first read of the placement or the carry.
    for (const fn of ["engine_system_start_issue", "state_carry_start_issue"]) {
      const def = (await h.admin.query<{ d: string }>("SELECT pg_get_functiondef(p.oid) AS d FROM pg_proc p WHERE p.proname = $1 AND p.pronamespace = 'public'::regnamespace", [fn])).rows[0]!.d;
      const at = def.indexOf("engine_start_halted(");
      expect(def.indexOf("'engine_quantity:'"), fn).toBeLessThan(at);
      expect(def.indexOf("FROM public.project_placements"), fn).toBeGreaterThan(at);
      if (fn === "state_carry_start_issue") expect(def.indexOf("FROM public.state_carries"), fn).toBeGreaterThan(at);
    }
  });
});
