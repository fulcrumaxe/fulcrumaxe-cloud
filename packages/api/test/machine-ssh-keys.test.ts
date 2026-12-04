import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { insertApiToken } from '@fx/core/src/tokens/service.js';
import { connectHetznerCredential, machineKekSource } from '@fx/model-connection';
import { createHetznerCredentialProbe } from '../../hetzner/src/index.js';
import { newWorld, seedSshKey, startStrictHetzner, TEST_SSH_KEY_ID, type FakeWorld, type StrictHetzner } from '../../hetzner/test/helpers/strictHetzner.js';
import { handleApiRequest } from '../src/handler.js';
import { effectivePrincipals } from '../src/registry.js';
import { ROUTES } from '../src/routes/index.js';
import { generateToken } from '../src/tokens/format.js';
import { hashToken } from '../src/tokens/resolve.js';
import { sshKeyDeleteSchema, sshKeyListSchema, sshKeySchema } from '../src/routes/machine-ssh-keys.js';
import { machineServerDeps } from '../src/machines/servers.js';
import { deleteAccountSshKey } from '../src/machines/sshKeys.js';
import { seedAccountWithMember, seedUser } from './helpers/seed.js';
import { ed25519Line, rsaLine } from './helpers/sshKeyLines.js';

/** The armour is joined from parts: a file holding the whole marker is refused by the secret scan. */
const ARMOUR = (w: string): string => '-----' + w + ' OPENSSH PRIVATE ' + 'KEY-----';
const BASE = 'http://localhost/api/v1/machine-ssh-keys';
const newToken = (): string => randomBytes(48).toString('base64').replace(/[^A-Za-z0-9]/g, '').padEnd(64, 'x').slice(0, 64);
type Who = { accountId: string; userId: string };
interface KeyReply { id: number; name: string; fingerprint: string; created: string }

