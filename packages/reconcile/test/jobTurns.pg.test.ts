import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { createSetupFinishJob, readLapTimes, runTick, type JobContext, type JobResult, type ReconcileJob } from '../src/index.js';

/**
 * A tick has a budget and a fixed job order. A job it does not reach, or starts with a sliver of its own budget, goes first on the next tick, so
 * no job stays "never completed" only because of where it sits in the list. Real Postgres; the clock is a fake the jobs themselves advance.
 */
describe('reconcile job turns', () => {
  let admin: Pool;
  let platformOps: Pool;
  const seeded = new Set<string>();

  beforeAll(() => {
    admin = createPool(process.env.DATABASE_URL!);
    platformOps = createPool(process.env.DATABASE_URL_PLATFORM_OPS!);
  });
  afterEach(async () => {
    for (const name of seeded) await admin.query('DELETE FROM reconcile_jobs WHERE name = $1', [name]);
    seeded.clear();
  });
  afterAll(async () => {
    await admin.end();
    await platformOps.end();
  });

  const seed = async (name: string, dueInSeconds = -1): Promise<void> => {
    seeded.add(name);
    await admin.query('INSERT INTO reconcile_jobs (name, interval_seconds, next_due_at) VALUES ($1, 900, now() + make_interval(secs => $2::int))', [name, dueInSeconds]);
  };
  const code = async (name: string): Promise<string | null> => (await admin.query('SELECT last_result_code FROM reconcile_jobs WHERE name = $1', [name])).rows[0].last_result_code;
  const fullPass = async (name: string): Promise<boolean> => (await admin.query('SELECT last_full_pass_at IS NOT NULL AS done FROM reconcile_jobs WHERE name = $1', [name])).rows[0].done;

  /** A job that takes `ms` of the fake clock. It finishes only if its budget covers that. */
  function clocked() {
    let t = 0;
    const order: string[] = [];
    const job = (name: string, ms: number): ReconcileJob => ({
      name,
      maxCalls: 0,
      async run(ctx: JobContext): Promise<JobResult> {
        order.push(name);
        const fits = ctx.msLeft() >= ms;
        t += Math.min(ms, ctx.msLeft());
        return fits ? { cursor: null, wrapped: true } : { cursor: null, wrapped: false };
      },
    });
    const tick = (jobs: ReconcileJob[]) =>
      runTick({ pool: platformOps, jobs, enabled: true, reportError: () => undefined, now: () => t, timer: () => ({ promise: new Promise<void>(() => undefined), cancel: () => undefined }), jobBudgetMs: 100, tickBudgetMs: 200 });
    return { job, tick, order };
  }

  it('a job the budget never reached is taken first on the next tick, and completes', async () => {
    for (const n of ['t_hog_a', 't_hog_b', 't_last']) await seed(n);
    const c = clocked();
    // Two jobs that never finish use the whole tick, every tick.
    const jobs = [c.job('t_hog_a', 1000), c.job('t_hog_b', 1000), c.job('t_last', 1)];
    const first = await c.tick(jobs);
    expect(first.results.map((r) => r.result)).toEqual(['budget', 'budget', 'skipped']);
    expect(await code('t_last')).toBe('skipped');
    c.order.length = 0;
    await c.tick(jobs);
    expect(c.order[0]).toBe('t_last');
    expect(await fullPass('t_last')).toBe(true);
  });

  it('a job that only ever got a sliver of its budget is saved as cut_short and gets a whole one next', async () => {
    for (const n of ['t_hog_a', 't_slow', 't_third']) await seed(n);
    const c = clocked();
    const jobs = [c.job('t_hog_a', 1000), c.job('t_third', 95), c.job('t_slow', 50)];
    await c.tick(jobs);
    expect(await code('t_slow')).toBe('cut_short');
    await c.tick(jobs);
    expect(await fullPass('t_slow')).toBe(true);
  });

  it('a job that was not due is not marked, so it keeps its place', async () => {
    await seed('t_hog_a');
    await seed('t_hog_b');
    await seed('t_idle', 3600);
    const c = clocked();
    await c.tick([c.job('t_hog_a', 1000), c.job('t_hog_b', 1000), c.job('t_idle', 1)]);
    expect(await code('t_idle')).toBeNull();
  });

  it('12 jobs that each use their whole slot, 4 slots a tick, all get turns', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `t_turn_${String(i).padStart(2, '0')}`);
    for (const n of names) await seed(n);
    let t = 0;
    const runs = new Map<string, number>(names.map((n) => [n, 0]));
    const jobs: ReconcileJob[] = names.map((name) => ({ name, maxCalls: 0, run: async () => (runs.set(name, runs.get(name)! + 1), (t += 100), { cursor: null, wrapped: false }) }));
    for (let i = 0; i < 30; i++) {
      await runTick({ pool: platformOps, jobs, enabled: true, reportError: () => undefined, now: () => t, timer: () => ({ promise: new Promise<void>(() => undefined), cancel: () => undefined }), jobBudgetMs: 100, tickBudgetMs: 400 });
    }
    expect(Math.min(...runs.values()), JSON.stringify([...runs])).toBeGreaterThanOrEqual(9);
  });

  it('a due off job that the tick does not reach keeps its code', async () => {
    await seed('t_off_a');
    await seed('t_off_b');
    await admin.query("UPDATE reconcile_jobs SET last_result_code = 'not_configured' WHERE name IN ('t_off_a', 't_off_b')");
    // Two jobs that were off and are slow now: the first spends the whole tick.
    let t = 0;
    const slow = (name: string): ReconcileJob => ({ name, maxCalls: 0, run: async () => ((t += 100), { cursor: null, wrapped: false }) });
    const res = await runTick({ pool: platformOps, jobs: [slow('t_off_a'), slow('t_off_b')], enabled: true, reportError: () => undefined, now: () => t, timer: () => ({ promise: new Promise<void>(() => undefined), cancel: () => undefined }), jobBudgetMs: 100, tickBudgetMs: 100 });
    expect(res.results.map((r) => r.result)).toContain('skipped');
    expect(await code('t_off_b')).toBe('not_configured');
  });

  it('an off job listed behind jobs that use the whole tick is run first, so it can say it is configured again', async () => {
    for (const n of ['t_hog_a', 't_hog_b', 't_was_off']) await seed(n);
    await admin.query("UPDATE reconcile_jobs SET last_result_code = 'disabled' WHERE name = 't_was_off'");
    const c = clocked();
    await c.tick([c.job('t_hog_a', 1000), c.job('t_hog_b', 1000), c.job('t_was_off', 1)]);
    expect(c.order[0]).toBe('t_was_off');
    expect(await code('t_was_off')).toBe('ok');
  });

  it('a setup step that can never reach its outside service is stored as retry and stays breached', async () => {
    seeded.add('setup_finish');
    await admin.query("UPDATE reconcile_jobs SET next_due_at = now(), created_at = now() - interval '2 days', last_full_pass_at = NULL, last_result_code = NULL WHERE name = 'setup_finish'");
    // This test's row is the migration's own: it is put back below, not deleted.
    seeded.delete('setup_finish');
    try {
      await runTick({ pool: platformOps, jobs: [createSetupFinishJob(async () => 'retry')], enabled: true, reportError: () => undefined });
      expect(await code('setup_finish')).toBe('retry');
      expect((await readLapTimes(platformOps)).find((l) => l.name === 'setup_finish')).toMatchObject({ breach: true, neverCompleted: true, off: false });
    } finally {
      await admin.query("UPDATE reconcile_jobs SET next_due_at = now(), created_at = now(), last_result_code = NULL WHERE name = 'setup_finish'");
    }
  });
});
