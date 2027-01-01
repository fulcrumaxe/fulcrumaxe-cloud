import { forgeIntake } from '@fx/db/src/forgeIntake.js';
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { withTenant } from '@fx/db/src/withTenant.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { connectHetznerCredential, machineKekSource } from '@fx/model-connection';
import { NODE_PIN } from '@fx/runner-cloud';
import { createHetznerCredentialProbe } from '../../hetzner/src/index.js';
import { newWorld, startStrictHetzner, type FakeWorld, type StrictHetzner } from '../../hetzner/test/helpers/strictHetzner.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { advanceServer, deleteManagedServer, sweepOrphans } from '../src/machines/lifecycle.js';
import { machineServerDeps } from '../src/machines/servers.js';
import { accountDeps } from '../src/routes/account.js';
import { PUBLIC_ADDRESS_KITS, publicAddressRefusal, sharesOurSite, workspacesSource } from '../src/machines/workspaces.js';
import { ACCOUNT_CONFIRM_NAME_SQL, requestAccountDeletion } from '@fx/billing';
import { netName } from '../src/machines/tunnel.js';
import { writeOffAddresses } from '../src/machines/writeOffAddresses.js';
import { grantLicence, regrantLicence, revokeLicence } from '../src/machines/licenceAdmin.js';
import { EXPORT_MANIFEST } from '../src/account/manifest.js';
import { LICENCE_FREE_OPERATIONS, LICENCE_GATED_OPERATIONS } from '../src/machines/licence.js';
import { MACHINES_OPERATIONS } from '@fx/features/src/machinesProfile.js';
import { fakeCloudflare } from './helpers/fakeCloudflare.js';
import { seedAccountWithMember } from './helpers/seed.js';

