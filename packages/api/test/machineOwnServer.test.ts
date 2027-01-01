import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { withTenant } from '@fx/core/src/tenancy/withTenant.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { exportChunks } from '../src/account/export.js';
import { grantLicence } from '../src/machines/licenceAdmin.js';
import { licenceForNewServer } from '../src/machines/licence.js';
import { signerDeps, signerSettings } from '../src/machines/licenceSigner.js';
import { seedAccountWithMember } from './helpers/seed.js';
import { signedBy, startStrictSigner, type Fault, type StrictSigner } from './helpers/strictSigner.js';

/** D#6: a licence text for a server of the person's own. Real handler and database; the licence service is a strict stand-in reached over TLS. */
const BASE = 'http://localhost/api/v1/machine-licences';
const NAMES = ['FX_DEPLOY_PROFILE', 'FX_SESSION_SECRET', 'APP_ORIGIN', 'MACHINE_LICENCE_SERVICE_URL', 'MACHINE_LICENCE_SERVICE_SECRET', 'MACHINE_LICENCE_UPDATE_DAYS'];

describe('a licence text for a server of your own', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  let signer: StrictSigner;
  const saved = Object.fromEntries(NAMES.map((k) => [k, process.env[k]]));
  const deps = { ...signerDeps };

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    signer = await startStrictSigner();
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), platformOpsPool.end(), appUserPool.end(), signer.close()]);
  });
  beforeEach(() => {
    Object.assign(process.env, {
      FX_DEPLOY_PROFILE: 'machines', FX_SESSION_SECRET: 's'.repeat(32), APP_ORIGIN: 'https://app.example',
      MACHINE_LICENCE_SERVICE_URL: signer.url, MACHINE_LICENCE_SERVICE_SECRET: signer.secret, MACHINE_LICENCE_UPDATE_DAYS: '365',
    });
    signerDeps.ca = signer.ca;
    signer.requests.length = 0;
    signer.faults.length = 0;
    signer.onRequest = undefined;
  });
  afterEach(() => {
    Object.assign(signerDeps, deps);
    if (deps.ca === undefined) delete signerDeps.ca;
    for (const k of NAMES) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  type Who = { accountId: string; userId: string };
  type Row = { servers_used: number; installations: { installation: string; text: string | null }[] };
  type Body = { error?: { code: string; message: string }; installation?: string; text?: string; own_server?: boolean; own_server_ask?: boolean; data?: Row[] };
  type Answer = { status: number; body: Body };
  const seed = (role: 'owner' | 'member' = 'owner') => seedAccountWithMember(admin, { role });
  async function call(who: Who, method: 'GET' | 'POST', path = '', body?: unknown): Promise<Answer> {
    await admin.query("DELETE FROM rate_limit_windows WHERE bucket_key LIKE 'session%'");
    const headers = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession(who)}` });
    if (body !== undefined) headers.set('content-type', 'application/json');
    const res = await handleApiRequest(new Request(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), appUserPool, platformOpsPool, ROUTES);
    return { status: res.status, body: (await res.json()) as Body };
  }
  const licensed = async (servers = 2, kind: 'personal' | 'business' = 'business'): Promise<Who & { licence: string }> => {
    const who = await seed();
    // As a purchase makes it: with no end. The operator's grant always has one.
    const { rows } = await platformOpsPool.query<{ id: string }>("SELECT machine_licence_grant($1, $2, $3, $4, 'checkout', $5, NULL, 'checkout', 'paid') AS id",
      [who.accountId, kind, kind === 'personal' ? 1 : 5, servers, `cs_test_${randomUUID().replaceAll('-', '')}`]);
    return { ...who, licence: rows[0]!.id };
  };
  const ask = (who: Who, licence: string, installation: string) => call(who, 'POST', `/${licence}/installations`, { installation });
  const code = (a: Answer) => [a.status, a.body.error?.code];
  const listed = async (who: Who): Promise<Row> => (await call(who, 'GET')).body.data![0]!;
  const places = async (who: Who) => (await admin.query('SELECT installation, signed_text FROM machine_licence_installations WHERE account_id = $1', [who.accountId])).rows;

  it('is not there unless the address, the secret and the update period are all set and in their form', async () => {
    const who = await licensed();
    for (const [name, value] of [
      ['MACHINE_LICENCE_SERVICE_URL', ''], ['MACHINE_LICENCE_SERVICE_URL', signer.url.replace('https:', 'http:')], ['MACHINE_LICENCE_SERVICE_URL', 'https://u:p@127.0.0.1'],
      ['MACHINE_LICENCE_SERVICE_SECRET', ''], ['MACHINE_LICENCE_SERVICE_SECRET', 'short'], ['MACHINE_LICENCE_SERVICE_SECRET', `${'x'.repeat(40)}\n`],
      ['MACHINE_LICENCE_UPDATE_DAYS', ''], ['MACHINE_LICENCE_UPDATE_DAYS', '0'], ['MACHINE_LICENCE_UPDATE_DAYS', '1.5'],
    ] as const) {
      const before = process.env[name];
      process.env[name] = value;
      expect(signerSettings(), `${name}=${value}`).toBeNull();
      expect(code(await ask(who, who.licence, randomUUID()))).toEqual([404, 'not_found']);
      expect((await call(who, 'GET')).body.own_server).toBe(false);
      process.env[name] = before;
    }
    expect(await places(who)).toEqual([]);
    expect(signer.requests).toEqual([]);
    expect((await call(who, 'GET')).body.own_server).toBe(true);
  });

  it('records one place, has the text signed, and gives the same text for the same number without asking again', async () => {
    const who = await licensed();
    const installation = randomUUID();
    const first = await ask(who, who.licence, installation.toUpperCase());
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.installation).toBe(installation);
    expect(signedBy(signer, first.body.text!)).toBe(true);
    const granted = (await admin.query("SELECT to_char((granted_at AT TIME ZONE 'UTC')::date + 365, 'YYYY-MM-DD') AS d FROM machine_licences WHERE id = $1", [who.licence])).rows[0].d;
    expect(signer.requests).toEqual([{ licence: `w-${who.licence}`, installation, kind: 'business', people: 5, updatesUntil: granted }]);
    expect((await ask(who, who.licence, installation)).body.text).toBe(first.body.text);
    expect(signer.requests).toHaveLength(1);
    const seen = await listed(who);
    expect(seen.servers_used).toBe(1);
    expect(seen.installations).toEqual([{ installation, text: first.body.text, licensed: true, added_at: expect.any(String) }]);
  });

  it.each<[string, Fault]>([['a fault of the service', 503], ['a dropped connection', 'drop'], ['no answer in time', 'silent']])(
    'says the service did not answer after %s, keeps the place, and the same number gets its text with no second place', async (_name, fault) => {
      const who = await licensed();
      const installation = randomUUID();
      signerDeps.waitMs = 500;
      signer.faults.push(fault);
      expect(code(await ask(who, who.licence, installation))).toEqual([503, 'licence_service_unavailable']);
      expect((await listed(who)).installations).toEqual([{ installation, text: null, licensed: false, added_at: expect.any(String) }]);
      const again = await ask(who, who.licence, installation);
      expect(again.status).toBe(200);
      expect(signer.requests[1]).toEqual(signer.requests[0]);
      expect((await listed(who)).servers_used).toBe(1);
    });

  it.each<[Fault, number, string, string]>([
    [400, 502, 'licence_service_refused', 'Asking again won’t help'],
    ['not_the_licence', 502, 'licence_service_refused', 'The licence service refused'],
    [409, 409, 'licence_text_changed', 'already signed something else'],
    ['installations_full', 409, 'installations_full', 'set up on too many servers'],
    [429, 429, 'licence_service_busy', 'try again later'],
  ])('words the answer %s truthfully, keeps the place, and says nothing of the service’s own', async (fault, status, name, words) => {
    const who = await licensed();
    const logged = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
    signer.faults.push(fault);
    const answer = await ask(who, who.licence, randomUUID());
    expect(code(answer)).toEqual([status, name]);
    expect(answer.body.error!.message).toContain(words.replace('’', "'"));
    const said = JSON.stringify([answer.body, ...logged.flatMap((s) => s.mock.calls.map(String))]);
    for (const no of [signer.secret, 'not shown:', signer.url]) expect(said).not.toContain(no);
    for (const s of logged) s.mockRestore();
    expect((await listed(who)).servers_used).toBe(1);
  });

  it('never sends more people or a later day of updates than the service signs', async () => {
    process.env.MACHINE_LICENCE_UPDATE_DAYS = '1095';
    expect(signerSettings()).not.toBeNull();
    const longest = await licensed();
    expect((await ask(longest, longest.licence, randomUUID())).status).toBe(200);
    process.env.MACHINE_LICENCE_UPDATE_DAYS = '1096';
    expect(signerSettings()).toBeNull();
    process.env.MACHINE_LICENCE_UPDATE_DAYS = '365';
    const large = await licensed();
    await admin.query('UPDATE machine_licences SET people_included = 1001 WHERE id = $1', [large.licence]);
    signer.requests.length = 0;
    expect(code(await ask(large, large.licence, randomUUID()))).toEqual([409, 'licence_too_large']);
    expect(signer.requests).toEqual([]);
    expect(await places(large)).toEqual([]);
  });

  it('makes no text under a licence that has an end date, which the text could not carry', async () => {
    const who = await seed();
    const dated = String(await grantLicence(platformOpsPool, { accountId: who.accountId, kind: 'business', people: 5, servers: 2, until: new Date('2031-01-05T12:00:00Z'), by: 'test', reason: 'test' }));
    const answer = await ask(who, dated, randomUUID());
    expect(code(answer)).toEqual([409, 'licence_ends']);
    expect(answer.body.error!.message).toBe("This licence ends on 5 January 2031; it can't be used on a server you set up yourself.");
    expect(signer.requests).toEqual([]);
    expect(await places(who)).toEqual([]);
  });

  it('gives a text to the owner only; an admin and a member see that the server is licensed', async () => {
    const who = await licensed();
    const installation = randomUUID();
    const text = (await ask(who, who.licence, installation)).body.text;
    expect((await listed(who)).installations).toEqual([{ installation, text, licensed: true, added_at: expect.any(String) }]);
    expect((await call(who, 'GET')).body.own_server_ask).toBe(true);
    for (const role of ['admin', 'member']) {
      await admin.query('UPDATE account_members SET role = $3 WHERE account_id = $1 AND user_id = $2', [who.accountId, who.userId, role]);
      const seen = await call(who, 'GET');
      expect(seen.body.data![0]!.installations).toEqual([{ installation, text: null, licensed: true, added_at: expect.any(String) }]);
      expect(seen.body.own_server_ask).toBe(false);
      expect((await ask(who, who.licence, installation)).status, role).toBe(403);
    }
  });

  it('leaves the licence text out of "Download my data", which an admin may also ask for, and says where an owner finds it', async () => {
    const who = await licensed();
    const installation = randomUUID();
    const text = (await ask(who, who.licence, installation)).body.text!;
    let file = '';
    for await (const chunk of exportChunks(appUserPool, who.accountId, who.userId, new Date())) file += chunk;
    expect(file).toContain(installation);
    expect(file).not.toContain(text);
    expect(file).not.toContain('signed_text');
    expect((JSON.parse(file) as { notes: { licences: string } }).notes.licences).toContain('An owner of the account finds the text');
  });

  it('says that a wrong secret or address is on our side, and never shows the secret', async () => {
    const who = await licensed();
    process.env.MACHINE_LICENCE_SERVICE_SECRET = 'w'.repeat(40);
    const answer = await ask(who, who.licence, randomUUID());
    expect(code(answer)).toEqual([503, 'licence_service_setup']);
    expect(answer.body.error!.message).toContain('on our side');
    expect(answer.body.error!.message).not.toContain("won't help");
    expect(JSON.stringify(answer.body)).not.toContain('wwww');
    process.env.MACHINE_LICENCE_SERVICE_SECRET = signer.secret;
    process.env.MACHINE_LICENCE_SERVICE_URL = `${signer.url}/not-here`;
    expect(code(await ask(who, who.licence, randomUUID()))).toEqual([503, 'licence_service_setup']);
  });

  it('two presses at the same moment: one place for one number, and one winner for the last place', async () => {
    const who = await licensed(1);
    const installation = randomUUID();
    const same = await Promise.all([ask(who, who.licence, installation), ask(who, who.licence, installation)]);
    expect(same.map((a) => a.status)).toEqual([200, 200]);
    expect(same[0]!.body.text).toBe(same[1]!.body.text);
    expect(await places(who)).toHaveLength(1);
    const other = await licensed(1);
    const two = await Promise.all([ask(other, other.licence, randomUUID()), ask(other, other.licence, randomUUID())]);
    expect(two.map((a) => a.status).sort()).toEqual([200, 409]);
    expect(two.find((a) => a.status === 409)!.body.error!.code).toBe('licence_servers');
    expect(await places(other)).toHaveLength(1);
  });

  it('shares the places with the servers made here', async () => {
    const who = await licensed(1);
    await ask(who, who.licence, randomUUID());
    await expect(withTenant(appUserPool, who.accountId, who.userId, (c) => licenceForNewServer(c, who.accountId, 1))).rejects.toMatchObject({ code: 'licence_servers' });
  });

  it('hands out no text for a licence taken back while the service was signing, nor shows it later', async () => {
    const who = await licensed();
    const installation = randomUUID();
    signer.onRequest = async () => void (await platformOpsPool.query("SELECT machine_licence_revoke($1, 'operator', 'test', 'test')", [who.licence]));
    expect(code(await ask(who, who.licence, installation))).toEqual([409, 'licence_taken_back']);
    expect(await places(who)).toEqual([{ installation, signed_text: null }]);
    signer.onRequest = undefined;
    expect(code(await ask(who, who.licence, installation))).toEqual([409, 'licence_taken_back']);
    expect(signer.requests).toHaveLength(1);
  });

  it('stops showing a text once its licence is taken back', async () => {
    const who = await licensed();
    await ask(who, who.licence, randomUUID());
    await platformOpsPool.query("SELECT machine_licence_revoke($1, 'operator', 'test', 'test')", [who.licence]);
    expect((await listed(who)).installations[0]!.text).toBeNull();
  });

  it('answers another account’s licence like one that does not exist, and lets no member take a place', async () => {
    const who = await licensed();
    const other = await licensed();
    for (const licence of [other.licence, randomUUID(), 'not-an-id']) expect(code(await ask(who, licence, randomUUID())), licence).toEqual([404, 'not_found']);
    const member = await seed('member');
    expect((await ask(member, other.licence, randomUUID())).status).toBe(403);
    expect((await ask(who, who.licence, 'not-a-number')).status).toBe(422);
    expect(signer.requests).toEqual([]);
    expect(await places(other)).toEqual([]);
  });

  it('makes nothing for an account that is waiting to be deleted', async () => {
    const who = await licensed();
    await admin.query("UPDATE accounts SET deletion_requested_at = now(), deletion_due_at = now() + interval '14 days' WHERE id = $1", [who.accountId]);
    expect(code(await ask(who, who.licence, randomUUID()))).toEqual([409, 'deletion_pending']);
    expect(await places(who)).toEqual([]);
  });
});
