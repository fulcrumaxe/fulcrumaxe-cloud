import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { insertRunner } from './helpers/runnerFixtures.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';

/** Forge workspace apps FA-15 (migration 1188): the runner's claim and answer of a relay call, and the three restated functions (done, enqueue, target). Real definers, forced row security, real roles. */

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const MANIFEST = { manifest_version: 1, name: 'Board', version: '1.0.0', entry: 'index.html', scopes: ['backend:call'], backend: { runtime: 'node22', entry: 'server-dist/main.js', secrets: [], egress: [], egress_from_secret: [] } };

describe('app relay, the runner side [pg]', () => {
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
  let runnerA: PoolClient; // app_user, as machine A
  let runnerB: PoolClient; // app_user, as machine B
  let person: PoolClient; // app_user, as the installer
  let person2: PoolClient; // a second person session (the race)
  let holder: PoolClient; // admin: holds the machine's lock in a transaction
  let worker: PoolClient; // platform_ops

  interface Rig { who: SeedRefs; runnerA: string; runnerB: string; install: string }
  const asRunner = (c: PoolClient, who: SeedRefs, runnerId: string) => c.query(`SELECT set_config('app.account_id', $1, false), set_config('app.user_id', '', false), set_config('app.runner_id', $2, false)`, [who.accountId, runnerId]);
  const asPerson = (c: PoolClient, who: SeedRefs) => c.query(`SELECT set_config('app.account_id', $1, false), set_config('app.user_id', $2, false), set_config('app.runner_id', '', false)`, [who.accountId, who.userId]);

  /** An account with two machines and one install whose backend runs on machine A at generation 3. */
  const rig = async (): Promise<Rig> => {
    const who = await seedAccount(admin, randomUUID());
    const [a, b] = [await insertRunner(admin, who.accountId, who.userId), await insertRunner(admin, who.accountId, who.userId)];
    const [appId, versionId, install] = [randomUUID(), randomUUID(), randomUUID()];
    await admin.query(`INSERT INTO apps (id, account_id, name) VALUES ($1, $2, 'Board')`, [appId, who.accountId]);
    await admin.query(`INSERT INTO app_versions (id, account_id, app_id, version, manifest, bundle_sha256, files, status, decided_at) VALUES ($1, $2, $3, '1.0.0', $4, $5, '[{"path":"a"}]', 'approved', now())`, [versionId, who.accountId, appId, JSON.stringify(MANIFEST), sha('b')]);
    await admin.query(`INSERT INTO app_installs (id, account_id, app_id, version_id) VALUES ($1, $2, $3, $4)`, [install, who.accountId, appId, versionId]);
    await admin.query(`INSERT INTO app_backends (install_id, account_id, runner_id, generation, desired) VALUES ($1, $2, $3, 3, 'running')`, [install, who.accountId, a]);
    return { who, runnerA: a, runnerB: b, install };
  };
  const queue = async (r: Rig, o: { generation?: number; token?: string | null; runner?: string } = {}): Promise<string> =>
    (await admin.query<{ id: string }>(
      `INSERT INTO app_relay_calls (account_id, install_id, runner_id, generation, user_id, method, path, request_body, token, expires_at) VALUES ($1, $2, $3, $4, $5, 'POST', '/a%2Fb', convert_to('{"x":1}', 'UTF8'), $6, now() + interval '30 seconds') RETURNING id`,
      [r.who.accountId, r.install, o.runner ?? r.runnerA, o.generation ?? 3, r.who.userId, o.token === undefined ? 'tok' : o.token],
    )).rows[0]!.id;
  const row = async (id: string) => (await admin.query(`SELECT state, token, answer_status, answer_content_type, answer_error, encode(answer_body, 'escape') AS body FROM app_relay_calls WHERE id = $1`, [id])).rows[0];
  const claim = async (c: PoolClient, limit = 4) => (await c.query(`SELECT * FROM app_relay_claim($1)`, [limit])).rows;
  const answer = async (c: PoolClient, id: string, status: number | null, type: string | null, body: string | null, error: string | null): Promise<boolean> =>
    (await c.query<{ ok: boolean }>(`SELECT app_relay_answer($1, $2::integer, $3, $4::bytea, $5) AS ok`, [id, status, type, body === null ? null : Buffer.from(body), error])).rows[0]!.ok;

  beforeAll(async () => {
    admin = await connect(process.env.DATABASE_URL!);
    holder = await connect(process.env.DATABASE_URL!);
    [runnerA, runnerB, person, person2] = [await connect(process.env.DATABASE_URL_APP_USER!), await connect(process.env.DATABASE_URL_APP_USER!), await connect(process.env.DATABASE_URL_APP_USER!), await connect(process.env.DATABASE_URL_APP_USER!)];
    worker = await connect(process.env.DATABASE_URL_PLATFORM_OPS!);
  });
  afterAll(async () => {
    for (const c of clients) c.release();
    for (const p of pools) await p.end();
  });

  it('FA-15.1 a claim hands a call over once, with its token, and the row keeps no token afterwards', async () => {
    const r = await rig();
    await asRunner(runnerA, r.who, r.runnerA);
    const id = await queue(r);
    const got = await claim(runnerA);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ o_id: id, o_install: r.install, o_generation: 3, o_method: 'POST', o_path: '/a%2Fb', o_token: 'tok' });
    expect(Buffer.from(got[0].o_body).toString()).toBe('{"x":1}');
    expect((await row(id)).token).toBeNull();
    expect(await claim(runnerA)).toEqual([]);
  });

  it('FA-15.2 only the machine the backend runs on can take a call; another machine, an old generation, a stopped backend and an ended call give nothing', async () => {
    const r = await rig();
    await asRunner(runnerA, r.who, r.runnerA);
    await asRunner(runnerB, r.who, r.runnerB);
    const mine = await queue(r);
    expect(await claim(runnerB)).toEqual([]);
    await queue(r, { runner: r.runnerB });
    expect(await claim(runnerB)).toEqual([]); // queued for B, but the backend is A's
    await queue(r, { generation: 2 });
    await admin.query(`UPDATE app_relay_calls SET state = 'cancelled', token = NULL WHERE id = $1`, [mine]);
    expect(await claim(runnerA)).toEqual([]);
    const live = await queue(r);
    await admin.query(`UPDATE app_backends SET desired = 'stopped' WHERE install_id = $1`, [r.install]);
    expect(await claim(runnerA)).toEqual([]);
    await admin.query(`UPDATE app_backends SET desired = 'running' WHERE install_id = $1`, [r.install]);
    expect((await claim(runnerA)).map((x) => x.o_id)).toEqual([live]);
  });

  it('FA-15.3 only a runner session may claim or answer: a person, the worker and a malformed limit are refused', async () => {
    const r = await rig();
    await asPerson(person, r.who);
    await expect(person.query(`SELECT * FROM app_relay_claim(1)`)).rejects.toMatchObject({ code: '42501' });
    await expect(person.query(`SELECT app_relay_answer($1, 200, NULL, NULL, NULL)`, [randomUUID()])).rejects.toMatchObject({ code: '42501' });
    await worker.query(`SELECT set_config('app.account_id', $1, false), set_config('app.runner_id', $2, false)`, [r.who.accountId, r.runnerA]);
    await expect(worker.query(`SELECT * FROM app_relay_claim(1)`)).rejects.toThrow();
    await asRunner(runnerA, r.who, r.runnerA);
    for (const bad of [0, 9, null]) await expect(runnerA.query(`SELECT * FROM app_relay_claim($1)`, [bad])).rejects.toMatchObject({ code: '22023' });
    await admin.query(`UPDATE runners SET revoked_at = now() WHERE id = $1`, [r.runnerA]);
    await expect(runnerA.query(`SELECT * FROM app_relay_claim(1)`)).rejects.toMatchObject({ code: '42501' });
  });

  it('FA-15.4 an answer is accepted once, from the machine that took the call, and the caller reads it', async () => {
    const r = await rig();
    await asRunner(runnerA, r.who, r.runnerA);
    await asRunner(runnerB, r.who, r.runnerB);
    const id = await queue(r);
    expect(await answer(runnerA, id, 200, 'text/plain', 'hi', null)).toBe(false); // not taken yet: its token is still in the row
    await claim(runnerA);
    expect(await answer(runnerB, id, 200, 'text/plain', 'no', null)).toBe(false); // another machine
    expect(await answer(runnerA, id, 200, 'text/plain', 'hi', null)).toBe(true);
    expect(await answer(runnerA, id, 500, null, 'later', null)).toBe(false); // once
    expect(await row(id)).toMatchObject({ state: 'answered', answer_status: 200, answer_content_type: 'text/plain', body: 'hi', token: null });
    await asPerson(person, r.who);
    expect((await person.query(`SELECT * FROM app_relay_wait($1)`, [id])).rows[0]).toMatchObject({ o_state: 'answered', o_status: 200, o_error: null });
  });

  it('FA-15.5 an answer is a status or one closed error word, never both, never anything else, and never after the call ran out', async () => {
    const r = await rig();
    await asRunner(runnerA, r.who, r.runnerA);
    const id = await queue(r);
    await claim(runnerA);
    const refused = (status: number | null, type: string | null, body: string | null, error: string | null) => expect(answer(runnerA, id, status, type, body, error)).rejects.toMatchObject({ code: '22023' });
    await refused(null, null, null, null);
    await refused(200, null, null, 'backend_crashed');
    await refused(null, 'text/plain', null, 'backend_crashed');
    await refused(null, null, 'x', 'backend_crashed');
    await refused(null, null, null, 'an error message');
    await refused(99, null, null, null);
    await refused(600, null, null, null);
    await refused(200, 'x'.repeat(201), null, null);
    expect((await row(id)).state).toBe('queued');
    expect(await answer(runnerA, id, null, null, null, 'response_too_large')).toBe(true);
    expect(await row(id)).toMatchObject({ state: 'answered', answer_status: null, answer_error: 'response_too_large' });
    const late = await queue(r);
    await claim(runnerA);
    await admin.query(`UPDATE app_relay_calls SET created_at = now() - interval '31 seconds', expires_at = now() - interval '1 second' WHERE id = $1`, [late]);
    expect(await answer(runnerA, late, 200, null, null, null)).toBe(false);
  });

  it('FA-15.6 a runner session cannot remove a call (1183 let it); the caller still can once the call has ended', async () => {
    const r = await rig();
    const id = await queue(r);
    await asRunner(runnerA, r.who, r.runnerA);
    await expect(runnerA.query(`SELECT app_relay_done($1)`, [id])).rejects.toMatchObject({ code: '42501' });
    await admin.query(`UPDATE app_relay_calls SET state = 'cancelled', token = NULL WHERE id = $1`, [id]);
    await expect(runnerA.query(`SELECT app_relay_done($1)`, [id])).rejects.toMatchObject({ code: '42501' });
    expect(await row(id)).toBeDefined();
    await asPerson(person, r.who);
    await person.query(`SELECT app_relay_done($1)`, [id]);
    expect(await row(id)).toBeUndefined();
  });

  it('FA-15.7 enqueue reads the backend under the machine lock: an assignment that moves while it waits is seen, so nothing is queued on the old machine', async () => {
    const r = await rig();
    await asPerson(person, r.who);
    await holder.query('BEGIN');
    await holder.query(`SELECT pg_advisory_xact_lock(hashtextextended('app_relay:' || $1::text, 0))`, [r.runnerA]);
    const pending = person.query<{ o_id: string | null; o_refusal: string | null }>(`SELECT * FROM app_relay_enqueue($1, $2, 3, 'GET', '/x', NULL, 'tok', 20, 5, 5000)`, [r.install, r.who.userId]);
    await new Promise((res) => setTimeout(res, 300));
    // The machine moves, and the generation with it, while the enqueue is parked on the lock.
    await holder.query(`UPDATE app_backends SET runner_id = $1, generation = 4 WHERE install_id = $2`, [r.runnerB, r.install]);
    await holder.query('COMMIT');
    expect((await pending).rows[0]).toEqual({ o_id: null, o_refusal: 'backend_unavailable' });
    expect((await admin.query(`SELECT count(*)::int AS n FROM app_relay_calls WHERE install_id = $1`, [r.install])).rows[0].n).toBe(0);
  });

  it('FA-15.8 target reports the machine that holds the install now, after the lock, with its queue', async () => {
    const r = await rig();
    await asPerson(person2, r.who);
    await queue(r);
    const t = (await person2.query(`SELECT * FROM app_relay_target($1)`, [r.install])).rows[0];
    expect(t).toMatchObject({ o_runner: r.runnerA, o_generation: 3, o_desired: 'running', o_queued: 1 });
    await asPerson(person2, { ...r.who, userId: r.who.userId });
    expect((await person2.query(`SELECT * FROM app_relay_target($1)`, [randomUUID()])).rows).toEqual([]);
  });

  it('FA-15.9 a runner session cannot read, end or look up a call through the caller functions (wait, cancel, target); the caller still can', async () => {
    const r = await rig();
    const id = await queue(r);
    for (const runner of [runnerA, runnerB]) {
      await asRunner(runner, r.who, runner === runnerA ? r.runnerA : r.runnerB);
      await expect(runner.query(`SELECT * FROM app_relay_wait($1)`, [id])).rejects.toMatchObject({ code: '42501' });
      await expect(runner.query(`SELECT app_relay_cancel($1, 'cancelled')`, [id])).rejects.toMatchObject({ code: '42501' });
      await expect(runner.query(`SELECT * FROM app_relay_target($1)`, [r.install])).rejects.toMatchObject({ code: '42501' });
    }
    expect((await row(id)).state).toBe('queued');
    await asPerson(person, r.who);
    expect((await person.query(`SELECT * FROM app_relay_wait($1)`, [id])).rows[0]).toMatchObject({ o_state: 'queued' });
    expect((await person.query(`SELECT * FROM app_relay_target($1)`, [r.install])).rows).toHaveLength(1);
    await person.query(`SELECT app_relay_cancel($1, 'cancelled')`, [id]);
    expect((await row(id)).state).toBe('cancelled');
  });
});