/** D#6: in the machines profile a server is made with Workspaces on it. Real handler, real database, the strict Hetzner fake: nothing here can reach Hetzner, Tailscale or a kit. */
const BASE = 'http://localhost/api/v1/machine-servers';
const newToken = (): string => randomBytes(48).toString('base64').replace(/[^A-Za-z0-9]/g, '').padEnd(64, 'x').slice(0, 64);
const KEY_ID = 4242;
const SSH_KEY = { id: KEY_ID, name: 'my laptop', fingerprint: 'fp:laptopkey0000001', public_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEtestkeyonlyfortestsxxxxxxxxxxxxxxxxxxxx', labels: {}, created: '2026-01-01T00:00:00+00:00' };
const TAILSCALE_KEY = 'tskey-auth-kTESTONLY11CNTRL-onlyfortestsonlyfortests';
const CODE_SHA = createHash('sha256').update('AAAA-BBBB-CCCC-DDDD-EEEE-FFFF').digest('hex');
const KIT = { FX_WORKSPACES_KIT_URL: 'https://downloads.example.test/kit.tar.gz', FX_WORKSPACES_KIT_SHA256: 'a'.repeat(64) };
const SIZE = { server_type: 'cx32', location: 'fsn1' };
const ENV = ['FX_DEPLOY_PROFILE', 'FX_SESSION_SECRET', 'FX_WORKSPACES_KIT_URL', 'FX_WORKSPACES_KIT_SHA256'] as const;
interface Body { id: string; status: string; error: { code: string; message: string }; tier_notice: string; currency: string; hourly_gross: string; monthly_gross: string; ipv4_monthly_gross: string }

describe('machine servers that get Workspaces', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  let fake: StrictHetzner;
  let world: FakeWorld;
  let token: string;
  const defaults = { ...machineServerDeps };
  const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  const pin = { ...NODE_PIN };

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await platformOpsPool.end();
    await appUserPool.end();
  });
  beforeEach(async () => {
    Object.assign(process.env, KIT, { FX_DEPLOY_PROFILE: 'machines', FX_SESSION_SECRET: 's'.repeat(32) });
    Object.assign(NODE_PIN, { version: '24.0.0', sha256: 'b'.repeat(64) });
    forgeIntake.open = false;
    token = newToken();
    world = newWorld([token]);
    world.sshKeys.push({ ...SSH_KEY });
    fake = await startStrictHetzner(world);
    const kek = machineKekSource({ FX_MACHINE_KEK_V1: randomBytes(32).toString('base64') });
    machineServerDeps.getKek = () => kek;
    machineServerDeps.getOrigin = () => 'https://cloud.example.test';
    machineServerDeps.hetznerOptions = () => ({ maxRetries: 0, timeoutMs: 2000, sleep: async () => undefined, testTarget: { lookup: fake.lookup, port: fake.port, ca: fake.ca } });
  });
  afterEach(async () => {
    Object.assign(machineServerDeps, defaults);
    Object.assign(NODE_PIN, pin);
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await fake.close();
  });

  type Who = { accountId: string; userId: string };
  /** A licence with room for the tests' servers; `licensed: false` leaves the account without one. */
  const give = (who: Who) => grantLicence(platformOpsPool, { accountId: who.accountId, kind: 'business', people: 100, servers: 20, until: new Date(Date.now() + 30 * 86_400_000), by: 'test', reason: 'test' });
  async function owner(status?: 'unsubscribed' | 'paused' | 'past_due' | 'cancelled', licensed = true): Promise<Who> {
    const who = await seedAccountWithMember(admin, { role: 'owner', ...(status ? { status } : {}) });
    if (licensed) await give(who);
    await connectHetznerCredential({ pool: appUserPool, principal: who, kek: machineServerDeps.getKek(), probe: createHetznerCredentialProbe({ maxRetries: 0, testTarget: { lookup: fake.lookup, port: fake.port, ca: fake.ca } }) }, { token });
    return who;
  }
  async function call(who: Who, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    await admin.query("DELETE FROM rate_limit_windows WHERE bucket_key LIKE 'session%'");
    const h = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession(who)}`, ...headers });
    if (body !== undefined) h.set('content-type', 'application/json');
    return handleApiRequest(new Request(`${BASE}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), appUserPool, platformOpsPool, ROUTES);
  }
  const workspaces = { tailscale_auth_key: TAILSCALE_KEY, owner_code_sha256: CODE_SHA, people: 2 };
  let n = 0;
  async function create(who: Who, extra: Record<string, unknown> = { workspaces }, size = SIZE): Promise<{ status: number; text: string; body: Body }> {
    const q = (await (await call(who, 'GET', `/quote?server_type=${size.server_type}&location=${size.location}`)).json()) as Body;
    const quoted = { currency: q.currency, hourly_gross: q.hourly_gross, monthly_gross: q.monthly_gross, ipv4_monthly_gross: q.ipv4_monthly_gross };
    const res = await call(who, 'POST', '', { ...size, quoted, ssh_key_id: KEY_ID, ...extra }, { 'idempotency-key': `ws-${++n}` });
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text) as Body };
  }
  const row = async (id: string) => (await admin.query('SELECT * FROM managed_servers WHERE id = $1', [id])).rows[0];
  const ctx = (who: Who) => ({ pool: appUserPool, principal: { ...who, role: 'owner' as const } });
  const report = (sha: string, stage: string, status = 'started') => appUserPool.query('SELECT machine_server_boot_report($1, $2, $3, $4)', [sha, stage, status, status === 'failed' ? 'stage_failed' : null]);
  const age = (id: string, minutes: number) => admin.query(`UPDATE managed_servers SET created_at = now() - make_interval(mins => $2) WHERE id = $1`, [id, minutes]);
  async function made(): Promise<{ who: Who; id: string; sha: string }> {
    const who = await owner();
    const res = await create(who);
    expect(res.status, res.text).toBe(201);
    return { who, id: res.body.id, sha: (await row(res.body.id)).boot_report_sha256 };
  }
  const stepAge = (id: string, minutes: number) => admin.query(`UPDATE managed_servers SET boot_stage_at = now() - make_interval(mins => $2) WHERE id = $1`, [id, minutes]);
  const nothingAtHetzner =() => { expect(world.servers).toEqual([]); expect(world.firewalls).toEqual([]); };

  it('makes a server whose first start sets up Workspaces, sends no runner token, and keeps the Tailscale key nowhere', async () => {
    const logged: string[] = [];
    const real = { log: console.log, warn: console.warn, error: console.error, info: console.info };
    for (const k of ['log', 'warn', 'error', 'info'] as const) console[k] = (...a: unknown[]) => void logged.push(a.map(String).join(' '));
    let res: Awaited<ReturnType<typeof create>>;
    let who: Who;
    try {
      who = await owner();
      res = await create(who);
    } finally {
      Object.assign(console, real);
    }
    expect(res.status, res.text).toBe(201);
    const post = JSON.parse(world.requests.find((r) => r.method === 'POST' && r.path === '/v1/servers')!.body) as { user_data: string; name: string };
    expect(post.user_data.split(TAILSCALE_KEY)).toHaveLength(2);
    expect(post.user_data).toContain(KIT.FX_WORKSPACES_KIT_URL);
    expect(post.user_data).toContain(KIT.FX_WORKSPACES_KIT_SHA256);
    expect(post.user_data).toContain(CODE_SHA);
    expect(post.user_data).toContain(`--hostname='${post.name}'`);
    expect(post.user_data).not.toMatch(/fx-runner|fxrp_/);
    const tokens = (await admin.query('SELECT revoked_at, used_at FROM runner_provisioning_tokens WHERE account_id = $1', [who.accountId])).rows;
    expect(tokens).toHaveLength(1);
    expect(tokens[0].revoked_at).not.toBeNull();
    const tables = (await admin.query(`SELECT quote_ident(table_name) AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`)).rows as Array<{ t: string }>;
    for (const { t } of tables) expect(Number((await admin.query(`SELECT count(*) AS n FROM ${t} x WHERE x::text LIKE '%' || $1 || '%'`, [TAILSCALE_KEY])).rows[0].n), t).toBe(0);
    expect(res.text).not.toContain(TAILSCALE_KEY);
    expect(logged.join('\n')).not.toContain(TAILSCALE_KEY);
    const quote = (await (await call(who!, 'GET', '/quote?server_type=cx32&location=fsn1')).json()) as Body;
    expect(quote.tier_notice).toMatch(/your own Hetzner account/);
    expect(quote.tier_notice).not.toMatch(/microVM/);
  });

  it('is refused with a clear sentence, and nothing made, while the kit address, its checksum or the Node pin is empty', async () => {
    const who = await owner();
    for (const unset of [() => delete process.env.FX_WORKSPACES_KIT_URL, () => delete process.env.FX_WORKSPACES_KIT_SHA256, () => (NODE_PIN.sha256 = ''), () => (NODE_PIN.version = '')]) {
      Object.assign(process.env, KIT);
      Object.assign(NODE_PIN, { version: '24.0.0', sha256: 'b'.repeat(64) });
      unset();
      expect(workspacesSource()).toBeNull();
      const res = await create(who);
      expect([res.status, res.body.error.code]).toEqual([409, 'workspaces_not_set']);
      expect(res.body.error.message).toBe("New servers can't be made here yet: the Workspaces download isn't set up.");
    }
    nothingAtHetzner();
  });

  it('the Node pin ships empty: no checksum is invented', () => {
    expect(pin).toEqual({ version: '', sha256: '' });
  });

  it('refuses a size under 5 GB, a missing or wrong answer and never echoes the key', async () => {
    const who = await owner();
    const small = await create(who, { workspaces }, { server_type: 'cx22', location: 'fsn1' });
    expect([small.status, small.body.error.code]).toEqual([422, 'server_too_small']);
    const none = await create(who, {});
    expect([none.status, none.body.error.code]).toEqual([422, 'workspaces_details_needed']);
    const wrong = await create(who, { workspaces: { ...workspaces, tailscale_auth_key: "tskey-api-notanauthkey'; rm -rf /" } });
    expect([wrong.status, wrong.body.error.code]).toEqual([422, 'tailscale_key_invalid']);
    expect(wrong.text).not.toContain('notanauthkey');
    nothingAtHetzner();
  });

  it('the whole product still refuses a new server to every account, and takes no Workspaces answers', async () => {
    delete process.env.FX_DEPLOY_PROFILE;
    for (const status of [undefined, 'unsubscribed', 'paused', 'past_due', 'cancelled'] as const) {
      const who = await owner(status);
      const res = await create(who, {});
      expect(res.status, `${status}: ${res.text}`).toBeGreaterThanOrEqual(400);
      expect(res.status, `${status}: ${res.text}`).toBeLessThan(500);
      const withAnswers = await create(who);
      expect([withAnswers.status, withAnswers.body.error.code], String(status)).toEqual([422, 'validation_failed']);
    }
    nothingAtHetzner();
  });

  it('reads ready only when the server says ws-done, and failed with the step when one fails', async () => {
    const a = await made();
    for (const stage of ['ws-kit', 'ws-tools', 'ws-network', 'ws-setup', 'ws-check']) {
      await report(a.sha, stage);
      expect((await advanceServer(ctx(a.who), a.id)).status, stage).not.toBe('ready');
    }
    await report(a.sha, 'ws-done');
    expect(await advanceServer(ctx(a.who), a.id)).toMatchObject({ final: true, status: 'ready' });

    const b = await made();
    await report(b.sha, 'ws-network', 'failed');
    expect(await advanceServer(ctx(b.who), b.id)).toMatchObject({ final: true, status: 'failed' });
    expect(await row(b.id)).toMatchObject({ failure_code: 'workspaces_step_failed', boot_stage: 'ws-network', deleted_at: null });
  });

  it('waits an hour, not 35 minutes, and then says the server was not heard from', async () => {
    const a = await made();
    await age(a.id, 50);
    expect((await advanceServer(ctx(a.who), a.id)).final).toBe(false);
    await age(a.id, 61);
    expect(await advanceServer(ctx(a.who), a.id)).toMatchObject({ final: true, status: 'failed' });
    expect((await row(a.id)).failure_code).toBe('workspaces_silent');
  });

  describe('the licence for a new server', () => {
    const unlicensed = () => owner(undefined, false);
    const until = () => new Date(Date.now() + 86_400_000);
    const licence = (who: Who, over: Partial<{ kind: string; people: number; servers: number }> = {}) =>
      grantLicence(platformOpsPool, { accountId: who.accountId, kind: 'personal', people: 2, servers: 1, until: until(), by: 'jo', reason: 'a test run', ...over });
    const refused = async (res: ReturnType<typeof create>) => { const r = await res; return [r.status, r.body.error?.code]; };

    it('refuses a create without a licence, with one that was taken back and with one that has ended, before anything is made', async () => {
      const who = await unlicensed();
      expect(await refused(create(who))).toEqual([402, 'licence_needed']);
      const id = await licence(who);
      await revokeLicence(platformOpsPool, { licenceId: id, by: 'jo', reason: 'refunded' });
      expect(await refused(create(who))).toEqual([402, 'licence_needed']);
      await licence(who);
      await admin.query("UPDATE machine_licences SET expires_at = now() - interval '1 minute' WHERE account_id = $1", [who.accountId]);
      expect(await refused(create(who))).toEqual([402, 'licence_needed']);
      nothingAtHetzner();
      expect((await admin.query('SELECT count(*)::int AS n FROM managed_servers WHERE account_id = $1', [who.accountId])).rows[0].n).toBe(0);
    });

    it('gives no more people and no more servers than it includes, and a deleted server gives its place back', async () => {
      const who = await unlicensed();
      await licence(who);
      expect(await refused(create(who, { workspaces: { ...workspaces, people: 3 } }))).toEqual([409, 'licence_people']);
      const first = await create(who);
      expect(first.status, first.text).toBe(201);
      expect(await refused(create(who))).toEqual([409, 'licence_servers']);
      expect((await call(who, 'DELETE', `/${first.body.id}`)).status).toBe(200);
      expect((await create(who)).status).toBe(201);
    });

    it('takes no place for a create that failed and left nothing at Hetzner, and one for a create nobody can say that of', async () => {
      const who = await unlicensed();
      await licence(who);
      world.failNext.push({ status: 403, code: 'resource_limit_exceeded', method: 'POST', path: '/servers' });
      expect((await create(who)).status).toBeGreaterThanOrEqual(400);
      const made = await create(who);
      expect(made.status, made.text).toBe(201);
      await admin.query("UPDATE managed_servers SET status = 'failed', failure_code = 'cleanup_failed', provider_server_id = NULL WHERE id = $1", [made.body.id]);
      expect(await refused(create(who))).toEqual([409, 'licence_servers']);
    });

    it('counts each licence’s places by themselves, so a small one never carries a large server', async () => {
      const who = await unlicensed();
      await licence(who, { people: 1 });
      await licence(who, { kind: 'business', people: 50 });
      const one = await create(who, { workspaces: { ...workspaces, people: 20 } });
      expect(one.status, one.text).toBe(201);
      expect(await refused(create(who, { workspaces: { ...workspaces, people: 20 } }))).toEqual([409, 'licence_servers']);
      expect((await create(who, { workspaces: { ...workspaces, people: 1 } })).status).toBe(201);
    });

    it('asks for the licence while it holds the account’s create lock, so two creates can’t take one place', async () => {
      const who = await unlicensed();
      const holder = await adminPool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`machine-server-create-account:${who.accountId}`]);
        expect(await refused(create(who))).toEqual([409, 'server_creating']);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
    });

    it('stops only new servers when it is taken back: the one that runs can still be read, restarted and deleted', async () => {
      const who = await unlicensed();
      const id = await licence(who);
      const made = await create(who);
      expect(made.status, made.text).toBe(201);
      await revokeLicence(platformOpsPool, { licenceId: id, by: 'jo', reason: 'refunded' });
      expect((await call(who, 'GET', `/${made.body.id}`)).status).toBe(200);
      expect((await call(who, 'DELETE', `/${made.body.id}`)).status).toBe(200);
      nothingAtHetzner();
      const audit = (await admin.query("SELECT actor, action, payload, created_at FROM audit_log WHERE account_id = $1 AND action LIKE 'licence.%' ORDER BY created_at", [who.accountId])).rows;
      expect(audit.map((a) => [a.actor, a.action, a.payload.licence_id, a.payload.by, a.payload.reason])).toEqual([
        ['system:operator', 'licence.granted', id, 'jo', 'a test run'], ['system:operator', 'licence.revoked', id, 'jo', 'refunded']]);
      expect(Date.parse(audit[0]!.payload.until)).toBeGreaterThan(Date.now());
    });

    it('is given and taken back only with a name, a reason and, for a grant, a day still to come', async () => {
      const who = await unlicensed();
      const ok = { accountId: who.accountId, kind: 'personal', people: 2, servers: 1, until: until(), by: 'jo', reason: 'why' };
      for (const bad of [{ by: ' ' }, { reason: '' }, { until: new Date(Date.now() - 1000) }, { until: new Date('x') }, { people: 0 }, { people: 101 }, { servers: 0 }, { kind: 'team' }, { accountId: 'nobody' }]) {
        await expect(grantLicence(platformOpsPool, { ...ok, ...bad }), JSON.stringify(bad)).rejects.toThrow();
      }
      const id = await grantLicence(platformOpsPool, ok);
      await revokeLicence(platformOpsPool, { licenceId: id, by: 'jo', reason: 'why' });
      await expect(revokeLicence(platformOpsPool, { licenceId: id, by: 'jo', reason: 'why' })).rejects.toThrow('still held');
    });

    /** What the checkout will call (1281). */
    const bought = async (accountId: string, ref: string) =>
      (await platformOpsPool.query<{ id: string }>("SELECT machine_licence_grant($1, 'personal', 2, 1, 'checkout', $2, NULL, 'checkout', 'paid') AS id", [accountId, ref])).rows[0]!.id;
    const licenceAudit = async (accountId: string) =>
      (await admin.query("SELECT actor, action, payload FROM audit_log WHERE account_id = $1 AND action LIKE 'licence.%' ORDER BY created_at", [accountId])).rows;

    it('makes one licence for one checkout, however often and however closely it is told', async () => {
      const who = await unlicensed(), other = await unlicensed();
      const ref = `cs_${who.accountId}`;
      const ids = await Promise.all([bought(who.accountId, ref), bought(who.accountId, ref), bought(who.accountId, ref)]);
      expect(new Set(ids).size).toBe(1);
      expect(await bought(who.accountId, ref)).toBe(ids[0]);
      await expect(bought(other.accountId, ref)).rejects.toThrow('another account');
      expect((await admin.query('SELECT expires_at FROM machine_licences WHERE account_id = $1', [who.accountId])).rows).toEqual([{ expires_at: null }]);
      expect((await licenceAudit(who.accountId)).map((a) => [a.actor, a.action, a.payload.source])).toEqual([['system:checkout', 'licence.granted', 'checkout']]);
    });

    it('never gives back a licence that was taken back, whoever asks', async () => {
      const who = await unlicensed();
      const id = await licence(who);
      await revokeLicence(platformOpsPool, { licenceId: id, by: 'jo', reason: 'why' });
      for (const sql of ['UPDATE machine_licences SET revoked_at = NULL WHERE id = $1', "UPDATE machine_licences SET revoked_at = now() + interval '1 hour' WHERE id = $1"]) {
        await expect(admin.query(sql, [id]), sql).rejects.toThrow('stays taken back');
      }
    });

    it('gives a bought licence again after a dispute, once, as a new one that keeps the places of the old one’s servers', async () => {
      const who = await unlicensed();
      const ref = `cs_${who.accountId}`;
      const id = await bought(who.accountId, ref);
      const made = await create(who);
      expect(made.status, made.text).toBe(201);
      const ask = { licenceId: id, by: 'support', reason: 'dispute won' };
      await expect(regrantLicence(platformOpsPool, ask)).rejects.toThrow('because of a dispute'); // still held
      await revokeLicence(platformOpsPool, { licenceId: id, by: 'checkout', reason: 'disputed', cause: 'dispute' });
      const again = await regrantLicence(platformOpsPool, ask);
      expect(again).not.toBe(id);
      expect((await admin.query('SELECT id, source, source_ref, expires_at, replaces_id, revoked_at IS NULL AS held FROM machine_licences WHERE account_id = $1 ORDER BY granted_at', [who.accountId])).rows).toEqual([
        { id, source: 'checkout', source_ref: ref, expires_at: null, replaces_id: null, held: false },
        { id: again, source: 'checkout', source_ref: `${ref}:regrant`, expires_at: null, replaces_id: id, held: true }]);
      // The server made under the old one takes the new one's only place.
      expect(await refused(create(who))).toEqual([409, 'licence_servers']);
      await expect(regrantLicence(platformOpsPool, ask)).rejects.toThrow('already given again');
      await revokeLicence(platformOpsPool, { licenceId: again, by: 'checkout', reason: 'disputed again', cause: 'dispute' });
      await expect(regrantLicence(platformOpsPool, { ...ask, licenceId: again })).rejects.toThrow('once');
      expect((await licenceAudit(who.accountId)).map((a) => [a.action, a.payload.cause ?? a.payload.replaces ?? null])).toEqual([
        ['licence.granted', null], ['licence.revoked', 'dispute'], ['licence.granted', id], ['licence.revoked', 'dispute']]);
    });

    it('takes the licence given in its place back too when a refund comes after a won dispute, so that no new server can be made', async () => {
      const who = await unlicensed();
      const id = await bought(who.accountId, `cs_${who.accountId}`);
      await revokeLicence(platformOpsPool, { licenceId: id, by: 'checkout', reason: 'disputed', cause: 'dispute' });
      const again = await regrantLicence(platformOpsPool, { licenceId: id, by: 'support', reason: 'dispute won' });
      await revokeLicence(platformOpsPool, { licenceId: id, by: 'checkout', reason: 'refunded', cause: 'refund' });
      expect(await refused(create(who))).toEqual([402, 'licence_needed']);
      nothingAtHetzner();
      expect((await admin.query('SELECT revoked_cause FROM machine_licences WHERE account_id = $1', [who.accountId])).rows).toEqual([{ revoked_cause: 'refund' }, { revoked_cause: 'refund' }]);
      expect((await licenceAudit(who.accountId)).slice(-2).map((a) => [a.actor, a.action, a.payload.licence_id, a.payload.cause, a.payload.replaces ?? null])).toEqual([
        ['system:checkout', 'licence.revoked', id, 'refund', null], ['system:checkout', 'licence.revoked', again, 'refund', id]]);
    });

    it('takes the licence given in its place back too at a second dispute of the same purchase', async () => {
      const who = await unlicensed();
      const id = await bought(who.accountId, `cs_${who.accountId}`);
      const dispute = () => revokeLicence(platformOpsPool, { licenceId: id, by: 'checkout', reason: 'disputed', cause: 'dispute' });
      await dispute();
      const again = await regrantLicence(platformOpsPool, { licenceId: id, by: 'support', reason: 'dispute won' });
      await dispute();
      expect(await refused(create(who))).toEqual([402, 'licence_needed']);
      expect((await licenceAudit(who.accountId)).slice(-1).map((a) => [a.action, a.payload.licence_id, a.payload.cause, a.payload.replaces])).toEqual([['licence.revoked', again, 'dispute', id]]);
      await expect(dispute()).rejects.toThrow('still held'); // nothing left to take back
    });

    it('leaves a licence taken back without a kept cause as it is', async () => {
      const who = await unlicensed();
      const id = await bought(who.accountId, `cs_${who.accountId}`);
      await admin.query('UPDATE machine_licences SET revoked_at = now() WHERE id = $1', [id]); // as before 1281
      for (const cause of ['refund', 'dispute', 'operator'] as const) {
        await expect(revokeLicence(platformOpsPool, { licenceId: id, by: 'checkout', reason: cause, cause }), cause).rejects.toThrow('still held');
      }
      expect((await licenceAudit(who.accountId)).map((a) => a.action)).toEqual(['licence.granted']);
      await expect(regrantLicence(platformOpsPool, { licenceId: id, by: 'support', reason: 'dispute won' })).rejects.toThrow('because of a dispute');
    });

    it('is in the account’s data download with why it was taken back and what it replaced', () => {
      expect(EXPORT_MANIFEST.find((e) => e.table === 'machine_licences')!.columns).toEqual(expect.arrayContaining(['revoked_at', 'revoked_cause', 'replaces_id']));
    });

    it('takes no more people on one licence than a server can be made for, whoever calls', async () => {
      const who = await unlicensed();
      const give = (people: number) => platformOpsPool.query("SELECT machine_licence_grant($1, 'business', $2, 1, 'checkout', $3, NULL, 'checkout', 'paid')", [who.accountId, people, `cs_${people}_${who.accountId}`]);
      for (const people of [0, 101]) await expect(give(people), `${people}`).rejects.toThrow('bad argument');
      await give(100);
    });

    it('gives nothing back for a refunded, an operator’s or a granted licence, nor for a dispute that a refund followed', async () => {
      const who = await unlicensed();
      const ask = (licenceId: string) => regrantLicence(platformOpsPool, { licenceId, by: 'support', reason: 'dispute won' });
      const take = (licenceId: string, cause: 'operator' | 'refund' | 'dispute') => revokeLicence(platformOpsPool, { licenceId, by: 'checkout', reason: cause, cause });
      for (const cause of ['refund', 'operator'] as const) {
        const id = await bought(who.accountId, `cs_${cause}_${who.accountId}`);
        await take(id, cause);
        await expect(ask(id), cause).rejects.toThrow('because of a dispute');
        await expect(take(id, 'dispute'), cause).rejects.toThrow('still held'); // a later dispute doesn't rename the cause
      }
      const granted = await licence(who);
      await take(granted, 'dispute');
      await expect(ask(granted)).rejects.toThrow('because of a dispute');
      const id = await bought(who.accountId, `cs_both_${who.accountId}`);
      await take(id, 'dispute');
      await take(id, 'refund');
      await expect(ask(id)).rejects.toThrow('because of a dispute');
      expect((await admin.query('SELECT revoked_cause FROM machine_licences WHERE id = $1', [id])).rows).toEqual([{ revoked_cause: 'refund' }]);
    });

    it('is read by its own account only, and written by no account', async () => {
      const who = await unlicensed(), other = await unlicensed();
      const mine = await licence(who), theirs = await licence(other);
      await withTenant(appUserPool, who.accountId, who.userId, async (c) => {
        expect((await c.query('SELECT id FROM machine_licences')).rows).toEqual([{ id: mine }]);
      });
      const asTenant = (sql: string, args: unknown[]) => withTenant(appUserPool, who.accountId, who.userId, (c) => c.query(sql, args));
      await expect(asTenant("INSERT INTO machine_licences (account_id, kind, people_included, source, source_ref) VALUES ($1, 'business', 100, 'checkout', 'x')", [who.accountId])).rejects.toThrow(/permission denied/);
      await expect(asTenant('UPDATE machine_licences SET people_included = 100', [])).rejects.toThrow(/permission denied/);
      await expect(asTenant('UPDATE machine_licences SET revoked_at = NULL', [])).rejects.toThrow(/permission denied/);
      await expect(asTenant('DELETE FROM machine_licences', [])).rejects.toThrow(/permission denied/);
      // The operator's login writes nothing on the table itself: only the three functions do, and they leave an audit entry.
      await expect(platformOpsPool.query("INSERT INTO machine_licences (account_id, kind, people_included, source, source_ref) VALUES ($1, 'business', 100, 'checkout', 'x')", [who.accountId])).rejects.toThrow(/permission denied/);
      await expect(platformOpsPool.query('UPDATE machine_licences SET revoked_at = now() WHERE id = $1', [mine])).rejects.toThrow(/permission denied/);
      await expect(platformOpsPool.query('UPDATE machine_licences SET people_included = 100 WHERE id = $1', [mine])).rejects.toThrow(/permission denied/);
      // Nor can a signed-in account call them.
      await expect(asTenant("SELECT machine_licence_grant($1, 'business', 100, 1, 'checkout', 'mine', NULL, 'me', 'me')", [who.accountId])).rejects.toThrow(/permission denied/);
      await expect(asTenant("SELECT machine_licence_revoke($1, 'operator', 'me', 'me')", [theirs])).rejects.toThrow(/permission denied/);
      await expect(asTenant("SELECT machine_licence_regrant($1, 'me', 'me')", [mine])).rejects.toThrow(/permission denied/);
      await expect(platformOpsPool.query('DELETE FROM machine_licences WHERE id = $1', [mine])).rejects.toThrow(/permission denied/);
      // A server can't be put under another account's licence, and its licence can't be changed afterwards.
      const made = await create(who);
      await expect(admin.query('UPDATE managed_servers SET licence_id = $2 WHERE id = $1', [made.body.id, theirs])).rejects.toThrow(/managed_servers_licence_fk/);
      await expect(asTenant('UPDATE managed_servers SET licence_id = NULL', [])).rejects.toThrow(/permission denied/);
    });

    it('puts every operation of the machines profile into gated or free, and each gated one refuses an account without a licence', async () => {
      const all = MACHINES_OPERATIONS.map((o) => o.operationId).sort();
      // A new operation fails here until someone says which it is.
      expect([...LICENCE_GATED_OPERATIONS, ...LICENCE_FREE_OPERATIONS].sort()).toEqual(all);
      const ask: Record<string, (who: Who) => Promise<unknown[]>> = { createHetznerServer: (who) => refused(create(who)) };
      expect(Object.keys(ask).sort(), 'every gated operation is tried here').toEqual([...LICENCE_GATED_OPERATIONS].sort());
      for (const name of LICENCE_GATED_OPERATIONS) expect(await ask[name]!(await unlicensed()), name).toEqual([402, 'licence_needed']);
    });
  });

  describe('with a public address', () => {
    const CF = { domain: 'ws.example.test', accountId: 'a'.repeat(32), apiToken: 'invented-cloudflare-token-000000' };
    const TUNNEL_ENV = { FX_TUNNEL_DOMAIN: CF.domain, FX_TUNNEL_ACCOUNT_ID: CF.accountId, FX_TUNNEL_API_TOKEN: CF.apiToken, FX_APP_ORIGIN: 'https://app.our-own.test' };
    const asked = { network: 'tunnel', owner_code_sha256: CODE_SHA, people: 2 };
    let cf: ReturnType<typeof fakeCloudflare>;
    let answers: number;
    beforeEach(() => {
      cf = fakeCloudflare(CF);
      answers = 502;
      Object.assign(process.env, TUNNEL_ENV);
      PUBLIC_ADDRESS_KITS.push(KIT.FX_WORKSPACES_KIT_SHA256);
      machineServerDeps.cloudflareFetch = cf.fetchImpl;
      machineServerDeps.publicFetch = (async () => new Response(null, { status: answers })) as unknown as typeof fetch;
    });
    afterEach(() => {
      PUBLIC_ADDRESS_KITS.length = 0;
      for (const k of Object.keys(TUNNEL_ENV)) delete process.env[k];
      delete machineServerDeps.cloudflareFetch;
      delete machineServerDeps.publicFetch;
      delete machineServerDeps.checkpoint;
    });
    const gone = () => expect([cf.tunnels.size, cf.records.size, cf.packs.size]).toEqual([0, 0, 0]);
    async function madePublic() {
      const who = await owner();
      const res = await create(who, { workspaces: asked });
      expect(res.status, res.text).toBe(201);
      return { who, id: res.body.id, res, sha: (await row(res.body.id)).boot_report_sha256 as string };
    }

    it('is refused, and nothing made, unless the kit is listed and every setting is there', async () => {
      const who = await owner();
      PUBLIC_ADDRESS_KITS.length = 0;
      const notYet = await create(who, { workspaces: asked });
      expect([notYet.status, notYet.body.error.code]).toEqual([409, 'public_address_not_yet']);
      PUBLIC_ADDRESS_KITS.push(KIT.FX_WORKSPACES_KIT_SHA256);
      for (const unset of Object.keys(TUNNEL_ENV)) {
        Object.assign(process.env, TUNNEL_ENV);
        delete process.env[unset];
        const res = await create(who, { workspaces: asked });
        expect([res.status, res.body.error.code], unset).toEqual([409, 'tunnel_not_set']);
      }
      nothingAtHetzner();
      expect(cf.log).toEqual([]);
    });

    it('hands the run token to the server alone: not in a row, an answer or a log, and our own token to nobody', async () => {
      const logged: string[] = [];
      const real = { log: console.log, warn: console.warn, error: console.error, info: console.info };
      for (const k of ['log', 'warn', 'error', 'info'] as const) console[k] = (...a: unknown[]) => void logged.push(a.map(String).join(' '));
      let a: Awaited<ReturnType<typeof madePublic>>;
      try {
        a = await madePublic();
      } finally {
        Object.assign(console, real);
      }
      const post = JSON.parse(world.requests.find((r) => r.method === 'POST' && r.path === '/v1/servers')!.body) as { user_data: string };
      const runToken = cf.runToken([...cf.tunnels.keys()][0]!);
      expect(post.user_data.split(runToken)).toHaveLength(2);
      expect(post.user_data).not.toContain(CF.apiToken);
      const tables = (await admin.query(`SELECT quote_ident(table_name) AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`)).rows as Array<{ t: string }>;
      for (const { t } of tables) expect(Number((await admin.query(`SELECT count(*) AS n FROM ${t} x WHERE x::text LIKE '%' || $1 || '%' OR x::text LIKE '%' || $2 || '%'`, [runToken, CF.apiToken])).rows[0].n), t).toBe(0);
      expect(a.res.text + logged.join('\n')).not.toContain(runToken);
      expect(a.res.body).toMatchObject({ network: 'tunnel', address: `https://${netName(a.id)}.ws.example.test` });
    });

    it('keeps the account from being deleted while the server is there, and makes no new names for an account that is leaving', async () => {
      const { who, id } = await madePublic();
      const ask = () => handleApiRequest(new Request(`${BASE.replace(/machine-servers$/, 'account/delete')}`, { method: 'POST', headers: new Headers({ cookie: sessionCookie, 'content-type': 'application/json' }), body: JSON.stringify({ confirm: 'anything' }) }), appUserPool, platformOpsPool, ROUTES);
      const sessionCookie = `${SESSION_COOKIE_NAME}=${await signSession(who)}`;
      const refused = await ask();
      expect([refused.status, ((await refused.json()) as Body).error.code]).toEqual([409, 'public_servers_exist']);
      expect((await admin.query('SELECT deletion_requested_at FROM accounts WHERE id = $1', [who.accountId])).rows[0].deletion_requested_at).toBeNull();
      expect((await call(who, 'DELETE', `/${id}`)).status).toBe(200);
      gone();
      // With the server gone the refusal is no longer the answer (the typed confirmation is).
      const pool = accountDeps.getPlatformOpsPool;
      accountDeps.getPlatformOpsPool = () => platformOpsPool;
      try {
        expect(((await (await ask()).json()) as Body).error.code).toBe('confirmation_mismatch');
      } finally {
        accountDeps.getPlatformOpsPool = pool;
      }
      await admin.query(`UPDATE accounts SET deletion_requested_at = now(), deletion_due_at = now() + interval '14 days' WHERE id = $1`, [who.accountId]);
      const late = await create(who, { workspaces: asked });
      expect([late.status, late.body.error.code]).toEqual([409, 'deletion_pending']);
      gone();
    });

    const remove = (who: Who, id: string) => call(who, 'DELETE', `/${id}?remove_anyway=true`);
    const audits = async (id: string) => (await admin.query(`SELECT action FROM audit_log WHERE payload->>'server_id' = $1 AND action IN ('server.deleted', 'server.removed_unconfirmed')`, [id])).rows.map((r) => r.action as string);
    const unplug = (who: Who) => admin.query('UPDATE machine_provider_credentials SET removed_at = now(), removed_by = $2, ciphertext = NULL, nonce = NULL, wrapped_dek = NULL WHERE account_id = $1 AND removed_at IS NULL', [who.accountId, who.userId]);
    const reconnect = (who: Who) => connectHetznerCredential({ pool: appUserPool, principal: who, kek: machineServerDeps.getKek(), probe: createHetznerCredentialProbe({ maxRetries: 0, testTarget: { lookup: fake.lookup, port: fake.port, ca: fake.ca } }) }, { token });

    const WAYS: Array<[string, (who: Who) => Promise<unknown>, string]> = [
      ['the token is dead', async () => world.tokens.clear(), 'hetzner_unauthorized'],
      ['the token was removed', (who) => unplug(who), 'credential_changed'],
      ['the connected token is of a project without the server', async (who) => { await unplug(who); world.servers.length = 0; await reconnect(who); }, 'server_not_in_token_project'],
    ];
    for (const [name, broken, refusedWith] of WAYS) {
      it(`when ${name}, Delete is refused, "remove anyway" takes our names down without saying the server is gone, and the account can then be deleted`, async () => {
        const { who, id } = await madePublic();
        await broken(who);
        const plain = await call(who, 'DELETE', `/${id}`);
        expect([plain.status, ((await plain.json()) as Body).error.code]).toEqual([409, refusedWith]);
        expect(cf.tunnels.size).toBe(1);
        const res = await remove(who, id);
        const said = (await res.json()) as Body;
        expect([res.status, said.status], JSON.stringify(said)).toEqual([200, 'removed']);
        gone();
        expect((await row(id)).status).toBe('deleted');
        expect(await audits(id)).toEqual(['server.removed_unconfirmed']);
        expect((await admin.query("SELECT 1 FROM managed_servers WHERE account_id = $1 AND net_domain IS NOT NULL AND status <> 'deleted'", [who.accountId])).rowCount).toBe(0);
      });
    }

    it('deletes as usual when the server is gone at Hetzner and the token works, and "remove anyway" says deleted when Hetzner can be asked', async () => {
      const a = await madePublic();
      world.servers.length = 0;
      expect(((await (await call(a.who, 'DELETE', `/${a.id}`)).json()) as Body).status).toBe('deleted');
      const b = await madePublic();
      expect(((await (await remove(b.who, b.id)).json()) as Body).status).toBe('deleted');
      nothingAtHetzner();
      expect(await audits(b.id)).toEqual(['server.deleted']);
      gone();
    });

    it('keeps the server on the account while Cloudflare will not answer in the middle of a removal, and finishes when pressed again', async () => {
      const { who, id } = await madePublic();
      world.tokens.clear();
      cf.state.failOn = 'DELETE /accounts';
      const stopped = await remove(who, id);
      expect([stopped.status, ((await stopped.json()) as Body).error.code]).toEqual([503, 'public_address_failed']);
      expect((await row(id)).status).not.toBe('deleted');
      expect(await audits(id)).toEqual([]);
      cf.state.failOn = '';
      expect((await remove(who, id)).status).toBe(200);
      gone();
    });

    it('ends once when pressed twice at the same time', async () => {
      const { who, id } = await madePublic();
      world.tokens.clear();
      const both = await Promise.all([remove(who, id), remove(who, id)]);
      const codes = both.map((r) => r.status).sort();
      expect(codes[0]).toBe(200);
      expect([200, 409]).toContain(codes[1]);
      gone();
      expect((await row(id)).status).toBe('deleted');
      expect(await audits(id)).toEqual(['server.removed_unconfirmed']);
    });

    it('is for owners and admins only', async () => {
      const { who, id } = await madePublic();
      await admin.query("UPDATE account_members SET role = 'member' WHERE account_id = $1 AND user_id = $2", [who.accountId, who.userId]);
      const member = (await admin.query('SELECT role FROM account_members WHERE account_id = $1 AND user_id = $2', [who.accountId, who.userId])).rows[0].role;
      expect(member).toBe('member');
      world.tokens.clear();
      expect((await remove(who, id)).status).toBe(403);
      expect(cf.tunnels.size).toBe(1);
    });

    it('keeps the server, its tunnel and its records while the Cloudflare account setting is another one, and removes them once it is set back', async () => {
      const { who, id } = await madePublic();
      process.env.FX_TUNNEL_ACCOUNT_ID = 'b'.repeat(32);
      for (const res of [await call(who, 'DELETE', `/${id}`), await call(who, 'DELETE', `/${id}`)]) {
        expect([res.status, ((await res.json()) as Body).error.code]).toEqual([409, 'public_address_elsewhere']);
      }
      expect([cf.tunnels.size, cf.records.size]).toEqual([1, 3]);
      expect((await row(id)).status).not.toBe('deleted');
      process.env.FX_TUNNEL_ACCOUNT_ID = CF.accountId;
      expect((await call(who, 'DELETE', `/${id}`)).status).toBe(200);
      gone();
    });

    const ANSWERS: Array<[number, string, string]> = [
      [423, 'locked', 'hetzner_locked'], [403, 'protected', 'hetzner_protected'], [429, 'rate_limit_exceeded', 'hetzner_rate_limit_exceeded'],
      [422, 'invalid_input', 'hetzner_invalid_input'], [403, 'forbidden', 'hetzner_forbidden'],
    ];
    for (const [status, code, said] of ANSWERS) {
      it(`keeps the server on a "${code}" answer even when asked to remove it anyway, until the answer has lasted a day`, async () => {
        const { who, id } = await madePublic();
        const refuse = () => world.failNext.push({ status, code, method: 'DELETE' });
        refuse();
        const first = await remove(who, id);
        expect(((await first.json()) as Body).error.code).toBe(said);
        expect([cf.tunnels.size, (await row(id)).status === 'deleted']).toEqual([1, false]);
        expect(await audits(id)).toEqual([]);
        const offered = async () => ((await (await call(who, 'GET', '')).json()) as { servers: Array<{ remove_offered?: boolean }> }).servers[0]!.remove_offered;
        expect(await offered()).toBeUndefined();
        await admin.query(`UPDATE managed_servers SET delete_refused_since = now() - interval '25 hours' WHERE id = $1`, [id]);
        expect(await offered()).toBe(true);
        refuse();
        const after = await remove(who, id);
        expect([after.status, ((await after.json()) as Body).status]).toEqual([200, 'removed']);
        expect(await audits(id)).toEqual(['server.removed_unconfirmed']);
        gone();
      });
    }

    const protect = (kind: 'locked' | 'protected') => Object.assign(world.servers[0]!, kind === 'locked' ? { locked: true } : { protection: { delete: true, rebuild: true } });
    /** Moves the recorded refusals into the past, as if that much time had gone by. */
    const later = (id: string, since: string, last: string) => admin.query('UPDATE managed_servers SET delete_refused_since = now() - $2::interval, delete_refused_last = now() - $3::interval WHERE id = $1', [id, since, last]);
    const offeredNow = async (who: Who) => ((await (await call(who, 'GET', '')).json()) as { servers: Array<{ remove_offered?: boolean }> }).servers[0]!.remove_offered;
    const sweep = async (who: Who, id: string) => sweepOrphans(ctx(who), (await row(id)).credential_id);
    const answer = async (res: Response) => { const b = (await res.json()) as Body; return [res.status, b.status ?? b.error?.code]; };

    for (const [kind, said] of [['locked', 'hetzner_locked'], ['protected', 'hetzner_protected']] as const) {
      it(`a server that stays ${kind} for days while the sweep runs still gets the choice`, async () => {
        const { who, id } = await madePublic();
        protect(kind);
        expect(await answer(await remove(who, id))).toEqual([409, said]);
        for (let day = 0; day < 2; day++) {
          await later(id, '30 hours', '30 hours');
          await sweep(who, id);
          expect((await row(id)).delete_refused_since).not.toBeNull();
        }
        // Refused a day ago, but not within the last hour: one more refusal first.
        expect(await offeredNow(who)).toBeUndefined();
        expect(await answer(await remove(who, id))).toEqual([409, said]);
        expect(await offeredNow(who)).toBe(true);
        expect(await answer(await remove(who, id))).toEqual([200, 'removed']);
      });
    }

    it('a sweep that reads the server neither locked nor protected ends the refusal', async () => {
      const { who, id } = await madePublic();
      protect('locked');
      await remove(who, id);
      Object.assign(world.servers[0]!, { locked: false });
      await later(id, '30 hours', '5 minutes');
      await sweep(who, id);
      expect(await row(id)).toMatchObject({ delete_refused_since: null, delete_refused_last: null });
    });

    it('a refusal long ago plus one today is not a refusal that lasted', async () => {
      const { who, id } = await madePublic();
      await later(id, '60 days', '60 days');
      for (let press = 0; press < 2; press++) {
        world.failNext.push({ status: 429, code: 'rate_limit_exceeded', method: 'DELETE' });
        expect((await remove(who, id)).status).toBe(429);
      }
      expect(await offeredNow(who)).toBeUndefined();
      expect([world.servers.length, (await row(id)).status]).toEqual([1, 'failed']);
    });

    /** A create that ended unclearly after the firewall was made: its id is kept, the server's is not. */
    const unclear = (id: string) => admin.query("UPDATE managed_servers SET status = 'failed', failure_code = 'cleanup_failed', provider_server_id = NULL WHERE id = $1", [id]);

    it('looks a server up by label when only the firewall id was kept, and deletes it', async () => {
      const { who, id } = await madePublic();
      await unclear(id);
      expect((await row(id)).provider_firewall_id).not.toBeNull();
      expect(await answer(await call(who, 'DELETE', `/${id}`))).toEqual([200, 'deleted']);
      expect([world.servers.length, world.firewalls.length]).toEqual([0, 0]);
    });

    it('keeps such a create unclear through a refused delete, and finds a server that appears late', async () => {
      const { who, id } = await madePublic();
      await unclear(id);
      const late = world.servers.splice(0);
      const firewalls = world.firewalls.map((f) => ({ ...f }));
      world.failNext.push({ status: 403, code: 'forbidden', method: 'DELETE' });
      expect((await call(who, 'DELETE', `/${id}`)).status).not.toBe(200);
      expect(await row(id)).toMatchObject({ status: 'failed', failure_code: 'cleanup_failed' });
      world.servers.push(...late);
      expect(firewalls).toHaveLength(1);
      expect(await answer(await call(who, 'DELETE', `/${id}`))).toEqual([200, 'deleted']);
      expect([world.servers.length, world.firewalls.length]).toEqual([0, 0]);
    });

    it('writes off the names of a Cloudflare account that is gone: a dry run first, then one audit entry, and the server can be removed', async () => {
      const { who, id } = await madePublic();
      const old = TUNNEL_ENV.FX_TUNNEL_ACCOUNT_ID;
      const current = 'f'.repeat(32);
      const off = (currentId: string | undefined, apply: boolean) => writeOffAddresses(platformOpsPool, { kind: 'account', oldId: old, currentId, apply });
      await expect(off(old, true)).rejects.toThrow('can still be removed');
      for (const unset of [undefined, '', '  ']) await expect(off(unset, true), String(unset)).rejects.toThrow('FX_TUNNEL_ACCOUNT_ID is not set');
      process.env.FX_TUNNEL_ACCOUNT_ID = current;
      expect(await answer(await call(who, 'DELETE', `/${id}`))).toEqual([409, 'public_address_elsewhere']);
      const names = (await off(current, false)).filter((s) => s.id === id);
      expect(names).toEqual([expect.objectContaining({ accountId: who.accountId, domain: 'ws.example.test' })]);
      expect((await row(id)).net_gone_at).toBeNull();
      expect((await off(current, true)).map((s) => s.id)).toContain(id);
      expect((await row(id)).net_gone_at).not.toBeNull();
      const audit = await admin.query("SELECT actor, payload FROM audit_log WHERE action = 'server.public_address_written_off' AND payload->>'server_id' = $1", [id]);
      expect(audit.rows).toEqual([{ actor: 'system:operator', payload: { server_id: id } }]);
      expect((await off(current, true)).map((s) => s.id)).not.toContain(id);
      const calls = cf.log.length;
      expect((await call(who, 'DELETE', `/${id}`)).status).toBe(200);
      expect(cf.log).toHaveLength(calls);
    });

    it('writes off the names of a zone that was removed and made again, never of the zone in use', async () => {
      const { who, id } = await madePublic();
      await admin.query("UPDATE managed_servers SET net_zone_id = 'oldzone' WHERE id = $1", [id]);
      expect(await answer(await call(who, 'DELETE', `/${id}`))).toEqual([409, 'public_address_elsewhere']);
      const off = (oldId: string, currentId: string | undefined, apply: boolean, old: 'exists' | 'gone' | 'unknown' = 'gone', domain = 'ws.example.test') =>
        writeOffAddresses(platformOpsPool, { kind: 'zone', oldId, currentId, apply, domain, oldZone: async () => old });
      await expect(off('z1', 'z1', true)).rejects.toThrow('can still be removed');
      await expect(off('oldzone', undefined, true)).rejects.toThrow('not known');
      await expect(off('oldzone', 'z1', true, 'exists')).rejects.toThrow('still has that zone');
      await expect(off('oldzone', 'z1', true, 'unknown')).rejects.toThrow('could not be asked');
      expect(await off('oldzone', 'z1', true, 'gone', 'other.example.test')).toEqual([]);
      expect((await row(id)).net_gone_at).toBeNull();
      expect((await off('oldzone', 'z1', false)).map((s) => s.id)).toEqual([id]);
      expect((await off('oldzone', 'z1', true)).map((s) => s.id)).toEqual([id]);
      expect((await call(who, 'DELETE', `/${id}`)).status).toBe(200);
    });

    it('removes at once when Hetzner does not answer at all', async () => {
      for (const failure of [{ drop: true }, { status: 500, code: 'server_error' }]) {
        const { who, id } = await madePublic();
        world.failNext.push({ ...failure, method: 'DELETE' });
        const res = await remove(who, id);
        expect([res.status, ((await res.json()) as Body).status], JSON.stringify(failure)).toEqual([200, 'removed']);
      }
    });

    for (const [name, left] of [['a create that ended unclearly', "status = 'failed', failure_code = 'cleanup_failed'"], ['a create that was cut off', "status = 'creating', failure_code = NULL"]] as const) {
      it(`never says "deleted" for ${name} without asking Hetzner, however often Delete is pressed`, async () => {
        const { who, id } = await madePublic();
        await admin.query(`UPDATE managed_servers SET ${left}, provider_server_id = NULL, provider_firewall_id = NULL WHERE id = $1`, [id]);
        world.tokens.clear();
        for (let press = 0; press < 3; press++) {
          const res = await call(who, 'DELETE', `/${id}`);
          // After the first refusal the token is marked invalid, so the next press says that: a refusal either way, never "deleted".
          expect([res.status, ((await res.json()) as Body).error?.code], `press ${press}`).toEqual([409, press === 0 ? 'hetzner_unauthorized' : 'credential_invalid']);
        }
        expect((await row(id)).failure_code).toBe('cleanup_failed');
        expect(await audits(id)).toEqual([]);
      });
    }

    it('refuses a public address when this site does not know its own address', () => {
      expect(sharesOurSite('ws.example.test', {})).toBe(true);
      expect(sharesOurSite('ws.example.test', { APP_ORIGIN: 'not a url' })).toBe(true);
      const env = { ...process.env };
      delete env.FX_APP_ORIGIN;
      delete env.APP_ORIGIN;
      expect(publicAddressRefusal(env)?.code).toBe('tunnel_not_set');
    });

    it('takes the records of a tunnel someone removed by hand', async () => {
      const { who, id } = await madePublic();
      cf.tunnels.clear();
      expect(cf.records.size).toBe(3);
      expect((await call(who, 'DELETE', `/${id}`)).status).toBe(200);
      gone();
    });

    it('writes no public server for an account that asked to be deleted while the create was under way, and the request sees one that is written', async () => {
      const who = await owner();
      machineServerDeps.checkpoint = async (at) => {
        if (at === 'insert') await admin.query(`UPDATE accounts SET deletion_requested_at = now(), deletion_due_at = now() + interval '14 days' WHERE id = $1`, [who.accountId]);
      };
      const late = await create(who, { workspaces: asked });
      expect([late.status, late.body.error.code]).toEqual([409, 'deletion_pending']);
      gone();
      nothingAtHetzner();
      expect((await admin.query('SELECT 1 FROM managed_servers WHERE account_id = $1', [who.accountId])).rowCount).toBe(0);
      delete machineServerDeps.checkpoint;
      const other = await madePublic();
      const confirm = (await admin.query(`SELECT (${ACCOUNT_CONFIRM_NAME_SQL}) AS n FROM accounts a WHERE a.id = $1`, [other.who.accountId])).rows[0].n as string;
      const asks = await requestAccountDeletion({ pool: platformOpsPool, principal: other.who }, { accountId: other.who.accountId, confirm, stripe: () => { throw new Error('no billing here'); } });
      expect(asks).toEqual({ ok: false, reason: 'public_servers_exist' });
    });

    it('does not call a long Workspaces step stalled, and gives the Hetzner number', async () => {
      const { who, id } = await madePublic();
      await admin.query(`UPDATE managed_servers SET status = 'installing', boot_stage = 'ws-tools', boot_stage_status = 'started', boot_stage_at = now() - interval '45 minutes' WHERE id = $1`, [id]);
      const listed = ((await (await call(who, 'GET', '')).json()) as { servers: Array<{ boot: { stalled: boolean }; hetzner_number: string }> }).servers[0]!;
      expect(listed.boot.stalled).toBe(false);
      expect(listed.hetzner_number).toBe(String((await row(id)).provider_server_id));
    });

    it('refuses a tunnel domain that shares our own site', () => {
      for (const origin of ['https://ws.example.test', 'https://example.test', 'https://a.ws.example.test', 'https://app.example.test']) {
        expect(sharesOurSite('ws.example.test', { FX_APP_ORIGIN: origin }), origin).toBe(true);
      }
      expect(sharesOurSite('ws.example.test', { FX_APP_ORIGIN: 'https://cloud.other.test' })).toBe(false);
      expect(publicAddressRefusal({ ...process.env, FX_APP_ORIGIN: 'https://example.test' })?.code).toBe('tunnel_not_set');
    });

    it('is ready only once the public name answers, and says why when it never does', async () => {
      const a = await madePublic();
      await report(a.sha, 'ws-done');
      expect(await advanceServer(ctx(a.who), a.id)).toMatchObject({ final: false });
      answers = 200;
      expect(await advanceServer(ctx(a.who), a.id)).toMatchObject({ final: true, status: 'ready' });

      answers = 502;
      const b = await madePublic();
      await report(b.sha, 'ws-done');
      await age(b.id, 61);
      // The hour counts from the last step, so a server that waited long for its certificate still gets its time.
      expect((await advanceServer(ctx(b.who), b.id)).final).toBe(false);
      await stepAge(b.id, 61);
      expect(await advanceServer(ctx(b.who), b.id)).toMatchObject({ final: true, status: 'failed' });
      expect((await row(b.id)).failure_code).toBe('workspaces_unreachable');
    });

    it('refuses a public address when the zone holds its limit of certificates, before anything is made, and says so in the log', async () => {
      process.env.FX_TUNNEL_CERT_LIMIT = '0';
      const logged: string[] = [];
      // The reporter writes its line to standard output.
      const out = vi.spyOn(process.stdout, 'write').mockImplementation((line) => (logged.push(String(line)), true));
      try {
        const res = await create(await owner(), { workspaces: asked });
        expect([res.status, res.body.error.code]).toEqual([409, 'public_address_full']);
      } finally {
        out.mockRestore();
        delete process.env.FX_TUNNEL_CERT_LIMIT;
      }
      expect(logged.join('\n')).toContain('machine_server.public_address_full');
      expect(cf.log.filter((c) => !c.startsWith('GET'))).toEqual([]);
      nothingAtHetzner();
    });

    const orders = () => cf.log.filter((c) => c.endsWith('certificate_packs/order')).length;
    const logging = async <T,>(f: () => Promise<T>): Promise<[T, string]> => {
      const lines: string[] = [];
      const out = vi.spyOn(process.stdout, 'write').mockImplementation((line) => (lines.push(String(line)), true));
      try {
        return [await f(), lines.join('\n')];
      } finally {
        out.mockRestore();
      }
    };

    it('orders the certificate only once Hetzner took the server, so a refused create costs none', async () => {
      world.failNext.push({ status: 403, code: 'resource_limit_exceeded', method: 'POST', path: '/servers' });
      expect((await create(await owner(), { workspaces: asked })).status).toBe(409);
      expect(orders()).toBe(0);
      gone();
      await madePublic();
      expect(orders()).toBe(1);
    });

    it('takes everything back when the certificate is refused, and says in the log what the cause was', async () => {
      cf.state.forbidOn = 'certificate_packs/order';
      const [res, logged] = await logging(async () => create(await owner(), { workspaces: asked }));
      expect([res.status, res.body.error.code]).toEqual([503, 'public_address_failed']);
      expect(logged).toContain('machine_server.certificate');
      expect(logged).toContain('token_without_right');
      gone();
      nothingAtHetzner();
    });

    it('holds one account to its number of public servers and to its creates in a day', async () => {
      const a = await madePublic();
      process.env.FX_TUNNEL_SERVERS_PER_ACCOUNT = '1';
      const calls = cf.log.length;
      const full = await create(a.who, { workspaces: asked });
      expect([full.status, full.body.error.code]).toEqual([409, 'public_address_account_full']);
      expect(cf.log).toHaveLength(calls);
      // Deleted, it no longer counts against the number held, but it was still one of the day's.
      expect((await call(a.who, 'DELETE', `/${a.id}`)).status).toBe(200);
      process.env.FX_TUNNEL_CREATES_PER_DAY = '1';
      const daily = await create(a.who, { workspaces: asked });
      expect([daily.status, daily.body.error.code]).toEqual([409, 'public_address_daily_limit']);
      delete process.env.FX_TUNNEL_CREATES_PER_DAY;
      expect((await create(a.who, { workspaces: asked })).status).toBe(201);
      delete process.env.FX_TUNNEL_SERVERS_PER_ACCOUNT;
    });

    it('does not count a create whose names were taken back again', async () => {
      process.env.FX_TUNNEL_SERVERS_PER_ACCOUNT = '1';
      const who = await owner();
      cf.state.failOn = 'certificate_packs/order';
      expect((await create(who, { workspaces: asked })).status).toBe(503);
      expect((await admin.query('SELECT net_gone_at FROM managed_servers WHERE account_id = $1', [who.accountId])).rows[0].net_gone_at).not.toBeNull();
      cf.state.failOn = '';
      expect((await create(who, { workspaces: asked })).status).toBe(201);
      delete process.env.FX_TUNNEL_SERVERS_PER_ACCOUNT;
    });

    const retry = async (who: Who, id: string) => answer(await call(who, 'POST', `/${id}/address-retry`));

    it('keeps a server that waits for its certificate for three days, and lets it ask again without a new server', async () => {
      const { who, id, sha } = await madePublic();
      expect(await retry(who, id)).toEqual([409, 'address_not_waiting']);
      await report(sha, 'ws-address');
      await age(id, 5 * 60);
      await stepAge(id, 5 * 60);
      expect(await advanceServer(ctx(who), id)).toMatchObject({ final: false, delaySeconds: 300 });
      await sweep(who, id);
      expect((await row(id)).status).not.toBe('failed');

      const started: string[] = [];
      machineServerDeps.startStatusWorker = async (a) => void started.push(a.serverId);
      const before = world.requests.length;
      const first = await call(who, 'POST', `/${id}/address-retry`);
      expect([first.status, await first.json()]).toEqual([200, { id, certificate: 'ordered' }]);
      expect([orders(), cf.packs.size, started]).toEqual([2, 1, [id]]);
      expect(world.requests).toHaveLength(before);
      expect(await retry(who, id)).toEqual([409, 'address_retry_soon']);
      expect(orders()).toBe(2);

      await age(id, 72 * 60 + 1);
      expect(await advanceServer(ctx(who), id)).toMatchObject({ final: true, status: 'failed' });
      expect((await row(id)).failure_code).toBe('workspaces_unreachable');
      expect(await retry(who, id)).toEqual([409, 'address_not_waiting']);
    });

    it('leaves no certificate behind when Delete arrives while "Try again" is ordering one', async () => {
      const { who, id, sha } = await madePublic();
      await report(sha, 'ws-address');
      let ordering!: () => void, release!: () => void;
      const reached = new Promise<void>((r) => (ordering = r));
      const held = new Promise<void>((r) => (release = r));
      machineServerDeps.cloudflareFetch = (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith('certificate_packs/order')) { ordering(); await held; }
        return cf.fetchImpl(url as string, init);
      }) as typeof fetch;
      const retried = call(who, 'POST', `/${id}/address-retry`);
      await reached;
      const deleted = call(who, 'DELETE', `/${id}`);
      await new Promise((r) => setTimeout(r, 500));
      release();
      expect([(await retried).status, (await deleted).status]).toEqual([200, 200]);
      gone();
      expect(await retry(who, id)).toEqual([409, 'address_not_waiting']);
    });

    const refusal = async (id: string) => (await admin.query('SELECT address_failures AS n FROM managed_servers WHERE id = $1', [id])).rows[0].n as number;
    /** As if the last failed ask was this long ago. */
    const sinceRefused = (id: string, minutes: number) => admin.query(`UPDATE managed_servers SET address_failed_at = now() - make_interval(mins => $2) WHERE id = $1`, [id, minutes]);
    const shown = async (who: Who, id: string) => ((await (await call(who, 'GET', '')).json()) as { servers: Array<{ id: string; address_wait?: { why: string; next_at: string; ends_at: string } }> }).servers.find((s) => s.id === id)!.address_wait?.why;
    /** The certificate orders counted against an account. */
    const counted = async (who: Who) => (await admin.query('SELECT COALESCE(sum(cardinality(address_order_times)), 0)::int AS n FROM managed_servers WHERE account_id = $1', [who.accountId])).rows[0].n as number;
    /** As if the account's orders were this many hours older. */
    const olderOrders = (who: Who, hours: number) => admin.query(`UPDATE managed_servers SET address_order_times = ARRAY(SELECT t - make_interval(hours => $2) FROM unnest(address_order_times) AS t) WHERE account_id = $1`, [who.accountId, hours]);
    /** As if the half hour after an accepted order was over. */
    const halfHourOver = (id: string) => admin.query('UPDATE managed_servers SET address_retry_at = NULL WHERE id = $1', [id]);
    async function waiting() {
      const made = await madePublic();
      await report(made.sha, 'ws-address');
      return made;
    }

    it('keeps the old certificate when a new order gets no answer, and waits longer after each refusal before it asks again', async () => {
      const { who, id } = await waiting();
      const first = [...cf.packs.keys()];
      cf.state.failOn = 'certificate_packs/order';
      expect(await retry(who, id)).toEqual([503, 'public_address_failed']);
      expect([...cf.packs.keys()]).toEqual(first);
      expect(await shown(who, id)).toBe('no_answer');
      expect(await retry(who, id)).toEqual([409, 'address_refused_wait']);
      await sinceRefused(id, 6);
      expect(await retry(who, id)).toEqual([503, 'public_address_failed']);
      expect(await refusal(id)).toBe(2);
      // The second wait is twice the first.
      await sinceRefused(id, 6);
      expect(await retry(who, id)).toEqual([409, 'address_refused_wait']);
      expect(orders()).toBe(3);
      cf.state.failOn = '';
      await sinceRefused(id, 11);
      expect((await call(who, 'POST', `/${id}/address-retry`)).status).toBe(200);
      expect([await refusal(id), await shown(who, id), cf.packs.size]).toEqual([0, undefined, 1]);
      expect([...cf.packs.keys()]).not.toEqual(first);
    });

    it('removes a pending certificate that stands in the way of a new one, and orders again', async () => {
      const { who, id } = await waiting();
      const first = [...cf.packs.keys()];
      cf.state.oneEachName = true;
      const [res, logged] = await logging(async () => call(who, 'POST', `/${id}/address-retry`));
      expect([res.status, await res.json()]).toEqual([200, { id, certificate: 'ordered' }]);
      expect([orders(), cf.packs.size, await refusal(id)]).toEqual([3, 1, 0]);
      expect([...cf.packs.keys()]).not.toEqual(first);
      expect(logged).not.toContain('machine_server.certificate');
    });

    it('says there is no certificate when the order after that removal is refused too, and the worker orders one after the wait', async () => {
      const { who, id } = await waiting();
      cf.state.refuseOrders = 2;
      expect(await retry(who, id)).toEqual([503, 'address_no_certificate']);
      expect([cf.packs.size, await refusal(id), await shown(who, id), await counted(who)]).toEqual([0, 1, 'refused', 3]);
      // Not before the wait is over.
      await advanceServer(ctx(who), id);
      expect(orders()).toBe(3);
      await sinceRefused(id, 6);
      await advanceServer(ctx(who), id);
      expect([orders(), cf.packs.size, await refusal(id), await shown(who, id)]).toEqual([4, 1, 0, undefined]);
      // And never on its own when nothing was refused.
      await advanceServer(ctx(who), id);
      expect(orders()).toBe(4);
    });

    it('leaves the certificate alone when the token may not order one', async () => {
      const { who, id } = await waiting();
      const first = [...cf.packs.keys()];
      cf.state.forbidOn = 'certificate_packs/order';
      expect(await retry(who, id)).toEqual([503, 'public_address_failed']);
      expect([...cf.packs.keys()]).toEqual(first);
    });

    it('orders nothing more while Cloudflare will not let go of earlier certificates, so no pile grows', async () => {
      const { who, id } = await waiting();
      cf.state.forbidOn = 'DELETE /zones/z1/ssl';
      // One earlier certificate may stay beside a new one.
      expect((await call(who, 'POST', `/${id}/address-retry`)).status).toBe(200);
      expect(cf.packs.size).toBe(2);
      await admin.query('UPDATE managed_servers SET address_retry_at = NULL WHERE id = $1', [id]);
      expect(await retry(who, id)).toEqual([503, 'address_old_certificates']);
      expect([orders(), cf.packs.size, await refusal(id), await counted(who), await shown(who, id)]).toEqual([2, 2, 1, 2, 'no_answer']);
      // Once deletes work again the way is open.
      cf.state.forbidOn = '';
      await sinceRefused(id, 6);
      expect((await call(who, 'POST', `/${id}/address-retry`)).status).toBe(200);
      expect(cf.packs.size).toBe(1);
    });

    it('counts nothing while every certificate call fails for an hour, and the address then comes without a press', async () => {
      const { who, id, sha } = await waiting();
      cf.packs.clear();
      cf.state.failOn = 'certificate_packs';
      expect(await retry(who, id)).toEqual([503, 'public_address_failed']);
      // Each look comes after the wait: an hour and more of an outage, with the list itself failing.
      for (let i = 0; i < 8; i++) {
        await sinceRefused(id, 250);
        await advanceServer(ctx(who), id);
      }
      // A rate limit, a token without the right and an order that gets no answer are not counted either.
      for (const [failOn, forbidOn] of [['', 'certificate_packs'], ['certificate_packs/order', '']] as const) {
        Object.assign(cf.state, { failOn, forbidOn });
        await sinceRefused(id, 250);
        await advanceServer(ctx(who), id);
      }
      expect([await refusal(id), await counted(who), await shown(who, id)]).toEqual([11, 1, 'no_answer']);
      Object.assign(cf.state, { failOn: '', forbidOn: '' });
      await sinceRefused(id, 250);
      await advanceServer(ctx(who), id);
      expect([cf.packs.size, await refusal(id), await counted(who)]).toEqual([1, 0, 2]);
      answers = 200;
      await report(sha, 'ws-done');
      expect(await advanceServer(ctx(who), id)).toMatchObject({ final: true, status: 'ready' });
    });

    it('counts accepted orders into the account’s ten a day, far from what one server with one renewal uses', async () => {
      const { who, id } = await waiting();
      for (let i = 0; i < 9; i++) {
        await halfHourOver(id);
        expect((await call(who, 'POST', `/${id}/address-retry`)).status).toBe(200);
        // One order and one renewal: eight to go.
        if (i === 0) expect(await counted(who)).toBe(2);
      }
      await halfHourOver(id);
      expect(await retry(who, id)).toEqual([409, 'address_refused_limit']);
      expect([orders(), await counted(who)]).toEqual([10, 10]);
    });

    it('lets four servers of the day and one refusal pass: new servers and orders are two numbers', async () => {
      const who = await owner();
      for (let i = 0; i < 4; i++) {
        const made = await create(who, { workspaces: asked });
        expect(made.status, made.text).toBe(201);
        if (i < 3) expect((await call(who, 'DELETE', `/${made.body.id}`)).status).toBe(200);
      }
      const { id } = (await admin.query("SELECT id FROM managed_servers WHERE account_id = $1 AND status <> 'deleted'", [who.accountId])).rows[0] as { id: string };
      await report((await row(id)).boot_report_sha256 as string, 'ws-address');
      cf.state.failOn = 'certificate_packs/order';
      expect(await retry(who, id)).toEqual([503, 'public_address_failed']);
      cf.state.failOn = '';
      await sinceRefused(id, 6);
      expect((await call(who, 'POST', `/${id}/address-retry`)).status).toBe(200);
    });

    it('keeps a server waiting when the ten are used up, asks again once the day has passed, and removing the server resets nothing', async () => {
      const { who, id } = await waiting();
      cf.state.refuseOrders = 1000;
      // The create, then the refused order and the one after the old certificate's removal, then seven more.
      for (let i = 0; i < 8; i++) {
        await sinceRefused(id, 250);
        const [status] = await retry(who, id);
        expect(status).toBe(503);
      }
      expect(await counted(who)).toBe(10);
      await sinceRefused(id, 250);
      expect(await retry(who, id)).toEqual([409, 'address_refused_limit']);
      expect(await shown(who, id)).toBe('limit');
      const sent = orders();
      // Past the first day it is still waiting.
      await age(id, 25 * 60);
      await stepAge(id, 25 * 60);
      expect((await advanceServer(ctx(who), id)).final).toBe(false);
      expect(orders()).toBe(sent);
      cf.state.refuseOrders = 0;
      await olderOrders(who, 25);
      await advanceServer(ctx(who), id);
      expect([orders(), cf.packs.size, await refusal(id)]).toEqual([sent + 1, 1, 0]);

      // With the number used up (one here), removing the server resets nothing.
      process.env.FX_TUNNEL_ORDERS_PER_DAY = '1';
      expect((await call(who, 'DELETE', `/${id}`)).status).toBe(200);
      const again = await create(who, { workspaces: asked });
      expect([again.status, again.body.error.code]).toEqual([409, 'public_address_daily_limit']);
      await olderOrders(who, 25);
      expect((await create(who, { workspaces: asked })).status).toBe(201);
      delete process.env.FX_TUNNEL_ORDERS_PER_DAY;
    });

    it('never says “later” about a server that will have stopped waiting by then', async () => {
      const { who, id } = await waiting();
      cf.state.refuseOrders = 1000;
      for (let i = 0; i < 8; i++) {
        await sinceRefused(id, 250);
        await retry(who, id);
      }
      await age(id, 60 * 60);
      await sinceRefused(id, 250);
      expect(await shown(who, id)).toBe('over');
      expect(await retry(who, id)).toEqual([409, 'address_no_more']);
      await age(id, 72 * 60 + 1);
      expect(await advanceServer(ctx(who), id)).toMatchObject({ final: true, status: 'failed' });
    });

    it('never deletes a certificate that has become active since the list was read', async () => {
      for (const oneEachName of [true, false]) {
        const { who, id } = await waiting();
        const first = [...cf.packs.keys()];
        cf.state.oneEachName = oneEachName;
        // The earlier certificate turns active while the new order is on its way: refused in one case, taken in the other.
        machineServerDeps.cloudflareFetch = (async (url: string | URL | Request, init?: RequestInit) => {
          const res = await cf.fetchImpl(url as string, init);
          if (String(url).endsWith('certificate_packs/order')) for (const k of first) cf.packs.get(k)!.status = 'active';
          return res;
        }) as typeof fetch;
        const res = await call(who, 'POST', `/${id}/address-retry`);
        expect([res.status, ((await res.json()) as { certificate: string }).certificate]).toEqual([200, oneEachName ? 'there' : 'ordered']);
        expect(cf.packs.has(first[0]!)).toBe(true);
        machineServerDeps.cloudflareFetch = cf.fetchImpl;
        expect((await call(who, 'DELETE', `/${id}`)).status).toBe(200);
        gone();
      }
    });

    it('a queued delete waits for the server’s address longer than a press does', async () => {
      const { who, id } = await waiting();
      const holder = await adminPool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`machine-server-address:${id}`]);
        const queued = deleteManagedServer(ctx(who), id, { removeProjects: false, fromRun: true });
        await new Promise((r) => setTimeout(r, 6_500));
        await holder.query('ROLLBACK');
        expect(await queued).toMatchObject({ status: 'deleted' });
      } finally {
        holder.release();
      }
      gone();
    }, 20_000);

    it('answers at once, or after a short wait, while another caller holds the server’s address', async () => {
      const { who, id } = await waiting();
      machineServerDeps.addressLockWaitMs = 200;
      const holder = await adminPool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`machine-server-address:${id}`]);
        expect(await retry(who, id)).toEqual([409, 'address_busy']);
        const started = Date.now();
        expect(await answer(await call(who, 'DELETE', `/${id}`))).toEqual([409, 'address_busy']);
        expect(Date.now() - started).toBeLessThan(5_000);
        expect(orders()).toBe(1);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
        delete machineServerDeps.addressLockWaitMs;
      }
      expect((await call(who, 'DELETE', `/${id}`)).status).toBe(200);
      gone();
    });

    it('lets an operator write off a row that holds no names, after which Delete finishes', async () => {
      const { who, id } = await madePublic();
      await admin.query('UPDATE managed_servers SET net_hosts = NULL WHERE id = $1', [id]);
      expect(await answer(await call(who, 'DELETE', `/${id}`))).toEqual([409, 'public_address_unnamed']);
      const off = (apply: boolean) => writeOffAddresses(platformOpsPool, { kind: 'unnamed', serverId: id, apply });
      expect((await off(false)).map((s) => s.id)).toEqual([id]);
      expect((await off(true)).map((s) => s.id)).toEqual([id]);
      expect((await call(who, 'DELETE', `/${id}`)).status).toBe(200);
      expect(await off(true)).toEqual([]);
    });

    it('gives up a public server at 74 hours however recently it reported', async () => {
      const { who, id, sha } = await madePublic();
      await report(sha, 'ws-setup');
      await age(id, 73 * 60);
      await stepAge(id, 1);
      expect((await advanceServer(ctx(who), id)).final).toBe(false);
      await age(id, 74 * 60 + 1);
      expect(await advanceServer(ctx(who), id)).toMatchObject({ final: true, status: 'failed' });
    });

    it('asks Cloudflare once about the names of a create that was killed, not at every sweep', async () => {
      const { who, id } = await madePublic();
      await admin.query("UPDATE managed_servers SET provider_server_id = NULL, status = 'failed', failure_code = 'cleanup_failed' WHERE id = $1", [id]);
      world.servers.length = 0;
      await age(id, 90);
      await sweep(who, id);
      gone();
      expect((await row(id)).net_gone_at).not.toBeNull();
      const calls = cf.log.length;
      await sweep(who, id);
      expect(cf.log).toHaveLength(calls);
    });

    it('keeps the names on the row, and is ready only when all three answer', async () => {
      const { who, id, sha } = await madePublic();
      const host = `${netName(id)}.ws.example.test`;
      expect((await row(id)).net_hosts).toEqual([host, `files.${host}`, `preview.${host}`]);
      let preview = 525;
      machineServerDeps.publicFetch = (async (url: string) => new Response(null, { status: String(url).startsWith('https://preview.') ? preview : 200 })) as unknown as typeof fetch;
      await report(sha, 'ws-done');
      expect((await advanceServer(ctx(who), id)).final).toBe(false);
      preview = 404;
      expect(await advanceServer(ctx(who), id)).toMatchObject({ final: true, status: 'ready' });
    });

    it('Delete removes the tunnel and its names, and waits for Cloudflare before the row is gone', async () => {
      const a = await madePublic();
      cf.state.failOn = 'DELETE /zones';
      const stopped = await call(a.who, 'DELETE', `/${a.id}`);
      expect(stopped.status).toBe(503);
      expect(world.servers).toEqual([]);
      expect((await row(a.id)).deleted_at).toBeNull();
      cf.state.failOn = '';
      expect((await call(a.who, 'DELETE', `/${a.id}`)).status).toBeLessThan(300);
      expect((await row(a.id)).deleted_at).not.toBeNull();
      gone();
    });

    it('leaves no tunnel when Cloudflare or the create after it fails', async () => {
      cf.state.failOn = 'POST /zones';
      const who = await owner();
      const res = await create(who, { workspaces: asked });
      expect([res.status, res.body.error.code]).toEqual([503, 'public_address_failed']);
      gone();
      nothingAtHetzner();

      cf.state.failOn = '';
      machineServerDeps.checkpoint = (step) => { if (step === 'server' || step === 'finalize') throw new Error('stopped here'); };
      expect((await create(await owner(), { workspaces: asked })).status).toBeGreaterThanOrEqual(500);
      gone();
      expect(world.servers).toEqual([]);
    });

    it('the sweep removes the address of a create that was killed, and of a server that is gone from Hetzner', async () => {
      const killed = await madePublic();
      // As a create killed between the tunnel and the server leaves it.
      await admin.query("UPDATE managed_servers SET provider_server_id = NULL WHERE id = $1", [killed.id]);
      const credential = (await row(killed.id)).credential_id;
      world.servers.length = 0;
      await sweepOrphans(ctx(killed.who), credential);
      expect(cf.tunnels.size).toBe(1);
      await age(killed.id, 90);
      await sweepOrphans(ctx(killed.who), credential);
      gone();
      expect(await row(killed.id)).toMatchObject({ status: 'failed', failure_code: 'create_failed' });

      const lost = await madePublic();
      world.servers.length = 0;
      await sweepOrphans(ctx(lost.who), (await row(lost.id)).credential_id);
      expect((await row(lost.id)).status).toBe('deleted');
      gone();
    });
  });

  it('the sweep settles a server whose status worker was lost, from its age and Hetzner’s own list', async () => {
    const silent = await made();
    const credential = (await row(silent.id)).credential_id;
    await sweepOrphans(ctx(silent.who), credential);
    expect((await row(silent.id)).status).toBe('creating');
    await age(silent.id, 90);
    await sweepOrphans(ctx(silent.who), credential);
    expect(await row(silent.id)).toMatchObject({ status: 'failed', failure_code: 'workspaces_silent' });

    const done = await made();
    await report(done.sha, 'ws-done');
    await sweepOrphans(ctx(done.who), (await row(done.id)).credential_id);
    expect((await row(done.id)).status).toBe('ready');
  });
});
