import { forgeIntake } from "@fx/db/src/forgeIntake.js";
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { connectHetznerCredential, machineKekSource } from '@fx/model-connection';
import { configureErrorReporter } from '@fx/telemetry';
import { createHetznerCredentialProbe } from '../../hetzner/src/index.js';
import { TEST_SSH_KEY_ID, newWorld, seedSshKey, startStrictHetzner, type FakeWorld, type StrictHetzner } from '../../hetzner/test/helpers/strictHetzner.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { machineServerDeps, withHetznerClient, type PriceTriple } from '../src/machines/servers.js';
import { seedAccountWithMember } from './helpers/seed.js';

// These cases are about what the engine does; with nothing new taken (forgeIntake.ts) most could not begin.
forgeIntake.open = true;

/** One open token scope: a Hetzner client made inside it may be used until it closes, and never after. */
interface Scope { open: boolean }
const scopes = vi.hoisted(() => ({ current: [] as Array<{ open: boolean }>, calls: [] as string[], violations: [] as string[] }));

// The token readers are wrapped so the test knows exactly when each unseal scope closes. The real reader still runs (real seal, real audit row).
vi.mock('@fx/model-connection', async (importOriginal) => {
  const real = await importOriginal<typeof import('@fx/model-connection')>();
  const track = async <T>(run: () => Promise<T>): Promise<T> => {
    const scope: Scope = { open: true };
    scopes.current.push(scope);
    try { return await run(); } finally { scope.open = false; scopes.current.pop(); }
  };
  return {
    ...real,
    withHetznerToken: <T>(ctx: never, use: (token: string) => Promise<T>) => track(() => real.withHetznerToken(ctx, use)),
    withManagedServer: <T>(ctx: never, id: string, use: (token: string, s: never) => Promise<T>) => track(() => real.withManagedServer(ctx, id, use as never)),
  };
});

// A client is bound to the scope that was open when it was made. A call on it after that scope closed (or a client made with no scope open) is a violation, and throws.
vi.mock('@fx/hetzner', async (importOriginal) => {
  const real = await importOriginal<typeof import('@fx/hetzner')>();
  return {
    ...real,
    createHetznerClient: (opts: never) => {
      const inner = real.createHetznerClient(opts);
      const owner = scopes.current[scopes.current.length - 1];
      if (owner === undefined) scopes.violations.push('client made outside any token scope');
      // The real client is frozen, so the guard is a plain object that forwards every method.
      const guarded: Record<string, unknown> = {};
      for (const [name, v] of Object.entries(inner as unknown as Record<string, unknown>)) {
        guarded[name] = typeof v !== 'function' ? v : (...args: unknown[]) => {
          scopes.calls.push(name);
          if (owner === undefined || !owner.open) {
            scopes.violations.push(`${name} called after its token scope closed`);
            return Promise.reject(new Error(`client used after the token scope closed (${name})`));
          }
          return (v as (...a: unknown[]) => unknown)(...args);
        };
      }
      return guarded;
    },
  };
});

const BASE = 'http://localhost/api/v1/machine-servers';
const LIVE: PriceTriple = { currency: 'EUR', hourly_gross: '0.0070', monthly_gross: '4.5101', ipv4_monthly_gross: '0.5950' };
const newToken = (): string => randomBytes(48).toString('base64').replace(/[^A-Za-z0-9]/g, '').padEnd(64, 'x').slice(0, 64);

