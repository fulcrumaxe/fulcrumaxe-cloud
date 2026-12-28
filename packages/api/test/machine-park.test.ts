import { forgeIntake } from "@fx/db/src/forgeIntake.js";
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { signMachineJob, type MachineJob } from '@fulcrumaxe/runner-protocol';
import { createPool } from '@fx/db/src/pool.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { connectHetznerCredential, machineKekSource } from '@fx/model-connection';
import { HELLO_PATH, runnerHello, toResponse, type RunnerCloudDeps } from '@fx/runner-cloud';
import { createHetznerCredentialProbe } from '../../hetzner/src/index.js';
import { TEST_SSH_KEY_ID, newWorld, seedSshKey, startStrictHetzner, type FakeWorld, type StrictHetzner } from '../../hetzner/test/helpers/strictHetzner.js';
import { newKey, signed, ORIGIN, type TestKey } from '../../runner-cloud/test/helpers.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { machineServerDeps, type PriceTriple, type ServerCtx } from '../src/machines/servers.js';
import { PARK_WAITS, advancePark, cancelPark, giveUpPark, parkHooks, requestPark, retryPark } from '../src/machines/park.js';
import { advanceServer, deleteManagedServer, sweepOrphans } from '../src/machines/lifecycle.js';
import { runnerWorkKeyFor, setPendingHooks } from '@fx/core/src/pendingWork.js';
import { issueEngineSessionStart } from '../../runner-cloud/src/engineSession.js';
import { seedAccountWithMember } from './helpers/seed.js';

// These cases are about what the engine does; with nothing new taken (forgeIntake.ts) most could not begin.
forgeIntake.open = true;

const BASE = 'http://localhost/api/v1/machine-servers';
const LIVE: PriceTriple = { currency: 'EUR', hourly_gross: '0.0070', monthly_gross: '4.5101', ipv4_monthly_gross: '0.5950' };
type Who = { accountId: string; userId: string };
interface Reply { id: string; status: string; step: string; error: { code: string } }

/**
 * D#845 MC-6a1: park, through the real handler, a real database and the strict Hetzner fake. Nothing here can reach the real Hetzner API or a real model. The worker is `advancePark` called by hand (the Workflow only
 * sleeps between its looks), so a test can stop it at any step and look at the rows and at every request the fake saw.
 */
