import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lockEngineQuantity } from "@fx/core/src/onboarding/liveEngines.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { insertRunner } from "@fx/db/test/helpers/runnerFixtures.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { placeProject } from "../src/index.js";
import { harness, newKey, registerKey, type Harness } from "./helpers.js";

const HEAD = "e".repeat(40);
const WHOLE = "d".repeat(64);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * [pg] FU-374 (migration 1140): the carry start's issuer takes the account's engine count lock, the key `lockEngineQuantity` takes, before it checks the plan. Real Postgres, the real platform_ops role, no network. A quantity change
 * is played by a transaction that holds the lock and writes the new quantity, as the paths that change or count the quantity do. The job is not signed: the issuer reads the job's own fields.
 */
describe("the carry start takes the engine count lock [pg]", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());

  interface Rig { who: SeedRefs; runnerId: string; ghRepoId: number; carryId: string }
  /** A fresh account with one repo placed on one machine, a plan of `plan`, operate on (epoch 1), and a sealed carry from another machine to that one. */
  async function rig(plan = 1): Promise<Rig> {
    const who = await seedAccount(h.admin, randomUUID());
    const ghRepoId = Number((await h.admin.query<{ gh_repo_id: string }>("SELECT gh_repo_id FROM repos WHERE id = $1", [who.repoId])).rows[0]!.gh_repo_id);
    await h.admin.query("UPDATE repos SET gh_owner = 'acme', gh_name = 'widgets' WHERE id = $1", [who.repoId]);
    const runnerId = await registerKey(h.admin, who.accountId, who.userId, newKey());
    const fromRunner = await registerKey(h.admin, who.accountId, who.userId, newKey());
    await h.admin.query("INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'auto')", [who.repoId, who.accountId, runnerId]);
    await h.admin.query("UPDATE accounts SET engine_quantity = $2, stripe_subscription_status = 'active' WHERE id = $1", [who.accountId, plan]);
    await h.admin.query("INSERT INTO engine_bridge_settings (account_id, watch_enabled, operate_enabled) VALUES ($1, true, true)", [who.accountId]);
    await h.admin.query("INSERT INTO engine_bridge_repos (account_id, repo_id) VALUES ($1, $2)", [who.accountId, who.repoId]);
    const cleanup = (await h.admin.query<{ id: string }>("INSERT INTO machine_cleanups (account_id, repo_id, runner_id, reason, delete_sandbox, requested_by) VALUES ($1, $2, $3, 'move', true, $4) RETURNING id", [who.accountId, who.repoId, fromRunner, who.userId])).rows[0]!.id;
    const carryId = (await h.admin.query<{ id: string }>(
      "INSERT INTO state_carries (account_id, repo_id, from_runner_id, to_runner_id, cleanup_id, requested_by, bytes, chunks, sha256, begun_at, sealed_at) VALUES ($1, $2, $3, $4, $5, $6, 5, 1, $7, now(), now()) RETURNING id",
      [who.accountId, who.repoId, fromRunner, runnerId, cleanup, who.userId, WHOLE])).rows[0]!.id;
    return { who, runnerId, ghRepoId, carryId };
  }
  const issueSql = "SELECT state_carry_start_issue($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::jsonb, $6, $7) AS result";
  function issueArgs(r: Rig): unknown[] {
    const id = randomUUID();
    const issued = new Date();
    const expires = new Date(issued.getTime() + 600_000);
    const job = {
      v: 1, job_id: id, runner_id: r.runnerId, repo_gh_id: r.ghRepoId, requires_engine: "any", issued_at: issued.toISOString(), expires_at: expires.toISOString(),
      kind: "engine_session_start", args: { at_sha: HEAD, resume: false, operate_epoch: 1, carry: { id: r.carryId, bytes: 5, chunks: 1, sha256: WHOLE } },
    };
    return [id, r.who.accountId, r.who.repoId, r.carryId, JSON.stringify({ job, key_id: "job-key-1", signature: "forged" }), issued, expires];
  }
  const issue = async (r: Rig): Promise<string> => (await h.opsPool.query<{ result: string }>(issueSql, issueArgs(r))).rows[0]!.result;
  const startJobs = async (accountId: string): Promise<number> => Number((await h.admin.query("SELECT count(*) AS n FROM machine_jobs WHERE account_id = $1 AND kind = 'engine_session_start'", [accountId])).rows[0].n);
  /** A transaction that takes the engine count lock (and writes the new quantity, when given) and holds it until `release`. */
  async function holder(accountId: string, quantity?: number): Promise<{ release: () => Promise<void> }> {
    const c = await h.adminPool.connect();
    await c.query("BEGIN");
    await lockEngineQuantity(c, accountId);
    if (quantity !== undefined) await c.query("UPDATE accounts SET engine_quantity = $2 WHERE id = $1", [accountId, quantity]);
    return {
      release: async () => {
        try {
          await c.query("COMMIT");
        } finally {
          c.release();
        }
      },
    };
  }

  it("issues the start with nothing in the way", async () => {
    const r = await rig(1);
    expect(await issue(r)).toBe("issued");
    expect(await startJobs(r.who.accountId)).toBe(1);
  });

  it("waits for a quantity change that holds the lock, then sees the drop: answers plan and writes no job", async () => {
    const r = await rig(1);
    const drop = await holder(r.who.accountId, 0);
    let done = false;
    const run = issue(r).finally(() => {
      done = true;
    });
    await sleep(500);
    expect(done).toBe(false);
    expect(await startJobs(r.who.accountId)).toBe(0);
    await drop.release();
    expect(await run).toBe("plan");
    expect(await startJobs(r.who.accountId)).toBe(0);
  });

  it("waits for a holder that changes nothing, then issues the start", async () => {
    const r = await rig(1);
    const hold = await holder(r.who.accountId);
    let done = false;
    const run = issue(r).finally(() => {
      done = true;
    });
    await sleep(500);
    expect(done).toBe(false);
    await hold.release();
    expect(await run).toBe("issued");
  });

  it("holds the lock to the end of its own transaction: nobody else can take the key while the start is open", async () => {
    const r = await rig(1);
    const c = await h.opsPool.connect();
    const probe = await h.adminPool.connect();
    try {
      await c.query("BEGIN");
      expect((await c.query<{ result: string }>(issueSql, issueArgs(r))).rows[0]!.result).toBe("issued");
      const key = `engine_quantity:${r.who.accountId}`;
      await probe.query("BEGIN");
      expect((await probe.query<{ ok: boolean }>("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS ok", [key])).rows[0]!.ok).toBe(false);
      await probe.query("ROLLBACK");
      await c.query("COMMIT");
      await probe.query("BEGIN");
      expect((await probe.query<{ ok: boolean }>("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS ok", [key])).rows[0]!.ok).toBe(true);
      await probe.query("ROLLBACK");
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
      c.release();
      probe.release();
    }
  });

  it("another account's quantity change does not hold it up (the key is per account)", async () => {
    const r = await rig(1);
    const other = await rig(1);
    const drop = await holder(other.who.accountId, 0);
    try {
      const start = Date.now();
      expect(await issue(r)).toBe("issued");
      expect(Date.now() - start).toBeLessThan(400);
    } finally {
      await drop.release();
    }
  });

  it("no deadlock between a carry start, a placement and a quantity change in the documented order, repeated", async () => {
    const codes: string[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await rig(3);
      const second = await insertRunner(h.admin, r.who.accountId, r.who.userId, {});
      await h.admin.query("UPDATE runners SET protocol_version = 22, model_auth_present = true, last_seen_at = now() WHERE id = $1", [second]);
      await h.admin.query("INSERT INTO runner_facts (runner_id, account_id, os, arch, mem_gb_bucket, cpus, sandbox_engine, host_mem_avail_mb, host_disk_free_mb, host_setups_running, host_load_at) VALUES ($1, $2, 'linux', 'x64', 16, 8, 'microvm', 9000, 50000, 0, now())", [second, r.who.accountId]);
      const repo2 = randomUUID();
      await h.admin.query("INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) SELECT $1, account_id, installation_id, $3, product, 'acme', $4 FROM repos WHERE id = $2", [repo2, r.who.repoId, r.ghRepoId + 1000 + i, `p${i}`]);
      const quantityChange = async (): Promise<string> => {
        const c = await h.adminPool.connect();
        try {
          await c.query("BEGIN");
          await lockEngineQuantity(c, r.who.accountId);
          await c.query("UPDATE accounts SET engine_quantity = engine_quantity + 1 WHERE id = $1", [r.who.accountId]);
          await c.query("COMMIT");
          return "ok";
        } catch (e) {
          await c.query("ROLLBACK").catch(() => undefined);
          return (e as { code?: string }).code ?? String(e);
        } finally {
          c.release();
        }
      };
      const place = (): Promise<string> =>
        withTenant(h.appPool, r.who.accountId, r.who.userId, (c: PoolClient) => placeProject(c, { accountId: r.who.accountId, userId: r.who.userId }, { repoId: repo2, runnerId: second })).then(() => "ok", (e: { code?: string }) => e.code ?? String(e));
      const start = (): Promise<string> => issue(r).then((v) => `ok:${v}`, (e: { code?: string }) => e.code ?? String(e));
      codes.push(...(await Promise.all([start(), place(), quantityChange()])));
    }
    expect(codes.filter((c) => c === "40P01" || c === "40001")).toEqual([]);
    expect(codes.filter((c) => c.startsWith("ok")).length).toBeGreaterThan(0);
  });
});