/** PH-1.12: a Hetzner client built from the unsealed token never outlives the unseal scope, in quote, create (and its undo), and delete. */
describe('machine servers: a Hetzner client never outlives the unsealed token', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  let fake: StrictHetzner;
  let world: FakeWorld;
  let token: string;
  const reported: string[] = [];
  const defaults = { ...machineServerDeps };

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
    await adminPool.end();
    await platformOpsPool.end();
    await appUserPool.end();
  });
  beforeEach(async () => {
    scopes.current.length = 0; scopes.calls.length = 0; scopes.violations.length = 0;
    token = newToken();
    reported.length = 0;
    configureErrorReporter({ service: 'test', write: (line) => void reported.push(line) });
    world = newWorld([token]);
    seedSshKey(world);
    fake = await startStrictHetzner(world);
    const kek = machineKekSource({ FX_MACHINE_KEK_V1: randomBytes(32).toString('base64') });
    machineServerDeps.getKek = () => kek;
    machineServerDeps.getOrigin = () => 'https://cloud.example.test';
    machineServerDeps.hetznerOptions = () => ({ maxRetries: 0, timeoutMs: 2000, sleep: async () => undefined, testTarget: { lookup: fake.lookup, port: fake.port, ca: fake.ca } });
  });
  afterEach(async () => {
    Object.assign(machineServerDeps, defaults);
    delete machineServerDeps.checkpoint;
    configureErrorReporter({ service: 'app' });
    await fake.close();
  });

  async function owner(): Promise<{ accountId: string; userId: string }> {
    const who = await seedAccountWithMember(admin, { role: 'owner' });
    await connectHetznerCredential({ pool: appUserPool, principal: who, kek: machineServerDeps.getKek(), probe: createHetznerCredentialProbe({ maxRetries: 0, testTarget: { lookup: fake.lookup, port: fake.port, ca: fake.ca } }) }, { token });
    return who;
  }
  async function call(who: { accountId: string; userId: string }, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    await admin.query("DELETE FROM rate_limit_windows WHERE bucket_key LIKE 'session%'");
    const h = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession(who)}`, ...headers });
    if (body !== undefined) h.set('content-type', 'application/json');
    return handleApiRequest(new Request(`${BASE}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), appUserPool, platformOpsPool, ROUTES);
  }
  const create = (who: { accountId: string; userId: string }, key: string) =>
    call(who, 'POST', '', { server_type: 'cx22', location: 'fsn1', ssh_key_id: TEST_SSH_KEY_ID, quoted: LIVE }, { 'idempotency-key': key });

  it('the guard itself works: a client used after its scope closed is refused and recorded', async () => {
    const who = await owner();
    let leaked: { getPricing: () => Promise<unknown> } | undefined;
    await withHetznerClient({ pool: appUserPool, principal: who }, async (c) => { leaked = c; });
    await expect(leaked!.getPricing()).rejects.toThrow(/after the token scope closed/);
    expect(scopes.violations).toEqual(['getPricing called after its token scope closed']);
  });

  it('quote and a successful create call Hetzner only inside the scope', async () => {
    const who = await owner();
    expect((await call(who, 'GET', '/quote?server_type=cx22&location=fsn1')).status).toBe(200);
    expect((await create(who, 'k-ok')).status).toBe(201);
    expect(scopes.calls).toEqual(expect.arrayContaining(['getPricing', 'createFirewall', 'createServer']));
    expect(scopes.violations).toEqual([]);
  });

  it('the undo of a failed create (the server and firewall deleted) also runs inside the scope', async () => {
    const who = await owner();
    machineServerDeps.checkpoint = (s) => { if (s === 'finalize') throw new Error('injected failure at finalize'); };
    expect((await create(who, 'k-undo')).status).toBe(500);
    expect(scopes.calls).toEqual(expect.arrayContaining(['createServer', 'deleteServer', 'deleteFirewall']));
    expect(world.servers).toEqual([]);
    expect(world.firewalls).toEqual([]);
    expect(scopes.violations).toEqual([]);
  });

  it('delete of a created server calls Hetzner only inside the scope', async () => {
    const who = await owner();
    const made = await create(who, 'k-del');
    expect(made.status).toBe(201);
    const id = ((await made.json()) as { id: string }).id;
    scopes.calls.length = 0;
    const res = await call(who, 'DELETE', `/${id}`);
    expect(res.status).toBeLessThan(300);
    expect(scopes.calls).toContain('deleteServer');
    expect(scopes.violations).toEqual([]);
  });

  describe('the undo itself fails (its final row update): the original error still wins', () => {
    const failing = (...steps: string[]): void => { machineServerDeps.checkpoint = (s) => { if (steps.includes(s)) throw new Error(`injected failure at ${s}`); }; };
    const unwindReports = () => reported.filter((l) => l.includes('machine_server.create_unwind_failed'));

    it('a 401 on the create still marks the credential invalid, reports the failed undo, and answers server_outcome_unknown', async () => {
      const who = await owner();
      world.failNext.push({ method: 'POST', path: '/servers', status: 401, code: 'unauthorized' });
      failing('unwind_record');
      const res = await create(who, 'k-401-unwind');
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: { code: 'server_outcome_unknown' } });
      expect((await admin.query(`SELECT status FROM machine_provider_credentials WHERE account_id = $1`, [who.accountId])).rows[0].status).toBe('invalid');
      expect(unwindReports()).toHaveLength(1);
      expect(scopes.violations).toEqual([]);
    });

    it('a failure after finalize, with the undo failing too, answers server_outcome_unknown and reports the undo', async () => {
      const who = await owner();
      failing('audit', 'unwind_record');
      const res = await create(who, 'k-audit-unwind');
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: { code: 'server_outcome_unknown' } });
      expect(unwindReports()).toHaveLength(1);
    });

    it('a failure before any server was sent, with the undo failing, still answers the original error (not outcome unknown)', async () => {
      const who = await owner();
      failing('server', 'unwind_record');
      const res = await create(who, 'k-server-unwind');
      expect(res.status).toBe(500);
      expect(JSON.stringify(await res.json())).not.toContain('server_outcome_unknown');
      expect(unwindReports()).toHaveLength(1);
    });
  });
});
