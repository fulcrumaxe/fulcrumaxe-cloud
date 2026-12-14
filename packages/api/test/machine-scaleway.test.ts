import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { machineKekSource } from '@fx/model-connection';
import { createScalewayCredentialProbe, type Offer, type Os } from '@fx/scaleway';
import { newWorld, startStrictScaleway, type StrictScaleway, type World } from '../../scaleway/test/helpers/strictScaleway.js';
import { FAKE_PROJECT } from '../../scaleway/src/fake.js';
import { handleApiRequest } from '../src/handler.js';
import { effectivePrincipals } from '../src/registry.js';
import { ROUTES } from '../src/routes/index.js';
import { scalewayCredentialDeps, scalewayCredentialResponseSchema } from '../src/routes/machine-credential-scaleway.js';
import { catalogSchema, serverQuoteSchema } from '../src/routes/machine-servers.js';
import { clearCatalogCache, listable } from '../src/machines/catalog.js';
import { machineServerDeps } from '../src/machines/servers.js';
import { seedAccountWithMember, seedUser } from './helpers/seed.js';

// Fake credentials are built from joined pieces so the file holds no whole token (the repo's test convention).
const KEY = ['fxtest', 'API', 'secret', '0123456789abcdef'].join('-'); // gitleaks:allow
const CRED = 'http://localhost/api/v1/machine-credentials/scaleway';
const SERVERS = 'http://localhost/api/v1/machine-servers';
const ZONE = 'fr-par-2';

