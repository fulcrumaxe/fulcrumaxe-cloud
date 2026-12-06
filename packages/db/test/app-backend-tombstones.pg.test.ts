import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_MIGRATIONS_DIR, runMigrations } from '../src/migrate.js';
import { createPool } from '../src/pool.js';
import { insertRunner } from './helpers/runnerFixtures.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';
import { throwawayDbs } from './helpers/throwaway-db.js';

/** Forge workspace apps FA-03c-3a (migration 1177): uninstall and delete leave a tombstone of the app's backend, and the worker's three definers act on it. Real definers, forced row security, three real roles. */

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const CODE = 'console.log(1)';
const BACKEND = { runtime: 'node22', entry: 'server-dist/main.js', secrets: [], egress: [], egress_from_secret: [] };
const MANIFEST = { manifest_version: 1, name: 'Board', version: '1.0.0', entry: 'index.html', scopes: ['backend:call'], backend: BACKEND };
const days = (n: number): string => `now() - interval '${n} days'`;

describe('app backend tombstones [pg]', () => {
  let admin: PoolClient;
  const pools: Pool[] = [];
  const clients: PoolClient[] = [];
  const connect = async (url: string): Promise<PoolClient> => {
    const p = createPool(url);
    pools.push(p);
    const c = await p.connect();
    clients.push(c);
    return c;
  };
  let person: PoolClient; // app_user, as a person
  let runnerSession: PoolClient; // app_user, as a machine
  let worker: PoolClient; // platform_ops
  let other: PoolClient; // a second person, for the race

  interface Rig { who: SeedRefs; runnerId: string }
  interface App { appId: string; installId: string; origin?: string }
  const as = async (c: PoolClient, who: SeedRefs, runnerId = ''): Promise<void> => {
    await c.query(`SELECT set_config('app.account_id', $1, false), set_config('app.user_id', $2, false), set_config('app.runner_id', $3, false)`, [who.accountId, runnerId === '' ? who.userId : '', runnerId]);
  };
  const asWorker = async (c: PoolClient, who: SeedRefs): Promise<void> => {
    await c.query(`SELECT set_config('app.account_id', $1, false), set_config('app.user_id', '', false), set_config('app.runner_id', '', false)`, [who.accountId]);
  };
  const rig = async (): Promise<Rig> => {
    const who = await seedAccount(admin, randomUUID());
    await admin.query(`INSERT INTO app_blobs (sha256, size, content_type, bytes) VALUES ($1, $2, 'text/javascript', convert_to($3, 'UTF8')) ON CONFLICT DO NOTHING`, [sha(CODE), CODE.length, CODE]);
    return { who, runnerId: await insertRunner(admin, who.accountId, who.userId) };
  };
  const addApp = async (r: Rig, origin = 'authored'): Promise<App> => {
    const [appId, versionId, installId] = [randomUUID(), randomUUID(), randomUUID()];
    await admin.query(`INSERT INTO apps (id, account_id, name, origin) VALUES ($1, $2, 'Board', $3)`, [appId, r.who.accountId, origin]);
    await admin.query(`INSERT INTO app_versions (id, account_id, app_id, version, manifest, bundle_sha256, files, status, decided_at) VALUES ($1, $2, $3, '1.0.0', $4, $5, $6, 'approved', now())`,
      [versionId, r.who.accountId, appId, JSON.stringify(MANIFEST), sha('bundle'), JSON.stringify([{ path: 'server-dist/main.js', sha256: sha(CODE), content_type: 'text/javascript' }])]);
    await admin.query(`INSERT INTO app_installs (id, account_id, app_id, version_id) VALUES ($1, $2, $3, $4)`, [installId, r.who.accountId, appId, versionId]);
    await admin.query(`INSERT INTO app_install_scopes (install_id, scope) VALUES ($1, 'backend:call')`, [installId]);
    return { appId, installId, origin };
  };
  /** The bytes the cloud would sign, with every field the definers compare. */
  const signed = (kind: string, installId: string, runnerId: string, generation: number, origin = 'authored') => {
    const [id, at] = [randomUUID(), Date.now()];
    const [issued, expires] = [new Date(at).toISOString(), new Date(at + 600_000).toISOString()];
    const start = kind === 'app_backend_start' ? { entry: BACKEND.entry, egress_hosts: [], egress_from_secret: [], secret_names: [], files: [{ path: 'server-dist/main.js', sha256: sha(CODE), size: CODE.length }] } : {};
    return { id, issued, expires, body: JSON.stringify({ job: { job_id: id, kind, runner_id: runnerId, install_id: installId, generation, origin, issued_at: issued, expires_at: expires, ...start }, key_id: 'k', signature: 's' }) };
  };
  const generationOf = async (installId: string): Promise<number> => (await admin.query<{ generation: number }>(`SELECT generation FROM app_backends WHERE install_id = $1`, [installId])).rows[0]?.generation ?? 0;
  /** A person's start (1170's issue); returns the job id. */
  const start = async (c: PoolClient, r: Rig, a: App, limit = 5): Promise<string> => {
    const j = signed('app_backend_start', a.installId, r.runnerId, (await generationOf(a.installId)) + 1, a.origin);
    await c.query(`SELECT app_backend_issue($1, $2, $3, 'app_backend_start', $4::jsonb, $5, $6, $7)`, [j.id, a.appId, r.runnerId, j.body, j.issued, j.expires, limit]);
    return j.id;
  };
  const backend = async (installId: string) => (await admin.query(`SELECT desired, generation, reported_state, reported_code, origin, runner_id FROM app_backends WHERE install_id = $1`, [installId])).rows[0];
  const n = async (sql: string, args: unknown[]): Promise<number> => Number((await admin.query<{ n: string }>(sql, args)).rows[0]!.n);
  const uninstall = (c: PoolClient, r: Rig, a: App) => c.query(`SELECT app_uninstall($1, $2)`, [a.appId, r.who.userId]);
  const remove = (c: PoolClient, r: Rig, a: App) => c.query(`SELECT app_delete($1, $2)`, [a.appId, r.who.userId]);
  /** A running backend (a delivered start job) for a fresh install. */
  const running = async (r: Rig, origin = 'authored', deliver = false): Promise<App & { job: string }> => {
    const a = await addApp(r, origin);
    const job = await start(person, r, a);
    if (deliver) await admin.query(`UPDATE machine_jobs SET state = 'delivered', delivered_at = now() WHERE id = $1`, [job]);
    return { ...a, job };
  };
  /** Issues the tombstone's job as the worker; returns the signed ids. */
  const issueStop = async (r: Rig, a: App, o: { generation?: number; runnerId?: string; kind?: string } = {}) => {
    const t = await backend(a.installId);
    const j = signed(o.kind ?? (t.desired === 'stopped' ? 'app_backend_stop' : 'app_backend_delete'), a.installId, o.runnerId ?? r.runnerId, o.generation ?? t.generation, t.origin);
    await worker.query(`SELECT app_backend_tombstone_issue($1, $2, $3, $4::jsonb, $5, $6)`, [r.who.accountId, j.id, a.installId, j.body, j.issued, j.expires]);
    return j;
  };
  const due = async (r: Rig): Promise<string[]> => (await worker.query<{ o_install: string }>(`SELECT o_install FROM app_backend_tombstones_due($1, 50)`, [r.who.accountId])).rows.map((x) => x.o_install);
  const removal = async (r: Rig, a: App): Promise<string | null> => (await worker.query<{ r: string | null }>(`SELECT app_backend_tombstone_remove($1, $2) AS r`, [r.who.accountId, a.installId])).rows[0]!.r;
  const wait = (ms: number) => new Promise((res) => setTimeout(res, ms));
  const waiting = async (): Promise<number> => n(`SELECT count(*) AS n FROM pg_locks WHERE NOT granted AND locktype = 'advisory'`, []);

  beforeAll(async () => {
    admin = await connect(process.env.DATABASE_URL!);
    [person, runnerSession, other] = [await connect(process.env.DATABASE_URL_APP_USER!), await connect(process.env.DATABASE_URL_APP_USER!), await connect(process.env.DATABASE_URL_APP_USER!)];
    worker = await connect(process.env.DATABASE_URL_PLATFORM_OPS!);
  });
  afterAll(async () => {
    for (const c of clients) c.release();
    for (const p of pools) await p.end();
  });

  it('FA-03c-3.1 uninstall with a running backend keeps the backend row as a tombstone: stopped, generation up, report cleared, one audit row', async () => {
    const r = await rig();
    await as(person, r.who);
    const a = await running(r, 'marketplace');
    await admin.query(`UPDATE app_backends SET reported_state = 'running', reported_code = 'none', reported_at = now() WHERE install_id = $1`, [a.installId]);
    await uninstall(person, r, a);
    expect(await n(`SELECT count(*) AS n FROM app_installs WHERE id = $1`, [a.installId])).toBe(0);
    expect(await backend(a.installId)).toEqual({ desired: 'stopped', generation: 2, reported_state: null, reported_code: null, origin: 'marketplace', runner_id: r.runnerId });
    expect(await n(`SELECT count(*) AS n FROM app_audit WHERE app_id = $1`, [a.appId])).toBe(1);
    expect(await n(`SELECT count(*) AS n FROM app_audit WHERE app_id = $1 AND action = 'uninstalled'`, [a.appId])).toBe(1);
  });

  it('FA-03c-3.2 delete with a running backend wants it deleted, drops the versions and writes one audit row', async () => {
    const r = await rig();
    await as(person, r.who);
    const a = await running(r);
    await remove(person, r, a);
    expect(await backend(a.installId)).toMatchObject({ desired: 'deleted', generation: 2, origin: 'authored' });
    expect(await n(`SELECT count(*) AS n FROM app_versions WHERE app_id = $1`, [a.appId])).toBe(0);
    expect(await n(`SELECT count(*) AS n FROM apps WHERE id = $1`, [a.appId])).toBe(0);
    expect(await n(`SELECT count(*) AS n FROM app_audit WHERE app_id = $1`, [a.appId])).toBe(1);
  });

  it('FA-03c-3.3 uninstall and delete with no backend ever started make no tombstone and no job, and refuse as before', async () => {
    const r = await rig();
    await as(person, r.who);
    const [a, b] = [await addApp(r), await addApp(r)];
    await uninstall(person, r, a);
    await expect(uninstall(person, r, a)).rejects.toThrow('app_not_installed');
    await remove(person, r, b);
    expect(await n(`SELECT count(*) AS n FROM app_backends WHERE account_id = $1`, [r.who.accountId])).toBe(0);
    expect(await n(`SELECT count(*) AS n FROM machine_jobs WHERE account_id = $1 AND install_id IS NOT NULL`, [r.who.accountId])).toBe(0);
  });

  it('FA-03c-3.5 the tombstone drops out of the desired list, the offer check, the secret pull and the file read', async () => {
    const r = await rig();
    await as(person, r.who);
    const a = await running(r, 'authored', true);
    await as(runnerSession, r.who, r.runnerId);
    const live = async () => ({
      desired: (await runnerSession.query<{ o_install: string }>(`SELECT o_install FROM app_backend_desired(5)`)).rows.map((x) => x.o_install),
      offered: (await runnerSession.query<{ o: boolean }>(`SELECT app_backend_offerable($1) AS o`, [a.job])).rows[0]!.o,
      file: await runnerSession.query(`SELECT * FROM app_backend_file($1, 'server-dist/main.js')`, [a.job]).then(() => 'read', (e: Error) => e.message),
      pull: await runnerSession.query(`SELECT * FROM app_backend_secrets($1)`, [a.job]).then(() => 'pulled', (e: Error) => e.message),
    });
    expect(await live()).toEqual({ desired: [a.installId], offered: true, file: 'read', pull: 'pulled' });
    await as(person, r.who);
    await uninstall(person, r, a);
    expect(await live()).toEqual({ desired: [], offered: false, file: 'job_not_active', pull: 'job_not_active' });
  });

  it('FA-03c-3.6 a tombstone does not count against the running-backends cap', async () => {
    const r = await rig();
    await as(person, r.who);
    const first = await addApp(r);
    await start(person, r, first, 1);
    const second = await addApp(r);
    await expect(start(person, r, second, 1)).rejects.toThrow('backend_not_in_plan');
    await uninstall(person, r, first);
    await start(person, r, second, 1);
    expect(await backend(second.installId)).toMatchObject({ desired: 'running', generation: 1 });
  });

  it('FA-03c-3.7 a reinstall gets its own install id and backend at generation 1; the old tombstone is untouched', async () => {
    const r = await rig();
    await as(person, r.who);
    const a = await running(r);
    await uninstall(person, r, a);
    const before = await backend(a.installId);
    const newInstall = randomUUID();
    const version = (await admin.query<{ id: string }>(`SELECT id FROM app_versions WHERE app_id = $1`, [a.appId])).rows[0]!.id;
    await admin.query(`INSERT INTO app_installs (id, account_id, app_id, version_id) VALUES ($1, $2, $3, $4)`, [newInstall, r.who.accountId, a.appId, version]);
    await admin.query(`INSERT INTO app_install_scopes (install_id, scope) VALUES ($1, 'backend:call')`, [newInstall]);
    await start(person, r, { appId: a.appId, installId: newInstall });
    expect(await backend(newInstall)).toMatchObject({ desired: 'running', generation: 1 });
    expect(await backend(a.installId)).toEqual(before);
  });

  it('FA-03c-3.8 a start racing an uninstall, both orders: never a running backend with no install', async () => {
    const orphans = (r: Rig) => n(`SELECT count(*) AS n FROM app_backends b WHERE b.account_id = $1 AND b.desired = 'running' AND NOT EXISTS (SELECT 1 FROM app_installs i WHERE i.id = b.install_id)`, [r.who.accountId]);
    // The uninstall wins: the start already read the install, then waits for the lock and finds it gone (its scopes went with it, which the start's own checks meet first).
    const r1 = await rig();
    await as(person, r1.who);
    await as(other, r1.who);
    const a1 = await addApp(r1);
    await person.query('BEGIN');
    await uninstall(person, r1, a1);
    const racing = start(other, r1, a1).then(() => 'started', (e: Error) => e.message);
    await wait(300);
    expect(await waiting()).toBeGreaterThan(0);
    await person.query('COMMIT');
    expect(await racing).toMatch(/^(app_not_installed|scope_not_approved)$/);
    expect(await orphans(r1)).toBe(0);
    // The start wins: the uninstall waits, then stops what the start made.
    const r2 = await rig();
    await as(person, r2.who);
    await as(other, r2.who);
    const a2 = await addApp(r2);
    await person.query('BEGIN');
    await start(person, r2, a2);
    const removing = uninstall(other, r2, a2).then(() => 'uninstalled', (e: Error) => e.message);
    await wait(300);
    expect(await waiting()).toBeGreaterThan(0);
    await person.query('COMMIT');
    expect(await removing).toBe('uninstalled');
    expect(await orphans(r2)).toBe(0);
    expect(await backend(a2.installId)).toMatchObject({ desired: 'stopped', generation: 2 });
  });

  it('FA-03c-3.16 no sealed secret for the install remains after an uninstall', async () => {
    const r = await rig();
    await as(person, r.who);
    const a = await running(r);
    await admin.query(`INSERT INTO app_install_secrets (install_id, account_id, name, sealed) VALUES ($1, $2, 'API_KEY', '\\x01')`, [a.installId, r.who.accountId]);
    await uninstall(person, r, a);
    expect(await n(`SELECT count(*) AS n FROM app_install_secrets WHERE install_id = $1`, [a.installId])).toBe(0);
  });

  it('FA-03c-3.11 a delete tombstone stays until its delete job has ended, and removal keeps jobs that are still open', async () => {
    const r = await rig();
    await as(person, r.who);
    await asWorker(worker, r.who);
    const a = await running(r);
    await remove(person, r, a);
    const job = await issueStop(r, a);
    await as(runnerSession, r.who, r.runnerId);
    await runnerSession.query(`SELECT app_backend_report($1, 'stopped', 'none')`, [a.installId]);
    expect(await removal(r, a)).toBeNull(); // stopped is reported, the delete job is still waiting
    await admin.query(`UPDATE machine_jobs SET state = 'delivered', delivered_at = now() WHERE id = $1`, [job.id]);
    expect(await removal(r, a)).toBeNull();
    await admin.query(`UPDATE machine_jobs SET state = 'done' WHERE id = $1`, [job.id]);
    expect(await removal(r, a)).toBe('removed');
    expect(await backend(a.installId)).toBeUndefined();
    // A stop tombstone is removed on the report alone, and a job nobody claimed yet is not deleted with it.
    await admin.query(`INSERT INTO app_blobs (sha256, size, content_type, bytes) VALUES ($1, $2, 'text/javascript', convert_to($3, 'UTF8')) ON CONFLICT DO NOTHING`, [sha(CODE), CODE.length, CODE]); // the delete dropped it
    await as(person, r.who);
    const b = await running(r);
    await uninstall(person, r, b);
    const open = await issueStop(r, b);
    await runnerSession.query(`SELECT app_backend_report($1, 'stopped', 'none')`, [b.installId]);
    expect(await removal(r, b)).toBe('removed');
    expect((await admin.query(`SELECT state FROM machine_jobs WHERE id = $1`, [open.id])).rows).toEqual([{ state: 'issued' }]);
  });

  it('FA-03c-3.12 a delete whose job ended failed is named, and the 30-day path leaves no job rows behind', async () => {
    const r = await rig();
    await as(person, r.who);
    await asWorker(worker, r.who);
    const a = await running(r);
    await remove(person, r, a);
    const job = await issueStop(r, a);
    await as(runnerSession, r.who, r.runnerId);
    await runnerSession.query(`SELECT app_backend_report($1, 'stopped', 'none')`, [a.installId]);
    await admin.query(`UPDATE machine_jobs SET state = 'delivered', delivered_at = now() WHERE id = $1`, [job.id]);
    await admin.query(`UPDATE machine_jobs SET state = 'failed' WHERE id = $1`, [job.id]);
    expect(await removal(r, a)).toBe('removed_failed_delete');
    // Aged: a waiting job past its expiry goes expired, then goes with the tombstone; nothing is left.
    await admin.query(`INSERT INTO app_blobs (sha256, size, content_type, bytes) VALUES ($1, $2, 'text/javascript', convert_to($3, 'UTF8')) ON CONFLICT DO NOTHING`, [sha(CODE), CODE.length, CODE]);
    await as(person, r.who);
    const b = await running(r);
    await uninstall(person, r, b);
    const waitingJob = await issueStop(r, b);
    const [issued, past] = [new Date(Date.now() - 660_000).toISOString(), new Date(Date.now() - 60_000).toISOString()];
    await admin.query(`UPDATE machine_jobs SET issued_at = $2::timestamptz, expires_at = $3::timestamptz, job = jsonb_set(jsonb_set(job, '{job,issued_at}', to_jsonb($2::text)), '{job,expires_at}', to_jsonb($3::text)) WHERE id = $1`, [waitingJob.id, issued, past]);
    await admin.query(`UPDATE app_backends SET updated_at = ${days(31)} WHERE install_id = $1`, [b.installId]);
    expect(await removal(r, b)).toBe('aged');
    expect(await n(`SELECT count(*) AS n FROM machine_jobs WHERE install_id = $1`, [b.installId])).toBe(0);
  });

  /** An uninstalled backend whose stop job is set by `set` (SQL assignments) and whose tombstone is `age` days old; returns the answer and whether the job row is left. */
  const removalWith = async (set: string, age = 31): Promise<{ why: string | null; left: number }> => {
    const r = await rig();
    await as(person, r.who);
    await asWorker(worker, r.who);
    const a = await running(r);
    await uninstall(person, r, a);
    const job = await issueStop(r, a);
    await admin.query(`UPDATE machine_jobs SET ${set} WHERE id = $1`, [job.id]);
    await admin.query(`UPDATE app_backends SET updated_at = ${days(age)} WHERE install_id = $1`, [a.installId]);
    const why = await removal(r, a);
    return { why, left: await n(`SELECT count(*) AS n FROM machine_jobs WHERE id = $1`, [job.id]) };
  };
  // A delivered job that issued 11 minutes ago and whose signed life ended a minute ago; the progress columns are what differ.
  const PAST = `issued_at = now() - interval '11 minutes', expires_at = now() - interval '1 minute', state = 'delivered'`;
  const SIGNED_PAST = `, job = jsonb_set(jsonb_set(job, '{job,issued_at}', to_jsonb((now() - interval '11 minutes')::text)), '{job,expires_at}', to_jsonb((now() - interval '1 minute')::text))`;

  it('FU-592 removal expires a job by the machine_job_expire rule: progress keeps it, silence or a 3-hour overrun does not', async () => {
    const live = await removalWith(`${PAST}${SIGNED_PAST}, delivered_at = now() - interval '9 minutes', last_seq = 3, last_progress_at = now() - interval '30 seconds'`);
    expect(live).toEqual({ why: 'aged', left: 1 }); // reported 30 s ago: past expires_at, still alive
    const silent = await removalWith(`${PAST}${SIGNED_PAST}, delivered_at = now() - interval '20 minutes', last_seq = 3, last_progress_at = now() - interval '10 minutes 5 seconds'`);
    expect(silent).toEqual({ why: 'aged', left: 0 });
    const overran = await removalWith(`${PAST}${SIGNED_PAST}, delivered_at = now() - interval '3 hours 1 minute', last_seq = 3, last_progress_at = now() - interval '5 seconds'`);
    expect(overran).toEqual({ why: 'aged', left: 0 });
    const justUnder = await removalWith(`${PAST}${SIGNED_PAST}, delivered_at = now() - interval '2 hours 59 minutes', last_seq = 3, last_progress_at = now() - interval '9 minutes 50 seconds'`);
    expect(justUnder).toEqual({ why: 'aged', left: 1 });
  });

  /** Whether the uninstalled backend whose stop job is set by `set` is listed as due (that is, has no current job). */
  const dueWith = async (set: string): Promise<boolean> => {
    const r = await rig();
    await as(person, r.who);
    await asWorker(worker, r.who);
    const a = await running(r);
    await uninstall(person, r, a);
    const job = await issueStop(r, a);
    await admin.query(`UPDATE machine_jobs SET ${set} WHERE id = $1`, [job.id]);
    return (await due(r)).includes(a.installId);
  };

  it('FU-592 due: a job past its signed expiry that is still reporting is current (not due); a silent one is not current (due)', async () => {
    expect(await dueWith(`${PAST}${SIGNED_PAST}, delivered_at = now() - interval '9 minutes', last_seq = 3, last_progress_at = now() - interval '30 seconds'`)).toBe(false);
    expect(await dueWith(`${PAST}${SIGNED_PAST}, delivered_at = now() - interval '20 minutes', last_seq = 3, last_progress_at = now() - interval '10 minutes 5 seconds'`)).toBe(true);
    expect(await dueWith(`${PAST}${SIGNED_PAST}, delivered_at = now() - interval '3 hours 1 minute', last_seq = 3, last_progress_at = now() - interval '5 seconds'`)).toBe(true);
    expect(await dueWith(`${PAST}${SIGNED_PAST}, delivered_at = now() - interval '10 minutes'`)).toBe(true); // never reported, past expires_at
    expect(await dueWith(`state = 'issued'`)).toBe(false); // inside its signed window
  });

  it('FU-592 a job that never reported is kept inside its signed window and expired past it, (aged path)', async () => {
    const inside = await removalWith(`issued_at = now() - interval '1 minute', expires_at = now() + interval '5 minutes', job = jsonb_set(jsonb_set(job, '{job,issued_at}', to_jsonb((now() - interval '1 minute')::text)), '{job,expires_at}', to_jsonb((now() + interval '5 minutes')::text))`);
    expect(inside).toEqual({ why: 'aged', left: 1 });
    const past = await removalWith(`${PAST}${SIGNED_PAST}, delivered_at = now() - interval '10 minutes'`);
    expect(past).toEqual({ why: 'aged', left: 0 });
  });

  it('FU-592 the 30-day boundary: a tombstone just under 30 days is kept, one just over is removed as aged', async () => {
    expect((await removalWith(`state = 'issued'`, 29)).why).toBeNull();
    expect((await removalWith(`state = 'issued'`, 31)).why).toBe('aged');
  });

  it('FA-03c-3.13 the worker pass of one account cannot read or change another account\'s tombstone', async () => {
    const [ra, rb] = [await rig(), await rig()];
    await as(person, rb.who);
    const b = await running(rb);
    await uninstall(person, rb, b);
    await admin.query(`UPDATE app_backends SET updated_at = ${days(40)} WHERE install_id = $1`, [b.installId]);
    await asWorker(worker, ra.who);
    expect(await due(ra)).toEqual([]);
    await expect(worker.query(`SELECT * FROM app_backend_tombstones_due($1, 5)`, [rb.who.accountId])).rejects.toThrow('refused');
    await expect(worker.query(`SELECT app_backend_tombstone_remove($1, $2)`, [rb.who.accountId, b.installId])).rejects.toThrow('refused');
    expect(await removal(ra, b)).toBeNull();
    await expect(issueStop(ra, b)).rejects.toThrow('no_tombstone');
    // A person cannot tombstone another account's install either.
    await as(person, ra.who);
    expect((await person.query(`SELECT app_uninstall($1, $2)`, [b.appId, ra.who.userId]).then(() => 'done', (e: Error) => e.message))).toBe('app_not_found');
    expect(await backend(b.installId)).toMatchObject({ desired: 'stopped', generation: 2 });
  });

  it('FA-03c-3.4 the tombstone function is the catalogue definer\'s alone, and the worker\'s three refuse a person, a machine and every other login', async () => {
    const r = await rig();
    await as(person, r.who);
    const a = await running(r);
    await expect(person.query(`SELECT app_backend_tombstone($1, 'stopped')`, [a.installId])).rejects.toMatchObject({ code: '42501' });
    await expect(worker.query(`SELECT app_backend_tombstone($1, 'stopped')`, [a.installId])).rejects.toMatchObject({ code: '42501' });
    for (const sql of [`SELECT * FROM app_backend_tombstones_due($1, 5)`, `SELECT app_backend_tombstone_remove($1, '${a.installId}')`]) {
      await expect(person.query(sql, [r.who.accountId])).rejects.toMatchObject({ code: '42501' });
    }
    await asWorker(worker, r.who);
    await worker.query(`SELECT set_config('app.user_id', $1, false)`, [r.who.userId]);
    await expect(worker.query(`SELECT * FROM app_backend_tombstones_due($1, 5)`, [r.who.accountId])).rejects.toThrow('refused');
    await worker.query(`SELECT set_config('app.user_id', '', false), set_config('app.runner_id', $1, false)`, [r.runnerId]);
    await expect(worker.query(`SELECT app_backend_tombstone_remove($1, $2)`, [r.who.accountId, a.installId])).rejects.toThrow('refused');
    await worker.query(`SELECT set_config('app.runner_id', '', false)`);
  });

  describe('FA-03c-3.15 the migration over a database that already holds backend rows', () => {
    const MIGRATION = '1177_app_backend_tombstones.sql';
    let tmp: string | undefined;
    afterAll(() => {
      if (tmp) rmSync(tmp, { recursive: true, force: true });
    });
    it('keeps them, drops both keys, and the next uninstall tombstones', async () => {
      const dbs = throwawayDbs(pools[0]!);
      const url = new URL(process.env.DATABASE_URL!);
      url.pathname = `/${await dbs.create('fx_1177_upgrade')}`;
      const pool = createPool(url.toString());
      try {
        const files = readdirSync(DEFAULT_MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
        const pre = files.filter((f) => f < MIGRATION);
        expect(files).toContain(MIGRATION);
        tmp = mkdtempSync(path.join(tmpdir(), 'fx-db-1177-'));
        for (const f of pre) copyFileSync(path.join(DEFAULT_MIGRATIONS_DIR, f), path.join(tmp, f));
        await runMigrations(pool, tmp);
        const c = await pool.connect();
        const [acct, user, app, ver, inst] = Array.from({ length: 5 }, () => randomUUID());
        await c.query(`INSERT INTO accounts (id, plan, stripe_customer_id, status) VALUES ($1, 'starter', $2, 'active')`, [acct, `cus_${acct}`]);
        await c.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [user, `${user}@example.test`]);
        const runnerId = await insertRunner(c, acct!, user!);
        await c.query(`INSERT INTO apps (id, account_id, name) VALUES ($1, $2, 'Board')`, [app, acct]);
        await c.query(`INSERT INTO app_versions (id, account_id, app_id, version, manifest, bundle_sha256, files, status, decided_at) VALUES ($1, $2, $3, '1', '{}', $4, '[{"path":"a"}]', 'approved', now())`, [ver, acct, app, sha('b')]);
        await c.query(`INSERT INTO app_installs (id, account_id, app_id, version_id) VALUES ($1, $2, $3, $4)`, [inst, acct, app, ver]);
        await c.query(`INSERT INTO app_backends (install_id, account_id, runner_id, generation, desired) VALUES ($1, $2, $3, 4, 'running')`, [inst, acct, runnerId]);
        await runMigrations(pool, DEFAULT_MIGRATIONS_DIR);
        expect((await c.query(`SELECT desired, generation, origin FROM app_backends WHERE install_id = $1`, [inst])).rows).toEqual([{ desired: 'running', generation: 4, origin: null }]);
        await c.query(`SELECT set_config('app.account_id', $1, false)`, [acct]);
        await c.query(`SELECT app_uninstall($1, $2)`, [app, user]);
        expect((await c.query(`SELECT desired, generation, origin FROM app_backends WHERE install_id = $1`, [inst])).rows).toEqual([{ desired: 'stopped', generation: 5, origin: 'authored' }]);
        expect((await c.query(`SELECT count(*)::int AS n FROM pg_constraint WHERE contype = 'f' AND confrelid = 'app_installs'::regclass AND conrelid IN ('app_backends'::regclass, 'machine_jobs'::regclass)`)).rows[0]).toEqual({ n: 0 });
        c.release();
      } finally {
        await pool.end();
        await dbs.dropAll();
      }
    });
  });
});