/** D#587: list, add and delete the SSH keys of the person's Hetzner project, through the real handler, a real database and the strict Hetzner fake. */
describe('machine SSH keys', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  let fake: StrictHetzner;
  let world: FakeWorld;
  let token: string;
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
    token = newToken();
    world = newWorld([token]);
    seedSshKey(world);
    fake = await startStrictHetzner(world);
    const kek = machineKekSource({ FX_MACHINE_KEK_V1: randomBytes(32).toString('base64') });
    machineServerDeps.getKek = () => kek;
    machineServerDeps.hetznerOptions = () => ({ maxRetries: 0, timeoutMs: 2000, sleep: async () => undefined, testTarget: { lookup: fake.lookup, port: fake.port, ca: fake.ca } });
  });
  afterEach(async () => {
    Object.assign(machineServerDeps, defaults);
    await fake.close();
  });

  const probe = () => createHetznerCredentialProbe({ maxRetries: 0, testTarget: { lookup: fake.lookup, port: fake.port, ca: fake.ca } });
  async function owner(opts: { connect?: boolean; token?: string; role?: 'owner' | 'admin' } = {}): Promise<Who> {
    const who = await seedAccountWithMember(admin, { role: opts.role ?? 'owner' });
    if (opts.connect !== false) await connectHetznerCredential({ pool: appUserPool, principal: who, kek: machineServerDeps.getKek(), probe: probe() }, { token: opts.token ?? token });
    return who;
  }
  async function call(who: Who | null, method: string, path: string, body?: unknown): Promise<Response> {
    await admin.query("DELETE FROM rate_limit_windows WHERE bucket_key LIKE 'session%'");
    const h = new Headers(who ? { cookie: `${SESSION_COOKIE_NAME}=${await signSession(who)}` } : {});
    if (body !== undefined) h.set('content-type', 'application/json');
    return handleApiRequest(new Request(`${BASE}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), appUserPool, platformOpsPool, ROUTES);
  }
  const add = (who: Who | null, name: string, publicKey: string) => call(who, 'POST', '', { name, public_key: publicKey });
  /** The key rows of the audit log (the credential's own connect row shares the action name and is not one). */
  const audit = async (accountId: string, action: string) => (await admin.query(`SELECT payload FROM audit_log WHERE account_id = $1 AND action = $2 AND payload->>'kind' = 'ssh_key' ORDER BY created_at`, [accountId, action])).rows.map((r) => r.payload as Record<string, unknown>);
  const hetznerWrites = () => world.requests.filter((r) => r.method !== 'GET');
  async function server(who: Who, status: string, keyId: number | null): Promise<string> {
    const cred = (await admin.query(`SELECT id FROM machine_provider_credentials WHERE account_id = $1`, [who.accountId])).rows[0].id as string;
    const tok = randomUUID();
    await admin.query(`INSERT INTO runner_provisioning_tokens (id, account_id, created_by, token_sha256, credential_mode, expires_at) VALUES ($1, $2, $3, $4, 'subscription', now() + interval '1 hour')`, [tok, who.accountId, who.userId, randomBytes(32).toString('hex')]);
    const deleted = status === 'deleted';
    return (await admin.query(
      `INSERT INTO managed_servers (account_id, kind, credential_id, name, status, created_by, provisioning_token_id, provider_ssh_key_id ${deleted ? ', deleted_at, deleted_by' : ''}) VALUES ($1, 'hetzner_cloud', $2, $3, $4, $5, $6, $7 ${deleted ? ', now(), $5' : ''}) RETURNING id`,
      [who.accountId, cred, `box-${randomUUID().slice(0, 6)}`, status, who.userId, tok, keyId === null ? null : String(keyId)])).rows[0].id as string;
  }

  describe('the routes', () => {
    it('are session-only and owner-or-admin, each with its own session limit and no idempotency key', () => {
      const mine = ROUTES.filter((r) => r.path.startsWith('/api/v1/machine-ssh-keys'));
      expect(mine.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /api/v1/machine-ssh-keys', 'POST /api/v1/machine-ssh-keys', 'DELETE /api/v1/machine-ssh-keys/{id}']);
      for (const r of mine) { expect(effectivePrincipals(r), r.operationId).toEqual(['session']); expect(r.minRole, r.operationId).toBe('admin'); expect(r.idempotency).toBe('never'); expect(r.sessionLimit, r.operationId).toBeDefined(); }
      expect(mine.find((r) => r.method === 'POST')?.sessionLimit?.name).toBe('machine-ssh-key-write');
    });

    it('answer 401 with no session, 403 to a plain member and to an API token with every scope, and nothing reaches Hetzner', async () => {
      const who = await owner();
      world.requests.length = 0;
      const memberId = randomUUID();
      await seedUser(admin, memberId);
      await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')`, [who.accountId, memberId]);
      const plain = { accountId: who.accountId, userId: memberId };
      for (const [m, path, body] of [['GET', '', undefined], ['POST', '', { name: 'x', public_key: ed25519Line() }], ['DELETE', `/${TEST_SSH_KEY_ID}`, undefined]] as const) {
        expect((await call(null, m, path, body)).status, `anon ${m}`).toBe(401);
        expect((await call(plain, m, path, body)).status, `member ${m}`).toBe(403);
      }
      const plaintext = generateToken();
      await insertApiToken(appUserPool, { accountId: who.accountId, createdBy: who.userId, tokenHash: hashToken(plaintext), displayHint: 'fxat_...test', scopes: ['read', 'work_items:write'], expiresAt: new Date(Date.now() + 86_400_000) });
      for (const [m, path, body] of [['GET', '', undefined], ['POST', '', { name: 'x', public_key: ed25519Line() }], ['DELETE', `/${TEST_SSH_KEY_ID}`, undefined]] as const) {
        const res = await handleApiRequest(new Request(`${BASE}${path}`, { method: m, headers: { authorization: `Bearer ${plaintext}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }), appUserPool, platformOpsPool, ROUTES);
        expect(res.status, `token ${m}`).toBe(403);
      }
      expect(world.requests).toEqual([]);
      expect(world.sshKeys.map((k) => k.id)).toEqual([TEST_SSH_KEY_ID]);
    });

    it('with no Hetzner token connected, answer 404 not_connected and call nothing', async () => {
      const who = await owner({ connect: false });
      for (const [m, path, body] of [['GET', '', undefined], ['POST', '', { name: 'x', public_key: ed25519Line() }], ['DELETE', `/${TEST_SSH_KEY_ID}`, undefined]] as const) {
        const res = await call(who, m, path, body);
        expect(res.status, m).toBe(404);
        expect(await res.json()).toMatchObject({ error: { code: 'not_connected' } });
      }
      expect(world.requests).toEqual([]);
    });
  });

  describe('list', () => {
    it('answers the id, name, fingerprint and creation time of each key, newest first, and never the key text', async () => {
      const who = await owner();
      world.sshKeys.push({ ...world.sshKeys[0]!, id: 5000, name: 'newer', fingerprint: 'fp:newer', created: '2026-03-01T00:00:00+00:00' });
      const res = await call(who, 'GET', '');
      expect(res.status).toBe(200);
      const body = await res.json() as { keys: KeyReply[] };
      expect(sshKeyListSchema.parse(body).keys.map((k) => k.id)).toEqual([5000, TEST_SSH_KEY_ID]);
      expect(body.keys[1]).toEqual({ id: TEST_SSH_KEY_ID, name: 'my laptop', fingerprint: expect.any(String), created: '2026-01-01T00:00:00+00:00' });
      expect(JSON.stringify(body)).not.toMatch(/ssh-ed25519|public_key/);
    });

    it('leaves out the throwaway keys the app made for servers of an older version', async () => {
      const who = await owner();
      world.sshKeys.push({ ...world.sshKeys[0]!, id: 9001, name: 'fx-old', fingerprint: 'fp:old', labels: { 'fx-managed': '1', 'fx-ephemeral-key': '1' } });
      const body = await (await call(who, 'GET', '')).json() as { keys: KeyReply[] };
      expect(body.keys.map((k) => k.id)).toEqual([TEST_SSH_KEY_ID]);
    });

    it('opens each account\'s own stored token: a second account\'s calls carry its own token, never the first\'s', async () => {
      const t2 = newToken();
      world.tokens.add(t2);
      const a = await owner();
      const b = await owner({ token: t2 });
      world.requests.length = 0;
      expect((await call(a, 'GET', '')).status).toBe(200);
      const authA = new Set(world.requests.map((r) => r.headers.authorization));
      world.requests.length = 0;
      expect((await call(b, 'GET', '')).status).toBe(200);
      const authB = new Set(world.requests.map((r) => r.headers.authorization));
      expect([...authA]).toEqual([`Bearer ${token}`]);
      expect([...authB]).toEqual([`Bearer ${t2}`]);
    });
  });

  describe('add', () => {
    it('adds an ed25519 key with a name: Hetzner gets the normalised line and our labels, the answer has no key text, and one audit row names the key', async () => {
      const who = await owner();
      world.requests.length = 0;
      const line = ed25519Line();
      const res = await add(who, '  build box ', `${line} someone@somewhere; rm -rf /`);
      expect(res.status).toBe(201);
      const body = sshKeySchema.parse(await res.json());
      expect(body).toMatchObject({ name: 'build box' });
      const sent = JSON.parse(hetznerWrites()[0]!.body) as { name: string; public_key: string; labels: Record<string, string> };
      expect(hetznerWrites()).toHaveLength(1);
      expect(sent).toEqual({ name: 'build box', public_key: line, labels: { 'fx-managed': '1', 'fx-account': who.accountId } });
      expect(JSON.stringify(body)).not.toContain(line);
      expect(await audit(who.accountId, 'machine_credential.added')).toEqual([expect.objectContaining({ kind: 'ssh_key', key_id: String(body.id), name: 'build box', fingerprint: body.fingerprint })]);
      // The list shows it, and the key is chooseable.
      expect((await (await call(who, 'GET', '')).json() as { keys: KeyReply[] }).keys.map((k) => k.id)).toContain(body.id);
    });

    it('adds an RSA key of 3072 bits', async () => {
      const who = await owner();
      expect((await add(who, 'rsa key', rsaLine(3072))).status).toBe(201);
    });

    it('refuses a bad name or key with 422, sends nothing to Hetzner, and never echoes what was sent', async () => {
      const who = await owner();
      world.requests.length = 0;
      const secret = '' + ARMOUR('BEGIN') + '\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZWQyNTUxOQ==\n' + ARMOUR('END');
      const cases: Array<[string, string, string]> = [
        ['private', 'mine', secret], ['rsa2048', 'mine', rsaLine(2048)], ['ecdsa', 'mine', 'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTY='], ['empty', 'mine', ''],
        ['two lines', 'mine', `${ed25519Line()}\n${ed25519Line()}`], ['no name', '', ed25519Line()], ['odd name', 'a<b>', ed25519Line()], ['long name', 'x'.repeat(65), ed25519Line()],
      ];
      for (const [label, name, key] of cases) {
        const res = await add(who, name, key);
        const text = await res.text();
        expect(res.status, label).toBe(422);
        expect(text, label).not.toContain('b3BlbnNzaC1rZXktdjEAAAAA');
        expect(text, label).not.toContain('BEGIN OPENSSH');
      }
      expect((await add(who, 'mine', secret)).status).toBe(422);
      expect(await (await add(who, 'mine', secret)).json()).toMatchObject({ error: { code: 'invalid_ssh_key' } });
      expect(world.requests).toEqual([]);
      expect(await audit(who.accountId, 'machine_credential.added')).toEqual([]);
    });

    it('refuses an extra field and a missing one with 422', async () => {
      const who = await owner();
      world.requests.length = 0;
      expect((await call(who, 'POST', '', { name: 'a', public_key: ed25519Line(), labels: { x: 'y' } })).status).toBe(422);
      expect((await call(who, 'POST', '', { name: 'a' })).status).toBe(422);
      expect((await call(who, 'POST', '', { public_key: ed25519Line() })).status).toBe(422);
      expect(world.requests).toEqual([]);
    });

    it('answers 409 ssh_key_exists for a key Hetzner already holds, and 409 ssh_key_limit when the project is full', async () => {
      const who = await owner();
      const line = ed25519Line();
      expect((await add(who, 'first', line)).status).toBe(201);
      const dup = await add(who, 'again', line);
      expect(dup.status).toBe(409);
      expect(await dup.json()).toMatchObject({ error: { code: 'ssh_key_exists' } });
      world.failNext.push({ method: 'POST', path: '/ssh_keys', status: 403, code: 'resource_limit_exceeded' });
      const full = await add(who, 'last', ed25519Line());
      expect(full.status).toBe(409);
      expect(await full.json()).toMatchObject({ error: { code: 'ssh_key_limit' } });
    });
  });

  describe('delete', () => {
    it('deletes a key nothing uses, answers it, and writes one audit row; a second delete is 404', async () => {
      const who = await owner();
      const res = await call(who, 'DELETE', `/${TEST_SSH_KEY_ID}`);
      expect(res.status).toBe(200);
      expect(sshKeyDeleteSchema.parse(await res.json())).toEqual({ id: TEST_SSH_KEY_ID, deleted: true });
      expect(world.sshKeys).toEqual([]);
      expect(await audit(who.accountId, 'machine_credential.removed')).toEqual([expect.objectContaining({ kind: 'ssh_key', key_id: String(TEST_SSH_KEY_ID), name: 'my laptop' })]);
      expect((await call(who, 'DELETE', `/${TEST_SSH_KEY_ID}`)).status).toBe(404);
    });

    it('is refused with 409 ssh_key_in_use while any server that is not deleted was made with the key: parked, creating, starting, ready, failed, parking, deleting', async () => {
      const who = await owner();
      for (const status of ['parked', 'creating', 'starting', 'ready', 'failed', 'parking', 'deleting']) {
        const id = await server(who, status, TEST_SSH_KEY_ID);
        world.requests.length = 0;
        const res = await call(who, 'DELETE', `/${TEST_SSH_KEY_ID}`);
        expect(res.status, status).toBe(409);
        expect(await res.json(), status).toMatchObject({ error: { code: 'ssh_key_in_use' } });
        expect(world.requests, `${status}: nothing reaches Hetzner`).toEqual([]);
        expect(world.sshKeys.map((k) => k.id)).toEqual([TEST_SSH_KEY_ID]);
        await admin.query(`DELETE FROM managed_servers WHERE id = $1`, [id]);
      }
      expect(await audit(who.accountId, 'machine_credential.removed')).toEqual([]);
    });

    it('is allowed once the server using it is deleted, and another account\'s server with the same key id does not block it', async () => {
      const who = await owner();
      await server(who, 'deleted', TEST_SSH_KEY_ID);
      const other = await owner();
      await server(other, 'ready', TEST_SSH_KEY_ID);
      await server(who, 'ready', TEST_SSH_KEY_ID + 1);
      expect((await call(who, 'DELETE', `/${TEST_SSH_KEY_ID}`)).status).toBe(200);
      expect(world.sshKeys).toEqual([]);
    });

    it('names the account on its own guard query: with row security out of the way (the admin pool), another account\'s server that holds the same key id does not block the delete', async () => {
      const who = await owner();
      const other = await owner();
      await server(other, 'ready', TEST_SSH_KEY_ID);
      await expect(deleteAccountSshKey({ pool: adminPool, principal: who }, TEST_SSH_KEY_ID)).resolves.toEqual({ id: TEST_SSH_KEY_ID, deleted: true });
      await server(who, 'ready', 5001);
      world.sshKeys.push({ ...world.sshKeys[0]!, id: 5001, fingerprint: 'fp:five' });
      await expect(deleteAccountSshKey({ pool: adminPool, principal: who }, 5001)).rejects.toMatchObject({ code: 'ssh_key_in_use' });
    });

    it('never deletes a throwaway key of an older version, or a key that is not there, and refuses a malformed id', async () => {
      const who = await owner();
      world.requests.length = 0;
      world.sshKeys.push({ ...world.sshKeys[0]!, id: 9001, name: 'fx-old', fingerprint: 'fp:old', labels: { 'fx-managed': '1', 'fx-ephemeral-key': '1' } });
      expect((await call(who, 'DELETE', '/9001')).status).toBe(404);
      expect((await call(who, 'DELETE', '/31337')).status).toBe(404);
      for (const bad of ['/0', '/abc', '/1.5', '/-3', '/12345678901234567']) expect((await call(who, 'DELETE', bad)).status, bad).toBe(400);
      expect(world.sshKeys.map((k) => k.id)).toEqual([TEST_SSH_KEY_ID, 9001]);
      expect(hetznerWrites().filter((r) => r.method === 'DELETE')).toEqual([]);
    });
  });
});
