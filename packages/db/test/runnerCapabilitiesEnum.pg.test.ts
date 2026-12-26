import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RUNNER_CAPABILITIES } from '@fulcrumaxe/runner-protocol';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';
import { insertRunner } from './helpers/runnerFixtures.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';

/**
 * Every capability the protocol lets a runner declare must be stored by the database: the CHECK on runner_capabilities and the closed list inside
 * runner_capabilities_record both name the values, and each migration that widens them rewrites the whole list (1178, 1184 and 1194 do). A later merge that drops a value
 * from either would make a hello that lists it fail, so this fails first.
 */
describe('RUNNER_CAPABILITIES against the database lists [pg]', () => {
  let adminPool: Pool;
  let appPool: Pool;
  let admin: PoolClient;
  let a: SeedRefs;
  let runner: string;

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    admin = await adminPool.connect();
    a = await seedAccount(admin, randomUUID());
    runner = await insertRunner(admin, a.accountId, a.userId);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end()]);
  });

  const record = (caps: string[]): Promise<void> =>
    withTenant(appPool, a.accountId, async (client) => {
      await client.query(`SELECT set_config('app.runner_id', $1, true)`, [runner]);
      await client.query('SELECT runner_capabilities_record($1::text[])', [caps]);
    });

  it('records every value of the enum, one at a time and all together, and the table holds what was sent', async () => {
    for (const cap of RUNNER_CAPABILITIES) {
      await record([cap]);
      expect((await admin.query('SELECT capabilities FROM runner_capabilities WHERE runner_id = $1', [runner])).rows[0].capabilities, cap).toEqual([cap]);
    }
    await record([...RUNNER_CAPABILITIES]);
    expect((await admin.query('SELECT capabilities FROM runner_capabilities WHERE runner_id = $1', [runner])).rows[0].capabilities).toEqual([...RUNNER_CAPABILITIES]);
  });

  it('the table CHECK alone accepts every value too (a write that does not go through the definer)', async () => {
    await expect(admin.query('UPDATE runner_capabilities SET capabilities = $2::text[] WHERE runner_id = $1', [runner, [...RUNNER_CAPABILITIES]])).resolves.toBeDefined();
  });

  it('migration 1184 carries every value of 1178 (34) and adds engine_migrate_layout_v1 last; 1194 carries all 35 of 1184 and adds engine_two_repo_v1 last; 1207 carries all 36 of 1194 and adds mem_sync_v1 last; 1213 carries all 37 of 1207 and adds mem_restore_v1 last; each CHECK and function list is the same list', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), '../migrations');
    const listsOf = (file: string): string[][] =>
      [...readFileSync(join(dir, file), 'utf8').matchAll(/ARRAY\[('proposal_verifier'[^\]]*)\]/g)].map((m) => [...m[1]!.matchAll(/'([a-z_0-9]+)'/g)].map((x) => x[1]!));
    const [old, ...oldRest] = listsOf('1178_app_publish_capability.sql');
    const lists = listsOf('1184_engine_migrate_layout_capability.sql');
    expect(old).toHaveLength(34);
    expect(oldRest.every((l) => JSON.stringify(l) === JSON.stringify(old))).toBe(true);
    expect(lists).toHaveLength(2);
    for (const l of lists) expect(l).toEqual([...old!, 'engine_migrate_layout_v1']);
    const newest = listsOf('1194_engine_two_repo_capability.sql');
    expect(newest).toHaveLength(2);
    for (const l of newest) expect(l).toEqual([...lists[0]!, 'engine_two_repo_v1']);
    const sync = listsOf('1207_memory_sync.sql');
    expect(sync).toHaveLength(2);
    for (const l of sync) expect(l).toEqual([...newest[0]!, 'mem_sync_v1']);
    const latest = listsOf('1213_memory_sync_additions.sql');
    expect(latest).toHaveLength(2);
    for (const l of latest) expect(l).toEqual([...sync[0]!, 'mem_restore_v1']);
    const tokenLogin = listsOf('1219_engine_token_login_capability.sql');
    expect(tokenLogin).toHaveLength(2);
    for (const l of tokenLogin) expect(l).toEqual([...latest[0]!, 'engine_token_login_v1']);
    const uxDesigner = listsOf('1225_ux_designer_capability.sql');
    expect(uxDesigner).toHaveLength(2);
    for (const l of uxDesigner) expect(l).toEqual([...tokenLogin[0]!, 'ux_designer_v1']);
    const researcherWeb = listsOf('1226_researcher_web_capability.sql');
    expect(researcherWeb).toHaveLength(2);
    for (const l of researcherWeb) expect(l).toEqual([...uxDesigner[0]!, 'researcher_web_v1']);
    const checkOnly = listsOf('1253_check_only_capability.sql');
    expect(checkOnly).toHaveLength(2);
    for (const l of checkOnly) expect(l).toEqual([...researcherWeb[0]!, 'check_only_v1']);
    expect([...checkOnly[0]!].sort()).toEqual([...RUNNER_CAPABILITIES].sort());
  });

  it('names app_publish_v1, engine_migrate_layout_v1 (1184) and engine_two_repo_v1 (1194), and still refuses a value the protocol does not have', async () => {
    expect(RUNNER_CAPABILITIES).toContain('app_publish_v1');
    expect(RUNNER_CAPABILITIES).toContain('engine_migrate_layout_v1');
    expect(RUNNER_CAPABILITIES).toContain('engine_two_repo_v1');
    expect(RUNNER_CAPABILITIES).toContain('mem_sync_v1');
    expect(RUNNER_CAPABILITIES).toContain('mem_restore_v1');
    expect(RUNNER_CAPABILITIES).toContain('engine_token_login_v1');
    expect(RUNNER_CAPABILITIES).toContain('ux_designer_v1');
    expect(RUNNER_CAPABILITIES).toContain('researcher_web_v1');
    expect(RUNNER_CAPABILITIES).toContain('check_only_v1');
    await expect(record(['not_a_capability'])).rejects.toMatchObject({ code: '22023' });
  });
});
