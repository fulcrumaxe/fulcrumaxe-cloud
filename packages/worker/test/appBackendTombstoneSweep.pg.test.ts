import { generateKeyPairSync, randomUUID, verify } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppBackendJob, canonicalJson, signAppBackendJob } from "@fulcrumaxe/runner-protocol";
import { createPool } from "@fx/db/src/pool.js";
import { insertRunner } from "@fx/db/test/helpers/runnerFixtures.js";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { createTombstoneSweeper, runTombstoneTick } from "../src/appBackendTombstoneSweep.js";

/**
 * [pg] FA-03c-3b: the worker's tombstone sweep against migration 1177's real definers, forced row security, the real platform_ops login, and a real Ed25519 signer whose output is verified with the public key.
 * Tombstones are written as the admin role in the state an uninstall leaves (the database tests of 1177 cover the uninstall itself).
 */
describe("app backend tombstone sweep [pg]", () => {
  let adminPool: Pool;
  let opsPool: Pool;
  let appPool: Pool;
  let admin: PoolClient;
  const keys = generateKeyPairSync("ed25519");
  const signedWith = (generationShift = 0) => (job: AppBackendJob) => signAppBackendJob({ ...job, generation: job.generation + generationShift }, "job-key-test", keys.privateKey);
  const sweeper = (sign = signedWith()) => createTombstoneSweeper({ pool: opsPool, sign, warn: (l) => lines.push(l) });
  let lines: string[] = [];

  interface Rig { who: SeedRefs; runnerId: string }
  interface T { rig: Rig; install: string }
  const rig = async (): Promise<Rig> => {
    const who = await seedAccount(admin, randomUUID());
    return { who, runnerId: await insertRunner(admin, who.accountId, who.userId) };
  };
  /** A tombstone as an uninstall leaves it: no install row, generation 2, wanting `desired`, report cleared. */
  const tombstone = async (r: Rig, o: { desired?: "stopped" | "deleted"; ageDays?: number; reported?: { state: string; at: string } } = {}): Promise<T> => {
    const install = randomUUID();
    await admin.query(
      `INSERT INTO app_backends (install_id, account_id, runner_id, generation, desired, origin, updated_at, reported_state, reported_at) VALUES ($1, $2, $3, 2, $4, 'authored', now() - ($5 || ' days')::interval, $6, $7)`,
      [install, r.who.accountId, r.runnerId, o.desired ?? "stopped", String(o.ageDays ?? 0), o.reported?.state ?? null, o.reported?.at ?? null],
    );
    return { rig: r, install };
  };
  const jobs = async (t: T, state?: string) => (await admin.query<{ id: string; kind: string; state: string; job: { job: Record<string, unknown>; key_id: string; signature: string } }>(`SELECT id, kind, state, job FROM machine_jobs WHERE install_id = $1 ${state ? "AND state = $2" : ""} ORDER BY issued_at`, state ? [t.install, state] : [t.install])).rows;
  const exists = async (t: T): Promise<boolean> => (await admin.query(`SELECT 1 FROM app_backends WHERE install_id = $1`, [t.install])).rowCount === 1;
  /** Ends the life of every job of the install, as time would: the row's times and the signed job's own times move together (the database binds them). */
  const expire = (t: T) =>
    admin.query(
      `UPDATE machine_jobs m SET issued_at = x.i, expires_at = x.e, job = jsonb_set(jsonb_set(job, '{job,issued_at}', to_jsonb(to_char(x.i AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))), '{job,expires_at}', to_jsonb(to_char(x.e AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
         FROM (SELECT date_trunc('milliseconds', now() - interval '40 minutes') AS i, date_trunc('milliseconds', now() - interval '10 minutes') AS e) x WHERE m.install_id = $1`,
      [t.install],
    );
  /** A machine's report, through the real function, from the session of `runnerId`. */
  const report = async (r: Rig, t: T, runnerId: string, state: string): Promise<void> => {
    const c = await appPool.connect();
    try {
      await c.query("SELECT set_config('app.account_id', $1, false), set_config('app.user_id', '', false), set_config('app.runner_id', $2, false)", [r.who.accountId, runnerId]);
      await c.query("SELECT app_backend_report($1, $2, 'none')", [t.install, state]);
    } finally {
      c.release();
    }
  };

  beforeAll(async () => {
    adminPool = createPool(process.env.WORKER_DATABASE_URL!);
    opsPool = createPool(process.env.WORKER_DATABASE_URL_PLATFORM_OPS!);
    appPool = createPool(process.env.WORKER_DATABASE_URL_APP_USER!);
    admin = await adminPool.connect();
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), opsPool.end(), appPool.end()]);
  });

  it("FA-03c-3.9 a stopped tombstone gets one signed stop and a deleted one a signed delete, and the signature verifies", async () => {
    const r = await rig();
    const [stopped, deleted] = [await tombstone(r), await tombstone(r, { desired: "deleted" })];
    const result = await sweeper()();
    expect(result.failed).toBe(0);
    const [s, d] = [await jobs(stopped), await jobs(deleted)];
    expect([s.length, d.length]).toEqual([1, 1]);
    expect([s[0]!.kind, d[0]!.kind]).toEqual(["app_backend_stop", "app_backend_delete"]);
    for (const [row, gen] of [[s[0]!, 2], [d[0]!, 2]] as const) {
      expect(row.job.job).toMatchObject({ runner_id: r.runnerId, generation: gen, origin: "authored" });
      expect(verify(null, Buffer.from(canonicalJson(AppBackendJob.parse(row.job.job)), "utf8"), keys.publicKey, Buffer.from(row.job.signature, "base64url"))).toBe(true);
    }
    expect(s[0]!.job.job).toMatchObject({ reason: "uninstall" });
  });

  it("FA-03c-3.9 a job signed for the wrong generation is refused by the database and records nothing", async () => {
    const r = await rig();
    const t = await tombstone(r);
    const result = await sweeper(signedWith(-1))();
    expect(result.issued).toBe(0);
    expect(result.failed).toBeGreaterThan(0);
    expect(await jobs(t)).toEqual([]);
  });

  it("FA-03c-3.10 a second pass issues nothing while a job waits, and an expired unclaimed job is replaced, never leaving two waiting", async () => {
    const r = await rig();
    const t = await tombstone(r);
    await sweeper()();
    await sweeper()();
    expect(await jobs(t, "issued")).toHaveLength(1);
    await expire(t);
    await sweeper()();
    const waiting = await jobs(t, "issued");
    expect(waiting).toHaveLength(1);
    expect((await jobs(t)).length).toBe(2);
    expect(waiting[0]!.job.job["generation"]).toBe(2);
  });

  it("a job past its signed expiry that is still reporting gets no second job; a silent one is replaced", async () => {
    const r = await rig();
    const t = await tombstone(r);
    await sweeper()();
    await expire(t);
    await admin.query(`UPDATE machine_jobs SET state = 'delivered', delivered_at = now() - interval '9 minutes', last_seq = 3, last_progress_at = now() - interval '30 seconds' WHERE install_id = $1`, [t.install]);
    const out = await sweeper()();
    expect(out.issued).toBe(0);
    expect((await jobs(t)).map((j) => j.state)).toEqual(["delivered"]);
    await admin.query(`UPDATE machine_jobs SET last_progress_at = now() - interval '11 minutes' WHERE install_id = $1`, [t.install]);
    expect((await sweeper()()).issued).toBe(1);
    expect((await jobs(t)).length).toBe(2);
  });

  it("FA-03c-3.11 the tombstone goes only after a fresh stopped report from the assigned runner; a stale, foreign or failed report leaves it", async () => {
    const r = await rig();
    const other = await insertRunner(admin, r.who.accountId, r.who.userId);
    const sweep = () => sweeper()();
    const stale = await tombstone(r, { reported: { state: "stopped", at: "2000-01-01T00:00:00Z" } });
    const foreign = await tombstone(r);
    const failed = await tombstone(r);
    const fresh = await tombstone(r);
    await report(r, foreign, other, "stopped");
    await report(r, failed, r.runnerId, "failed");
    await report(r, fresh, r.runnerId, "stopped");
    const result = await sweep();
    expect(result.removed).toBe(1);
    expect([await exists(stale), await exists(foreign), await exists(failed), await exists(fresh)]).toEqual([true, true, true, false]);
    expect(await jobs(fresh)).toEqual([]);
    // The kept ones got a job; once it ends, a later pass looks again and still keeps them.
    for (const t of [stale, foreign, failed]) {
      expect(await jobs(t, "issued")).toHaveLength(1);
      await expire(t);
    }
    expect((await sweep()).removed).toBe(0);
    // The assigned runner reports stopped after the stale one: now it goes, with its jobs.
    await report(r, stale, r.runnerId, "stopped");
    await expire(stale);
    expect((await sweep()).removed).toBe(1);
    expect(await exists(stale)).toBe(false);
  });

  it("a delete tombstone stays until its delete job has ended, however fresh the stopped report; an unclaimed job is not deleted with it", async () => {
    const r = await rig();
    const t = await tombstone(r, { desired: "deleted" });
    await sweeper()();
    await report(r, t, r.runnerId, "stopped");
    await expire(t);
    await sweeper()(); // the removal is refused (no delete job has ended); a fresh job is issued instead
    expect(await exists(t)).toBe(true);
    const fresh = await jobs(t, "issued");
    expect(fresh).toHaveLength(1);
    await admin.query(`UPDATE machine_jobs SET state = 'done', delivered_at = now() WHERE id = $1`, [fresh[0]!.id]);
    await expire(t);
    expect((await sweeper()()).removed).toBe(1);
    expect(await exists(t)).toBe(false);
  });

  it("a delete whose job failed is counted and logged as a failed delete, not as a clean removal", async () => {
    const r = await rig();
    const [failed, clean] = [await tombstone(r, { desired: "deleted" }), await tombstone(r, { desired: "deleted" })];
    await sweeper()();
    await report(r, failed, r.runnerId, "stopped");
    await report(r, clean, r.runnerId, "stopped");
    await admin.query(`UPDATE machine_jobs SET state = 'failed', delivered_at = now() WHERE install_id = $1`, [failed.install]);
    await admin.query(`UPDATE machine_jobs SET state = 'done', delivered_at = now() WHERE install_id = $1`, [clean.install]);
    await expire(failed);
    await expire(clean);
    lines = [];
    const result = await sweeper()();
    expect([await exists(failed), await exists(clean)]).toEqual([false, false]);
    expect([result.deleteFailed, result.removed]).toEqual([1, 1]);
    expect(lines.filter((l) => l.includes("app_backend.tombstone_delete_failed"))).toEqual([JSON.stringify({ event: "app_backend.tombstone_delete_failed", count: 1 })]);
  });

  it("an aged removal leaves no job row of the install behind, even an unclaimed one past its expiry", async () => {
    const r = await rig();
    const t = await tombstone(r, { ageDays: 31 });
    await admin.query(
      `INSERT INTO machine_jobs (id, account_id, runner_id, install_id, kind, job, issued_at, expires_at)
       SELECT j, $2::uuid, $3::uuid, $1::uuid, 'app_backend_stop', jsonb_build_object('job', jsonb_build_object('job_id', j, 'kind', 'app_backend_stop', 'runner_id', $3::uuid::text, 'install_id', $1::uuid::text, 'generation', 2, 'issued_at', to_char(i AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'expires_at', to_char(e AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))), i, e
         FROM (SELECT gen_random_uuid() AS j, date_trunc('milliseconds', now() - interval '40 minutes') AS i, date_trunc('milliseconds', now() - interval '10 minutes') AS e) x`,
      [t.install, r.who.accountId, r.runnerId],
    );
    expect((await sweeper()()).aged).toBe(1);
    expect(await exists(t)).toBe(false);
    expect(await jobs(t)).toEqual([]);
  });

  it("FA-03c-3.12 a tombstone with no report is removed after 30 days and counted, and kept before that", async () => {
    const r = await rig();
    const [young, old] = [await tombstone(r, { ageDays: 29 }), await tombstone(r, { ageDays: 31 })];
    lines = [];
    const result = await sweeper()();
    expect(result.aged).toBe(1);
    expect(result.removed).toBe(0);
    expect([await exists(young), await exists(old)]).toEqual([true, false]);
    expect(lines.some((l) => l.includes("app_backend.tombstone_aged"))).toBe(true);
  });

  it("a pass cut short by its time budget still writes the summary and the aged line, and says it was cut short", async () => {
    const [a, b] = [await rig(), await rig()];
    const [first, second] = [a, b].sort((x, y) => (x.who.accountId < y.who.accountId ? -1 : 1));
    await tombstone(first!, { ageDays: 31 });
    let late = false;
    let released = 0;
    // The pass sees only these two accounts, and the clock jumps past the budget once the first account is done (its list, then its one tombstone).
    const pool = {
      query: async () => ({ rows: [{ id: first!.who.accountId }, { id: second!.who.accountId }] }) as never,
      connect: async () => {
        const c = await opsPool.connect();
        const release = c.release.bind(c);
        c.release = ((e?: boolean | Error) => {
          if (++released === 2) late = true;
          release(e as never);
        }) as never;
        return c;
      },
    };
    const base = Date.now();
    lines = [];
    const result = await createTombstoneSweeper({ pool, sign: signedWith(), warn: (l) => lines.push(l), now: () => new Date(late ? base + 60_000 : base), budgetMs: 1000 })();
    expect(result).toMatchObject({ truncated: true, accounts: 1, aged: 1 });
    expect(lines.map((l) => JSON.parse(l).event)).toEqual(expect.arrayContaining(["app_backend.tombstones", "app_backend.tombstone_aged"]));
    expect(JSON.parse(lines.find((l) => l.includes('"app_backend.tombstones"'))!)).toMatchObject({ truncated: true, aged: 1 });
  });

  it("a signer that throws, and a job the database refuses, are warned about with the error's class and code but never its text", async () => {
    const r = await rig();
    const [t1, t2] = [await tombstone(r), await tombstone(r)];
    lines = [];
    const throwing = (): never => {
      throw new TypeError("secret-host.internal key material");
    };
    const result = await sweeper(throwing)();
    expect(result.failed).toBe(2);
    const warned = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l["event"] === "app_backend.tombstone_failed");
    expect(warned.map((w) => w["install_id"]).sort()).toEqual([t1.install, t2.install].sort());
    expect(warned[0]).toMatchObject({ account_id: r.who.accountId, error_class: "TypeError" });
    expect(lines.join("\n")).not.toContain("secret-host");
    lines = [];
    await sweeper(signedWith(-1))();
    expect(lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l["event"] === "app_backend.tombstone_failed")).toMatchObject({ error_class: "DatabaseError", code: "job_mismatch" });
  });

  it("the tick keeps the result: an incomplete pass is named, and a sweep that throws is warned about, not raised", async () => {
    const warned: string[] = [];
    const incomplete = { accounts: 1, issued: 0, removed: 0, deleteFailed: 0, aged: 0, unsigned: 0, failed: 2, truncated: true };
    expect(await runTombstoneTick(async () => incomplete, (l) => warned.push(l))).toEqual(incomplete);
    expect(JSON.parse(warned[0]!)).toEqual({ event: "app_backend.tombstone_pass_incomplete", failed: 2, truncated: true });
    expect(await runTombstoneTick(async () => { throw new RangeError("x"); }, (l) => warned.push(l))).toBeNull();
    expect(JSON.parse(warned[1]!)).toMatchObject({ event: "app_backend.tombstone_pass_threw", error_class: "RangeError" });
    expect(await runTombstoneTick(null, (l) => warned.push(l))).toBeNull();
  });

  it("without a signer the pass says so once, still removes aged and reported tombstones, and counts what it could not issue", async () => {
    const r = await rig();
    const [aged, reported, waiting] = [await tombstone(r, { ageDays: 31 }), await tombstone(r), await tombstone(r)];
    await report(r, reported, r.runnerId, "stopped");
    lines = [];
    const sweep = createTombstoneSweeper({ pool: opsPool, warn: (l) => lines.push(l) });
    expect(lines.map((l) => JSON.parse(l).event)).toEqual(["app_backend.tombstone_signing_unavailable"]);
    const result = await sweep();
    expect(result.failed).toBe(0);
    expect([await exists(aged), await exists(reported), await exists(waiting)]).toEqual([false, false, true]);
    expect(result.unsigned).toBeGreaterThanOrEqual(1);
    expect(await jobs(waiting)).toEqual([]);
    await sweep();
    expect(lines.filter((l) => l.includes("signing_unavailable"))).toHaveLength(1);
  });

  it("a pass names one account at a time: another account's tombstone is untouched by a signer that fails for it", async () => {
    const [a, b] = [await rig(), await rig()];
    const [ta, tb] = [await tombstone(a), await tombstone(b)];
    const onlyA = (job: AppBackendJob) => {
      if (job.install_id === tb.install) throw new Error("no key for this one");
      return signedWith()(job);
    };
    await sweeper(onlyA)();
    expect([(await jobs(ta)).length, (await jobs(tb)).length]).toEqual([1, 0]);
  });
});
