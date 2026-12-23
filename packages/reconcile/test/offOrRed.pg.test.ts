import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { runMigrations } from '@fx/db/src/migrate.js';
import { provisionEphemeralPostgres, type EphemeralPostgres } from '@fx/db/test/support/ephemeral-pg.js';
import { seedAccount } from '@fx/db/test/helpers/seed.js';
import { insertRunner } from '@fx/db/test/helpers/runnerFixtures.js';
import {
  createEngineSessionStarts,
  createEngineSessionStops,
  createGithubInstallationsJob,
  createMachineServerSweep,
  createModelCreditsRevalidateJob,
  createModelKeyHealthJob,
  createSetupFinishJob,
  createSetupInstallPrJob,
  createStripeSubscriptionsJob,
  engineStartsWaiting,
  engineStopsWaiting,
  jobsWithWork,
  readLapTimes,
  runTick,
  sandboxInventoryJob,
  sandboxReapJobs,
  type ReconcileJob,
} from '../src/index.js';

/**
 * Every job that can answer `not_configured`, on its own migration row, built the way it is built when its setting is missing: off while it has
 * never completed a pass, red once it has. Real Postgres and the real job factories.
 */
describe('not configured: never set up is off, a lost setting is red', () => {
  let admin: Pool;
  let platformOps: Pool;
  // A database of its own: "nothing is waiting" is a claim about every row in it, and other files leave waiting work behind.
  let database: EphemeralPostgres;
  beforeAll(async () => {
    database = await provisionEphemeralPostgres({ database: 'fx_reconcile_off_or_red', tmpPrefix: 'fx-reconcile-pg-' });
    admin = createPool(database.url);
    await runMigrations(admin);
    platformOps = createPool(database.platformOpsUrl);
  }, 120_000);
  beforeEach(async () => {
    await admin.query('TRUNCATE accounts, users CASCADE');
    await admin.query('UPDATE reconcile_jobs SET next_due_at = now(), created_at = now(), last_full_pass_at = NULL, last_ok_at = NULL, last_result_code = NULL, cursor = NULL');
  });
  afterAll(async () => {
    await admin?.end();
    await platformOps?.end();
    database?.cleanup();
  });

  const reportError = (): void => undefined;
  const sandboxDeps = { mode: { mode: 'on' as const, valid: true }, reportError };
  const unconfigured: ReconcileJob[] = [
    createStripeSubscriptionsJob({ stripe: null, apply: async () => ({ applied: false }), reportError }),
    createModelKeyHealthJob({ check: null, reportError }),
    createModelCreditsRevalidateJob({ revalidate: null, reportError }),
    ...sandboxReapJobs(null, sandboxDeps),
    sandboxInventoryJob(null, sandboxDeps),
    createEngineSessionStops(null),
    createEngineSessionStarts(null),
    createGithubInstallationsJob({ api: () => null, slug: () => null, apply: async () => undefined, reportError }),
    createMachineServerSweep(null),
    createSetupFinishJob(null),
    createSetupInstallPrJob(null),
  ];

  const lapOf = async (name: string) => (await readLapTimes(platformOps, { reapDeletes: true })).find((l) => l.name === name)!;
  const run = (job: ReconcileJob) => runTick({ pool: platformOps, jobs: [job], enabled: true, reportError });

  it.each(unconfigured.map((job) => [job.name, job] as const))('%s', async (name, job) => {
    await admin.query("UPDATE reconcile_jobs SET created_at = now() - interval '10 days', next_due_at = now() WHERE name = $1", [name]);
    expect((await run(job)).results).toEqual([{ job: name, result: 'not_configured' }]);
    expect(await lapOf(name)).toMatchObject({ off: true, breach: false, lostSetting: false });

    await admin.query("UPDATE reconcile_jobs SET last_full_pass_at = now() - interval '1 minute', next_due_at = now() WHERE name = $1", [name]);
    await run(job);
    expect(await lapOf(name)).toMatchObject({ off: false, breach: true, lostSetting: true });
  });

  /** A running engine session on a repo whose operate switch is off: the stop list names it. */
  async function waitingStop(client: PoolClient): Promise<void> {
    const who = await seedAccount(client, randomUUID());
    const gh = Number((await client.query<{ gh_repo_id: string }>('SELECT gh_repo_id FROM repos WHERE id = $1', [who.repoId])).rows[0]!.gh_repo_id);
    const runnerId = await insertRunner(client, who.accountId, who.userId);
    await client.query("INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'auto')", [who.repoId, who.accountId, runnerId]);
    await client.query("UPDATE accounts SET engine_quantity = 1, stripe_subscription_status = 'active' WHERE id = $1", [who.accountId]);
    await client.query('INSERT INTO engine_bridge_settings (account_id, watch_enabled, operate_enabled) VALUES ($1, true, false)', [who.accountId]);
    await client.query("INSERT INTO runner_sandboxes (runner_id, slot, account_id, name, state, created_at, disk_bytes, snapshot_count) VALUES ($1, $2, $3, $4, 'running', now(), 1000, 1)", [runnerId, gh % 150, who.accountId, `fx-engine-${gh}`]);
    }

  it('the waiting reads run as platform_ops and see a real waiting stop, which decides how soon the stop job is red', async () => {
    const seen: unknown[] = [];
    const watched = { query: async (sql: string) => platformOps.query(sql).catch((e: unknown) => { seen.push(e); throw e; }) } as unknown as Pool;
    expect(await engineStartsWaiting(watched)).toBe(false);
    expect(await engineStopsWaiting(watched)).toBe(false);
    expect(seen).toEqual([]);

    const set = (code: string, passedAgo: string | null) =>
      admin.query("UPDATE reconcile_jobs SET created_at = now() - interval '10 days', last_result_code = $1, last_full_pass_at = now() - $2::interval WHERE name = 'engine_session_stops'", [code, passedAgo]);
    await set('ok', '1 hour');
    expect((await lapOf('engine_session_stops')).breach).toBe(false);
    await set('not_configured', null);
    expect((await lapOf('engine_session_stops')).off).toBe(true);

    const client = await admin.connect();
    try {
      await waitingStop(client);
    } finally {
      client.release();
    }
    expect(await engineStopsWaiting(platformOps)).toBe(true);
    // Never set up, with a session to stop: red.
    expect(await lapOf('engine_session_stops')).toMatchObject({ off: false, breach: true, neverCompleted: true });
    // Set up and passing: red after two ticks without a pass, not after eight hours.
    await set('ok', '20 minutes');
    expect((await lapOf('engine_session_stops')).breach).toBe(false);
    await set('ok', '31 minutes');
    expect((await lapOf('engine_session_stops')).breach).toBe(true);
  });

  const stops = 'engine_session_stops';
  const neverSetUp = (name: string) =>
    admin.query("UPDATE reconcile_jobs SET created_at = now() - interval '10 days', last_result_code = 'not_configured' WHERE name = $1", [name]);

  it('a waiting read the database refuses is unknown, not "nothing waiting": the never-configured job is not off', async () => {
    await neverSetUp(stops);
    expect(await lapOf(stops)).toMatchObject({ off: true, breach: false, waitingUnknown: null });
    await admin.query('REVOKE EXECUTE ON FUNCTION engine_system_stops_due(uuid, uuid, integer) FROM PUBLIC, platform_ops');
    try {
      expect(await lapOf(stops)).toMatchObject({ off: false, breach: true, waitingUnknown: '42501' });
      // The stall alert and the tick are not raised by a read that failed.
      expect(await jobsWithWork(platformOps)).not.toContain(stops);
      // A job that passed a minute ago is red too: the lap says nothing about a read that fails now.
      await admin.query("UPDATE reconcile_jobs SET last_result_code = 'ok', last_full_pass_at = now() - interval '1 minute' WHERE name = $1", [stops]);
      expect(await lapOf(stops)).toMatchObject({ off: false, breach: true, neverCompleted: false, waitingUnknown: '42501' });
    } finally {
      await admin.query('GRANT EXECUTE ON FUNCTION engine_system_stops_due(uuid, uuid, integer) TO platform_ops');
    }
  });

  it('a waiting read that hangs is cut at the shared limit and is unknown; the reads after it are not started', async () => {
    await neverSetUp('sandbox_reap_terminal');
    await neverSetUp(stops);
    const locker = await admin.connect();
    try {
      await locker.query('BEGIN');
      await locker.query('LOCK TABLE sandbox_reap_settings IN ACCESS EXCLUSIVE MODE');
      const began = Date.now();
      const laps = await readLapTimes(platformOps, { reapDeletes: true, waitingTimeoutMs: 300 });
      expect(Date.now() - began).toBeLessThan(1500);
      expect(laps.find((l) => l.name === 'sandbox_reap_terminal')).toMatchObject({ off: false, breach: true, waitingUnknown: 'timeout' });
      expect(laps.find((l) => l.name === stops)).toMatchObject({ off: false, breach: true, waitingUnknown: 'timeout' });
    } finally {
      await locker.query('ROLLBACK');
      locker.release();
    }
    expect(await lapOf('sandbox_reap_terminal')).toMatchObject({ off: true, waitingUnknown: null });
  });
});
