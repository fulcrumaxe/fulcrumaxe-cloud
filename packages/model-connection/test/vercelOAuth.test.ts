import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import {
  completeVercelOAuth,
  createSealedVercelCredentials,
  createVercelOAuthExchange,
  getVercelConnection,
  removeVercel,
  rotateVercel,
  startVercelOAuth,
  vercelStateCopy,
  type VercelConnectionCtx,
  type VercelOAuthExchange,
} from '../src/index.js';
import { ForbiddenError } from '../src/errors.js';
import { open } from '../src/crypto.js';
import { buildAad } from '../src/types.js';
import { VERCEL_REFRESH_PURPOSE, VERCEL_TOKEN_PURPOSE } from '../src/vercelConnection.js';
import type { KekSource } from '../src/kek.js';
import { fakeKekSource } from './helpers/fakeKek.js';
import { seedAccountWithMember } from './helpers/seed.js';
import { FakeVercelOAuth } from './helpers/fakeVercelOAuth.js';

/** AR-06 (migration 1192): Sign in with Vercel fills the account's one connection. Real Postgres, the strict Vercel stand-in, no real call. */
describe('AR-06: Sign in with Vercel', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let kek: KekSource;
  let vercel: FakeVercelOAuth;
  let exchange: VercelOAuthExchange;

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await appUserPool.end();
  });
  beforeEach(() => {
    kek = fakeKekSource();
    vercel = new FakeVercelOAuth();
    exchange = createVercelOAuthExchange({ fetch: vercel.fetchImpl(), client: vercel.client });
  });
  afterEach(() => vi.restoreAllMocks());

  const ctxOf = (t: { accountId: string; userId: string }) => ({ pool: appUserPool, principal: t, kek, exchange });
  const resolverOf = (log: string[] = [], oauth: (() => VercelOAuthExchange | null) | null = () => exchange) =>
    createSealedVercelCredentials({ pool: appUserPool, kek, log: (l) => log.push(l), oauth });
  const rowOf = async (accountId: string) => (await admin.query(`SELECT * FROM vercel_connections WHERE account_id = $1`, [accountId])).rows[0];

  /** The whole trip: press the button, let Vercel answer, and hand the callback's code and state to the service. */
  async function signIn(t: { accountId: string; userId: string }) {
    const { authorizeUrl } = await startVercelOAuth(ctxOf(t), vercel.client);
    const at = vercel.authorize(authorizeUrl);
    if ('error' in at) throw new Error(`fake refused: ${at.error}`);
    const back = new URL(at.redirectTo);
    return { authorizeUrl, code: back.searchParams.get('code')!, state: back.searchParams.get('state')! };
  }

  it('connect stores the tokens sealed: the row says oauth, no table holds a token in the clear, one audit row carries the tail only', async () => {
    const t = await seedAccountWithMember(admin, 'owner');
    const { code, state } = await signIn(t);
    const view = await completeVercelOAuth(ctxOf(t), { state, code });
    expect(view).toMatchObject({ state: 'connected', method: 'oauth', team_id: null });
    expect(Object.keys(view).sort()).toEqual(['connected_at', 'fingerprint', 'method', 'rejected_at', 'rotated_at', 'state', 'team_id']);
    const row = await rowOf(t.accountId);
    expect(row.method).toBe('oauth');
    expect(row.expires_at.getTime()).toBeGreaterThan(Date.now());
    expect(row.refresh_ciphertext).not.toBeNull();
    for (const secret of [...vercel.tokensSeen(), code, state]) {
      const { rows: tables } = await admin.query<{ table_name: string }>(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`);
      for (const { table_name } of tables) {
        const { rows } = await admin.query<{ n: string }>(`SELECT count(*) AS n FROM "${table_name}" t WHERE t::text LIKE $1`, [`%${secret}%`]);
        expect(Number(rows[0]!.n), `${table_name} holds a secret`).toBe(0);
      }
    }
    const audit = await admin.query(`SELECT action, payload::text AS payload FROM audit_log WHERE account_id = $1`, [t.accountId]);
    expect(audit.rows.map((r) => r.action)).toEqual(['vercel_connection.connect']);
    expect(await resolverOf().resolve(t.accountId)).toMatchObject({ status: 'ok', token: vercel.tokensSeen().find((x) => x.startsWith('vcp_')) });
  });

  it('the authorize address carries the exact redirect address, PKCE S256 and a state that is not stored; the database holds only its hash', async () => {
    const t = await seedAccountWithMember(admin, 'owner');
    const { authorizeUrl } = await startVercelOAuth(ctxOf(t), vercel.client);
    const q = new URL(authorizeUrl).searchParams;
    expect(q.get('redirect_uri')).toBe(vercel.client.redirectUri);
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('client_id')).toBe(vercel.client.clientId);
    expect(authorizeUrl).not.toContain(vercel.client.clientSecret);
    const state = q.get('state')!;
    expect(state.length).toBeGreaterThanOrEqual(43);
    const { rows } = await admin.query(`SELECT t::text AS text FROM vercel_oauth_states t WHERE account_id = $1`, [t.accountId]);
    expect(rows).toHaveLength(1);
    expect(rows[0].text).not.toContain(state);
  });

  it('state is single use: a replay is refused, and a failed exchange does not leave it usable', async () => {
    const t = await seedAccountWithMember(admin, 'owner');
    const { code, state } = await signIn(t);
    await completeVercelOAuth(ctxOf(t), { state, code });
    await expect(completeVercelOAuth(ctxOf(t), { state, code })).rejects.toMatchObject({ code: 'oauth_state_invalid' });
    const second = await signIn(t);
    await expect(completeVercelOAuth(ctxOf(t), { state: second.state, code: 'not-a-code' })).rejects.toMatchObject({ code: 'oauth_exchange_failed' });
    await expect(completeVercelOAuth(ctxOf(t), { state: second.state, code: second.code })).rejects.toMatchObject({ code: 'oauth_state_invalid' });
  });

  it('state is bound to the person and the account that started it, and to a time: another member, another account, a forged value and a late callback connect nothing', async () => {
    const owner = await seedAccountWithMember(admin, 'owner');
    const other = await seedAccountWithMember(admin, 'owner');
    const { code, state } = await signIn(owner);
    const grantsBefore = vercel.grants.length;
    await expect(completeVercelOAuth(ctxOf({ accountId: other.accountId, userId: other.userId }), { state, code })).rejects.toMatchObject({ code: 'oauth_state_invalid' });
    await expect(completeVercelOAuth(ctxOf(owner), { state: randomBytes(32).toString('base64url'), code })).rejects.toMatchObject({ code: 'oauth_state_invalid' });
    const late = new Date(Date.now() + 11 * 60_000);
    await expect(completeVercelOAuth(ctxOf(owner), { state, code }, () => late)).rejects.toMatchObject({ code: 'oauth_state_invalid' });
    expect(vercel.grants).toHaveLength(grantsBefore); // not one of them reached Vercel
    expect(await rowOf(owner.accountId)).toBeUndefined();
    expect(await rowOf(other.accountId)).toBeUndefined();
    // a second press by the same person replaces the first pending sign-in
    const a = await signIn(owner);
    const b = await signIn(owner);
    await expect(completeVercelOAuth(ctxOf(owner), { state: a.state, code: a.code })).rejects.toMatchObject({ code: 'oauth_state_invalid' });
    await expect(completeVercelOAuth(ctxOf(owner), { state: b.state, code: b.code })).resolves.toMatchObject({ method: 'oauth' });
  });

  /** A second owner/admin of the SAME account (the existing "another member" case uses a member of another account). */
  async function addAdmin(accountId: string): Promise<{ accountId: string; userId: string }> {
    const userId = randomUUID();
    await admin.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [userId, `${userId}@example.test`]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'admin')`, [accountId, userId]);
    return { accountId, userId };
  }
  const stateRows = async (accountId: string) => (await admin.query(`SELECT user_id, expires_at FROM vercel_oauth_states WHERE account_id = $1`, [accountId])).rows;

  it("a second admin of the SAME account cannot consume the first admin's state, and the first admin still can", async () => {
    const first = await seedAccountWithMember(admin, 'owner');
    const second = await addAdmin(first.accountId);
    const { code, state } = await signIn(first);
    const grantsBefore = vercel.grants.length;
    await expect(completeVercelOAuth(ctxOf(second), { state, code })).rejects.toMatchObject({ code: 'oauth_state_invalid' });
    expect(vercel.grants).toHaveLength(grantsBefore);
    expect(await rowOf(first.accountId)).toBeUndefined();
    expect(await stateRows(first.accountId)).toHaveLength(1); // the refused attempt did not eat it
    await expect(completeVercelOAuth(ctxOf(first), { state, code })).resolves.toMatchObject({ method: 'oauth' });
  });

  it('the refresh token is sealed under its own purpose: it does not open under the access-token purpose, and the access token does not open under the refresh purpose', async () => {
    const t = await seedAccountWithMember(admin, 'owner');
    const { code, state } = await signIn(t);
    await completeVercelOAuth(ctxOf(t), { state, code });
    const row = await rowOf(t.accountId);
    const key = kek.keyFor(row.kek_version);
    const refresh = { ciphertext: row.refresh_ciphertext, nonce: row.refresh_nonce, wrappedDek: row.refresh_wrapped_dek };
    const access = { ciphertext: row.token_ciphertext, nonce: row.token_nonce, wrappedDek: row.wrapped_dek };
    const aad = (purpose: string) => buildAad(t.accountId, row.id, purpose);
    expect(open({ kek: key, aad: aad(VERCEL_REFRESH_PURPOSE) }, refresh)).toMatch(/^vcr_/);
    expect(open({ kek: key, aad: aad(VERCEL_TOKEN_PURPOSE) }, access)).toMatch(/^vcp_/);
    expect(() => open({ kek: key, aad: aad(VERCEL_TOKEN_PURPOSE) }, refresh)).toThrow();
    expect(() => open({ kek: key, aad: aad(VERCEL_REFRESH_PURPOSE) }, access)).toThrow();
    expect(VERCEL_REFRESH_PURPOSE).not.toBe(VERCEL_TOKEN_PURPOSE);
  });

  it('only an owner or admin can start or finish a sign-in', async () => {
    const member = await seedAccountWithMember(admin, 'member');
    await expect(startVercelOAuth(ctxOf(member), vercel.client)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(completeVercelOAuth(ctxOf(member), { state: 'x', code: 'y' })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('a sign-in over a pasted token replaces it in place (one row), and pasting a token over a sign-in clears the sign-in', async () => {
    const t = await seedAccountWithMember(admin, 'owner');
    const validator = { check: async () => 'ok' as const };
    const full = (): VercelConnectionCtx => ({ pool: appUserPool, principal: t, kek, validator });
    const { connectVercel } = await import('../src/index.js');
    await connectVercel(full(), { token: `vtok${randomBytes(12).toString('hex')}`, teamId: 'team_abc1' });
    const idBefore = (await rowOf(t.accountId)).id;
    const { code, state } = await signIn(t);
    expect(await completeVercelOAuth(ctxOf(t), { state, code })).toMatchObject({ method: 'oauth', team_id: null });
    expect((await rowOf(t.accountId)).id).toBe(idBefore);
    expect((await admin.query(`SELECT 1 FROM vercel_connections WHERE account_id = $1`, [t.accountId])).rowCount).toBe(1);
    expect(await resolverOf().resolve(t.accountId)).toMatchObject({ status: 'ok' });
    await rotateVercel(full(), { token: `vtok${randomBytes(12).toString('hex')}` });
    expect(await rowOf(t.accountId)).toMatchObject({ method: 'token', expires_at: null, refresh_ciphertext: null, refresh_nonce: null, refresh_wrapped_dek: null });
    expect((await getVercelConnection(full())).method).toBe('token');
  });

  it('disconnect deletes the row with both tokens, and every read says not connected', async () => {
    const t = await seedAccountWithMember(admin, 'owner');
    const { code, state } = await signIn(t);
    await completeVercelOAuth(ctxOf(t), { state, code });
    await removeVercel({ pool: appUserPool, principal: t });
    expect(await rowOf(t.accountId)).toBeUndefined();
    expect(await getVercelConnection({ pool: appUserPool, principal: t })).toMatchObject({ state: 'not_connected', method: null });
    expect(await resolverOf().resolve(t.accountId)).toEqual({ status: 'unavailable' });
  });

  it("disconnect clears every pending sign-in of the account (any admin's), so one started before it cannot reconnect; another account's pending sign-in stays", async () => {
    const t = await seedAccountWithMember(admin, 'owner');
    const second = await addAdmin(t.accountId);
    const elsewhere = await seedAccountWithMember(admin, 'owner');
    const connected = await signIn(t);
    await completeVercelOAuth(ctxOf(t), { state: connected.state, code: connected.code });
    const pendingFirst = await signIn(t);
    const pendingSecond = await signIn(second);
    await signIn(elsewhere);
    expect(await stateRows(t.accountId)).toHaveLength(2);
    await removeVercel({ pool: appUserPool, principal: second }); // removed by the OTHER admin
    expect(await stateRows(t.accountId)).toHaveLength(0);
    expect(await stateRows(elsewhere.accountId)).toHaveLength(1);
    await expect(completeVercelOAuth(ctxOf(t), { state: pendingFirst.state, code: pendingFirst.code })).rejects.toMatchObject({ code: 'oauth_state_invalid' });
    await expect(completeVercelOAuth(ctxOf(second), { state: pendingSecond.state, code: pendingSecond.code })).rejects.toMatchObject({ code: 'oauth_state_invalid' });
    expect(await rowOf(t.accountId)).toBeUndefined();
  });

  it("starting a sign-in sweeps the account's expired states for every user, and leaves unexpired ones and other accounts alone", async () => {
    const t = await seedAccountWithMember(admin, 'owner');
    const second = await addAdmin(t.accountId);
    const elsewhere = await seedAccountWithMember(admin, 'owner');
    await signIn(second);
    await signIn(elsewhere);
    // the second admin's pending sign-in ran out, and so did the other account's
    await admin.query(`UPDATE vercel_oauth_states SET created_at = now() - interval '20 minutes', expires_at = now() - interval '10 minutes'`);
    const fresh = await signIn(t);
    expect((await stateRows(t.accountId)).map((r) => r.user_id)).toEqual([t.userId]); // second admin's expired row is gone
    expect(await stateRows(elsewhere.accountId)).toHaveLength(1); // not this account's to sweep
    // an unexpired state of another admin survives the sweep
    const live = await signIn(second);
    await signIn(t);
    expect((await stateRows(t.accountId)).map((r) => r.user_id).sort()).toEqual([second.userId, t.userId].sort());
    await expect(completeVercelOAuth(ctxOf(second), { state: live.state, code: live.code })).resolves.toMatchObject({ method: 'oauth' });
    expect(fresh.state).not.toBe(live.state);
  });

  describe('expiry', () => {
    it('an expired access token is renewed with the refresh token, once for two checks at the same time; the refresh token rotates', async () => {
      vercel.expiresIn = 30; // inside the one-minute skew: already due
      const t = await seedAccountWithMember(admin, 'owner');
      const { code, state } = await signIn(t);
      await completeVercelOAuth(ctxOf(t), { state, code });
      const before = await rowOf(t.accountId);
      vercel.expiresIn = 3600;
      const r = resolverOf();
      const [a, b] = await Promise.all([r.resolve(t.accountId), r.resolve(t.accountId)]);
      expect(a.status).toBe('ok');
      expect(b).toEqual(a);
      expect(vercel.grants.filter((g) => g === 'refresh_token')).toHaveLength(1);
      const after = await rowOf(t.accountId);
      expect(after.token_nonce.equals(before.token_nonce)).toBe(false);
      expect(after.refresh_nonce.equals(before.refresh_nonce)).toBe(false);
      expect(after.expires_at.getTime()).toBeGreaterThan(Date.now() + 3000_000);
      expect((await getVercelConnection({ pool: appUserPool, principal: t })).state).toBe('connected');
    });

    it('Vercel refusing the refresh token marks the connection rejected: the screen reads reconnect, never an empty list', async () => {
      vercel.expiresIn = 30;
      const t = await seedAccountWithMember(admin, 'owner');
      const { code, state } = await signIn(t);
      await completeVercelOAuth(ctxOf(t), { state, code });
      vercel.revokeAllRefresh();
      expect(await resolverOf().resolve(t.accountId)).toEqual({ status: 'unavailable' });
      const view = await getVercelConnection({ pool: appUserPool, principal: t });
      expect(view.state).toBe('rejected');
      const copy = vercelStateCopy(view.state, view.fingerprint, view.method);
      expect(copy.headline).toBe('Your Vercel sign-in has expired');
      expect(copy.action).toBe('Sign in with Vercel again');
      // signing in again reconnects it
      const again = await signIn(t);
      expect(await completeVercelOAuth(ctxOf(t), { state: again.state, code: again.code })).toMatchObject({ state: 'connected', method: 'oauth' });
    });

    const dueSignIn = async () => {
      vercel.expiresIn = 30;
      const t = await seedAccountWithMember(admin, 'owner');
      const { code, state } = await signIn(t);
      await completeVercelOAuth(ctxOf(t), { state, code });
      vercel.expiresIn = 3600;
      return t;
    };

    it.each([
      ['400 invalid_grant: the grant is dead', 400, { error: 'invalid_grant' }, 'rejected', null],
      ['429 rate limited', 429, { error: 'rate_limited' }, 'ok', 'refresh_rate_limited'],
      ['429 with an invalid_grant body is still only a rate limit', 429, { error: 'invalid_grant' }, 'ok', 'refresh_rate_limited'],
      ['401 invalid_client (our secret is wrong)', 401, { error: 'invalid_client' }, 'ok', 'refresh_refused'],
      ['400 invalid_request', 400, { error: 'invalid_request' }, 'ok', 'refresh_refused'],
      ['403', 403, { error: 'access_denied' }, 'ok', 'refresh_refused'],
      ['401 invalid_grant is not the documented dead-grant answer', 401, { error: 'invalid_grant' }, 'ok', 'refresh_refused'],
      ['400 with no JSON error', 400, {}, 'ok', 'refresh_refused'],
      ['503', 503, { error: 'temporarily_unavailable' }, 'ok', 'refresh_unreachable'],
      ['200 that does not parse', 200, { access_token: 'x' }, 'ok', 'refresh_bad_answer'],
    ] as const)('a refresh answered with %s', async (_name, status, body, expected, code) => {
      const t = await dueSignIn();
      const log: string[] = [];
      vercel.failNextRefresh(status, body);
      expect(await resolverOf(log).resolve(t.accountId)).toEqual({ status: 'unavailable' });
      const row = await rowOf(t.accountId);
      expect(row.status).toBe(expected);
      expect(log.map((l) => JSON.parse(l).code)).toEqual(code === null ? [] : [code]);
      if (expected === 'ok') {
        // nothing was lost: the next check, with Vercel answering again, renews and works
        expect(await resolverOf().resolve(t.accountId)).toMatchObject({ status: 'ok' });
        expect(await getVercelConnection({ pool: appUserPool, principal: t })).toMatchObject({ state: 'connected' });
      } else {
        expect(await getVercelConnection({ pool: appUserPool, principal: t })).toMatchObject({ state: 'rejected' });
      }
    });

    it('a wrong or rotated client secret on our side (the real 401 invalid_client from the stand-in) leaves the sign-in connected', async () => {
      const t = await dueSignIn();
      const wrong = createVercelOAuthExchange({ fetch: vercel.fetchImpl(), client: { ...vercel.client, clientSecret: 'secret_rotated_0000' } });
      const log: string[] = [];
      expect(await resolverOf(log, () => wrong).resolve(t.accountId)).toEqual({ status: 'unavailable' });
      expect((await rowOf(t.accountId)).status).toBe('ok');
      expect(log.map((l) => JSON.parse(l).code)).toEqual(['refresh_refused']);
      expect(await resolverOf().resolve(t.accountId)).toMatchObject({ status: 'ok' });
    });

    it('the renewal row lock: a check that finds the row locked waits, then sees the renewal that finished and makes no call to Vercel', async () => {
      const t = await dueSignIn();
      const holder = await adminPool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(`SELECT id FROM vercel_connections WHERE account_id = $1 FOR UPDATE`, [t.accountId]);
        const pending = resolverOf().resolve(t.accountId); // reads the stale, due row, then must wait for the lock
        let waiting = false;
        for (let i = 0; i < 200 && !waiting; i++) {
          const { rowCount } = await adminPool.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%FROM vercel_connections%FOR UPDATE%'`);
          waiting = (rowCount ?? 0) > 0;
          if (!waiting) await new Promise((r) => setTimeout(r, 25));
        }
        expect(waiting, 'the renewal did not wait on the row lock').toBe(true);
        // the lock holder finishes "the other renewal": the access token is fresh now
        await holder.query(`UPDATE vercel_connections SET expires_at = now() + interval '1 hour' WHERE account_id = $1`, [t.accountId]);
        await holder.query('COMMIT');
        expect(await pending).toMatchObject({ status: 'ok' });
        expect(vercel.grants.filter((g) => g === 'refresh_token')).toHaveLength(0);
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        holder.release();
      }
    });

    it('a sign-in with no refresh token reads as rejected as soon as its access token has run out, with no check needed (derived, not stamped)', async () => {
      vercel.issueRefresh = false;
      vercel.expiresIn = 3600;
      const t = await seedAccountWithMember(admin, 'owner');
      const { code, state } = await signIn(t);
      await completeVercelOAuth(ctxOf(t), { state, code });
      expect((await getVercelConnection({ pool: appUserPool, principal: t })).state).toBe('connected');
      await admin.query(`UPDATE vercel_connections SET expires_at = now() - interval '1 minute' WHERE account_id = $1`, [t.accountId]);
      expect((await getVercelConnection({ pool: appUserPool, principal: t })).state).toBe('rejected');
      expect(await resolverOf().resolve(t.accountId)).toEqual({ status: 'unavailable' });
    });

    it('Vercel unreachable, or the sign-in client unset, answers unavailable without marking the connection rejected', async () => {
      vercel.expiresIn = 30;
      const t = await seedAccountWithMember(admin, 'owner');
      const { code, state } = await signIn(t);
      await completeVercelOAuth(ctxOf(t), { state, code });
      const log: string[] = [];
      vercel.setDown(true);
      expect(await resolverOf(log).resolve(t.accountId)).toEqual({ status: 'unavailable' });
      vercel.setDown(false);
      expect(await resolverOf(log, null).resolve(t.accountId)).toEqual({ status: 'unavailable' });
      expect((await rowOf(t.accountId)).status).toBe('ok');
      expect(log.map((l) => JSON.parse(l).code)).toEqual(['refresh_unreachable', 'refresh_unconfigured']);
    });
  });

  it('no token, code, state, verifier or client secret appears in any log line, response view, error text or audit payload across the whole flow', async () => {
    const captured: string[] = [];
    const sink = (...a: unknown[]) => void captured.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation(sink);
    vi.spyOn(process.stdout, 'write').mockImplementation(((c: unknown) => (sink(String(c)), true)) as typeof process.stdout.write);
    vi.spyOn(process.stderr, 'write').mockImplementation(((c: unknown) => (sink(String(c)), true)) as typeof process.stderr.write);

    vercel.expiresIn = 30;
    const t = await seedAccountWithMember(admin, 'owner');
    const log: string[] = [];
    const { code, state } = await signIn(t);
    const seen: string[] = [];
    const view = await completeVercelOAuth(ctxOf(t), { state, code });
    seen.push(JSON.stringify(view), JSON.stringify(vercelStateCopy(view.state, view.fingerprint, view.method)));
    await expect(completeVercelOAuth(ctxOf(t), { state, code })).rejects.toSatisfy((e: unknown) => (seen.push((e as Error).message), true));
    const r = resolverOf(log);
    await r.resolve(t.accountId); // renews
    vercel.revokeAllRefresh();
    vercel.expiresIn = 30;
    await admin.query(`UPDATE vercel_connections SET expires_at = now() - interval '1 minute' WHERE account_id = $1`, [t.accountId]);
    await r.resolve(t.accountId); // refused
    const audit = (await admin.query(`SELECT payload::text AS p FROM audit_log WHERE account_id = $1`, [t.accountId])).rows.map((x) => x.p);

    const secrets = [...vercel.tokensSeen(), code, vercel.client.clientSecret];
    const everything = [...captured, ...seen, ...log, ...audit].join('\n');
    for (const secret of secrets) expect(everything).not.toContain(secret);
    expect(everything).not.toContain(state); // the state travels in the browser address only; none of our output repeats it
  });
});
