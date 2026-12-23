import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { addSpec, plannedFixture, reapprove, row, type PlannedFixture } from '@fx/db/test/helpers/plannedChildren.js';
import { readPrivateOnlyNeeds } from '../src/work-items/privateNeeds.js';

const TABLE = [row('a', 'First'), row('b', 'Second', ['a'])];

/** [pg] The read behind the hold, on the real schema: every piece of a split item reads what the whole item asks, across the versions its pieces run on. */
describe('the private-only paths left to a person, per piece [pg]', { timeout: 60_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    admin.release();
    await appPool.end();
    await adminPool.end();
  });

  const lists = (versionId: string, privateWork: string[]) =>
    admin.query('UPDATE spec_versions SET frontmatter = frontmatter || $2::jsonb WHERE id = $1', [versionId, JSON.stringify({ private_work: privateWork })]);
  const pair = (f: PlannedFixture) =>
    admin.query("INSERT INTO repo_pairing (repo_id, account_id, code_repo, overlay_globs) VALUES ($1, $2, 'acme/widgets-public', ARRAY['docs/ops/**'])", [f.t.repoId, f.t.accountId]);
  const make = async (privateWork: string[]) => {
    const f = await plannedFixture(admin, appPool, { dial: null, weeklyUsd: null, table: TABLE });
    await lists(f.specV1, privateWork);
    await pair(f);
    return f;
  };
  const built = (f: PlannedFixture, key: string, versionId: string) =>
    admin.query("INSERT INTO agent_runs (account_id, work_item_id, role, runtime, status, spec_version_id) VALUES ($1, $2, 'executor', 'local', 'succeeded', $3)", [f.t.accountId, f.kids[key], versionId]);
  const respec = async (f: PlannedFixture, privateWork: string[]) => {
    const v2 = await addSpec(admin, f.t, f.parent, 2, TABLE);
    await lists(v2, privateWork);
    await reapprove(appPool, f);
  };
  const needs = (f: PlannedFixture, key: string) => readPrivateOnlyNeeds(admin, f.t.accountId, f.kids[key]!);
  const read = (f: PlannedFixture) => Promise.all(['a', 'b'].map(async (key) => (await needs(f, key))?.paths.slice().sort() ?? null));
  const X = 'docs/ops/x.md';
  const Y = 'docs/ops/y.md';

  it('a public-only split item holds no piece; a mixed one holds them all; unpaired, none', async () => {
    expect(await read(await make([]))).toEqual([null, null]);
    const f = await make([X]);
    expect(await read(f)).toEqual([[X], [X]]);
    expect(await needs(f, 'a')).toMatchObject({ split: true });
    await admin.query('DELETE FROM repo_pairing WHERE repo_id = $1', [f.t.repoId]);
    expect(await read(f)).toEqual([null, null]);
  });

  it('an item with no pieces and nothing private is not held', async () => {
    const f = await plannedFixture(admin, appPool, { dial: null, weeklyUsd: null, table: [] });
    await pair(f);
    expect(await readPrivateOnlyNeeds(admin, f.t.accountId, f.parent)).toBeNull();
  });

  it('a started piece keeps the old version and the other moves on: both are held for what either version asks', async () => {
    const f = await make([X]);
    await built(f, 'a', f.specV1);
    await respec(f, [X, Y]);
    expect(await read(f)).toEqual([[X, Y], [X, Y]]);
    const dropped = await make([X]);
    await built(dropped, 'a', dropped.specV1);
    await respec(dropped, []);
    expect(await read(dropped)).toEqual([[X], [X]]);
  });

  it('a path added after a piece merged holds the piece that is left', async () => {
    const f = await make([X]);
    await built(f, 'a', f.specV1);
    await admin.query("UPDATE work_items SET stage = 'merged' WHERE id = $1", [f.kids.a]);
    await respec(f, [X, Y]);
    expect((await read(f))[1]).toEqual([X, Y]);
  });

  it('a version a piece runs on that was erased holds every piece', async () => {
    const f = await make([]);
    await admin.query('UPDATE spec_versions SET erased_at = now() WHERE id = $1', [f.specV1]);
    for (const key of ['a', 'b']) expect(await needs(f, key)).toMatchObject({ paths: [], unreadable: true, split: true });
  });
});