describe('machine servers: park', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  let fake: StrictHetzner;
  let world: FakeWorld;
  let started: Array<{ serverId: string; jobId: string }>;
  let clock = Date.now(); // a clock that moves a second per reading, so a wait on a stuck action ends at once
  const defaults = { ...machineServerDeps };
  const jobKeys = generateKeyPairSync('ed25519');

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    process.env.FX_SESSION_SECRET = 's'.repeat(32);
  });
  afterAll(async () => {
    delete process.env.FX_SESSION_SECRET;
    admin.release();
    await Promise.all([adminPool.end(), platformOpsPool.end(), appUserPool.end()]);
  });
  beforeEach(async () => {
    const token = randomBytes(48).toString('base64').replace(/[^A-Za-z0-9]/g, '').padEnd(64, 'x').slice(0, 64);
    world = newWorld([token]);
    seedSshKey(world);
    fake = await startStrictHetzner(world);
    started = [];
    const kek = machineKekSource({ FX_MACHINE_KEK_V1: randomBytes(32).toString('base64') });
    machineServerDeps.getKek = () => kek;
    machineServerDeps.getOrigin = () => ORIGIN;
    machineServerDeps.hetznerOptions = () => ({ maxRetries: 0, timeoutMs: 2000, sleep: async () => undefined, now: () => (clock += 1000), testTarget: { lookup: fake.lookup, port: fake.port, ca: fake.ca } });
    machineServerDeps.failRunnerLeases = async () => ({ runIds: [], complete: true });
    machineServerDeps.startPark = async (a) => { started.push(a); };
    (world as FakeWorld & { token: string }).token = token;
  });
  afterEach(async () => {
    Object.assign(machineServerDeps, defaults);
    delete machineServerDeps.startPark;
    delete parkHooks.beforeMove;
    delete parkHooks.afterRead;
    delete parkHooks.afterHold;
    await fake.close();
  });

  const connect = async (who: Who) => {
    const token = (world as FakeWorld & { token: string }).token;
    await connectHetznerCredential({ pool: appUserPool, principal: who, kek: machineServerDeps.getKek(), probe: createHetznerCredentialProbe({ maxRetries: 0, testTarget: { lookup: fake.lookup, port: fake.port, ca: fake.ca } }) }, { token });
  };
  async function owner(): Promise<Who> {
    const who = await seedAccountWithMember(admin, { role: 'owner' });
    await connect(who);
    return who;
  }
  async function addMember(accountId: string, role: 'member' | 'admin'): Promise<Who> {
    const userId = randomUUID();
    await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [userId, `${userId}@example.test`]);
    await admin.query('INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)', [accountId, userId, role]);
    return { accountId, userId };
  }
  async function call(who: Who | null, method: string, path: string, headers: Record<string, string> = {}): Promise<Response> {
    await admin.query("DELETE FROM rate_limit_windows WHERE bucket_key LIKE 'session%'");
    const h = new Headers({ ...(who ? { cookie: `${SESSION_COOKIE_NAME}=${await signSession(who)}` } : {}), ...headers });
    return handleApiRequest(new Request(`${BASE}${path}`, { method, headers: h }), appUserPool, platformOpsPool, ROUTES);
  }
  const ctxOf = (who: Who): ServerCtx => ({ pool: appUserPool, principal: who });
  const row = async (id: string) => (await admin.query('SELECT * FROM managed_servers WHERE id = $1', [id])).rows[0];
  const jobOf = async (id: string) => (await admin.query('SELECT * FROM machine_park_jobs WHERE server_id = $1 ORDER BY created_at DESC LIMIT 1', [id])).rows[0];
  const audit = async (accountId: string, action: string) => Number((await admin.query('SELECT count(*) AS n FROM audit_log WHERE account_id = $1 AND action = $2', [accountId, action])).rows[0].n);
  const writes = (re: RegExp) => world.requests.filter((r) => r.method !== 'GET' && re.test(r.path));
  const depsFor = (over: Partial<RunnerCloudDeps> = {}): RunnerCloudDeps => ({
    appUserPool, origin: ORIGIN, failRunnerLeases: async () => ({ runIds: [], complete: true }),
    engineCommandSigner: async () => ({ keyId: 'job-key-1', signMachineJob: (job: MachineJob) => signMachineJob(job, 'job-key-1', jobKeys.privateKey) }) as never, ...over,
  });
  /** A server made through the real create, running at Hetzner, with its runner registered under `key` and heard from just now. */
  async function ready(who: Who, k: TestKey, o: { seen?: boolean } = {}): Promise<{ id: string; runnerId: string; providerId: number }> {
    await admin.query("DELETE FROM rate_limit_windows WHERE bucket_key LIKE 'session%'");
    const res = await handleApiRequest(new Request(BASE, { method: 'POST', headers: new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession(who)}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() }), body: JSON.stringify({ server_type: 'cx22', location: 'fsn1', ssh_key_id: TEST_SSH_KEY_ID, quoted: LIVE }) }), appUserPool, platformOpsPool, ROUTES);
    expect(res.status).toBe(201);
    const id = ((await res.json()) as Reply).id;
    const runnerId = randomUUID();
    await admin.query(`INSERT INTO runners (id, account_id, registered_by, public_key_jwk, jkt, credential_mode, last_seen_at) VALUES ($1, $2, $3, $4, $5, 'subscription', $6)`, [runnerId, who.accountId, who.userId, JSON.stringify(k.jwk), k.jkt, o.seen === false ? new Date(Date.now() - 3600_000) : new Date()]);
    await admin.query(`UPDATE managed_servers SET runner_id = $2, status = 'ready' WHERE id = $1`, [id, runnerId]);
    const server = world.servers[world.servers.length - 1]!;
    server.status = 'running';
    world.requests.length = 0;
    return { id, runnerId, providerId: server.id as number };
  }
  /** One look at the server's newest job, as the run bound to that job's id makes it. */
  const lookAt = async (who: Who, id: string, deps = depsFor()) => advancePark(ctxOf(who), deps, id, (await jobOf(id)).id);
  /** Looks at the job until it is final (or a hook stops it), the way the Workflow does without the sleeps. */
  async function drive(who: Who, id: string, deps = depsFor(), max = 40): Promise<string> {
    for (let i = 0; i < max; i++) {
      const look = await lookAt(who, id, deps);
      if (look.final) return look.step;
    }
    const j = await jobOf(id);
    throw new Error(`the park never finished: ${JSON.stringify({ step: j.step, substep: j.substep, failed: j.failed_step, server: world.servers.map((x) => x.status), requests: world.requests.slice(-4).map((r) => `${r.method} ${r.path}`) })}`);
  }
  /** Moves the job's current wait into the past, as if that long had gone by. */
  const age = (id: string, seconds: number) => admin.query(`UPDATE machine_park_jobs SET step_at = now() - make_interval(secs => $2) WHERE server_id = $1 AND finished_at IS NULL`, [id, seconds]);
  const park = (who: Who, id: string) => call(who, 'POST', `/${id}/park`);
  /**
   * An engine session of the repo on this runner, heard from `ageS` seconds ago, with the host's newest word `host` (default `host_heartbeat`, `null` for none): the engine is running (BUG 83: a stop is only waited for while it is).
   * `kind: 'bridge'` is the runner's own heartbeat, which is not the engine; `kind: 'detail'` is the session a watched runner spools its heartbeats into.
   */
  const engineHeard = async (who: Who, runnerId: string, repoId: string, o: { ageS?: number; kind?: 'engine' | 'bridge' | 'detail'; host?: string | null } = {}) => {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO engine_sessions (id, account_id, runner_id, repo_id, engine_instance_id, engine_version, session_kind, last_heard_at, last_heartbeat_at) VALUES ($1, $2, $3, $4, $5, '1.2.3', $6, now() - make_interval(secs => $7), now() - make_interval(secs => $7))`,
      [id, who.accountId, runnerId, repoId, randomUUID(), o.kind ?? 'engine', o.ageS ?? 0]);
    // The real unwatched runner's engine session carries only always-on kinds: `host_started` is the newest host word of a live idle host, never a `host_heartbeat` (replaced by the slim status in the bridge session).
    const host = o.host === undefined ? (o.kind === 'bridge' ? null : o.kind === 'detail' ? 'host_heartbeat' : 'host_started') : o.host;
    if (host !== null) await admin.query(`INSERT INTO engine_events (session_id, seq, account_id, ts, kind, body) VALUES ($1, 1, $2, now(), $3, '{}'::jsonb)`, [id, who.accountId, host]);
  };
  /** The runner's own bridge session for a repo, with the one event an unwatched runner sends there every 300 s (`slim_status`, body as the protocol has it) or a watched one (`bridge_heartbeat`), received `ageS` ago. */
  const bridgeHeard = async (who: Who, runnerId: string, repoId: string, o: { ageS?: number; kind?: 'slim_status' | 'bridge_heartbeat' } = {}) => {
    const id = randomUUID();
    const ageS = o.ageS ?? 0;
    await admin.query(
      `INSERT INTO engine_sessions (id, account_id, runner_id, repo_id, engine_instance_id, engine_version, session_kind, last_heard_at, last_heartbeat_at) VALUES ($1, $2, $3, $4, $5, '1.2.3', 'bridge', now() - make_interval(secs => $6), now() - make_interval(secs => $6))`,
      [id, who.accountId, runnerId, repoId, randomUUID(), ageS]);
    const kind = o.kind ?? 'slim_status';
    const body = kind === 'slim_status' ? { sources: { bridge: 0, host: 12, engine: 40 }, reason: 'unwatched' } : {};
    await admin.query(`INSERT INTO engine_events (session_id, seq, account_id, ts, kind, body, received_at) VALUES ($1, 1, $2, now(), $3, $4::jsonb, now() - make_interval(secs => $5))`, [id, who.accountId, kind, JSON.stringify(body), ageS]);
  };
  /** A repo placed on the server's runner, with the bridge switches on and (unless `engine: false`) its engine running. */
  async function placedOn(who: Who, runnerId: string, o: { engine?: boolean } = {}): Promise<string> {
    const repoId = randomUUID();
    await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, floor(random() * 2000000000)::bigint + 1, 'team', 'Acme', 'r1')`, [repoId, who.accountId]);
    await admin.query(`INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')`, [repoId, who.accountId, runnerId]);
    await admin.query(`INSERT INTO engine_bridge_settings (account_id, watch_enabled, operate_enabled) VALUES ($1, true, true) ON CONFLICT DO NOTHING`, [who.accountId]);
    if (o.engine !== false) await engineHeard(who, runnerId, repoId);
    return repoId;
  }

  describe('the routes', () => {
    it('records the stop, marks the row parking, writes one audit row and starts one worker; a second Stop is 409', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      const res = await park(who, s.id);
      expect(res.status).toBe(202);
      expect(await res.json()).toMatchObject({ id: s.id, status: 'parking', step: 'pausing' });
      expect(await row(s.id)).toMatchObject({ status: 'parking' });
      expect(await jobOf(s.id)).toMatchObject({ direction: 'park', step: 'pausing', prior_status: 'ready', attempt: 1 });
      expect(await audit(who.accountId, 'machine.park_requested')).toBe(1);
      expect(started).toEqual([{ accountId: who.accountId, userId: who.userId, serverId: s.id, jobId: (await jobOf(s.id)).id }]);
      const again = await park(who, s.id);
      expect([again.status, ((await again.json()) as Reply).error.code]).toEqual([409, 'park_in_progress']);
      expect(started).toHaveLength(1);
      // the index is the backstop under the check: a second unfinished job for the server cannot be inserted at all
      await expect(admin.query(`INSERT INTO machine_park_jobs (account_id, server_id, direction, step, prior_status, created_by) VALUES ($1, $2, 'unpark', 'pausing', 'ready', $3)`, [who.accountId, s.id, who.userId])).rejects.toMatchObject({ code: '23505' });
    });

    it('refuses a machine that is out of touch, one that never registered and one already parked, with 409 machine_offline and nothing written', async () => {
      const who = await owner();
      const stale = await ready(who, newKey(), { seen: false });
      const noRunner = await ready(who, newKey());
      await admin.query('UPDATE managed_servers SET runner_id = NULL WHERE id = $1', [noRunner.id]);
      const parkedRow = await ready(who, newKey());
      await admin.query(`UPDATE managed_servers SET status = 'parked' WHERE id = $1`, [parkedRow.id]);
      for (const id of [stale.id, noRunner.id, parkedRow.id]) {
        const res = await park(who, id);
        expect([res.status, ((await res.json()) as Reply).error.code]).toEqual([409, 'machine_offline']);
        expect(await jobOf(id)).toBeUndefined();
      }
      expect(await row(stale.id)).toMatchObject({ status: 'ready' });
      expect(await audit(who.accountId, 'machine.park_requested')).toBe(0);
      expect(started).toEqual([]);
    });

    it('is 503 not_configured, with nothing written, when no worker can be started', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      delete machineServerDeps.startPark;
      const res = await park(who, s.id);
      expect([res.status, ((await res.json()) as Reply).error.code]).toEqual([503, 'not_configured']);
      expect(await jobOf(s.id)).toBeUndefined();
    });

    it('undoes the job when the worker cannot be started', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      machineServerDeps.startPark = async () => { throw new Error('queue down'); };
      expect((await park(who, s.id)).status).toBe(500);
      expect(await row(s.id)).toMatchObject({ status: 'ready' });
      expect(await jobOf(s.id)).toMatchObject({ outcome: 'cancelled' });
    });

    it('every route is owner or admin and session only: a member and an API token get 403, an anonymous caller 401', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      const member = await addMember(who.accountId, 'member');
      for (const path of ['park', 'park/cancel', 'park/retry']) {
        expect((await call(member, 'POST', `/${s.id}/${path}`)).status, path).toBe(403);
        expect((await call(null, 'POST', `/${s.id}/${path}`)).status, path).toBe(401);
        expect((await call(null, 'POST', `/${s.id}/${path}`, { authorization: `Bearer fxat_${'a'.repeat(40)}` })).status, path).toBe(401);
      }
      expect(await jobOf(s.id)).toBeUndefined();
    });

    it('answers 404 for another account\'s server on every route, and reads and writes nothing of it', async () => {
      const a = await owner();
      const b = await owner();
      const s = await ready(a, newKey());
      await park(a, s.id);
      const before = await jobOf(s.id);
      for (const path of ['park', 'park/cancel', 'park/retry']) {
        const res = await call(b, 'POST', `/${s.id}/${path}`);
        expect([res.status, path]).toEqual([404, path]);
      }
      expect(await jobOf(s.id)).toEqual(before);
      expect(await audit(b.accountId, 'machine.park_requested')).toBe(0);
      expect(started).toHaveLength(1);
    });

    it('names the account on its own queries: with row security out of the way (the admin pool), another account still gets 404 and changes nothing', async () => {
      const a = await owner();
      const b = await owner();
      const s = await ready(a, newKey());
      const bAsAdmin: ServerCtx = { pool: adminPool, principal: b };
      await expect(requestPark(bAsAdmin, s.id)).rejects.toMatchObject({ status: 404 });
      await park(a, s.id);
      await admin.query(`UPDATE machine_park_jobs SET failed_step = 'pausing', failure_code = 'park_step_failed' WHERE server_id = $1`, [s.id]);
      await expect(retryPark(bAsAdmin, s.id)).rejects.toMatchObject({ status: 404 });
      expect(await jobOf(s.id)).toMatchObject({ failed_step: 'pausing', attempt: 1 });
      await admin.query(`UPDATE machine_park_jobs SET failed_step = NULL, failure_code = NULL WHERE server_id = $1`, [s.id]);
      await expect(cancelPark(bAsAdmin, s.id)).rejects.toMatchObject({ status: 404 });
      expect((await jobOf(s.id)).cancel_requested_at).toBeNull();
      expect(await advancePark(bAsAdmin, depsFor(), s.id, (await jobOf(s.id)).id)).toMatchObject({ final: true, step: 'none' });
      expect(world.requests.filter((r) => r.method !== 'GET')).toEqual([]);
    });
  });

  describe('the steps', () => {
    it('parks a machine: shutdown, one snapshot, a revoked runner, then the server is deleted; the firewall is kept and the order holds', async () => {
      const who = await owner();
      const k = newKey();
      const s = await ready(who, k);
      const hello = () => toResponse(() => runnerHello({ appUserPool, origin: ORIGIN, failRunnerLeases: null }, signed(k, HELLO_PATH, { protocol_version: 22, binary_version: '0.5.0', model_auth_present: true, isolation: 'host_sandbox', capabilities: [], facts: { os: 'linux', arch: 'x64', mem_gb_bucket: 16, cpus: 8, sandbox_engine: 'os_sandbox' } })));
      expect((await hello()).status).toBe(200);
      const seen: Array<[string, number]> = [];
      parkHooks.beforeMove = (step) => { seen.push([step, world.servers.length]); };
      expect((await park(who, s.id)).status).toBe(202);
      expect(await drive(who, s.id)).toBe('parked');
      // the server was still at Hetzner for every step up to and including `revoking`, and gone from `deleting` on
      expect(seen).toEqual([['pausing', 1], ['powering_off', 1], ['snapshotting', 1], ['verifying', 1], ['revoking', 1], ['deleting', 0], ['pruning', 0]]);
      expect(writes(/actions\/shutdown$/)).toHaveLength(1);
      expect(writes(/actions\/poweroff$/)).toHaveLength(0);
      expect(writes(/actions\/create_image$/)).toHaveLength(1);
      expect(writes(/^\/v1\/servers\/\d+$/).map((r) => r.method)).toEqual(['DELETE']);
      expect(world.images).toHaveLength(1);
      expect(world.firewalls).toHaveLength(1);
      expect(await row(s.id)).toMatchObject({ status: 'parked', public_ipv4: null, provider_server_id: null, parked_from_server_id: String(s.providerId), runner_id: s.runnerId });
      expect(await jobOf(s.id)).toMatchObject({ step: 'parked', outcome: 'parked', snapshot_image_id: String(world.images[0]!.id) });
      expect(Number((await admin.query('SELECT count(*) AS n FROM machine_snapshots WHERE server_id = $1', [s.id])).rows[0].n)).toBe(1);
      expect((await admin.query('SELECT revoked_at FROM runners WHERE id = $1', [s.runnerId])).rows[0].revoked_at).not.toBeNull();
      expect((await admin.query('SELECT revoked_at FROM runner_provisioning_tokens WHERE id = (SELECT provisioning_token_id FROM managed_servers WHERE id = $1)', [s.id])).rows[0].revoked_at).not.toBeNull();
      expect((await hello()).status).toBe(401); // a copy of the snapshot's runner key is dead
      expect(await audit(who.accountId, 'machine.park_completed')).toBe(1);
      expect(JSON.stringify(world.requests)).not.toContain(who.userId);
    });

    it('resumes after a worker killed after any step: exactly one snapshot, one delete and one revoke', async () => {
      for (const step of ['pausing', 'powering_off', 'snapshotting', 'verifying', 'revoking', 'deleting', 'pruning'] as const) {
        const who = await owner();
        const s = await ready(who, newKey());
        await park(who, s.id);
        let killed = false;
        let revokedAt: unknown;
        parkHooks.beforeMove = async (at) => {
          if (at !== step || killed) return;
          killed = true;
          revokedAt = (await admin.query('SELECT revoked_at FROM runners WHERE id = $1', [s.runnerId])).rows[0].revoked_at;
          throw new Error('worker killed');
        };
        await expect(drive(who, s.id), step).rejects.toThrow('worker killed');
        parkHooks.beforeMove = undefined;
        expect(await drive(who, s.id), step).toBe('parked');
        expect(writes(/actions\/create_image$/), step).toHaveLength(1);
        expect(writes(/^\/v1\/servers\/\d+$/), step).toHaveLength(1);
        expect(world.images, step).toHaveLength(1);
        expect(world.servers, step).toHaveLength(0);
        if (step === 'revoking' || step === 'deleting' || step === 'pruning') expect((await admin.query('SELECT revoked_at FROM runners WHERE id = $1', [s.runnerId])).rows[0].revoked_at, step).toEqual(revokedAt === null ? expect.anything() : revokedAt);
        expect(Number((await admin.query('SELECT count(*) AS n FROM machine_snapshots WHERE server_id = $1', [s.id])).rows[0].n), step).toBe(1);
        expect(await audit(who.accountId, 'machine.park_completed'), step).toBe(1);
        world.images.length = 0;
        world.requests.length = 0;
      }
    });

    it('falls back from an ignored ACPI shutdown to the power-off after 120 s, and fails there, with the server left running, when neither works', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      world.shutdownIgnored = true;
      await park(who, s.id);
      for (let i = 0; i < 3; i++) await lookAt(who, s.id); // pausing, then the shutdown request
      expect((await jobOf(s.id)).substep).toBe('shutdown');
      expect(writes(/actions\/poweroff$/)).toHaveLength(0);
      await age(s.id, PARK_WAITS.shutdown + 1);
      expect(await drive(who, s.id)).toBe('parked');
      expect(writes(/actions\/poweroff$/)).toHaveLength(1);

      const t = await ready(who, newKey());
      world.poweroffIgnored = true;
      await park(who, t.id);
      for (let i = 0; i < 3; i++) await lookAt(who, t.id);
      await age(t.id, PARK_WAITS.shutdown + 1);
      await lookAt(who, t.id);
      await age(t.id, PARK_WAITS.poweroff + 1);
      expect(await drive(who, t.id)).toBe('powering_off');
      expect(await jobOf(t.id)).toMatchObject({ failed_step: 'powering_off', failure_code: 'power_off_failed' });
      expect(await row(t.id)).toMatchObject({ status: 'park_failed', failure_code: 'power_off_failed' });
      expect(world.servers).toHaveLength(1);
      expect(writes(/^\/v1\/servers\/\d+$/).filter((r) => r.method === 'DELETE')).toHaveLength(0);
    });
  });

  describe('never deletes before a verified snapshot', () => {
    it('refuses to delete a server whose job holds no verified snapshot', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      await park(who, s.id);
      await admin.query(`UPDATE machine_park_jobs SET step = 'deleting' WHERE server_id = $1`, [s.id]);
      expect(await drive(who, s.id)).toBe('deleting');
      expect(await jobOf(s.id)).toMatchObject({ failed_step: 'deleting', failure_code: 'no_verified_snapshot' });
      expect(world.servers).toHaveLength(1);
      expect(writes(/^\/v1\/servers\/\d+$/).filter((r) => r.method === 'DELETE')).toHaveLength(0);
    });

    it('keeps the server and fails at verifying for a snapshot that stays creating, one with no size and one with another machine\'s labels', async () => {
      const who = await owner();
      for (const bad of ['creating', 'empty', 'foreign'] as const) {
        world.imageStuck = bad === 'creating';
        const s = await ready(who, newKey());
        await park(who, s.id);
        let looks = 0;
        while (looks++ < 12 && (await jobOf(s.id)).step !== 'verifying') await lookAt(who, s.id);
        const image = world.images[world.images.length - 1]!;
        if (bad === 'empty') { image.status = 'available'; image.image_size = null; }
        if (bad === 'foreign') { image.status = 'available'; image.image_size = 2; (image.labels as Record<string, string>)['fx-server-id'] = randomUUID(); }
        if (bad === 'creating') await age(s.id, PARK_WAITS.snapshot + 1);
        expect(await drive(who, s.id), bad).toBe('verifying');
        expect((await jobOf(s.id)).failed_step, bad).toBe('verifying');
        expect((await jobOf(s.id)).failure_code, bad).toBe({ creating: 'snapshot_not_ready', empty: 'snapshot_empty', foreign: 'snapshot_mismatch' }[bad]);
        expect(await row(s.id), bad).toMatchObject({ status: 'park_failed' });
        expect(world.servers.some((x) => x.id === s.providerId), bad).toBe(true);
        expect((await admin.query('SELECT revoked_at FROM runners WHERE id = $1', [s.runnerId])).rows[0].revoked_at, bad).toBeNull();
        expect(Number((await admin.query('SELECT count(*) AS n FROM machine_snapshots WHERE server_id = $1', [s.id])).rows[0].n), bad).toBe(0);
      }
    });

    it('Retry resumes at the failed step and never makes a second snapshot; a failure after the revoke is finished by Retry', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      world.imageStuck = true;
      await park(who, s.id);
      await drive(who, s.id).catch(() => undefined);
      let looks = 0;
      while (looks++ < 12 && (await jobOf(s.id)).step !== 'verifying') await lookAt(who, s.id);
      await age(s.id, PARK_WAITS.snapshot + 1);
      expect(await drive(who, s.id)).toBe('verifying');
      expect((await call(who, 'POST', `/${s.id}/park/retry`)).status).toBe(202);
      expect(await jobOf(s.id)).toMatchObject({ step: 'verifying', failed_step: null, attempt: 2 });
      world.imageStuck = false;
      world.images[0]!.status = 'available';
      world.images[0]!.image_size = 3.5;
      // a delete that fails once: the server stays, the runner is already revoked, the snapshot is verified; Retry finishes the delete
      world.failNext.push({ status: 500, code: 'server_error', method: 'DELETE', path: `/servers/${s.providerId}` });
      expect(await drive(who, s.id)).toBe('deleting');
      expect(await row(s.id)).toMatchObject({ status: 'park_failed' });
      expect(world.servers).toHaveLength(1);
      expect((await admin.query('SELECT revoked_at FROM runners WHERE id = $1', [s.runnerId])).rows[0].revoked_at).not.toBeNull();
      expect((await call(who, 'POST', `/${s.id}/park/retry`)).status).toBe(202);
      expect(await drive(who, s.id)).toBe('parked');
      expect(writes(/actions\/create_image$/)).toHaveLength(1);
      expect(world.images).toHaveLength(1);
      expect(world.servers).toHaveLength(0);
      const none = await call(who, 'POST', `/${s.id}/park/retry`);
      expect([none.status, ((await none.json()) as Reply).error.code]).toEqual([409, 'park_not_failed']);
    });
  });

  describe('Cancel', () => {
    it('before the revoke: the server is powered on again, the snapshot is deleted, the row is as it was and the audit row is written', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      await park(who, s.id);
      let looks = 0;
      while (looks++ < 12 && (await jobOf(s.id)).step !== 'verifying') await lookAt(who, s.id);
      expect(world.servers[0]!.status).toBe('off');
      expect(world.images).toHaveLength(1);
      const res = await call(who, 'POST', `/${s.id}/park/cancel`);
      expect(res.status).toBe(202);
      expect(started).toHaveLength(2);
      expect(await drive(who, s.id)).toBe('cancelled');
      expect(world.servers[0]!.status).toBe('running');
      expect(world.images).toHaveLength(0);
      expect(await row(s.id)).toMatchObject({ status: 'ready', failure_code: null });
      expect(await jobOf(s.id)).toMatchObject({ outcome: 'cancelled' });
      expect((await admin.query('SELECT revoked_at FROM runners WHERE id = $1', [s.runnerId])).rows[0].revoked_at).toBeNull();
      expect(await audit(who.accountId, 'machine.park_cancelled')).toBe(1);
      expect(writes(/^\/v1\/servers\/\d+$/).filter((r) => r.method === 'DELETE')).toHaveLength(0);
      // and the machine can be stopped again
      expect((await park(who, s.id)).status).toBe(202);
    });

    it('from the revoke on there is no cancel: 409 park_too_late, and nothing changes', async () => {
      const who = await owner();
      for (const step of ['revoking', 'deleting', 'pruning'] as const) {
        const s = await ready(who, newKey());
        await park(who, s.id);
        await admin.query('UPDATE machine_park_jobs SET step = $2 WHERE server_id = $1 AND finished_at IS NULL', [s.id, step]);
        const res = await call(who, 'POST', `/${s.id}/park/cancel`);
        expect([res.status, ((await res.json()) as Reply).error.code], step).toEqual([409, 'park_too_late']);
        expect((await jobOf(s.id)).cancel_requested_at, step).toBeNull();
      }
      const idle = await ready(who, newKey());
      const none = await call(who, 'POST', `/${idle.id}/park/cancel`);
      expect([none.status, ((await none.json()) as Reply).error.code]).toEqual([404, 'no_park']);
    });

    it('a Cancel that lands first stops the move to the revoke: the runner is not revoked', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      await park(who, s.id);
      parkHooks.beforeMove = async (step) => { if (step === 'verifying') await call(who, 'POST', `/${s.id}/park/cancel`); };
      const look = await drive(who, s.id);
      expect(look).toBe('cancelled');
      expect((await jobOf(s.id)).step).toBe('verifying'); // the move to the revoke did not happen
      expect((await admin.query('SELECT revoked_at FROM runners WHERE id = $1', [s.runnerId])).rows[0].revoked_at).toBeNull();
      expect(world.servers).toHaveLength(1);
    });
  });

  describe('retention', () => {
    it('deletes an older snapshot of this machine only after the new one is verified, oldest first, and never an unrelated image', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      const old = { id: 7001, status: 'available', type: 'snapshot', name: null, description: 'old', image_size: 1.5, disk_size: 40, created: '2026-01-01T00:00:00+00:00', created_from: { id: 1, name: 'x' }, bound_to: null, os_flavor: 'debian', os_version: null, rapid_deploy: false, protection: { delete: false }, labels: { 'fx-server-id': s.id }, deprecated: null };
      const unrelated = { ...old, id: 7002, labels: { team: 'other' } };
      const relabelled = { ...old, id: 7004, labels: { team: 'moved-on' } }; // one of this machine's own rows whose image no longer carries the machine's label
      world.images.push(old, unrelated, relabelled);
      await admin.query('INSERT INTO machine_snapshots (account_id, server_id, park_id, provider_image_id, size_bytes) VALUES ($1, $2, $3, $4, 1400000000)', [who.accountId, s.id, randomUUID(), '7004']);
      await admin.query('INSERT INTO machine_snapshots (account_id, server_id, park_id, provider_image_id, size_bytes) VALUES ($1, $2, $3, $4, 1500000000)', [who.accountId, s.id, randomUUID(), '7001']);
      const listed: boolean[] = [];
      parkHooks.beforeMove = (step) => { if (step === 'verifying') listed.push(world.images.some((i) => i.id === 7001)); };
      await park(who, s.id);
      expect(await drive(who, s.id)).toBe('parked');
      expect(listed).toEqual([true]);
      expect(world.images.map((i) => i.id).filter((i) => i === 7001)).toEqual([]);
      expect(world.images.some((i) => i.id === 7002)).toBe(true);
      expect(world.images.some((i) => i.id === 7004)).toBe(true);
      expect(world.images).toHaveLength(3);
      expect((await admin.query('SELECT deleted_at FROM machine_snapshots WHERE provider_image_id = $1', ['7001'])).rows[0].deleted_at).not.toBeNull();
      expect((await admin.query('SELECT deleted_at FROM machine_snapshots WHERE provider_image_id = $1', ['7004'])).rows[0].deleted_at).toBeNull();
    });

    it('keeps the older snapshots when the machine keeps more than one, and bounds the setting to 1 to 3', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      await admin.query('UPDATE managed_servers SET snapshots_to_keep = 2 WHERE id = $1', [s.id]);
      await expect(admin.query('UPDATE managed_servers SET snapshots_to_keep = 4 WHERE id = $1', [s.id])).rejects.toMatchObject({ code: '23514' });
      await expect(admin.query('UPDATE managed_servers SET snapshots_to_keep = 0 WHERE id = $1', [s.id])).rejects.toMatchObject({ code: '23514' });
      world.images.push({ id: 7003, status: 'available', type: 'snapshot', name: null, description: 'old', image_size: 1, disk_size: 40, created: '2026-01-01T00:00:00+00:00', created_from: { id: 1, name: 'x' }, bound_to: null, os_flavor: 'debian', os_version: null, rapid_deploy: false, protection: { delete: false }, labels: { 'fx-server-id': s.id }, deprecated: null });
      await admin.query('INSERT INTO machine_snapshots (account_id, server_id, park_id, provider_image_id, size_bytes) VALUES ($1, $2, $3, $4, 1000000000)', [who.accountId, s.id, randomUUID(), '7003']);
      await park(who, s.id);
      expect(await drive(who, s.id)).toBe('parked');
      expect(world.images).toHaveLength(2);
    });
  });

  describe('pausing the engine', () => {
    /** A repo placed on the server's runner, with the signer's real stop issuer behind it. */
    const placed = (who: Who, runnerId: string, o: { engine?: boolean } = {}): Promise<string> => placedOn(who, runnerId, o);
    const stops = (repoId: string) => admin.query(`SELECT id, state, stop_reason FROM machine_jobs WHERE repo_id = $1 AND kind = 'engine_session_stop' ORDER BY issued_at`, [repoId]);

    it('signs one stop with the reason park per placed repo, waits for it, and moves on when it is done', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      const repoId = await placed(who, s.runnerId);
      await park(who, s.id);
      for (let i = 0; i < 4; i++) await lookAt(who, s.id);
      expect((await stops(repoId)).rows).toMatchObject([{ state: 'issued', stop_reason: 'park' }]);
      expect((await jobOf(s.id)).step).toBe('pausing');
      await lookAt(who, s.id);
      expect((await stops(repoId)).rowCount).toBe(1); // a second look issues no second stop
      await admin.query(`UPDATE machine_jobs SET state = 'done', delivered_at = COALESCE(delivered_at, now()), last_step = 'done', ended_at = now() WHERE repo_id = $1`, [repoId]);
      await lookAt(who, s.id);
      expect((await jobOf(s.id)).step).toBe('powering_off');
    });

    it('raises the halt when the engine has not stopped in 10 minutes, waits for halt_applied with no survivors, and lifts only the halt it raised', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      const repoId = await placed(who, s.runnerId);
      await park(who, s.id);
      for (let i = 0; i < 3; i++) await lookAt(who, s.id);
      await age(s.id, PARK_WAITS.stop + 1);
      await lookAt(who, s.id);
      await lookAt(who, s.id);
      expect((await jobOf(s.id)).substep).toBe('halt');
      expect((await jobOf(s.id)).halted_repos).toEqual([repoId]);
      expect((await admin.query('SELECT halted_at, halt_epoch FROM engine_repo_controls WHERE repo_id = $1', [repoId])).rows[0].halted_at).not.toBeNull();
      expect((await jobOf(s.id)).step).toBe('pausing');
      // survivors: 1 is not applied
      const session = randomUUID();
      await admin.query(`INSERT INTO engine_sessions (id, account_id, runner_id, repo_id, engine_instance_id, engine_version) VALUES ($1, $2, $3, $4, $5, '1.2.3')`, [session, who.accountId, s.runnerId, repoId, randomUUID()]);
      const applied = (survivors: number, seq: number) => admin.query(`INSERT INTO engine_events (session_id, seq, account_id, ts, kind, body) VALUES ($1, $2, $3, now(), 'halt_applied', $4::jsonb)`, [session, seq, who.accountId, JSON.stringify({ halt_epoch: 1, method: 'scope', survivors })]);
      await applied(1, 1);
      await lookAt(who, s.id);
      expect((await jobOf(s.id)).step).toBe('pausing');
      await applied(0, 2);
      await lookAt(who, s.id);
      expect((await jobOf(s.id)).step).toBe('powering_off');
      expect(await drive(who, s.id)).toBe('parked');
      expect((await admin.query('SELECT halted_at FROM engine_repo_controls WHERE repo_id = $1', [repoId])).rows[0].halted_at).toBeNull();
    });

    it('fails at pausing, with the server left running, when neither the stop nor the halt completes', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      await placed(who, s.runnerId);
      await park(who, s.id);
      for (let i = 0; i < 3; i++) await lookAt(who, s.id);
      await age(s.id, PARK_WAITS.stop + 1);
      await lookAt(who, s.id);
      await lookAt(who, s.id);
      await age(s.id, PARK_WAITS.halt + 1);
      expect(await drive(who, s.id)).toBe('pausing');
      expect(await jobOf(s.id)).toMatchObject({ failed_step: 'pausing', failure_code: 'halt_not_applied' });
      expect(await row(s.id)).toMatchObject({ status: 'park_failed' });
      expect(world.servers).toHaveLength(1);
    });

    // BUG 83: Stop on a server whose engine host is not running sat at "pausing" for ten minutes and then failed. Nothing that is not running can acknowledge a stop or apply a halt.
    describe('an engine that is not running has nothing to pause (BUG 83)', () => {
      const stopsAndHalts = async (repoId: string) => ({
        stops: (await stops(repoId)).rowCount,
        halted: (await admin.query('SELECT halted_at FROM engine_repo_controls WHERE repo_id = $1', [repoId])).rows[0]?.halted_at ?? null,
      });

      it('no engine session at all: the pause is done at once, no stop and no halt is made, and the stop reaches the snapshot step with no waiting', async () => {
        const who = await owner();
        const s = await ready(who, newKey());
        const repoId = await placed(who, s.runnerId, { engine: false });
        await park(who, s.id);
        for (let i = 0; i < 3; i++) await lookAt(who, s.id);
        expect((await jobOf(s.id)).step).not.toBe('pausing'); // no age() was needed: nothing waited for an answer
        expect(await stopsAndHalts(repoId)).toEqual({ stops: 0, halted: null });
        expect(await drive(who, s.id)).toBe('parked');
        expect(writes(/actions\/create_image$/)).toHaveLength(1);
        expect(await stopsAndHalts(repoId)).toEqual({ stops: 0, halted: null });
        expect(await row(s.id)).toMatchObject({ status: 'parked' });
      });

      it('no project at all: the pause is done at once', async () => {
        const who = await owner();
        const s = await ready(who, newKey());
        await park(who, s.id);
        expect(await drive(who, s.id)).toBe('parked');
        expect((await admin.query(`SELECT count(*)::int AS n FROM machine_jobs WHERE account_id = $1 AND kind = 'engine_session_stop'`, [who.accountId])).rows[0].n).toBe(0);
      });

      it('the runner\'s own bridge heartbeat is not a running engine', async () => {
        const who = await owner();
        const s = await ready(who, newKey());
        const bridgeOnly = await placed(who, s.runnerId, { engine: false });
        await engineHeard(who, s.runnerId, bridgeOnly, { kind: 'bridge' });
        await park(who, s.id);
        expect(await drive(who, s.id)).toBe('parked');
        expect(await stopsAndHalts(bridgeOnly)).toEqual({ stops: 0, halted: null });
      });

      it('an engine session last heard long ago is not a running engine', async () => {
        const who = await owner();
        const s = await ready(who, newKey());
        const silent = await placed(who, s.runnerId, { engine: false });
        await engineHeard(who, s.runnerId, silent, { ageS: 3600 });
        await park(who, s.id);
        expect(await drive(who, s.id)).toBe('parked');
        expect(await stopsAndHalts(silent)).toEqual({ stops: 0, halted: null });
      });

      it('the real unwatched shape: newest host word host_started, engine session silent for 1800 s, a fresh slim_status in the bridge session: the host is asked to stop', async () => {
        const who = await owner();
        const s = await ready(who, newKey());
        const idle = await placed(who, s.runnerId, { engine: false });
        await engineHeard(who, s.runnerId, idle, { ageS: 1800, host: 'host_started' });
        await bridgeHeard(who, s.runnerId, idle, { ageS: 60, kind: 'slim_status' });
        await park(who, s.id);
        for (let i = 0; i < 4; i++) await lookAt(who, s.id);
        expect((await stops(idle)).rows).toMatchObject([{ state: 'issued', stop_reason: 'park' }]);
      });

      // A live idle host is fresh only in the session its runner's mode really sends to; every mode must still be asked to stop.
      const modes: { mode: string; build: (who: Who, runnerId: string, repoId: string) => Promise<void> }[] = [
        { mode: 'unwatched (watch mode, nobody watching): engine silent 1800 s, fresh slim_status in the bridge session', build: async (who, r, repo) => {
          await engineHeard(who, r, repo, { ageS: 1800, host: 'host_started' });
          await bridgeHeard(who, r, repo, { ageS: 60, kind: 'slim_status' });
        } },
        { mode: 'watched: engine silent 1800 s, bridge silent 1800 s, host_heartbeat only in a detail session heard 60 s ago', build: async (who, r, repo) => {
          await engineHeard(who, r, repo, { ageS: 1800, host: 'host_started' });
          await bridgeHeard(who, r, repo, { ageS: 1800, kind: 'slim_status' });
          await engineHeard(who, r, repo, { ageS: 60, kind: 'detail' });
        } },
        { mode: 'non-watch runner: host_heartbeat in the engine session heard 60 s ago, no bridge or detail traffic', build: async (who, r, repo) => {
          await engineHeard(who, r, repo, { ageS: 60, host: 'host_heartbeat' });
        } },
        { mode: 'older runner: host_heartbeat in the engine session 250 s ago, nothing else', build: async (who, r, repo) => {
          await engineHeard(who, r, repo, { ageS: 250, host: 'host_heartbeat' });
        } },
      ];
      for (const m of modes) {
        it(`a live idle host is asked to stop, ${m.mode}`, async () => {
          const who = await owner();
          const s = await ready(who, newKey());
          const repo = await placed(who, s.runnerId, { engine: false });
          await m.build(who, s.runnerId, repo);
          await park(who, s.id);
          for (let i = 0; i < 4; i++) await lookAt(who, s.id);
          expect((await stops(repo)).rows).toMatchObject([{ state: 'issued', stop_reason: 'park' }]);
        });
      }

      it('a bridge_heartbeat only in the bridge session also counts as the runner heard', async () => {
        const who = await owner();
        const s = await ready(who, newKey());
        const watched = await placed(who, s.runnerId, { engine: false });
        await engineHeard(who, s.runnerId, watched, { ageS: 1800, host: 'host_heartbeat' });
        await bridgeHeard(who, s.runnerId, watched, { ageS: 30, kind: 'bridge_heartbeat' });
        await park(who, s.id);
        for (let i = 0; i < 4; i++) await lookAt(who, s.id);
        expect((await stops(watched)).rows).toMatchObject([{ state: 'issued', stop_reason: 'park' }]);
      });

      it('a detail session of ANOTHER runner for the same repo is not this runner heard', async () => {
        const who = await owner();
        const s = await ready(who, newKey());
        const moved = await placed(who, s.runnerId, { engine: false });
        await engineHeard(who, s.runnerId, moved, { ageS: 1800, host: 'host_started' });
        const other = (await ready(who, newKey())).runnerId;
        await engineHeard(who, other, moved, { ageS: 10, kind: 'detail' });
        await park(who, s.id);
        expect(await drive(who, s.id)).toBe('parked');
        expect(await stopsAndHalts(moved)).toEqual({ stops: 0, halted: null });
      });

      it('dead runner: every session of every kind silent for 1800 s is released, not waited on', async () => {
        const who = await owner();
        const s = await ready(who, newKey());
        const dead = await placed(who, s.runnerId, { engine: false });
        await engineHeard(who, s.runnerId, dead, { ageS: 1800, host: 'host_started' });
        await bridgeHeard(who, s.runnerId, dead, { ageS: 1800 });
        await engineHeard(who, s.runnerId, dead, { ageS: 1800, kind: 'detail' });
        await park(who, s.id);
        expect(await drive(who, s.id)).toBe('parked');
        expect(await stopsAndHalts(dead)).toEqual({ stops: 0, halted: null });
      });

      it('host_started but no word from the runner within the bound (engine session 1800 s, bridge slim_status 1800 s): a dead runner is not waited on', async () => {
        const who = await owner();
        const s = await ready(who, newKey());
        const dead = await placed(who, s.runnerId, { engine: false });
        await engineHeard(who, s.runnerId, dead, { ageS: 1800, host: 'host_started' });
        await bridgeHeard(who, s.runnerId, dead, { ageS: 1800, kind: 'slim_status' });
        await park(who, s.id);
        expect(await drive(who, s.id)).toBe('parked');
        expect(await stopsAndHalts(dead)).toEqual({ stops: 0, halted: null });
      });

      it('a fresh bridge session of ANOTHER runner for the same repo is not this runner heard', async () => {
        const who = await owner();
        const s = await ready(who, newKey());
        const moved = await placed(who, s.runnerId, { engine: false });
        await engineHeard(who, s.runnerId, moved, { ageS: 1800, host: 'host_started' });
        const other = (await ready(who, newKey())).runnerId;
        await bridgeHeard(who, other, moved, { ageS: 10 });
        await park(who, s.id);
        expect(await drive(who, s.id)).toBe('parked');
        expect(await stopsAndHalts(moved)).toEqual({ stops: 0, halted: null });
      });

      it('newest host word host_stopped with a fresh bridge slim_status is not running', async () => {
        const who = await owner();
        const s = await ready(who, newKey());
        const stopped = await placed(who, s.runnerId, { engine: false });
        await engineHeard(who, s.runnerId, stopped, { ageS: 1800, host: 'host_stopped' });
        await bridgeHeard(who, s.runnerId, stopped, { ageS: 10 });
        await park(who, s.id);
        expect(await drive(who, s.id)).toBe('parked');
        expect(await stopsAndHalts(stopped)).toEqual({ stops: 0, halted: null });
      });

      it('no host event at all, even with a fresh bridge slim_status: nothing to pause (BUG 83)', async () => {
        const who = await owner();
        const s = await ready(who, newKey());
        const none = await placed(who, s.runnerId, { engine: false });
        await bridgeHeard(who, s.runnerId, none, { ageS: 10 });
        await park(who, s.id);
        expect(await drive(who, s.id)).toBe('parked');
        expect(await stopsAndHalts(none)).toEqual({ stops: 0, halted: null });
      });

      it('a host whose newest word is host_stopped is not running, however recently it was heard', async () => {
        const who = await owner();
        const s = await ready(who, newKey());
        const gone = await placed(who, s.runnerId, { engine: false });
        await engineHeard(who, s.runnerId, gone, { ageS: 5, host: 'host_stopped' });
        await park(who, s.id);
        expect(await drive(who, s.id)).toBe('parked');
        expect(await stopsAndHalts(gone)).toEqual({ stops: 0, halted: null });
      });

      it('an engine session with no host word at all has nothing to pause', async () => {
        const who = await owner();
        const s = await ready(who, newKey());
        const none = await placed(who, s.runnerId, { engine: false });
        await engineHeard(who, s.runnerId, none, { ageS: 5, host: null });
        await park(who, s.id);
        expect(await drive(who, s.id)).toBe('parked');
        expect(await stopsAndHalts(none)).toEqual({ stops: 0, halted: null });
      });

      it('a heard engine is still asked to stop and waited for', async () => {
        const who = await owner();
        const s = await ready(who, newKey());
        const running = await placed(who, s.runnerId);
        await park(who, s.id);
        for (let i = 0; i < 4; i++) await lookAt(who, s.id);
        expect((await stops(running)).rows).toMatchObject([{ state: 'issued', stop_reason: 'park' }]);
        expect((await jobOf(s.id)).step).toBe('pausing');
      });

      it('an engine that stops answering while its stop is waited for is let go at the next look, instead of waiting out the ten minutes', async () => {
        const who = await owner();
        const s = await ready(who, newKey());
        const repoId = await placed(who, s.runnerId);
        await park(who, s.id);
        for (let i = 0; i < 4; i++) await lookAt(who, s.id);
        expect((await jobOf(s.id)).step).toBe('pausing');
        await admin.query(`UPDATE engine_sessions SET last_heard_at = now() - interval '1 hour', last_heartbeat_at = now() - interval '1 hour' WHERE repo_id = $1`, [repoId]);
        await lookAt(who, s.id);
        expect((await jobOf(s.id)).step).toBe('powering_off');
        expect(await stopsAndHalts(repoId)).toMatchObject({ stops: 1, halted: null });
      });

      it('undo, Cancel: a stop of a server with no engine can be cancelled; the server is as it was, no halt was raised, and Stop works again', async () => {
        const who = await owner();
        const s = await ready(who, newKey());
        const repoId = await placed(who, s.runnerId, { engine: false });
        await park(who, s.id);
        for (let i = 0; i < 3; i++) await lookAt(who, s.id);
        expect((await call(who, 'POST', `/${s.id}/park/cancel`)).status).toBe(202);
        expect(await drive(who, s.id)).toBe('cancelled');
        expect(await row(s.id)).toMatchObject({ status: 'ready' });
        expect(world.servers[0]!.status).toBe('running');
        expect(await stopsAndHalts(repoId)).toMatchObject({ halted: null });
        expect((await park(who, s.id)).status).toBe(202);
      });

      it('every state: a pause that truly times out (an engine that is heard but never answers) is park_failed at pausing; Retry after the engine has gone quiet goes on to parked and lifts the halt it raised', async () => {
        const who = await owner();
        const s = await ready(who, newKey());
        const repoId = await placed(who, s.runnerId);
        await park(who, s.id);
        for (let i = 0; i < 3; i++) await lookAt(who, s.id);
        await age(s.id, PARK_WAITS.stop + 1);
        await lookAt(who, s.id);
        await lookAt(who, s.id);
        await age(s.id, PARK_WAITS.halt + 1);
        expect(await drive(who, s.id)).toBe('pausing');
        expect(await jobOf(s.id)).toMatchObject({ failed_step: 'pausing', failure_code: 'halt_not_applied' });
        expect(await row(s.id)).toMatchObject({ status: 'park_failed' });
        await admin.query(`UPDATE engine_sessions SET last_heard_at = now() - interval '1 hour', last_heartbeat_at = now() - interval '1 hour' WHERE repo_id = $1`, [repoId]);
        expect((await call(who, 'POST', `/${s.id}/park/retry`)).status).toBe(202);
        expect(await drive(who, s.id)).toBe('parked');
        expect((await admin.query('SELECT halted_at FROM engine_repo_controls WHERE repo_id = $1', [repoId])).rows[0].halted_at).toBeNull();
      });
    });
  });

  describe('a Cancel that races a look, and a run that is not this job\'s', () => {
    const shutdowns = () => writes(/actions\/(shutdown|poweroff)$/);
    /** Parks `id` and looks until the ACPI shutdown has been asked for (the sub-step `shutdown`), with a guest that ignores it for now. */
    async function atShutdown(who: Who, id: string): Promise<void> {
      world.shutdownIgnored = true;
      await park(who, id);
      for (let i = 0; i < 3; i++) await lookAt(who, id);
      expect((await jobOf(id)).substep).toBe('shutdown');
    }
    /** A Cancel lands right after the next look at `step` has read its job. */
    const cancelAfterRead = (who: Who, id: string, step: string) => {
      parkHooks.afterRead = async (at) => {
        if (at !== step) return;
        parkHooks.afterRead = undefined;
        await call(who, 'POST', `/${id}/park/cancel`);
      };
    };

    it('a Cancel during an in-flight ACPI shutdown ends with the server running and the row ready, never ready while the guest can still switch itself off', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      await atShutdown(who, s.id);
      expect((await call(who, 'POST', `/${s.id}/park/cancel`)).status).toBe(202);
      // the server still reads running (the guest has not acted on the shutdown yet): the unwind waits, and the row is not restored
      for (let i = 0; i < 3; i++) expect(await lookAt(who, s.id)).toMatchObject({ final: false, delaySeconds: 5 });
      expect(await row(s.id)).toMatchObject({ status: 'parking' });
      expect(writes(/actions\/poweron$/)).toHaveLength(0);
      // the guest switches off after all: the unwind powers it on, waits for running, and only then restores the row
      world.servers[0]!.status = 'off';
      expect(await lookAt(who, s.id)).toMatchObject({ final: false });
      expect(writes(/actions\/poweron$/)).toHaveLength(1);
      expect(await row(s.id)).toMatchObject({ status: 'parking' });
      expect(await lookAt(who, s.id)).toMatchObject({ final: true, step: 'cancelled' });
      expect(world.servers[0]!.status).toBe('running');
      expect(await row(s.id)).toMatchObject({ status: 'ready', failure_code: null });
      expect(await jobOf(s.id)).toMatchObject({ outcome: 'cancelled' });
    });

    it('a Cancel on a server that cannot settle fails with power_on_timeout and can be cancelled again once the shutdown\'s own window has passed', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      await atShutdown(who, s.id);
      await call(who, 'POST', `/${s.id}/park/cancel`);
      await admin.query(`UPDATE machine_park_jobs SET cancel_requested_at = now() - make_interval(secs => $2) WHERE server_id = $1`, [s.id, PARK_WAITS.power_on + 1]);
      expect(await drive(who, s.id)).toBe('powering_off');
      expect(await jobOf(s.id)).toMatchObject({ failed_step: 'powering_off', failure_code: 'power_on_timeout' });
      expect(await row(s.id)).toMatchObject({ status: 'park_failed' });
      // Cancel again: a fresh clock, and the window of the shutdown and the power-off has passed
      expect((await call(who, 'POST', `/${s.id}/park/cancel`)).status).toBe(202);
      await age(s.id, PARK_WAITS.shutdown + PARK_WAITS.poweroff + 1);
      expect(await drive(who, s.id)).toBe('cancelled');
      expect(await row(s.id)).toMatchObject({ status: 'ready' });
      expect(world.servers[0]!.status).toBe('running');
    });

    it('a look that read the job before a Cancel landed does nothing: no stop, no halt, no shutdown, no power-off, no snapshot', async () => {
      const who = await owner();
      // the stop issue (sub-step `stop`)
      const a = await ready(who, newKey());
      const repoA = await placedOn(who, a.runnerId);
      await park(who, a.id);
      await lookAt(who, a.id); // pausing -> sub-step stop
      expect((await jobOf(a.id)).substep).toBe('stop');
      cancelAfterRead(who, a.id, 'pausing');
      await lookAt(who, a.id);
      expect((await admin.query(`SELECT 1 FROM machine_jobs WHERE repo_id = $1 AND kind = 'engine_session_stop'`, [repoA])).rowCount).toBe(0);
      expect((await jobOf(a.id)).cancel_requested_at).not.toBeNull();
      // the halt (sub-step `halt`), after the engine's own wait ran out
      const b = await ready(who, newKey());
      const repoB = await placedOn(who, b.runnerId);
      await park(who, b.id);
      await lookAt(who, b.id);
      await lookAt(who, b.id);
      await age(b.id, PARK_WAITS.stop + 1);
      await lookAt(who, b.id); // sub-step halt
      expect((await jobOf(b.id)).substep).toBe('halt');
      cancelAfterRead(who, b.id, 'pausing');
      await lookAt(who, b.id);
      expect((await admin.query('SELECT halted_at FROM engine_repo_controls WHERE repo_id = $1', [repoB])).rows[0]?.halted_at ?? null).toBeNull();
      expect((await jobOf(b.id)).halted_repos).toEqual([]);
      // the shutdown
      const c = await ready(who, newKey());
      await park(who, c.id);
      await admin.query(`UPDATE machine_park_jobs SET step = 'powering_off' WHERE server_id = $1 AND finished_at IS NULL`, [c.id]);
      cancelAfterRead(who, c.id, 'powering_off');
      await lookAt(who, c.id);
      expect((await jobOf(c.id)).substep).toBeNull();
      // the power-off
      const d = await ready(who, newKey());
      world.shutdownIgnored = true;
      await park(who, d.id);
      await admin.query(`UPDATE machine_park_jobs SET step = 'powering_off', substep = 'shutdown', step_at = now() - interval '10 minutes' WHERE server_id = $1 AND finished_at IS NULL`, [d.id]);
      cancelAfterRead(who, d.id, 'powering_off');
      await lookAt(who, d.id);
      expect(shutdowns()).toHaveLength(0);
      // the snapshot
      const e = await ready(who, newKey());
      await park(who, e.id);
      await admin.query(`UPDATE machine_park_jobs SET step = 'snapshotting' WHERE server_id = $1 AND finished_at IS NULL`, [e.id]);
      cancelAfterRead(who, e.id, 'snapshotting');
      await lookAt(who, e.id);
      expect(writes(/actions\/create_image$/)).toHaveLength(0);
      expect(world.images).toHaveLength(0);
    });

    it('a run is bound to its own job: an old run of a cancelled park is final and calls nothing, and cannot drive the newer park of the same server', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      await park(who, s.id);
      const first = (await jobOf(s.id)).id as string;
      await call(who, 'POST', `/${s.id}/park/cancel`);
      expect(await drive(who, s.id)).toBe('cancelled');
      expect((await park(who, s.id)).status).toBe(202);
      const second = (await jobOf(s.id)).id as string;
      expect(second).not.toBe(first);
      world.requests.length = 0;
      expect(await advancePark(ctxOf(who), depsFor(), s.id, first)).toMatchObject({ final: true, step: 'none' });
      expect(world.requests).toEqual([]);
      expect(await jobOf(s.id)).toMatchObject({ id: second, step: 'pausing', substep: null, attempt: 1 });
      // a made-up id is no job at all; the new job's own run walks it
      expect(await advancePark(ctxOf(who), depsFor(), s.id, randomUUID())).toMatchObject({ final: true, step: 'none' });
      expect(await drive(who, s.id)).toBe('parked');
    });

    it('starts each run with the id of the job it walks: Park, Retry and Cancel', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      world.imageStuck = true;
      await park(who, s.id);
      const id = (await jobOf(s.id)).id;
      let looks = 0;
      while (looks++ < 12 && (await jobOf(s.id)).step !== 'verifying') await lookAt(who, s.id);
      await age(s.id, PARK_WAITS.snapshot + 1);
      await drive(who, s.id);
      await call(who, 'POST', `/${s.id}/park/retry`);
      await call(who, 'POST', `/${s.id}/park/cancel`);
      expect(started.map((a) => a.jobId)).toEqual([id, id, id]);
    });
  });

  describe('machines that are being stopped take no work', () => {
    it('refuses the person\'s engine start while the server is parking or park_failed, and the unwind sends its start only after the row is restored', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      const repoId = await placedOn(who, s.runnerId);
      await admin.query(`UPDATE accounts SET engine_quantity = 1, stripe_subscription_status = 'active' WHERE id = $1`, [who.accountId]);
      await admin.query('INSERT INTO engine_bridge_repos (account_id, repo_id) VALUES ($1, $2)', [who.accountId, repoId]);
      const github = { defaultBranch: async () => 'main', branchState: async () => ({ exists: true, headOid: 'e'.repeat(40), aheadBy: 0, defaultBranch: 'main' }) };
      const deps = depsFor({ pullRequests: github as never });
      const startsOf = async () => Number((await admin.query(`SELECT count(*) AS n FROM machine_jobs WHERE repo_id = $1 AND kind = 'engine_session_start'`, [repoId])).rows[0].n);
      const issue = () => issueEngineSessionStart(deps, who, repoId).then(() => 'issued', (e: { code?: string }) => e.code);
      expect(await issue()).toBe('issued'); // the gate is not a blanket refusal
      await admin.query(`UPDATE machine_jobs SET state = 'done', delivered_at = now(), last_step = 'done', ended_at = now() WHERE repo_id = $1`, [repoId]);
      const before = await startsOf();
      await park(who, s.id);
      expect(await issue()).toBe('machine_parking');
      await admin.query(`UPDATE managed_servers SET status = 'park_failed' WHERE id = $1`, [s.id]);
      expect(await issue()).toBe('machine_parking');
      await admin.query(`UPDATE managed_servers SET status = 'parking' WHERE id = $1`, [s.id]);
      expect(await startsOf()).toBe(before);
      // Cancel: the row is restored first, so the unwind's own start is accepted
      // The runner is woken for that start (D#845 push on operate), and only after the job row exists.
      const wakes: Array<{ key: string; startsThen: number }> = [];
      setPendingHooks({ store: { get: async () => null, set: async (key: string) => void wakes.push({ key, startsThen: await startsOf() }), delete: async () => undefined } });
      await call(who, 'POST', `/${s.id}/park/cancel`);
      try {
        expect(await drive(who, s.id, deps)).toBe('cancelled');
      } finally {
        setPendingHooks(null);
      }
      await vi.waitFor(() => expect(wakes.filter((w) => w.key === runnerWorkKeyFor(who.accountId))).toEqual([{ key: runnerWorkKeyFor(who.accountId), startsThen: before + 1 }]));
      expect(await row(s.id)).toMatchObject({ status: 'ready' });
      expect(await startsOf()).toBe(before + 1);
    });

    /** A ready server with a placed repo that is due a start, and the person's issuer for it. */
    async function startRig() {
      const who = await owner();
      const s = await ready(who, newKey());
      const repoId = await placedOn(who, s.runnerId);
      await admin.query(`UPDATE accounts SET engine_quantity = 1, stripe_subscription_status = 'active' WHERE id = $1`, [who.accountId]);
      await admin.query('INSERT INTO engine_bridge_repos (account_id, repo_id) VALUES ($1, $2)', [who.accountId, repoId]);
      const github = { defaultBranch: async () => 'main', branchState: async () => ({ exists: true, headOid: 'e'.repeat(40), aheadBy: 0, defaultBranch: 'main' }) };
      const deps = depsFor({ pullRequests: github as never });
      const startsOf = async () => Number((await admin.query(`SELECT count(*) AS n FROM machine_jobs WHERE repo_id = $1 AND kind = 'engine_session_start'`, [repoId])).rows[0].n);
      return { who, s, repoId, deps, startsOf, audits: () => audit(who.accountId, 'engine_session.started') };
    }

    it('FU-362 (b): a start that loses the race to a park, after the gate and after the read, is 409 machine_parking and writes nothing', async () => {
      const r = await startRig();
      // Through afterGate: the park lands after the gates, so the read just before the insert sees it.
      const viaGate = issueEngineSessionStart(r.deps, r.who, r.repoId, { afterGate: async () => { await admin.query(`UPDATE managed_servers SET status = 'parking' WHERE id = $1`, [r.s.id]); } });
      await expect(viaGate).rejects.toMatchObject({ status: 409, code: 'machine_parking' });
      // Past the read: only the trigger on the insert (1133) can still refuse. It raises 55000 with its own message, and the issuer turns exactly that into the same answer.
      await admin.query(`UPDATE managed_servers SET status = 'ready' WHERE id = $1`, [r.s.id]);
      const viaTrigger = issueEngineSessionStart(r.deps, r.who, r.repoId, { beforeInsert: async () => { await admin.query(`UPDATE managed_servers SET status = 'parking' WHERE id = $1`, [r.s.id]); } });
      await expect(viaTrigger).rejects.toMatchObject({ status: 409, code: 'machine_parking' });
      expect(await r.startsOf()).toBe(0);
      expect(await r.audits()).toBe(0);
      // The refusal is the park's alone: once the machine is back, the same start is issued.
      await admin.query(`UPDATE managed_servers SET status = 'ready' WHERE id = $1`, [r.s.id]);
      await expect(issueEngineSessionStart(r.deps, r.who, r.repoId)).resolves.toMatchObject({ kind: 'engine_session_start' });
      expect(await r.startsOf()).toBe(1);
    });

    it('FU-362 (c): the stop of a pausing look holds the job row until it is written, so a Cancel waits for it and is never between the check and the stop', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      const repoId = await placedOn(who, s.runnerId);
      await park(who, s.id);
      await lookAt(who, s.id); // pausing -> sub-step stop
      expect((await jobOf(s.id)).substep).toBe('stop');
      let outcome: unknown = 'not run';
      parkHooks.afterHold = async () => {
        parkHooks.afterHold = undefined;
        // A Cancel's own write, from another connection, while the look is inside its stop transaction: it must wait on the row the look holds.
        const other = await adminPool.connect();
        try {
          await other.query('BEGIN');
          await other.query(`SET LOCAL lock_timeout = '300ms'`);
          outcome = await other.query(`UPDATE machine_park_jobs SET cancel_requested_at = now() WHERE server_id = $1 AND finished_at IS NULL`, [s.id]).then(() => 'wrote', (e: { code?: string }) => e.code);
        } finally {
          await other.query('ROLLBACK').catch(() => undefined);
          other.release();
        }
      };
      await lookAt(who, s.id);
      expect(outcome).toBe('55P03');
      expect((await admin.query(`SELECT 1 FROM machine_jobs WHERE repo_id = $1 AND kind = 'engine_session_stop' AND stop_reason = 'park'`, [repoId])).rowCount).toBe(1);
      // Once the stop has committed the lock is gone, and the Cancel goes through.
      await admin.query(`UPDATE machine_park_jobs SET cancel_requested_at = now() WHERE server_id = $1 AND finished_at IS NULL`, [s.id]);
      expect((await jobOf(s.id)).cancel_requested_at).not.toBeNull();
    });

    it('Delete refuses a parking or park_failed server with 409 park_in_progress and touches nothing at Hetzner', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      await park(who, s.id);
      for (const status of ['parking', 'park_failed']) {
        await admin.query('UPDATE managed_servers SET status = $2 WHERE id = $1', [s.id, status]);
        await expect(deleteManagedServer(ctxOf(who), s.id, { removeProjects: false }), status).rejects.toMatchObject({ status: 409, code: 'park_in_progress' });
        expect(await row(s.id)).toMatchObject({ status });
      }
      expect(world.requests.filter((r) => r.method !== 'GET')).toEqual([]);
    });
  });

  describe('the sweep and the park', () => {
    const sweep = async (who: Who, id: string) => sweepOrphans(ctxOf(who), (await row(id)).credential_id);

    it('does not mark a row deleted in the window between the delete and the parked write, nor a park_failed at deleting; Retry then ends parked', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      await park(who, s.id);
      const seen: string[] = [];
      // the look that deletes the server is killed before it writes its move: the server is gone from Hetzner, the row still holds its id
      parkHooks.beforeMove = async (step) => {
        if (step !== 'deleting') return;
        expect(world.servers).toHaveLength(0);
        await sweep(who, s.id);
        seen.push((await row(s.id)).status);
        throw new Error('worker killed');
      };
      await expect(drive(who, s.id)).rejects.toThrow('worker killed');
      expect(seen).toEqual(['parking']);
      expect((await row(s.id)).provider_server_id).not.toBeNull();
      // and the park that then failed at deleting
      await admin.query(`UPDATE machine_park_jobs SET failed_step = 'deleting', failure_code = 'delete_timed_out' WHERE server_id = $1 AND finished_at IS NULL`, [s.id]);
      await admin.query(`UPDATE managed_servers SET status = 'park_failed', failure_code = 'delete_timed_out' WHERE id = $1`, [s.id]);
      parkHooks.beforeMove = undefined;
      expect(await sweep(who, s.id)).toEqual({ orphaned: 0, deleted: 0 });
      expect(await row(s.id)).toMatchObject({ status: 'park_failed' });
      expect((await call(who, 'POST', `/${s.id}/park/retry`)).status).toBe(202);
      expect(await drive(who, s.id)).toBe('parked');
      expect(await row(s.id)).toMatchObject({ status: 'parked' });
      expect(await sweep(who, s.id)).toEqual({ orphaned: 0, deleted: 0 });
      expect(await row(s.id)).toMatchObject({ status: 'parked' });
    });
  });

  describe('no job is left with no way out', () => {
    it('a run that gives up writes park_timed_out and the row reads park_failed, so Retry can act; a job that is not this run\'s, or already failed, is left alone', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      await park(who, s.id);
      const id = (await jobOf(s.id)).id as string;
      await giveUpPark(ctxOf(who), s.id, randomUUID());
      expect(await row(s.id)).toMatchObject({ status: 'parking' });
      await giveUpPark(ctxOf(who), s.id, id);
      expect(await jobOf(s.id)).toMatchObject({ failed_step: 'pausing', failure_code: 'park_timed_out' });
      expect(await row(s.id)).toMatchObject({ status: 'park_failed', failure_code: 'park_timed_out' });
      expect(await audit(who.accountId, 'machine.park_failed')).toBe(1);
      await giveUpPark(ctxOf(who), s.id, id);
      expect(await audit(who.accountId, 'machine.park_failed')).toBe(1);
      expect((await call(who, 'POST', `/${s.id}/park/retry`)).status).toBe(202);
      expect(await drive(who, s.id)).toBe('parked');
    });

    it('deleting checks the image once more and fails without deleting when it is gone; it waits a bound for the server to be gone and then fails retryably', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      await park(who, s.id);
      let looks = 0;
      while (looks++ < 12 && (await jobOf(s.id)).step !== 'revoking') await lookAt(who, s.id);
      const image = world.images[0]!;
      // the image the verify step saw is gone from Hetzner's console before the delete
      world.images.length = 0;
      await admin.query(`UPDATE machine_park_jobs SET step = 'deleting', snapshot_image_id = $2 WHERE server_id = $1 AND finished_at IS NULL`, [s.id, String(image.id)]);
      expect(await drive(who, s.id)).toBe('deleting');
      expect(await jobOf(s.id)).toMatchObject({ failed_step: 'deleting', failure_code: 'snapshot_missing' });
      expect(world.servers).toHaveLength(1);
      expect(writes(/^\/v1\/servers\/\d+$/).filter((r) => r.method === 'DELETE')).toHaveLength(0);
      // the image is back, but the server never finishes deleting
      world.images.push(image);
      world.servers[0]!.status = 'deleting';
      await call(who, 'POST', `/${s.id}/park/retry`);
      expect(await lookAt(who, s.id)).toMatchObject({ final: false, delaySeconds: 5 });
      await age(s.id, PARK_WAITS.delete + 1);
      expect(await drive(who, s.id)).toBe('deleting');
      expect(await jobOf(s.id)).toMatchObject({ failed_step: 'deleting', failure_code: 'delete_timed_out' });
      expect(await row(s.id)).toMatchObject({ status: 'park_failed' });
      world.servers.length = 0;
      await call(who, 'POST', `/${s.id}/park/retry`);
      expect(await drive(who, s.id)).toBe('parked');
    });

    it('Retry whose run cannot be started puts the job back to failed, and the row stays retryable', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      world.imageStuck = true;
      await park(who, s.id);
      let looks = 0;
      while (looks++ < 12 && (await jobOf(s.id)).step !== 'verifying') await lookAt(who, s.id);
      await age(s.id, PARK_WAITS.snapshot + 1);
      expect(await drive(who, s.id)).toBe('verifying');
      const failed = await jobOf(s.id);
      machineServerDeps.startPark = async () => { throw new Error('queue down'); };
      expect((await call(who, 'POST', `/${s.id}/park/retry`)).status).toBe(500);
      expect(await jobOf(s.id)).toMatchObject({ step: 'verifying', failed_step: 'verifying', failure_code: failed.failure_code, attempt: failed.attempt });
      expect(await row(s.id)).toMatchObject({ status: 'park_failed' });
      machineServerDeps.startPark = async (a) => { started.push(a); };
      expect((await call(who, 'POST', `/${s.id}/park/retry`)).status).toBe(202);
      expect(await jobOf(s.id)).toMatchObject({ failed_step: null, attempt: failed.attempt + 1 });
    });

    it('Cancel whose run cannot be started takes its ask back, so the job runs on and can still be cancelled', async () => {
      const who = await owner();
      const s = await ready(who, newKey());
      await park(who, s.id);
      machineServerDeps.startPark = async () => { throw new Error('queue down'); };
      expect((await call(who, 'POST', `/${s.id}/park/cancel`)).status).toBe(500);
      expect((await jobOf(s.id)).cancel_requested_at).toBeNull();
      expect(await row(s.id)).toMatchObject({ status: 'parking' });
      machineServerDeps.startPark = async (a) => { started.push(a); };
      expect((await call(who, 'POST', `/${s.id}/park/cancel`)).status).toBe(202);
      expect(await drive(who, s.id)).toBe('cancelled');
    });
  });

  describe('snapshots in Delete, the sweep and the status worker (MC-6a2, P-13 and P-14)', () => {
    const image = (id: number, labels: Record<string, string>) => ({ id, status: 'available', type: 'snapshot', name: null, description: 'x', image_size: 1.5, disk_size: 40, created: '2026-01-01T00:00:00+00:00', created_from: { id: 1, name: 'x' }, bound_to: null, os_flavor: 'debian', os_version: null, rapid_deploy: false, protection: { delete: false }, labels, deprecated: null });
    const parked = async (who: Who): Promise<{ id: string; imageId: number }> => {
      const s = await ready(who, newKey());
      await park(who, s.id);
      expect(await drive(who, s.id)).toBe('parked');
      return { id: s.id, imageId: Number((await jobOf(s.id)).snapshot_image_id) };
    };
    const del = (who: Who, id: string, over: { fromRun?: boolean } = {}) => deleteManagedServer(ctxOf(who), id, { removeProjects: false, ...over });
    const imageWrites = () => world.requests.filter((r) => r.method === 'DELETE' && /^\/v1\/images\//.test(r.path));
    const orphans = async (accountId: string) => (await admin.query('SELECT provider_image_id, labels, credential_id FROM machine_orphan_snapshots WHERE account_id = $1 ORDER BY provider_image_id', [accountId])).rows;

    it('Delete of a parked machine deletes its own snapshots and nothing else: another machine\'s image, an unrelated one and one that lost the label survive, and a repeat calls nothing', async () => {
      const who = await owner();
      const a = await parked(who);
      const b = await parked(who);
      world.images.push(image(7002, { team: 'other' }), image(7004, { team: 'moved-on' }));
      await admin.query('INSERT INTO machine_snapshots (account_id, server_id, park_id, provider_image_id, size_bytes) VALUES ($1, $2, $3, $4, 1400000000)', [who.accountId, a.id, randomUUID(), '7004']);
      world.requests.length = 0;
      expect(await del(who, a.id)).toMatchObject({ status: 'deleted', already_deleted: false });
      expect(world.images.map((i) => i.id).sort()).toEqual([b.imageId, 7002, 7004].sort());
      expect(imageWrites()).toHaveLength(1);
      const marks = (await admin.query('SELECT server_id, provider_image_id, deleted_at FROM machine_snapshots WHERE account_id = $1', [who.accountId])).rows;
      expect(marks.filter((m) => m.server_id === a.id).every((m) => m.deleted_at !== null)).toBe(true); // the relabelled one is retired without being touched
      expect(marks.filter((m) => m.server_id === b.id).every((m) => m.deleted_at === null)).toBe(true);
      expect(await row(a.id)).toMatchObject({ status: 'deleted' });
      expect(await row(b.id)).toMatchObject({ status: 'parked' });
      world.requests.length = 0;
      expect(await del(who, a.id)).toMatchObject({ already_deleted: true });
      expect(world.requests).toEqual([]);
    });

    it('a snapshot that Hetzner will not delete leaves the row deleting and the rest for the next try, which finishes; an image already gone is fine', async () => {
      const who = await owner();
      const a = await parked(who);
      world.images.push(image(7010, { 'fx-server-id': a.id }));
      await admin.query('INSERT INTO machine_snapshots (account_id, server_id, park_id, provider_image_id, size_bytes) VALUES ($1, $2, $3, $4, 1400000000)', [who.accountId, a.id, randomUUID(), '7010']);
      await admin.query('INSERT INTO machine_snapshots (account_id, server_id, park_id, provider_image_id, size_bytes) VALUES ($1, $2, $3, $4, 1400000000)', [who.accountId, a.id, randomUUID(), '7011']); // never existed at Hetzner
      world.failNext.push({ status: 423, code: 'locked', method: 'DELETE', path: `/images/${a.imageId}` });
      await expect(del(who, a.id)).rejects.toMatchObject({ status: 409 });
      expect(await row(a.id)).toMatchObject({ status: 'deleting' });
      expect(world.images.some((i) => i.id === a.imageId)).toBe(true);
      expect(await del(who, a.id, { fromRun: true })).toMatchObject({ status: 'deleted' });
      expect(world.images).toEqual([]);
      expect(Number((await admin.query('SELECT count(*) AS n FROM machine_snapshots WHERE server_id = $1 AND deleted_at IS NULL', [a.id])).rows[0].n)).toBe(0);
    });

    it('Delete refuses a machine that is starting or has an unfinished job, and deletes no snapshot a live park or start still needs', async () => {
      const who = await owner();
      const a = await parked(who);
      world.requests.length = 0;
      await admin.query('UPDATE managed_servers SET status = $2 WHERE id = $1', [a.id, 'starting']);
      await expect(del(who, a.id)).rejects.toMatchObject({ status: 409, code: 'park_in_progress' });
      await admin.query('UPDATE managed_servers SET status = $2 WHERE id = $1', [a.id, 'parked']);
      await admin.query(`INSERT INTO machine_park_jobs (account_id, server_id, direction, step, prior_status, created_by) VALUES ($1, $2, 'unpark', 'pausing', 'ready', $3)`, [who.accountId, a.id, who.userId]);
      await expect(del(who, a.id)).rejects.toMatchObject({ status: 409, code: 'park_in_progress' });
      expect(world.requests.filter((r) => r.method !== 'GET')).toEqual([]);
      expect(world.images.some((i) => i.id === a.imageId)).toBe(true);
      expect((await admin.query('SELECT deleted_at FROM machine_snapshots WHERE server_id = $1', [a.id])).rows.every((r) => r.deleted_at === null)).toBe(true);
    });

    it('another account cannot delete this machine or its snapshots, with or without row security', async () => {
      const who = await owner();
      const other = await owner();
      const a = await parked(who);
      for (const pool of [appUserPool, adminPool]) {
        await expect(deleteManagedServer({ pool, principal: other }, a.id, { removeProjects: false })).rejects.toMatchObject({ status: 404 });
      }
      expect(world.images.some((i) => i.id === a.imageId)).toBe(true);
      expect(imageWrites()).toHaveLength(0);
    });

    it('the sweep records an image with our park labels that no row and no open job holds, and calls no delete; tracked, in-flight and foreign images are left out', async () => {
      const who = await owner();
      const a = await parked(who);
      const open = randomUUID();
      world.images.push(
        image(7100, { 'fx-park-id': randomUUID(), 'fx-server-id': randomUUID(), 'fx-account': who.accountId }), // ours, no machine row, no snapshot row
        image(7101, { 'fx-server-id': a.id }), // no park label: not one of the park's images
        image(7102, { team: 'other' }),
        image(7103, { 'fx-park-id': open, 'fx-server-id': a.id }), // a park in flight
      );
      await admin.query(`INSERT INTO machine_park_jobs (account_id, server_id, direction, step, prior_status, created_by, park_id) VALUES ($1, $2, 'park', 'snapshotting', 'ready', $3, $4)`, [who.accountId, a.id, who.userId, open]);
      world.requests.length = 0;
      const credId = (await row(a.id)).credential_id;
      expect(await sweepOrphans(ctxOf(who), credId)).toEqual({ orphaned: 0, deleted: 0 });
      expect((await orphans(who.accountId)).map((o) => o.provider_image_id)).toEqual(['7100']);
      expect(Object.keys((await orphans(who.accountId))[0].labels).sort()).toEqual(['fx-park-id', 'fx-server-id']);
      expect(world.requests.filter((r) => r.method !== 'GET')).toEqual([]);
      expect(world.images).toHaveLength(5);
      await sweepOrphans(ctxOf(who), credId);
      expect(await orphans(who.accountId)).toHaveLength(1);
      // the image is later tracked by a row, and another one is deleted by the person: both rows go
      world.images.push(image(7104, { 'fx-park-id': randomUUID(), 'fx-server-id': a.id, 'fx-account': who.accountId }));
      await sweepOrphans(ctxOf(who), credId);
      expect((await orphans(who.accountId)).map((o) => o.provider_image_id)).toEqual(['7100', '7104']);
      await admin.query('INSERT INTO machine_snapshots (account_id, server_id, park_id, provider_image_id, size_bytes) VALUES ($1, $2, $3, $4, 1400000000)', [who.accountId, a.id, randomUUID(), '7104']);
      world.images.splice(world.images.findIndex((i) => i.id === 7100), 1);
      await sweepOrphans(ctxOf(who), credId);
      expect(await orphans(who.accountId)).toEqual([]);
    });

    it('a sweep writes only its own account\'s rows, whatever the other account\'s sweep found in the same project', async () => {
      const who = await owner();
      const other = await owner();
      world.images.push(image(7200, { 'fx-park-id': randomUUID(), 'fx-server-id': randomUUID(), 'fx-account': who.accountId }));
      const credOf = async (accountId: string) => (await admin.query('SELECT id FROM machine_provider_credentials WHERE account_id = $1', [accountId])).rows[0].id;
      await sweepOrphans(ctxOf(who), await credOf(who.accountId));
      expect((await orphans(who.accountId)).map((o) => o.provider_image_id)).toEqual(['7200']);
      expect(await orphans(other.accountId)).toEqual([]);
      world.images.length = 0;
      await sweepOrphans(ctxOf(other), await credOf(other.accountId));
      expect((await orphans(who.accountId)).map((o) => o.provider_image_id)).toEqual(['7200']);
    });

    it('the status worker makes no request for a machine that is parking, parked, starting or park_failed', async () => {
      const who = await owner();
      const a = await parked(who);
      world.requests.length = 0;
      for (const status of ['parking', 'parked', 'starting', 'park_failed']) {
        await admin.query('UPDATE managed_servers SET status = $2 WHERE id = $1', [a.id, status]);
        expect(await advanceServer(ctxOf(who), a.id), status).toMatchObject({ final: true, status });
      }
      expect(world.requests).toEqual([]);
    });
  });
});