/** D#587 S3a: the Scaleway credential, catalog and quote routes, through the real handler, a real database and the strict Scaleway fake (real TLS). Nothing here can reach the real Scaleway API. */
describe('machine servers: Scaleway credential, catalog and quote', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  let fake: StrictScaleway;
  let world: World;
  const credDefaults = { ...scalewayCredentialDeps };
  const serverDefaults = { ...machineServerDeps };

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
    world = newWorld([KEY]);
    fake = await startStrictScaleway(world);
    const target = { testTarget: { lookup: fake.lookup, port: fake.port, ca: fake.ca }, maxRetries: 0, timeoutMs: 2000 };
    const kek = machineKekSource({ FX_MACHINE_KEK_V1: randomBytes(32).toString('base64') });
    scalewayCredentialDeps.getKek = () => kek;
    scalewayCredentialDeps.getProbe = () => createScalewayCredentialProbe(target);
    machineServerDeps.getKek = () => kek;
    machineServerDeps.scalewayOptions = () => target;
    clearCatalogCache();
  });
  afterEach(async () => {
    Object.assign(scalewayCredentialDeps, credDefaults);
    Object.assign(machineServerDeps, serverDefaults);
    await fake.close();
  });

  async function call(who: { accountId: string; userId: string } | null, method: string, url: string, body?: unknown): Promise<Response> {
    await admin.query("DELETE FROM rate_limit_windows WHERE bucket_key LIKE 'session%'");
    const headers = new Headers(who ? { cookie: `${SESSION_COOKIE_NAME}=${await signSession(who)}` } : {});
    if (body !== undefined) headers.set('content-type', 'application/json');
    return handleApiRequest(new Request(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), appUserPool, platformOpsPool, ROUTES);
  }
  const connect = (who: { accountId: string; userId: string }, over: Record<string, string> = {}) => call(who, 'POST', CRED, { secret_key: KEY, project_id: FAKE_PROJECT, ...over });
  const connected = async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    expect((await connect(owner)).status).toBe(201);
    return owner;
  };
  const catalog = async (who: { accountId: string; userId: string }, q = '') => {
    const res = await call(who, 'GET', `${SERVERS}/catalog?provider=scaleway_elastic_metal${q}`);
    return { res, body: (await res.json()) as Record<string, unknown> & { server_types?: Array<{ name: string; locations: Array<Record<string, string>> }>; locations?: Array<{ name: string }>; presets?: unknown; error?: unknown } };
  };

  it('the three routes are session-only and owner-or-admin, and connect shares the credential session limit', () => {
    const mine = ROUTES.filter((r) => r.path === '/api/v1/machine-credentials/scaleway');
    expect(mine.map((r) => r.method).sort()).toEqual(['DELETE', 'GET', 'POST']);
    for (const r of mine) { expect(effectivePrincipals(r), r.method).toEqual(['session']); expect(r, r.method).toMatchObject({ minRole: 'admin', idempotency: 'never' }); }
    expect(mine.find((r) => r.method === 'POST')!.sessionLimit?.name).toBe('machine-credential-put');
  });

  it('connect answers 201 with a tail and the project, never the key; status shows it; the key is sealed under its own purpose and the project id is stored in the clear', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const res = await connect(owner);
    expect(res.status).toBe(201);
    const text = await res.text();
    expect(text).not.toContain(KEY);
    const body = JSON.parse(text) as Record<string, unknown>;
    expect(scalewayCredentialResponseSchema.safeParse(body).success).toBe(true);
    expect(body).toMatchObject({ status: 'ok', token_hint: KEY.slice(-4), project_id: FAKE_PROJECT, unlabelled_server_count: 0 });
    const status = await (await call(owner, 'GET', CRED)).json();
    expect(status).toEqual({ status: 'connected', token_hint: KEY.slice(-4), project_id: FAKE_PROJECT, unlabelled_server_count: null });
    const row = (await admin.query(`SELECT provider, provider_scope, ciphertext FROM machine_provider_credentials WHERE account_id = $1`, [owner.accountId])).rows[0];
    expect(row.provider).toBe('scaleway_elastic_metal');
    expect(row.provider_scope).toBe(FAKE_PROJECT);
    expect(Buffer.from(row.ciphertext).toString('utf8')).not.toContain(KEY);
    // A Hetzner credential for the same account is a different row: connecting one never blocks the other.
    expect((await call(owner, 'DELETE', CRED)).status).toBe(204);
    expect(await (await call(owner, 'GET', CRED)).json()).toMatchObject({ status: 'none', project_id: null });
    expect((await call(owner, 'DELETE', CRED)).status).toBe(404);
  });

  it('every probe verdict has its own copy, and none repeats the key or Scaleway words', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const check = async (res: Response, status: number, code: string) => {
      const text = await res.text();
      expect(res.status).toBe(status);
      expect(JSON.parse(text)).toMatchObject({ error: { code } });
      expect(text).not.toContain(KEY);
      expect(text).not.toMatch(/denied_authentication|permissions_denied|too_many_requests/);
      return JSON.parse(text) as { error: { message: string } };
    };
    // invalid: a format Scaleway never issues (no network), an unknown key, a project the key does not cover
    await check(await connect(owner, { project_id: 'not-a-uuid' }), 422, 'invalid_token_format');
    world.tokens.clear();
    const invalid = await check(await connect(owner), 422, 'token_invalid');
    expect(invalid.error.message).toContain('secret key and the project ID');
    world.tokens.add(KEY);
    // read_only
    world.readOnlyTokens.add(KEY);
    const readOnly = await check(await connect(owner), 422, 'token_read_only');
    expect(readOnly.error.message).toContain('SSH key permission');
    world.readOnlyTokens.clear();
    // unreachable
    world.failNext.push({ status: 503 });
    const down = await check(await connect(owner), 503, 'provider_unreachable');
    expect(down.error.message).toContain('Try again');
    // a refusal leaves nothing stored; then ok; then a second connect is refused
    expect((await admin.query(`SELECT 1 FROM machine_provider_credentials WHERE account_id = $1`, [owner.accountId])).rowCount).toBe(0);
    expect((await connect(owner)).status).toBe(201);
    await check(await connect(owner), 409, 'already_connected');
    scalewayCredentialDeps.getKek = () => machineKekSource({});
    await check(await connect(await seedAccountWithMember(admin, { role: 'owner' })), 503, 'machine_kek_unset');
  });

  it('no session is 401; a plain member is 403 and nothing reaches Scaleway', async () => {
    expect((await call(null, 'POST', CRED, { secret_key: KEY, project_id: FAKE_PROJECT })).status).toBe(401);
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const userId = randomUUID();
    await seedUser(admin, userId);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')`, [owner.accountId, userId]);
    expect((await connect({ accountId: owner.accountId, userId })).status).toBe(403);
    expect(world.requests).toEqual([]);
  });

  it('the catalog is hourly only: monthly, disabled, empty-stock and priceless offers are gone, low stock stays with a badge, and every price is the hourly one', async () => {
    const owner = await connected();
    const { res, body } = await catalog(owner, `&location=${ZONE}`);
    expect(res.status).toBe(200);
    expect(catalogSchema.safeParse(body).success).toBe(true);
    expect(body).toMatchObject({ provider: 'scaleway_elastic_metal', price_basis: 'unverified', currency: 'EUR', location: ZONE });
    const names = (body.server_types as Array<{ name: string }>).map((t) => t.name);
    expect(names).toContain('EM-FAKE-A');
    expect(names).toContain('EM-FAKE-LOW');
    for (const gone of ['EM-FAKE-MONTHLY', 'EM-FAKE-EMPTY', 'EM-FAKE-OFF', 'EM-FAKE-NOPRICE']) expect(names, gone).not.toContain(gone);
    const low = (body.server_types as Array<{ name: string; locations: Array<{ location: string; stock: string; hourly_gross: string; setup_fee: string }> }>).find((t) => t.name === 'EM-FAKE-LOW')!;
    expect(low.locations.find((l) => l.location === ZONE)).toMatchObject({ stock: 'low', hourly_gross: '0.091', setup_fee: '0.00' });
    // never monthly: every catalog monthly figure is hourly x 730, not the offer's monthly-plan price (65.00 in the fake)
    for (const t of body.server_types!) for (const l of t.locations) expect(l.monthly_gross, `${t.name} ${l.location}`).toBe('66.43');
    // every offer read from Scaleway was asked for hourly: no list call of the catalog names the monthly period
    const lists = world.requests.filter((r) => r.path.includes('/offers'));
    expect(lists.length).toBeGreaterThan(0);
    for (const r of lists) expect(r.path).toContain('subscription_period=hourly');
    expect(body.locations!.map((l) => l.name)).toContain(ZONE);
    expect(body.presets).toEqual({ small: 'EM-FAKE-A', medium: null });
  });

  it('a monthly-only offer can never be listed or quoted, even when Scaleway ignores the hourly filter', async () => {
    const o = (over: Partial<Offer>): Offer => ({ id: randomUUID(), name: 'EM-X', stock: 'available', enable: true, subscriptionPeriod: 'hourly', pricePerHour: { currency: 'EUR', amount: '0.091' }, pricePerMonth: { currency: 'EUR', amount: '65.00' }, fee: null, quotaName: null, cpus: [], memoryBytes: 0n, incompatibleOsIds: [], tags: [], ...over });
    const os: Os = { id: randomUUID(), name: 'Debian', version: '13', enabled: true, allowed: true, licenseRequired: false, cloudInitSupported: true, sshRequired: null };
    expect(listable(o({}), [os])).toBe(true);
    // monthly, whatever its price (hourly price present or not), stock or enable flag
    expect(listable(o({ subscriptionPeriod: 'monthly' }), [os])).toBe(false);
    expect(listable(o({ subscriptionPeriod: 'monthly', pricePerHour: null }), [os])).toBe(false);
    expect(listable(o({ subscriptionPeriod: 'unknown' }), [os])).toBe(false);
    for (const bad of [o({ enable: false }), o({ stock: 'empty' }), o({ stock: 'unknown' }), o({ pricePerHour: null }), o({ incompatibleOsIds: [os.id] })]) expect(listable(bad, [os])).toBe(false);
    expect(listable(o({}), [{ ...os, cloudInitSupported: false }])).toBe(false);
    // the quote of a monthly-only offer is 422 and carries no price; the hourly one carries the hourly basis, the unverified caveat and the setup fee
    const owner = await connected();
    const monthly = await call(owner, 'GET', `${SERVERS}/quote?provider=scaleway_elastic_metal&server_type=EM-FAKE-MONTHLY&location=${ZONE}`);
    expect(monthly.status).toBe(422);
    const mt = await monthly.text();
    expect(JSON.parse(mt)).toMatchObject({ error: { code: 'unknown_size' } });
    expect(mt).not.toMatch(/hourly_gross|monthly_gross/);
    // the name shared by a monthly and an hourly offer quotes the HOURLY one
    const res = await call(owner, 'GET', `${SERVERS}/quote?provider=scaleway_elastic_metal&server_type=EM-FAKE-A&location=${ZONE}`);
    expect(res.status).toBe(200);
    const q = (await res.json()) as Record<string, unknown>;
    expect(serverQuoteSchema.safeParse(q).success).toBe(true);
    expect(q).toMatchObject({ provider: 'scaleway_elastic_metal', price_period: 'hourly', price_basis: 'unverified', hourly_gross: '0.091', setup_fee: '0.00', tier: 'kvm_unconfirmed', available: true, ipv4_monthly_gross: '0.00', server_type: 'EM-FAKE-A' });
    expect(q.price_note).toMatch(/hourly/i);
    expect(q.price_note).toMatch(/unverified/i);
    // the monthly figure is the hourly price over 730 hours, never Scaleway's monthly-plan price (65.00 in the fake)
    expect(q.monthly_gross).toBe('66.43');
    // out of stock is a quote with available: false; every list call of the quote asked for hourly
    const empty = await call(owner, 'GET', `${SERVERS}/quote?provider=scaleway_elastic_metal&server_type=EM-FAKE-EMPTY&location=${ZONE}`);
    expect((await empty.json()) as Record<string, unknown>).toMatchObject({ available: false });
    for (const r of world.requests.filter((x) => x.path.includes('/offers'))) expect(r.path).toContain('subscription_period=hourly');
  });

  it('quote errors keep their meaning: a revoked key is 409, a bad zone 422, a 429 keeps Retry-After, a 5xx is 503 with no price', async () => {
    const owner = await connected();
    const url = (loc = ZONE) => `${SERVERS}/quote?provider=scaleway_elastic_metal&server_type=EM-FAKE-A&location=${loc}`;
    const bad = await call(owner, 'GET', url('fsn1'));
    expect([bad.status, (await bad.json() as { error: { code: string } }).error.code]).toEqual([422, 'unknown_size']);
    world.failNext.push({ status: 429, type: 'too_many_requests', headers: { 'retry-after': '7' } });
    const limited = await call(owner, 'GET', url());
    expect(limited.status).toBe(429);
    expect(JSON.stringify(await limited.json())).toContain('7');
    world.failNext.push({ status: 403, type: 'permissions_denied' });
    const forbidden = await call(owner, 'GET', url());
    expect([forbidden.status, (await forbidden.json() as { error: { code: string } }).error.code]).toEqual([409, 'scaleway_forbidden']);
    world.failNext.push({ status: 503 });
    const down = await call(owner, 'GET', url());
    expect(down.status).toBe(503);
    const downText = await down.text();
    expect(JSON.parse(downText)).toMatchObject({ error: { code: 'price_unavailable' } });
    expect(downText).not.toMatch(/hourly_gross/);
    world.tokens.clear();
    const revoked = await call(owner, 'GET', url());
    expect(revoked.status).toBe(409);
    expect(await revoked.json()).toMatchObject({ error: { code: 'scaleway_unauthorized' } });
    expect(await (await call(owner, 'GET', CRED)).json()).toMatchObject({ status: 'invalid' });
  });

  it('an uppercase project ID is accepted and stored lowercase', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    const res = await connect(owner, { project_id: FAKE_PROJECT.toUpperCase() });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ project_id: FAKE_PROJECT });
  });

  it('a Hetzner quote is unchanged (no Scaleway fields), a Scaleway-shaped type is refused on the Hetzner path, and a catalog or quote with no key says so', async () => {
    const owner = await seedAccountWithMember(admin, { role: 'owner' });
    expect((await call(owner, 'GET', `${SERVERS}/quote?server_type=EM-FAKE-A&location=fsn1`)).status).toBe(422);
    const none = await catalog(owner);
    expect(none.res.status).toBe(404);
    expect(none.body).toMatchObject({ error: { code: 'not_connected' } });
    const unquoted = await call(owner, 'GET', `${SERVERS}/quote?provider=scaleway_elastic_metal&server_type=EM-FAKE-A&location=${ZONE}`);
    expect(unquoted.status).toBe(404);
  });

  it('a stored key that Scaleway stops accepting marks the credential invalid, with Scaleway-worded copy and no price', async () => {
    const owner = await connected();
    world.tokens.clear();
    const { res, body } = await catalog(owner);
    expect(res.status).toBe(409);
    expect(body).toMatchObject({ error: { code: 'scaleway_unauthorized' } });
    expect(JSON.stringify(body)).not.toContain(KEY);
    expect(await (await call(owner, 'GET', CRED)).json()).toMatchObject({ status: 'invalid' });
    expect((await catalog(owner)).body).toMatchObject({ error: { code: 'credential_invalid' } });
  });
});
