import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { signMachineJob, type MachineJob } from '@fulcrumaxe/runner-protocol';
import { createPool } from '@fx/db/src/pool.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { connectHetznerCredential, machineKekSource } from '@fx/model-connection';
import { HELLO_PATH, REGISTER_PATH, placeProject, registerRunner, runnerHello, toResponse, type RunnerCloudDeps } from '@fx/runner-cloud';
import { createHetznerCredentialProbe } from '../../hetzner/src/index.js';
import { newWorld, startStrictHetzner, type FakeWorld, type StrictHetzner } from '../../hetzner/test/helpers/strictHetzner.js';
import { newKey, signed, ORIGIN, type TestKey } from '../../runner-cloud/test/helpers.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { machineServerDeps, type PriceTriple, type ServerCtx } from '../src/machines/servers.js';
import { advancePark, cancelPark, retryPark } from '../src/machines/park.js';
import { configureErrorReporter } from '@fx/telemetry';
import { throwawayPublicKey } from '../src/machines/ephemeralKey.js';
import { sweepOrphans } from '../src/machines/lifecycle.js';
import { advanceUnpark, cancelUnpark, retryUnpark, requestUnpark, unparkHooks } from '../src/machines/unpark.js';
import { seedAccountWithMember } from './helpers/seed.js';
import { lockEngineQuantity } from '@fx/core/src/onboarding/liveEngines.js';
import { withTenant } from '@fx/db/src/withTenant.js';
import { insertRunner } from '@fx/db/test/helpers/runnerFixtures.js';

const offered = vi.hoisted(() => ({ v: true }));
vi.mock('@fx/billing', async (orig) => ({ ...(await orig<typeof import('@fx/billing')>()), enginePlanOffered: () => offered.v }));

const BASE = 'http://localhost/api/v1/machine-servers';
const LIVE: PriceTriple = { currency: 'EUR', hourly_gross: '0.0070', monthly_gross: '4.5101', ipv4_monthly_gross: '0.5950' };
const OLD_IP = '203.0.113.7';
const NEW_IP = '198.51.100.20';
type Who = { accountId: string; userId: string };
interface Reply { id: string; status: string; step: string; error: { code: string } }
interface Machine { id: string; runnerId: string; providerId: number }

/**
 * D#845 MC-6b1: start a parked machine again, through the real handler, a real database, the real register route and the strict Hetzner fake. Nothing here can reach the real Hetzner API or a real model. The worker is `advanceUnpark`
 * called by hand (the Workflow only sleeps between its looks), so a test can stop it at any step and read the rows and every request the fake saw. The machine's side (its boot, its registration, its hello) is played by the test.
 */
describe('machine servers: unpark', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  let fake: StrictHetzner;
  let world: FakeWorld;
  let started: Array<{ serverId: string; jobId: string }>;
  /** Everything the code could leak through: every log line (the error reporter's and the process's own streams) and every route response body. */
  let sink: string[];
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
    fake = await startStrictHetzner(world);
    started = [];
    sink = [];
    configureErrorReporter({ service: 'test', write: (line) => void sink.push(line) });
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void sink.push(a.map((x) => (x instanceof Error ? `${x.message} ${x.stack}` : String(x))).join(' ')));
    for (const stream of [process.stdout, process.stderr]) {
      const real = stream.write.bind(stream) as (...a: unknown[]) => boolean;
      vi.spyOn(stream, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => { sink.push(String(chunk)); return real(chunk, ...rest); }) as never);
    }
    offered.v = true;
    const kek = machineKekSource({ FX_MACHINE_KEK_V1: randomBytes(32).toString('base64') });
    let clock = Date.now();
    machineServerDeps.getKek = () => kek;
    machineServerDeps.getOrigin = () => ORIGIN;
    machineServerDeps.hetznerOptions = () => ({ maxRetries: 0, timeoutMs: 2000, sleep: async () => undefined, now: () => (clock += 1000), testTarget: { lookup: fake.lookup, port: fake.port, ca: fake.ca } });
    machineServerDeps.failRunnerLeases = async () => ({ runIds: [], complete: true });
    machineServerDeps.startPark = async () => undefined;
    machineServerDeps.startUnpark = async (a) => { started.push(a); };
    (world as FakeWorld & { token: string }).token = token;
  });
  afterEach(async () => {
    Object.assign(machineServerDeps, defaults);
    delete machineServerDeps.startPark;
    delete machineServerDeps.startUnpark;
    delete unparkHooks.beforeMove;
    delete unparkHooks.inRecord;
    vi.restoreAllMocks();
    configureErrorReporter({ service: 'app' });
    await fake.close();
  });

  const connect = async (who: Who) => {
    const token = (world as FakeWorld & { token: string }).token;
    await connectHetznerCredential({ pool: appUserPool, principal: who, kek: machineServerDeps.getKek(), probe: createHetznerCredentialProbe({ maxRetries: 0, testTarget: { lookup: fake.lookup, port: fake.port, ca: fake.ca } }) }, { token });
  };
  /** An owner of an account whose plan covers `quantity` engines. */
  async function owner(quantity = 1): Promise<Who> {
    const who = await seedAccountWithMember(admin, { role: 'owner' });
    await connect(who);
    await admin.query(`UPDATE accounts SET engine_quantity = $2, stripe_customer_id = $3, stripe_subscription_status = 'active' WHERE id = $1`, [who.accountId, quantity, `cus_${who.accountId}`]);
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
    const res = await handleApiRequest(new Request(`${BASE}${path}`, { method, headers: h }), appUserPool, platformOpsPool, ROUTES);
    sink.push(await res.clone().text());
    return res;
  }
  const ctxOf = (who: Who): ServerCtx => ({ pool: appUserPool, principal: who });
  const row = async (id: string) => (await admin.query('SELECT * FROM managed_servers WHERE id = $1', [id])).rows[0];
  const jobOf = async (id: string, direction = 'unpark') => (await admin.query('SELECT * FROM machine_park_jobs WHERE server_id = $1 AND direction = $2 ORDER BY created_at DESC LIMIT 1', [id, direction])).rows[0];
  const audit = async (accountId: string, action: string) => Number((await admin.query('SELECT count(*) AS n FROM audit_log WHERE account_id = $1 AND action = $2', [accountId, action])).rows[0].n);
  const writes = (re: RegExp) => world.requests.filter((r) => r.method !== 'GET' && re.test(r.path));
  const posts = () => writes(/^\/v1\/servers$/);
  const depsFor = (over: Partial<RunnerCloudDeps> = {}): RunnerCloudDeps => ({
    appUserPool, origin: ORIGIN, failRunnerLeases: async () => ({ runIds: [], complete: true }),
    engineCommandSigner: async () => ({ keyId: 'job-key-1', signMachineJob: (job: MachineJob) => signMachineJob(job, 'job-key-1', jobKeys.privateKey) }) as never, ...over,
  });
  /** A machine made through the real create and parked through the real park, so its snapshot, firewall and rows are what a park leaves. */
  async function parked(who: Who, o: { sshKey?: string; placed?: boolean } = {}): Promise<Machine & { repoId: string | null }> {
    await admin.query("DELETE FROM rate_limit_windows WHERE bucket_key LIKE 'session%'");
    const res = await handleApiRequest(new Request(BASE, { method: 'POST', headers: new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession(who)}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() }), body: JSON.stringify({ server_type: 'cx22', location: 'fsn1', quoted: LIVE }) }), appUserPool, platformOpsPool, ROUTES);
    expect(res.status).toBe(201);
    const id = ((await res.json()) as Reply).id;
    const k = newKey();
    const runnerId = randomUUID();
    await admin.query(`INSERT INTO runners (id, account_id, registered_by, public_key_jwk, jkt, credential_mode, last_seen_at) VALUES ($1, $2, $3, $4, $5, 'subscription', now())`, [runnerId, who.accountId, who.userId, JSON.stringify(k.jwk), k.jkt]);
    await admin.query(`UPDATE managed_servers SET runner_id = $2, status = 'ready', provider_ssh_key_id = $3 WHERE id = $1`, [id, runnerId, o.sshKey ?? null]);
    const server = world.servers[world.servers.length - 1]!;
    server.status = 'running';
    machineServerDeps.startPark = async () => undefined;
    expect((await call(who, 'POST', `/${id}/park`)).status).toBe(202);
    for (let i = 0; i < 40; i++) if ((await advancePark(ctxOf(who), depsFor(), id, (await jobOf(id, 'park')).id)).final) break;
    expect(await row(id)).toMatchObject({ status: 'parked' });
    let repoId: string | null = null;
    if (o.placed !== false) {
      repoId = randomUUID();
      await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, floor(random() * 2000000000)::bigint + 1, 'team', 'Acme', 'r1')`, [repoId, who.accountId]);
      await admin.query(`INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')`, [repoId, who.accountId, runnerId]);
    }
    world.requests.length = 0;
    return { id, runnerId, providerId: server.id as number, repoId };
  }
  const start = (who: Who, id: string) => call(who, 'POST', `/${id}/start`);
  const lookAt = async (who: Who, id: string) => advanceUnpark(ctxOf(who), depsFor(), id, (await jobOf(id)).id);
  /** Looks until the job is on `step` (or final); a look that fails the job stops too. */
  async function until(who: Who, id: string, step: string, max = 12): Promise<void> {
    for (let i = 0; i < max; i++) {
      const j = await jobOf(id);
      if (j.step === step || j.failed_step !== null || j.finished_at !== null) return;
      await lookAt(who, id);
    }
    throw new Error(`never reached ${step}: ${JSON.stringify(await jobOf(id))}`);
  }
  /** The link code, as the server's `user_data` carries it (the one place its plaintext is ever sent). */
  const secretOf = (): string => {
    const body = JSON.parse(posts().pop()!.body) as { user_data: string };
    return /fxrp_[A-Za-z0-9]{40}/.exec(body.user_data)![0];
  };
  const register = (secret: string, ip: string, key: TestKey = newKey()) => {
    const req = signed(key, REGISTER_PATH, { code: secret, public_key_jwk: key.jwk });
    return toResponse(() => registerRunner(depsFor({ maxRunners: () => 50 }), { ...req, headers: { ...req.headers, 'x-vercel-forwarded-for': ip }, clientIp: ip }));
  };
  const hello = (k: TestKey, signedIn = true) => toResponse(() => runnerHello(depsFor(), signed(k, HELLO_PATH, { protocol_version: 22, binary_version: '0.5.0', model_auth_present: signedIn, isolation: 'host_sandbox', capabilities: [], facts: { os: 'linux', arch: 'x64', mem_gb_bucket: 16, cpus: 8, sandbox_engine: 'os_sandbox' } })));
  const tokens = async (accountId: string) => (await admin.query(`SELECT * FROM runner_provisioning_tokens WHERE account_id = $1 AND purpose = 'unpark' ORDER BY created_at`, [accountId])).rows;
  /** The whole start, played to its end: the server boots, the runner registers from its address and is heard from. */
  async function startAll(who: Who, m: Machine, ip = world.nextIpv4 ?? OLD_IP): Promise<TestKey> {
    expect((await start(who, m.id)).status).toBe(202);
    await until(who, m.id, 'booting');
    world.servers[world.servers.length - 1]!.status = 'running';
    await until(who, m.id, 'registering');
    const k = newKey();
    expect((await register(secretOf(), ip, k)).status).toBe(201);
    await until(who, m.id, 'running');
    expect((await hello(k)).status).toBe(200);
    await lookAt(who, m.id);
    return k;
  }

  /** A start played to the point the new server's runner is registered and the job sits on `running`, not yet heard from; returns the runner's key. */
  async function toRunning(who: Who, id: string): Promise<TestKey> {
    expect((await start(who, id)).status).toBe(202);
    await until(who, id, 'booting');
    world.servers[world.servers.length - 1]!.status = 'running';
    await until(who, id, 'registering');
    const k = newKey();
    expect((await register(secretOf(), OLD_IP, k)).status).toBe(201);
    await until(who, id, 'running');
    return k;
  }
  const placedOn = async (repoId: string | null) => (await admin.query('SELECT runner_id FROM project_placements WHERE repo_id = $1', [repoId])).rows[0].runner_id;

  describe('the routes', () => {
    it('records the start, marks the row starting, writes one audit row and starts one worker; a second Start is 409', async () => {
      const who = await owner();
      const m = await parked(who);
      const res = await start(who, m.id);
      expect(res.status).toBe(202);
      expect(await res.json()).toMatchObject({ id: m.id, status: 'starting', step: 'creating' });
      expect(await row(m.id)).toMatchObject({ status: 'starting' });
      expect(await jobOf(m.id)).toMatchObject({ direction: 'unpark', step: 'creating', prior_status: 'parked', attempt: 1 });
      expect(await audit(who.accountId, 'machine.unpark_requested')).toBe(1);
      expect(started).toEqual([{ accountId: who.accountId, userId: who.userId, serverId: m.id, jobId: (await jobOf(m.id)).id }]);
      const again = await start(who, m.id);
      expect([again.status, ((await again.json()) as Reply).error.code]).toEqual([409, 'unpark_in_progress']);
      expect(started).toHaveLength(1);
      expect(world.requests.filter((r) => r.method !== 'GET')).toEqual([]);
    });

    it('refuses a server that is not parked, one that has no snapshot, and one with no firewall, with nothing written', async () => {
      const who = await owner();
      const running = await parked(who);
      await admin.query(`UPDATE managed_servers SET status = 'ready' WHERE id = $1`, [running.id]);
      const noSnap = await parked(who);
      await admin.query('UPDATE machine_snapshots SET deleted_at = now() WHERE server_id = $1', [noSnap.id]);
      const noFw = await parked(who);
      await admin.query('UPDATE managed_servers SET provider_firewall_id = NULL WHERE id = $1', [noFw.id]);
      const got = [];
      for (const s of [running, noSnap, noFw]) { const r = await start(who, s.id); got.push([r.status, ((await r.json()) as Reply).error.code]); }
      expect(got).toEqual([[409, 'server_not_parked'], [409, 'snapshot_missing'], [409, 'server_not_startable']]);
      expect(await jobOf(noFw.id)).toBeUndefined();
      expect(started).toEqual([]);
    });

    it('is 503 not_configured, with nothing written, when no worker can be started; a worker that fails to start undoes the job', async () => {
      const who = await owner();
      const m = await parked(who);
      delete machineServerDeps.startUnpark;
      const res = await start(who, m.id);
      expect([res.status, ((await res.json()) as Reply).error.code]).toEqual([503, 'not_configured']);
      expect(await jobOf(m.id)).toBeUndefined();
      machineServerDeps.startUnpark = async () => { throw new Error('queue down'); };
      expect((await start(who, m.id)).status).toBe(500);
      expect(await row(m.id)).toMatchObject({ status: 'parked' });
      expect(await jobOf(m.id)).toMatchObject({ outcome: 'cancelled' });
    });

    it('every route is owner or admin and session only: a member and an API token get 403/401, an anonymous caller 401', async () => {
      const who = await owner();
      const m = await parked(who);
      const member = await addMember(who.accountId, 'member');
      for (const path of ['start', 'start/cancel', 'start/retry']) {
        expect((await call(member, 'POST', `/${m.id}/${path}`)).status, path).toBe(403);
        expect((await call(null, 'POST', `/${m.id}/${path}`)).status, path).toBe(401);
        expect((await call(null, 'POST', `/${m.id}/${path}`, { authorization: `Bearer fxat_${'a'.repeat(40)}` })).status, path).toBe(401);
      }
      expect(await jobOf(m.id)).toBeUndefined();
    });

    it("answers 404 for another account's server on every route and changes nothing of it, even with row security out of the way", async () => {
      const a = await owner();
      const b = await owner();
      const m = await parked(a);
      await start(a, m.id);
      const before = await jobOf(m.id);
      for (const path of ['start', 'start/cancel', 'start/retry']) expect([(await call(b, 'POST', `/${m.id}/${path}`)).status, path]).toEqual([404, path]);
      // the admin pool bypasses row security: only the queries' own account predicate stands between account B and A's rows
      const bAsAdmin: ServerCtx = { pool: adminPool, principal: b };
      await expect(requestUnpark(bAsAdmin, m.id)).rejects.toMatchObject({ status: 404 });
      await admin.query(`UPDATE machine_park_jobs SET failed_step = 'creating', failure_code = 'x_failed' WHERE server_id = $1`, [m.id]);
      await expect(retryUnpark(bAsAdmin, m.id)).rejects.toMatchObject({ status: 404 });
      await expect(cancelUnpark(bAsAdmin, m.id)).rejects.toMatchObject({ status: 404 });
      expect(await advanceUnpark(bAsAdmin, depsFor(), m.id, before.id)).toMatchObject({ final: true, step: 'none' });
      expect(await jobOf(m.id)).toMatchObject({ failed_step: 'creating', attempt: 1, cancel_requested_at: null });
      expect(await audit(b.accountId, 'machine.unpark_requested')).toBe(0);
      expect(started).toHaveLength(1);
      expect(world.requests.filter((r) => r.method !== 'GET')).toEqual([]);
    });

    it("keeps the park routes off an unpark job: a failed start is not a failed stop, and Stop's Retry and Cancel never touch it", async () => {
      const who = await owner();
      const m = await parked(who);
      await start(who, m.id);
      await admin.query(`UPDATE machine_park_jobs SET failed_step = 'creating', failure_code = 'x_failed' WHERE server_id = $1`, [m.id]);
      const before = await jobOf(m.id);
      await expect(retryPark(ctxOf(who), m.id)).rejects.toMatchObject({ code: 'park_not_failed' });
      await expect(cancelPark(ctxOf(who), m.id)).rejects.toMatchObject({ code: 'no_park' });
      expect(await advancePark(ctxOf(who), depsFor(), m.id, before.id)).toMatchObject({ final: true, step: 'none' });
      expect(await jobOf(m.id)).toEqual(before);
    });
  });

  describe('the spend fence', () => {
    it('refuses a start the plan does not cover, before anything is written or made: no plan, an ended plan, a hold, every unit in use', async () => {
      const cases: Array<[string, (who: Who) => Promise<void>, number, string]> = [
        ['no plan', (w) => admin.query(`UPDATE accounts SET engine_quantity = 0 WHERE id = $1`, [w.accountId]).then(() => undefined), 402, 'plan_required'],
        ['ended plan', (w) => admin.query(`UPDATE accounts SET subscription_ended_at = now() WHERE id = $1`, [w.accountId]).then(() => undefined), 402, 'plan_required'],
        ['hold', (w) => admin.query(`UPDATE accounts SET platform_hold_at = now() WHERE id = $1`, [w.accountId]).then(() => undefined), 402, 'account_held'],
        ['every unit in use', async (w) => {
          const other = randomUUID();
          const r2 = randomUUID();
          await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, floor(random() * 2000000000)::bigint + 1, 'team', 'Acme', 'r2')`, [other, w.accountId]);
          const k2 = newKey();
          await admin.query(`INSERT INTO runners (id, account_id, registered_by, public_key_jwk, jkt, credential_mode) VALUES ($1, $2, $3, $4, $5, 'subscription')`, [r2, w.accountId, w.userId, JSON.stringify(k2.jwk), k2.jkt]);
          await admin.query(`INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')`, [other, w.accountId, r2]);
        }, 402, 'engine_quantity'],
      ];
      for (const [name, set, status, code] of cases) {
        const who = await owner(1);
        const m = await parked(who);
        await set(who);
        world.requests.length = 0;
        const res = await start(who, m.id);
        expect([name, res.status, ((await res.json()) as Reply).error.code]).toEqual([name, status, code]);
        expect(await row(m.id)).toMatchObject({ status: 'parked' });
        expect(await jobOf(m.id)).toBeUndefined();
        expect(started).toEqual([]);
        expect(world.requests, name).toEqual([]);
      }
    });

    it("starts the last unit's own engine: a parked machine's placement is counted already, so one unit and one parked engine is covered", async () => {
      const who = await owner(1);
      const m = await parked(who);
      expect((await start(who, m.id)).status).toBe(202);
      // another machine's engine that is parked too does not use a unit either
      const w2 = await owner(1);
      const m2 = await parked(w2);
      const m3 = await parked(w2);
      expect((await start(w2, m2.id)).status).toBe(202);
      const res = await start(w2, m3.id);
      expect([res.status, ((await res.json()) as Reply).error.code]).toEqual([402, 'engine_quantity']);
    });

    it('checks again straight before the create: a plan that ended after the request makes the job fail with no server made', async () => {
      const who = await owner(1);
      const m = await parked(who);
      expect((await start(who, m.id)).status).toBe(202);
      await admin.query(`UPDATE accounts SET subscription_ended_at = now() WHERE id = $1`, [who.accountId]);
      await until(who, m.id, 'booting');
      expect(await jobOf(m.id)).toMatchObject({ failed_step: 'creating', failure_code: 'plan_required' });
      expect(await row(m.id)).toMatchObject({ status: 'parked', failure_code: 'plan_required' });
      expect(posts()).toHaveLength(0);
      expect(await tokens(who.accountId)).toHaveLength(0);
    });

    it('fences the final move too: a start that failed at running, whose unit another machine took, cannot go live on Retry', async () => {
      const who = await owner(1);
      const a = await parked(who);
      const b = await parked(who);
      const k = await toRunning(who, a.id);
      await admin.query(`UPDATE machine_park_jobs SET step_at = now() - interval '11 minutes' WHERE server_id = $1`, [a.id]);
      await lookAt(who, a.id);
      expect(await jobOf(a.id)).toMatchObject({ failed_step: 'running', failure_code: 'engine_not_heard' });
      // A reads parked again, so its engine uses no unit and B's start is covered
      expect((await start(who, b.id)).status).toBe(202);
      expect((await call(who, 'POST', `/${a.id}/start/retry`)).status).toBe(202);
      expect((await hello(k)).status).toBe(200);
      await lookAt(who, a.id);
      expect(await jobOf(a.id)).toMatchObject({ failed_step: 'running', failure_code: 'engine_quantity', outcome: null });
      expect(await row(a.id)).toMatchObject({ status: 'parked', runner_id: a.runnerId, failure_code: 'engine_quantity' });
      expect(await placedOn(a.repoId)).toBe(a.runnerId);
      expect(await row(b.id)).toMatchObject({ status: 'starting' });
      expect(await audit(who.accountId, 'machine.unpark_completed')).toBe(0);
    });

    /** FU-369: a transaction that takes the shared engine count lock (the key every counting path takes) and, when given, writes the new quantity before it commits. */
    async function quantityChange(accountId: string, quantity: number | null, hold: Promise<void> = Promise.resolve()): Promise<string> {
      const c = await adminPool.connect();
      try {
        await c.query('BEGIN');
        await lockEngineQuantity(c, accountId);
        await hold;
        await c.query('UPDATE accounts SET engine_quantity = COALESCE($2, engine_quantity + 1) WHERE id = $1', [accountId, quantity]);
        await c.query('COMMIT');
        return 'ok';
      } catch (e) {
        await c.query('ROLLBACK').catch(() => undefined);
        return (e as { code?: string }).code ?? String(e);
      } finally {
        c.release();
      }
    }

    it("takes the shared engine count lock in the final move: a quantity drop that holds it makes the move wait, and the move then sees the drop", async () => {
      const who = await owner(2);
      const m = await parked(who);
      const k = await toRunning(who, m.id);
      expect((await hello(k)).status).toBe(200);
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const drop = quantityChange(who.accountId, 0, gate);
      await new Promise((r) => setTimeout(r, 300));
      let done = false;
      const look = lookAt(who, m.id).finally(() => { done = true; });
      await new Promise((r) => setTimeout(r, 600));
      expect(done).toBe(false);
      expect(await audit(who.accountId, 'machine.unpark_completed')).toBe(0);
      release();
      expect(await drop).toBe('ok');
      await look;
      expect(await jobOf(m.id)).toMatchObject({ failed_step: 'running', failure_code: 'plan_required', outcome: null });
      expect(await row(m.id)).toMatchObject({ status: 'parked', runner_id: m.runnerId });
      expect(await audit(who.accountId, 'machine.unpark_completed')).toBe(0);
    });

    it('does not deadlock with a placement and a quantity change: the final move, a placement and a raise run together, repeatedly', async () => {
      const codes: string[] = [];
      for (let i = 0; i < 4; i++) {
        const who = await owner(3);
        const m = await parked(who);
        const k = await toRunning(who, m.id);
        expect((await hello(k)).status).toBe(200);
        const second = await insertRunner(admin, who.accountId, who.userId, {});
        await admin.query('UPDATE runners SET protocol_version = 22, model_auth_present = true, last_seen_at = now() WHERE id = $1', [second]);
        await admin.query("INSERT INTO runner_facts (runner_id, account_id, os, arch, mem_gb_bucket, cpus, sandbox_engine, host_mem_avail_mb, host_disk_free_mb, host_setups_running, host_load_at) VALUES ($1, $2, 'linux', 'x64', 16, 8, 'microvm', 9000, 50000, 0, now())", [second, who.accountId]);
        const repo2 = randomUUID();
        await admin.query("INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, floor(random() * 2000000000)::bigint + 1, 'team', 'Acme', 'r2')", [repo2, who.accountId]);
        const place = (): Promise<string> =>
          withTenant(appUserPool, who.accountId, who.userId, (c) => placeProject(c, { accountId: who.accountId, userId: who.userId }, { repoId: repo2, runnerId: second })).then(() => 'ok', (e: { code?: string }) => e.code ?? String(e));
        const move = (): Promise<string> => lookAt(who, m.id).then(() => 'ok', (e: { code?: string }) => e.code ?? String(e));
        codes.push(...(await Promise.all([move(), place(), quantityChange(who.accountId, null)])));
        expect(await jobOf(m.id)).toMatchObject({ outcome: 'unparked' });
      }
      expect(codes.filter((c) => c === '40P01' || c === '40001')).toEqual([]);
    });

    it('fences the final move: a plan that ended while the server booted and registered does not go live', async () => {
      const who = await owner(1);
      const m = await parked(who);
      const k = await toRunning(who, m.id);
      expect((await hello(k)).status).toBe(200);
      await admin.query(`UPDATE accounts SET subscription_ended_at = now() WHERE id = $1`, [who.accountId]);
      await lookAt(who, m.id);
      expect(await jobOf(m.id)).toMatchObject({ failed_step: 'running', failure_code: 'plan_required', outcome: null });
      expect(await row(m.id)).toMatchObject({ status: 'parked', runner_id: m.runnerId });
      expect(await placedOn(m.repoId)).toBe(m.runnerId);
      expect(await audit(who.accountId, 'machine.unpark_completed')).toBe(0);
    });
  });

  describe('the steps', () => {
    it('starts a machine from its snapshot with the stored shape, and brings the engine back on the same row: runner, placement and status in one move at the end', async () => {
      const who = await owner();
      const m = await parked(who, { sshKey: '77' });
      const park = await row(m.id);
      const image = world.images[0]!.id as number;
      world.nextIpv4 = NEW_IP; // P-18: the machine comes back at another address
      expect((await start(who, m.id)).status).toBe(202);
      await until(who, m.id, 'booting');
      const body = JSON.parse(posts()[0]!.body) as Record<string, unknown>;
      expect(body).toMatchObject({ image, server_type: park.server_type, location: park.location, name: park.name, ssh_keys: [77], firewalls: [{ firewall: Number(park.provider_firewall_id) }], public_net: { enable_ipv4: true, enable_ipv6: false } });
      expect(body.labels).toMatchObject({ 'fx-server': m.id, 'fx-park-id': (await jobOf(m.id)).park_id, 'fx-unpark-attempt': '1' });
      expect(await row(m.id)).toMatchObject({ status: 'starting', public_ipv4: NEW_IP, provider_server_id: String(world.servers[0]!.id) });
      expect(await jobOf(m.id)).toMatchObject({ new_provider_server_id: String(world.servers[0]!.id), new_server_ipv4: NEW_IP });
      const [t] = await tokens(who.accountId);
      expect(Number(t.expires_at) - Number(t.created_at)).toBe(600_000);
      expect(t.allowed_repo_ids).toEqual([]);
      world.servers[0]!.status = 'running';
      await until(who, m.id, 'registering');
      // nothing is keyed to the old address: a registration from it is refused and the code stays usable
      expect((await register(secretOf(), OLD_IP)).body).toMatchObject({ error: { code: 'token_bound_elsewhere' } });
      expect((await tokens(who.accountId))[0].used_at).toBeNull();
      await lookAt(who, m.id);
      expect(await jobOf(m.id)).toMatchObject({ step: 'registering' });
      const k = newKey();
      expect((await register(secretOf(), NEW_IP, k)).status).toBe(201);
      // single use: a second redemption of the same code, from the right address, is refused
      expect((await register(secretOf(), NEW_IP)).status).toBe(401);
      await until(who, m.id, 'running');
      // registered but not heard from: the machine is not eligible yet, and the engine's placement has not moved
      await lookAt(who, m.id);
      expect(await row(m.id)).toMatchObject({ status: 'starting', runner_id: m.runnerId });
      expect((await admin.query('SELECT runner_id FROM project_placements WHERE repo_id = $1', [m.repoId])).rows[0].runner_id).toBe(m.runnerId);
      expect((await hello(k)).status).toBe(200);
      await lookAt(who, m.id);
      const fin = await row(m.id);
      const newRunner = (await admin.query('SELECT runner_id FROM runner_provisioning_tokens WHERE id = $1', [(await jobOf(m.id)).unpark_token_id])).rows[0].runner_id;
      expect(fin).toMatchObject({ status: 'ready', runner_id: newRunner, public_ipv4: NEW_IP, failure_code: null, parked_from_server_id: null });
      expect(newRunner).not.toBe(m.runnerId);
      expect((await admin.query('SELECT runner_id FROM project_placements WHERE repo_id = $1', [m.repoId])).rows[0].runner_id).toBe(newRunner);
      expect((await admin.query('SELECT revoked_at FROM runners WHERE id = $1', [m.runnerId])).rows[0].revoked_at).not.toBeNull();
      expect(await jobOf(m.id)).toMatchObject({ outcome: 'unparked' });
      expect(await audit(who.accountId, 'machine.unpark_completed')).toBe(1);
      // the snapshot is kept (P-23) and was never touched
      expect(world.images).toHaveLength(1);
      expect(writes(/\/images/)).toEqual([]);
      expect(Number((await admin.query('SELECT count(*) AS n FROM machine_snapshots WHERE server_id = $1 AND deleted_at IS NULL', [m.id])).rows[0].n)).toBe(1);
      // the plaintext code is in the create request and nowhere in our rows
      const secret = secretOf();
      const dump = JSON.stringify([(await jobOf(m.id)), await row(m.id), (await admin.query('SELECT payload FROM audit_log WHERE account_id = $1', [who.accountId])).rows]);
      expect(dump).not.toContain(secret);
      expect(dump).not.toContain('fxrp_');
      // nor in any log line or route response body of the whole start
      expect(sink.join('\n')).not.toContain(secret);
      expect(sink.join('\n')).not.toContain('fxrp_');
    });

    it('registers only once the address is recorded: a code redeemed in the gap between the create and its record is refused', async () => {
      const who = await owner();
      const m = await parked(who);
      let gap: { status: number; body: unknown } | undefined;
      unparkHooks.beforeMove = async (step) => { if (step === 'creating' && gap === undefined) gap = await register(secretOf(), OLD_IP); };
      await start(who, m.id);
      await until(who, m.id, 'booting');
      expect(gap).toMatchObject({ status: 403, body: { error: { code: 'token_bound_elsewhere' } } });
      expect((await tokens(who.accountId))[0].used_at).toBeNull();
    });

    it('never records a server whose code was already used: the server is deleted at once and the job fails, so nothing billed is left untracked', async () => {
      const who = await owner();
      const m = await parked(who);
      unparkHooks.beforeMove = async (step) => { if (step === 'creating') await admin.query(`UPDATE runner_provisioning_tokens SET used_at = now() WHERE account_id = $1 AND purpose = 'unpark'`, [who.accountId]); };
      await start(who, m.id);
      await until(who, m.id, 'booting');
      expect(await jobOf(m.id)).toMatchObject({ failed_step: 'creating', failure_code: 'unpark_not_open', new_provider_server_id: null, new_server_ipv4: null });
      expect(world.servers).toHaveLength(0);
      expect(await row(m.id)).toMatchObject({ status: 'parked', provider_server_id: null, public_ipv4: null });
    });

    it('makes exactly one server when the look fails between the create and its record, and Retry adopts it by its labels without a second code', async () => {
      const who = await owner();
      const m = await parked(who);
      let killed = false;
      unparkHooks.beforeMove = async (step) => { if (step === 'creating' && !killed) { killed = true; throw new Error('worker died'); } };
      await start(who, m.id);
      await until(who, m.id, 'booting');
      expect(await jobOf(m.id)).toMatchObject({ failed_step: 'creating', failure_code: 'unpark_step_failed', new_provider_server_id: null });
      expect(world.servers).toHaveLength(1);
      expect((await call(who, 'POST', `/${m.id}/start/retry`)).status).toBe(202);
      await until(who, m.id, 'booting');
      expect(posts()).toHaveLength(1);
      expect(world.servers).toHaveLength(1);
      expect(await jobOf(m.id)).toMatchObject({ step: 'booting', new_provider_server_id: String(world.servers[0]!.id) });
      expect((await tokens(who.accountId)).filter((t) => t.used_at === null && t.revoked_at === null)).toHaveLength(1);
    });

    describe('the SSH key (Hetzner emails a root password to a server made without one)', () => {
      const keyRequests = () => world.requests.filter((r) => /^\/v1\/ssh_keys/.test(r.path));
      const seedKey = (who: Who, serverId: string, name: string, id: number): void => {
        world.sshKeys.push({ id, name, fingerprint: `fp:${id}`, public_key: throwawayPublicKey(), labels: { 'fx-managed': '1', 'fx-server': serverId, 'fx-account': who.accountId, 'fx-ephemeral-key': '1' }, created: '2026-01-01T00:00:00+00:00' });
      };
      const cred = async (who: Who) => (await admin.query('SELECT id FROM machine_provider_credentials WHERE account_id = $1', [who.accountId])).rows[0].id as string;

      it('with no key chosen, makes a throwaway key for the create, uses it, deletes it, and the private half appears nowhere', async () => {
        const who = await owner();
        const m = await parked(who);
        await start(who, m.id);
        await until(who, m.id, 'booting');
        const made = keyRequests().filter((r) => r.method === 'POST');
        expect(made).toHaveLength(1);
        const keyBody = JSON.parse(made[0]!.body) as { name: string; public_key: string; labels: Record<string, string> };
        const job = await jobOf(m.id);
        expect(keyBody.name).toBe(`fx-unpark-${job.park_id}-1`);
        expect(keyBody.public_key.startsWith('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA')).toBe(true);
        expect(keyBody.labels).toEqual({ 'fx-managed': '1', 'fx-server': m.id, 'fx-account': who.accountId, 'fx-ephemeral-key': '1', 'fx-park-id': job.park_id });
        const body = JSON.parse(posts()[0]!.body) as { ssh_keys: number[] };
        expect(body.ssh_keys).toHaveLength(1);
        const order = world.requests.filter((r) => r.method !== 'GET' && /^\/v1\/(ssh_keys|servers)/.test(r.path)).map((r) => `${r.method} ${r.path.split('/')[2]}`);
        expect(order).toEqual(['POST ssh_keys', 'POST servers', 'DELETE ssh_keys']);
        expect(world.sshKeys).toEqual([]);
        expect(JSON.stringify([world.requests, await row(m.id), job, sink])).not.toMatch(/PRIVATE KEY|BEGIN OPENSSH|MC4CAQAw/);
      });

      it('with a key chosen, uses it and makes no throwaway key', async () => {
        const who = await owner();
        const m = await parked(who, { sshKey: '77' });
        await start(who, m.id);
        await until(who, m.id, 'booting');
        expect(keyRequests().filter((r) => r.method !== 'GET')).toEqual([]);
        expect((JSON.parse(posts()[0]!.body) as { ssh_keys: number[] }).ssh_keys).toEqual([77]);
      });

      it('a failed create leaves no key behind', async () => {
        const who = await owner();
        const m = await parked(who);
        world.failNext.push({ method: 'POST', path: '/servers', status: 412, code: 'resource_unavailable' });
        await start(who, m.id);
        await until(who, m.id, 'booting');
        expect(await jobOf(m.id)).toMatchObject({ failed_step: 'creating', failure_code: 'hetzner_resource_unavailable' });
        expect(keyRequests().filter((r) => r.method === 'POST')).toHaveLength(1);
        expect(world.sshKeys).toEqual([]);
      });

      it('a retried attempt finds the key of that attempt instead of making a second', async () => {
        const who = await owner();
        const m = await parked(who);
        await start(who, m.id);
        const job = await jobOf(m.id);
        seedKey(who, m.id, `fx-unpark-${job.park_id}-1`, 9001); // an earlier look of this attempt made it, then died before the create
        await until(who, m.id, 'booting');
        expect(keyRequests().filter((r) => r.method === 'POST')).toEqual([]);
        expect((JSON.parse(posts()[0]!.body) as { ssh_keys: number[] }).ssh_keys).toEqual([9001]);
        expect(world.sshKeys).toEqual([]);
      });

      it('the sweep never deletes the key while the machine is starting, and does once the start is over', async () => {
        const who = await owner();
        const m = await parked(who);
        await start(who, m.id);
        seedKey(who, m.id, 'fx-unpark-mid', 9002);
        const swept = await sweepOrphans(ctxOf(who), await cred(who));
        expect(swept).toEqual({ orphaned: 0, deleted: 0 });
        expect(world.sshKeys.map((k) => k.id)).toEqual([9002]);
        await admin.query(`UPDATE managed_servers SET status = 'parked' WHERE id = $1`, [m.id]);
        await sweepOrphans(ctxOf(who), await cred(who));
        expect(world.sshKeys).toEqual([]);
      });
    });

    it('holds one outstanding code per open job through a failed create and a Retry, and the first code is revoked', async () => {
      const who = await owner();
      const m = await parked(who);
      world.failNext.push({ method: 'POST', path: '/servers', status: 412, code: 'resource_unavailable' });
      await start(who, m.id);
      await until(who, m.id, 'booting');
      expect(await jobOf(m.id)).toMatchObject({ failed_step: 'creating', failure_code: 'hetzner_resource_unavailable' });
      expect(await row(m.id)).toMatchObject({ status: 'parked', failure_code: 'hetzner_resource_unavailable' });
      expect(writes(/\/images/)).toEqual([]);
      expect((await call(who, 'POST', `/${m.id}/start/retry`)).status).toBe(202);
      expect(await row(m.id)).toMatchObject({ status: 'starting', failure_code: null });
      await until(who, m.id, 'booting');
      const live = (await tokens(who.accountId)).filter((t) => t.used_at === null && t.revoked_at === null);
      expect(live).toHaveLength(1);
      expect(live[0].id).toBe((await jobOf(m.id)).unpark_token_id);
      expect((await tokens(who.accountId)).filter((t) => t.revoked_at !== null)).toHaveLength(1);
      expect(posts()).toHaveLength(2);
      expect(world.servers).toHaveLength(1);
    });

    it("mints each job's own link code: a second mint for a job that holds a live code is refused, and another job's code never blocks", async () => {
      const who = await owner(2);
      const m1 = await parked(who);
      const m2 = await parked(who);
      await start(who, m1.id);
      await until(who, m1.id, 'booting');
      await start(who, m2.id);
      await until(who, m2.id, 'booting');
      const [j1, j2] = [await jobOf(m1.id), await jobOf(m2.id)];
      expect(j1.unpark_token_id).not.toBeNull();
      expect(j2.unpark_token_id).not.toBeNull();
      expect(j1.unpark_token_id).not.toBe(j2.unpark_token_id);
      expect((await tokens(who.accountId)).filter((t) => t.used_at === null && t.revoked_at === null)).toHaveLength(2);
      // The caller passed each job's id: the definer now refuses a further mint for either job, and the code each job holds is the one bound to it.
      const mint = (job: string) => withTenant(appUserPool, who.accountId, who.userId, (c) => c.query('SELECT * FROM runner_provisioning_token_mint_unpark($1::uuid, $2)', [job, 'a'.repeat(64)]));
      await expect(mint(j1.id)).rejects.toMatchObject({ code: '53400' });
      await expect(mint(j2.id)).rejects.toMatchObject({ code: '53400' });
      expect(await jobOf(m1.id)).toMatchObject({ unpark_token_id: j1.unpark_token_id });
    });
    it('fails at creating with snapshot_missing, making nothing, when the snapshot was deleted at Hetzner; Cancel then leaves the machine parked', async () => {
      const who = await owner();
      const m = await parked(who);
      world.images.length = 0;
      await start(who, m.id);
      await until(who, m.id, 'booting');
      expect(await jobOf(m.id)).toMatchObject({ failed_step: 'creating', failure_code: 'snapshot_missing' });
      expect(await row(m.id)).toMatchObject({ status: 'parked', failure_code: 'snapshot_missing' });
      expect(posts()).toHaveLength(0);
      expect(writes(/\/images/)).toEqual([]);
      expect((await call(who, 'POST', `/${m.id}/start/cancel`)).status).toBe(202);
      await lookAt(who, m.id);
      expect(await jobOf(m.id)).toMatchObject({ outcome: 'cancelled' });
      expect(await row(m.id)).toMatchObject({ status: 'parked', failure_code: null });
      expect(await audit(who.accountId, 'machine.unpark_cancelled')).toBe(1);
    });

    it('goes back to parked when the server never boots, keeps it tracked, and Retry deletes it first and starts again from the same snapshot', async () => {
      const who = await owner();
      const m = await parked(who);
      await start(who, m.id);
      await until(who, m.id, 'booting');
      const first = world.servers[0]!.id as number;
      await admin.query(`UPDATE machine_park_jobs SET step_at = now() - interval '11 minutes' WHERE server_id = $1`, [m.id]);
      await lookAt(who, m.id);
      expect(await jobOf(m.id)).toMatchObject({ failed_step: 'booting', failure_code: 'boot_timed_out' });
      expect(await row(m.id)).toMatchObject({ status: 'parked', provider_server_id: String(first) });
      // tracked: Delete refuses while the job is open
      expect((await call(who, 'DELETE', `/${m.id}`)).status).toBe(409);
      expect((await call(who, 'POST', `/${m.id}/start/retry`)).status).toBe(202);
      await until(who, m.id, 'booting');
      expect(world.servers.map((s) => s.id)).not.toContain(first);
      expect(world.servers).toHaveLength(1);
      expect(writes(/^\/v1\/servers\/\d+$/).filter((r) => r.method === 'DELETE')).toHaveLength(1);
      expect(await jobOf(m.id)).toMatchObject({ attempt: 2, step: 'booting' });
      expect(world.servers[0]!.labels).toMatchObject({ 'fx-unpark-attempt': '2' });
      expect(writes(/\/images/)).toEqual([]);
    });

    it('Cancel deletes the new server, revokes its code and its runner, and leaves the snapshot and the placement as they were', async () => {
      const who = await owner();
      const m = await parked(who);
      await start(who, m.id);
      await until(who, m.id, 'booting');
      expect((JSON.parse(posts()[0]!.body) as { ssh_keys: number[] }).ssh_keys).toHaveLength(1); // the throwaway key, never none // a machine made without a key starts with none added
      world.servers[0]!.status = 'running';
      await until(who, m.id, 'registering');
      const k = newKey();
      expect((await register(secretOf(), OLD_IP, k)).status).toBe(201);
      const runner = (await admin.query('SELECT runner_id FROM runner_provisioning_tokens WHERE id = $1', [(await jobOf(m.id)).unpark_token_id])).rows[0].runner_id;
      expect((await call(who, 'POST', `/${m.id}/start/cancel`)).status).toBe(202);
      await lookAt(who, m.id);
      await lookAt(who, m.id);
      expect(world.servers).toHaveLength(0);
      expect((await admin.query('SELECT revoked_at FROM runners WHERE id = $1', [runner])).rows[0].revoked_at).not.toBeNull();
      expect(await row(m.id)).toMatchObject({ status: 'parked', provider_server_id: null, public_ipv4: null, runner_id: m.runnerId });
      expect((await admin.query('SELECT runner_id FROM project_placements WHERE repo_id = $1', [m.repoId])).rows[0].runner_id).toBe(m.runnerId);
      expect(world.images).toHaveLength(1);
      expect(writes(/\/images/)).toEqual([]);
      expect(await jobOf(m.id)).toMatchObject({ outcome: 'cancelled' });
    });

    it('moves nothing when the move cannot be made whole: a project placed on the new runner meanwhile fails the job and leaves the old placement and status', async () => {
      const who = await owner(2);
      const m = await parked(who);
      await start(who, m.id);
      await until(who, m.id, 'booting');
      world.servers[0]!.status = 'running';
      await until(who, m.id, 'registering');
      const k = newKey();
      await register(secretOf(), OLD_IP, k);
      await until(who, m.id, 'running');
      await hello(k);
      const newRunner = (await admin.query('SELECT runner_id FROM runner_provisioning_tokens WHERE id = $1', [(await jobOf(m.id)).unpark_token_id])).rows[0].runner_id;
      const other = randomUUID();
      await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, floor(random() * 2000000000)::bigint + 1, 'team', 'Acme', 'r9')`, [other, who.accountId]);
      await admin.query(`INSERT INTO project_placements (repo_id, account_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')`, [other, who.accountId, newRunner]);
      await lookAt(who, m.id);
      expect(await jobOf(m.id)).toMatchObject({ failed_step: 'running', failure_code: 'placement_conflict', outcome: null });
      expect(await row(m.id)).toMatchObject({ status: 'parked', runner_id: m.runnerId });
      expect((await admin.query('SELECT runner_id FROM project_placements WHERE repo_id = $1', [m.repoId])).rows[0].runner_id).toBe(m.runnerId);
    });

    it('reads needs_claude_login when the machine says it is not signed in', async () => {
      const who = await owner();
      const m = await parked(who);
      await start(who, m.id);
      await until(who, m.id, 'booting');
      world.servers[0]!.status = 'running';
      await until(who, m.id, 'registering');
      const k = newKey();
      await register(secretOf(), OLD_IP, k);
      await until(who, m.id, 'running');
      await hello(k, false);
      await lookAt(who, m.id);
      expect(await row(m.id)).toMatchObject({ status: 'needs_claude_login' });
    });

    it('Retry after server_ambiguous is a new attempt: both servers of the old one are deleted first, and one new server is made', async () => {
      const who = await owner();
      const m = await parked(who);
      await start(who, m.id);
      await until(who, m.id, 'booting');
      world.servers.push({ ...world.servers[0]!, id: 987654, name: 'twin' });
      await admin.query(`UPDATE machine_park_jobs SET step = 'creating', substep = NULL, new_provider_server_id = NULL, new_server_ipv4 = NULL WHERE server_id = $1`, [m.id]);
      await lookAt(who, m.id);
      expect(await jobOf(m.id)).toMatchObject({ failed_step: 'creating', failure_code: 'server_ambiguous', attempt: 1 });
      expect((await call(who, 'POST', `/${m.id}/start/retry`)).status).toBe(202);
      await until(who, m.id, 'booting');
      expect(await jobOf(m.id)).toMatchObject({ attempt: 2, step: 'booting', failed_step: null });
      expect(world.servers).toHaveLength(1);
      expect(world.servers[0]!.labels).toMatchObject({ 'fx-unpark-attempt': '2' });
    });

    it('records the server on the job and on the machine in one transaction: a look that dies between the two leaves neither, and Retry records both', async () => {
      const who = await owner();
      const m = await parked(who);
      let killed = false;
      unparkHooks.inRecord = async () => { if (!killed) { killed = true; throw new Error('died between the two writes'); } };
      await start(who, m.id);
      await until(who, m.id, 'booting');
      expect(await jobOf(m.id)).toMatchObject({ failed_step: 'creating', new_provider_server_id: null, new_server_ipv4: null });
      expect(await row(m.id)).toMatchObject({ provider_server_id: null, public_ipv4: null });
      expect(world.servers).toHaveLength(1);
      expect((await call(who, 'POST', `/${m.id}/start/retry`)).status).toBe(202);
      await until(who, m.id, 'booting');
      const id = String(world.servers[0]!.id);
      expect(await jobOf(m.id)).toMatchObject({ new_provider_server_id: id });
      expect(await row(m.id)).toMatchObject({ provider_server_id: id });
      expect(world.servers).toHaveLength(1);
    });

    it('a server whose best-effort delete failed is not forgotten: it keeps the managed labels, the sweep makes no second owner for it, and Cancel deletes it', async () => {
      const who = await owner();
      const m = await parked(who);
      unparkHooks.beforeMove = async (step) => { if (step === 'creating') await admin.query(`UPDATE runner_provisioning_tokens SET used_at = now() WHERE account_id = $1 AND purpose = 'unpark'`, [who.accountId]); };
      world.failNext.push({ method: 'DELETE', status: 500, code: 'server_error', skip: 1 }); // the first DELETE is the throwaway key
      await start(who, m.id);
      await until(who, m.id, 'booting');
      expect(await jobOf(m.id)).toMatchObject({ failed_step: 'creating', failure_code: 'unpark_not_open' });
      expect(world.servers).toHaveLength(1);
      expect(world.servers[0]!.labels).toMatchObject({ 'fx-server': m.id, 'fx-park-id': (await jobOf(m.id)).park_id });
      const cred = (await admin.query('SELECT id FROM machine_provider_credentials WHERE account_id = $1', [who.accountId])).rows[0].id as string;
      const swept = await sweepOrphans(ctxOf(who), cred);
      const listed = (await admin.query(`SELECT id, provider_server_id, status FROM managed_servers WHERE account_id = $1 AND provider_server_id = $2`, [who.accountId, String(world.servers[0]!.id)])).rows;
      // the sweep reads the server as the machine's own (its label names the row), so it makes no second owner for it: the open job tracks it, by the same labels
      expect(swept).toEqual({ orphaned: 0, deleted: 0 });
      expect(listed).toEqual([]);
      delete unparkHooks.beforeMove;
      expect((await call(who, 'POST', `/${m.id}/start/cancel`)).status).toBe(202);
      await lookAt(who, m.id);
      await lookAt(who, m.id);
      expect(world.servers).toHaveLength(0);
      expect(await jobOf(m.id)).toMatchObject({ outcome: 'cancelled' });
    });

    it('never leaks the link code through a log line, an error report or a response body: a worker that dies, a delete that fails, a failing create, a whole start', async () => {
      const who = await owner(3);
      const m1 = await parked(who);
      const m2 = await parked(who);
      const m3 = await parked(who);
      const seen = new Set<string>();
      const collect = () => { for (const r of world.requests) for (const x of r.body.matchAll(/fxrp_[A-Za-z0-9]{40}/g)) seen.add(x[0]); };
      // 1. the worker dies after the create (an error report), then Retry carries the whole start to the end
      let killed = false;
      unparkHooks.beforeMove = async (step) => { if (step === 'creating' && !killed) { killed = true; throw new Error('worker died'); } };
      await start(who, m1.id);
      await until(who, m1.id, 'booting');
      expect((await call(who, 'POST', `/${m1.id}/start/retry`)).status).toBe(202);
      await until(who, m1.id, 'booting');
      world.servers[world.servers.length - 1]!.status = 'running';
      await until(who, m1.id, 'registering');
      const k = newKey();
      collect();
      expect((await register([...seen][0]!, OLD_IP, k)).status).toBe(201);
      await until(who, m1.id, 'running');
      await hello(k);
      await lookAt(who, m1.id);
      expect(await row(m1.id)).toMatchObject({ status: 'ready' });
      collect();
      // 2. a code used before the record, and the delete of the unrecorded server fails (an error report)
      unparkHooks.beforeMove = async (step) => { if (step === 'creating') await admin.query(`UPDATE runner_provisioning_tokens SET used_at = now() WHERE account_id = $1 AND purpose = 'unpark' AND used_at IS NULL AND revoked_at IS NULL`, [who.accountId]); };
      world.failNext.push({ method: 'DELETE', status: 500, code: 'server_error' });
      await start(who, m2.id);
      await until(who, m2.id, 'booting');
      expect(await jobOf(m2.id)).toMatchObject({ failure_code: 'unpark_not_open' });
      collect();
      // 3. a create the provider refuses (a 4xx from the create), then Cancel
      delete unparkHooks.beforeMove;
      world.failNext.push({ method: 'POST', path: '/servers', status: 412, code: 'resource_unavailable' });
      await start(who, m3.id);
      await until(who, m3.id, 'booting');
      expect(await jobOf(m3.id)).toMatchObject({ failure_code: 'hetzner_resource_unavailable' });
      await call(who, 'POST', `/${m3.id}/start/cancel`);
      await lookAt(who, m3.id);
      collect();
      expect(seen.size).toBeGreaterThanOrEqual(3);
      expect(sink.some((l) => l.includes('error.reported'))).toBe(true);
      const all = sink.join('\n');
      for (const code of seen) expect(all).not.toContain(code);
      expect(all).not.toContain('fxrp_');
    });

    it('D#587: a start made with a staging bypass carries it in the new server\'s user_data (a root-only 0600 file outside the service-account home, so outside any link it could plant) and nowhere else; a start without one carries none', async () => {
      const BYPASS = 'Zq9Xw7Lm3Np5Rt1Vb8Kd2Hs6Jf4Gc0Ya';
      const who = await owner();
      const m = await parked(who);
      await startAll(who, m);
      const off = JSON.parse(posts().pop()!.body) as { user_data: string };
      expect(off.user_data).not.toMatch(/bypass|protection/i);

      const who2 = await owner();
      const m2 = await parked(who2);
      machineServerDeps.getProtectionBypass = () => BYPASS;
      const seen: string[] = [];
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((n) => vi.spyOn(console, n).mockImplementation((...a: unknown[]) => { seen.push(a.map(String).join(' ')); }));
      try { await startAll(who2, m2); } finally { for (const s of spies) s.mockRestore(); delete machineServerDeps.getProtectionBypass; }
      const body = JSON.parse(posts().pop()!.body) as { user_data: string; labels: unknown };
      const cfg = JSON.parse(body.user_data.slice('#cloud-config\n'.length)) as { write_files: Array<{ path: string; owner: string; permissions: string; content: string }> };
      expect(cfg.write_files.filter((f) => f.content.includes(BYPASS))).toEqual([{ path: '/root/.fx-unpark-bypass', owner: 'root:root', permissions: '0600', content: BYPASS }]);
      expect(JSON.stringify(body.labels)).not.toContain(BYPASS);
      const dump = JSON.stringify([world.requests.filter((r) => !(r.method === 'POST' && r.path === '/v1/servers')), await row(m2.id), await jobOf(m2.id), seen, sink]);
      expect(dump).not.toContain(BYPASS);
    });

    it('plays the whole start end to end through startAll, with the engine count unchanged', async () => {
      const who = await owner();
      const m = await parked(who);
      await startAll(who, m);
      expect(await row(m.id)).toMatchObject({ status: 'ready' });
      expect(Number((await admin.query('SELECT count(*) AS n FROM project_placements WHERE account_id = $1', [who.accountId])).rows[0].n)).toBe(1);
    });
  });
});
