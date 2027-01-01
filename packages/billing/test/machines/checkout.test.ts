/**
 * D#6 (M4): buying a machine licence, against real Postgres and the real Stripe SDK over TLS to the strict fake: the checkout, the webhook, refunds and disputes in either order and at the same moment,
 * and what happens when any setting is missing.
 */
import https from 'node:https';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/spend';
import { createPool as createBillingPool } from '../../src/pg.js';
import { checkMachineCheckouts } from '../../src/machines/check.js';
import { withTenant } from '@fx/core/src/tenancy/withTenant.js';
import { createMachineLicenceCheckout } from '../../src/machines/checkout.js';
import { machineLicenceOffer, type MachineLicenceKind } from '../../src/machines/settings.js';
import { handleStripeWebhookRequest } from '../../src/webhook.js';
import { STRIPE_API_VERSION, reconcileStripeClient, type StripeLike } from '../../src/stripeClient.js';
import { seedAccountWithMember, type SeededTenant } from '../helpers/seed.js';
import { signTestPayload } from '../helpers/stripeFixtures.js';
import { startStrictStripe, type FakeSessionState, type StrictStripe } from '../helpers/strictStripe.js';

const SK = 'sk_test_FAKE_TEST_ONLY';
const SECRET = 'whsec_FAKE_TEST_ONLY';
const SETTINGS: Record<string, string> = {
  APP_ORIGIN: 'https://app.example',
  STRIPE_SECRET_KEY: SK,
  STRIPE_WEBHOOK_SECRET: SECRET,
  STRIPE_PRICE_ID_MACHINE_PERSONAL: 'price_machinepersonal,price_old',
  STRIPE_PRICE_ID_MACHINE_BUSINESS: 'price_machinebusiness',
  MACHINE_LICENCE_BUSINESS_PEOPLE: '7',
};

describe('machine licence checkout and webhook (real Postgres, strict Stripe fake)', () => {
  let server: StrictStripe;
  let stripe: StripeLike;
  let adminPool: Pool;
  let admin: PoolClient;
  let opsPool: Pool;
  let appPool: Pool;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    server = await startStrictStripe({ pinnedVersion: STRIPE_API_VERSION, keys: { [SK]: 'secret' } });
    stripe = reconcileStripeClient(SK, { host: '127.0.0.1', port: server.port, protocol: 'https', httpAgent: new https.Agent({ ca: server.ca }) }) as unknown as StripeLike;
    adminPool = createBillingPool(process.env.BILLING_DATABASE_URL!);
    admin = await adminPool.connect();
    opsPool = createBillingPool(process.env.BILLING_DATABASE_URL_PLATFORM_OPS!);
    appPool = createPool(process.env.BILLING_DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), opsPool.end(), appPool.end(), server.close()]);
  });
  beforeEach(() => {
    for (const [name, value] of Object.entries(SETTINGS)) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }
    server.world.onRequest = undefined;
    server.world.failNext.length = 0;
  });
  afterEach(() => {
    for (const name of Object.keys(SETTINGS)) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  const seed = (role: 'owner' | 'admin' | 'member' = 'owner') => seedAccountWithMember(admin, role, {});
  const press = (who: SeededTenant, kind: MachineLicenceKind = 'personal') =>
    createMachineLicenceCheckout({ pool: opsPool, principal: { accountId: who.accountId, userId: who.userId } }, { kind, successPath: '/ok', cancelPath: '/no', stripe, appPool });
  /** A press that worked, and the session it made. */
  async function bought(who: SeededTenant, kind: MachineLicenceKind = 'personal'): Promise<string> {
    const result = await press(who, kind);
    if (!result.ok) throw new Error(result.reason);
    return result.url.slice(result.url.lastIndexOf('/') + 1);
  }
  const state = (id: string): FakeSessionState => server.world.sessionStates.get(id)!;
  /** The person pays at Stripe. Returns the payment intent. */
  function pay(id: string, paid: 'paid' | 'unpaid' = 'paid'): string {
    const intent = state(id).payment_intent ?? `pi_${randomUUID().replace(/-/g, '')}`;
    Object.assign(state(id), { status: 'complete', payment_status: paid, payment_intent: intent });
    return intent;
  }
  async function send(type: string, object: Record<string, unknown>, id = `evt_${randomUUID()}`) {
    const body = JSON.stringify({ id, object: 'event', type, livemode: false, data: { object } });
    return handleStripeWebhookRequest(body, signTestPayload(body, SECRET), { stripe, webhookSecret: SECRET, platformOpsPool: opsPool, livemode: false });
  }
  const completed = (id: string, type = 'checkout.session.completed') =>
    send(type, { id, object: 'checkout.session', payment_status: state(id).payment_status, payment_intent: state(id).payment_intent, client_reference_id: state(id).params.client_reference_id });
  const refunded = (intent: string, full = true) => send('charge.refunded', { object: 'charge', payment_intent: intent, refunded: full });
  const disputed = (intent: string, dispute = `dp_${randomUUID()}`) => send('charge.dispute.created', { object: 'dispute', id: dispute, payment_intent: intent, status: 'needs_response' });
  const closed = (intent: string, dispute: string, status: 'won' | 'lost') => send('charge.dispute.closed', { object: 'dispute', id: dispute, payment_intent: intent, status });

  const licences = async (who: SeededTenant) =>
    (await admin.query('SELECT id, kind, people_included, servers_included, source, source_ref, expires_at, revoked_at IS NULL AS held FROM machine_licences WHERE account_id = $1 ORDER BY granted_at', [who.accountId])).rows;
  const held = async (who: SeededTenant) => (await licences(who)).filter((l) => l.held);
  const notes = async (who: SeededTenant, action: string) => (await admin.query('SELECT payload FROM audit_log WHERE account_id = $1 AND action = $2', [who.accountId, action])).rows;
  const checkouts = async (who: SeededTenant) => (await admin.query('SELECT session_id, kind, price_id, people_included, licence_id FROM machine_checkouts WHERE account_id = $1 ORDER BY created_at', [who.accountId])).rows;
  const regrant = (licenceId: string) => opsPool.query<{ id: string }>("SELECT machine_licence_regrant($1, 'support', 'dispute won') AS id", [licenceId]);

  /** A server that takes a place of the licence. */
  async function useAPlace(who: SeededTenant, licenceId: string): Promise<void> {
    const cred = (await admin.query("INSERT INTO machine_provider_credentials (account_id, provider, ciphertext, nonce, wrapped_dek, kek_version, token_hint, created_by) VALUES ($1, 'hetzner_cloud', $3, $4, $5, 1, 'a1b2', $2) RETURNING id", [who.accountId, who.userId, randomBytes(40), randomBytes(12), randomBytes(60)])).rows[0].id;
    const token = (await admin.query("INSERT INTO runner_provisioning_tokens (account_id, created_by, token_sha256, credential_mode, expires_at) VALUES ($1, $2, $3, 'subscription', now() + interval '1 hour') RETURNING id", [who.accountId, who.userId, createHash('sha256').update(randomUUID()).digest('hex')])).rows[0].id;
    await admin.query("INSERT INTO managed_servers (account_id, kind, credential_id, name, provisioning_token_id, created_by, status, licence_id) VALUES ($1, 'hetzner_cloud', $2, 'box', $3, $4, 'ready', $5)", [who.accountId, cred, token, who.userId, licenceId]);
  }

  it('is not for sale, and no session is made, while any setting it needs is missing or unusable', async () => {
    const who = await seed();
    const before = server.world.checkoutSessions.length;
    for (const [name, value, kind] of [
      ['STRIPE_SECRET_KEY', '', 'personal'], ['STRIPE_WEBHOOK_SECRET', '', 'personal'], ['APP_ORIGIN', '', 'personal'],
      ['STRIPE_PRICE_ID_MACHINE_PERSONAL', '', 'personal'], ['STRIPE_PRICE_ID_MACHINE_PERSONAL', 'prod_x', 'personal'], ['STRIPE_PRICE_ID_MACHINE_BUSINESS', '', 'business'],
      ['MACHINE_LICENCE_BUSINESS_PEOPLE', '', 'business'], ['MACHINE_LICENCE_BUSINESS_PEOPLE', '0', 'business'], ['MACHINE_LICENCE_BUSINESS_PEOPLE', '101', 'business'], ['MACHINE_LICENCE_BUSINESS_PEOPLE', 'ten', 'business'],
    ] as const) {
      process.env[name] = value;
      expect(await press(who, kind), `${name}=${value}`).toEqual({ ok: false, reason: 'billing_not_configured' });
      expect(machineLicenceOffer(kind)).toBeNull();
      process.env[name] = SETTINGS[name];
    }
    expect(machineLicenceOffer('personal', {})).toBeNull();
    expect(server.world.checkoutSessions.length).toBe(before);
    expect(await checkouts(who)).toEqual([]);
  });

  it('is refused to a member, who makes no session', async () => {
    const who = await seed('member');
    await expect(press(who)).rejects.toThrow('owner or admin');
    expect(await checkouts(who)).toEqual([]);
  });

  it('makes a one-time session at the configured price, stores it, and gives no licence before the payment', async () => {
    const who = await seed();
    const id = await bought(who, 'business');
    expect(state(id).params).toMatchObject({ mode: 'payment', client_reference_id: who.accountId, 'line_items[0][price]': 'price_machinebusiness', 'line_items[0][quantity]': '1' });
    expect(await checkouts(who)).toEqual([{ session_id: id, kind: 'business', price_id: 'price_machinebusiness', people_included: 7, licence_id: null }]);
    expect(await licences(who)).toEqual([]);
  });

  it('gives one licence with no end date for one payment, however often and however closely Stripe tells it', async () => {
    const who = await seed();
    const id = await bought(who);
    pay(id);
    const answers = await Promise.all([completed(id), completed(id), completed(id, 'checkout.session.async_payment_succeeded')]);
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
    expect((await completed(id)).body).toEqual({ received: true, handled: true });
    expect(await licences(who)).toEqual([expect.objectContaining({ kind: 'personal', people_included: 1, servers_included: 1, source: 'checkout', source_ref: id, expires_at: null, held: true })]);
    expect((await notes(who, 'licence.granted')).length).toBe(1);
  });

  it('gives nothing for a payment that has not arrived, for another account or for another price', async () => {
    const who = await seed();
    const id = await bought(who);
    pay(id, 'unpaid');
    expect((await completed(id)).body).toMatchObject({ handled: false, reason: 'payment_not_confirmed' });
    pay(id);
    expect((await send('checkout.session.completed', { id, payment_status: 'paid', payment_intent: state(id).payment_intent, client_reference_id: randomUUID() })).body).toMatchObject({ handled: false, reason: 'account_mismatch' });
    state(id).params['line_items[0][price]'] = 'price_other';
    expect((await completed(id)).status).toBe(500);
    expect(await licences(who)).toEqual([]);
    state(id).params['line_items[0][price]'] = 'price_machinepersonal';
    await completed(id);
    expect((await held(who)).length).toBe(1);
  });

  it('answers 503 and gives nothing when the line items cannot be read, so that Stripe sends the event again', async () => {
    const who = await seed();
    const id = await bought(who);
    pay(id);
    server.world.failNext.push(500);
    expect((await completed(id)).status).toBe(503);
    expect(await licences(who)).toEqual([]);
    await completed(id);
    expect((await held(who)).length).toBe(1);
  });

  it('takes the licence back at a full refund, and only notes a partial one', async () => {
    const who = await seed();
    const id = await bought(who);
    const intent = pay(id);
    await completed(id);
    await refunded(intent, false);
    expect((await held(who)).length).toBe(1);
    expect((await notes(who, 'licence.partly_refunded')).length).toBe(1);
    await refunded(intent);
    await refunded(intent);
    expect(await held(who)).toEqual([]);
    expect((await notes(who, 'licence.revoked')).length).toBe(1);
  });

  it.each(['refund', 'dispute'] as const)('makes no licence for a payment told about after its %s', async (cause) => {
    const who = await seed();
    const id = await bought(who);
    const intent = pay(id);
    await (cause === 'refund' ? refunded(intent) : disputed(intent));
    expect((await completed(id)).body).toMatchObject({ handled: false, reason: 'reversed' });
    await completed(id);
    expect(await licences(who)).toEqual([]);
    expect((await notes(who, 'licence.not_made_reversed')).length).toBe(1);
  });

  it('leaves no licence held when a payment and its refund arrive at the same moment', async () => {
    for (let round = 0; round < 12; round += 1) {
      const who = await seed();
      const id = await bought(who);
      const intent = pay(id);
      const both = round % 2 ? [refunded(intent), completed(id)] : [completed(id), refunded(intent)];
      expect((await Promise.all(both)).map((a) => a.status)).toEqual([200, 200]);
      expect(await held(who), `round ${round}`).toEqual([]);
    }
  });

  describe('the regular check', () => {
    /** Earlier tests leave rows of their own; only this account's are due. */
    async function due(who: SeededTenant, hours = 26): Promise<void> {
      await admin.query("UPDATE machine_checkouts SET ended_as = 'expired' WHERE licence_id IS NULL AND ended_as IS NULL AND account_id <> $1", [who.accountId]);
      await admin.query('UPDATE machine_payment_problems SET resolved_at = now() WHERE account_id <> $1', [who.accountId]);
      await admin.query('UPDATE machine_checkouts SET created_at = now() - make_interval(hours => $2::int) WHERE account_id = $1', [who.accountId, hours]);
    }
    const told: string[] = [];
    const check = (tell: ((text: string) => Promise<void>) | null = async (text) => void told.push(text)) => checkMachineCheckouts({ pool: opsPool, stripe, tell, msLeft: () => 60_000 });
    const endedAs = async (who: SeededTenant) => (await admin.query('SELECT ended_as FROM machine_checkouts WHERE account_id = $1', [who.accountId])).rows.map((r) => r.ended_as);
    const problems = async (who: SeededTenant) => (await admin.query('SELECT session_id, reason, told_at IS NOT NULL AS told FROM machine_payment_problems WHERE account_id = $1', [who.accountId])).rows;

    it('gives the licence of a paid session whose event never arrived, a day later', async () => {
      const who = await seed();
      pay(await bought(who));
      await due(who);
      await check();
      expect((await held(who)).length).toBe(1);
    });

    it('is not needed for a press that comes after a day: no second licence is sold', async () => {
      const who = await seed();
      pay(await bought(who));
      await due(who);
      expect(await press(who)).toEqual({ ok: false, reason: 'licence_bought' });
      expect((await held(who)).length).toBe(1);
    });

    it('marks an expired session and asks no more about it, and marks nothing it cannot learn the state of', async () => {
      const who = await seed();
      const id = await bought(who);
      await due(who);
      server.world.failNext.push(500, 500, 500);
      await check();
      expect(await endedAs(who)).toEqual([null]);
      server.world.failNext.length = 0;
      state(id).status = 'expired';
      await check();
      expect(await endedAs(who)).toEqual(['expired']);
      const asked = server.seen.length;
      await check();
      expect(server.seen.length).toBe(asked);
    });

    it('sells nothing more while a bank payment is on its way, also after a day', async () => {
      const who = await seed();
      pay(await bought(who), 'unpaid');
      await due(who);
      await check();
      for (const kind of ['personal', 'business'] as const) expect(await press(who, kind)).toEqual({ ok: false, reason: 'payment_pending' });
      expect((await checkouts(who)).length).toBe(1);
    });

    /** Every read has been failing since that many hours ago. */
    const failingFor = (id: string, hours: number) => admin.query('UPDATE machine_checkouts SET unreadable_since = now() - make_interval(hours => $2::int) WHERE session_id = $1', [id, hours]);

    it('makes no case of one server error on an old session, only of reads that have failed for a day, and closes it once a read works', async () => {
      const who = await seed();
      const id = await bought(who);
      await due(who);
      server.world.failNext.push(500, 500, 500);
      await check();
      server.world.failNext.length = 0;
      expect(await problems(who)).toEqual([]);
      const kept = state(id);
      server.world.sessionStates.delete(id);
      await failingFor(id, 23);
      await check();
      expect(await problems(who)).toEqual([]);
      await failingFor(id, 25);
      await check();
      expect(await problems(who)).toEqual([expect.objectContaining({ reason: 'unreadable' })]);
      server.world.sessionStates.set(id, kept);
      await check();
      expect(await problems(who)).toEqual([]);
    });

    it('puts a payment that made no licence in the place of an unreadable case, even a resolved one, and tells it again', async () => {
      const who = await seed();
      const id = await bought(who);
      await due(who);
      const kept = state(id);
      server.world.sessionStates.delete(id);
      await failingFor(id, 25);
      told.length = 0;
      await check();
      await admin.query('UPDATE machine_payment_problems SET resolved_at = now() WHERE session_id = $1', [id]);
      server.world.sessionStates.set(id, kept);
      const intent = pay(id);
      await admin.query('UPDATE accounts SET deleted_at = now() WHERE id = $1', [who.accountId]);
      await completed(id);
      await completed(id);
      await check();
      await check();
      expect(told.length).toBe(2);
      expect(told[1]).toContain(`payment ${intent}`);
      expect(await problems(who)).toEqual([{ session_id: id, reason: 'account_closed', told: true }]);
    });

    it.each([
      ['refunded', 0],
      ['disputed', 0],
      ['only asked about', 1],
    ] as const)('reads the money’s state when no event ever arrived: a %s payment gives %i licences', async (how, count) => {
      const who = await seed();
      const id = await bought(who);
      pay(id);
      if (how === 'refunded') state(id).refunded = true;
      else state(id).disputes = [{ id: `dp_${randomUUID()}`, status: how === 'disputed' ? 'needs_response' : 'warning_needs_response' }];
      await due(who);
      await check();
      expect((await held(who)).length).toBe(count);
      expect((await problems(who)).map((p) => p.reason)).toEqual(count ? [] : ['reversed']);
    });

    it('keeps a payment known to be on its way blocking, and asks about it, whatever was resolved', async () => {
      const who = await seed();
      const id = await bought(who);
      pay(id, 'unpaid');
      await completed(id);
      await due(who);
      await admin.query("INSERT INTO machine_payment_problems (session_id, account_id, reason, resolved_at) VALUES ($1, $2, 'unreadable', now())", [id, who.accountId]);
      expect(await press(who)).toEqual({ ok: false, reason: 'payment_pending' });
      expect((await checkouts(who)).length).toBe(1);
      pay(id);
      await check();
      expect((await held(who)).length).toBe(1);
    });

    it('tells the operator of the others when the database fails on one session', async () => {
      const who = await seed();
      const id = await bought(who);
      await refunded(pay(id));
      await completed(id);
      const second = await bought(who);
      told.length = 0;
      await due(who);
      const broken = { ...stripe, checkout: { sessions: { ...stripe.checkout.sessions, retrieve: async () => ({ id: second, status: 'complete', payment_status: 'paid', payment_intent: '\u0000' }) } } } as unknown as StripeLike;
      await checkMachineCheckouts({ pool: opsPool, stripe: broken, tell: async (text) => void told.push(text), msLeft: () => 60_000 });
      expect(told.length).toBe(1);
    });

    it('keeps an old session it cannot read in the way, puts it before the operator once, and lets go when a person has resolved it', async () => {
      const who = await seed();
      const id = await bought(who);
      await due(who);
      const kept = state(id);
      server.world.sessionStates.delete(id);
      await failingFor(id, 25);
      told.length = 0;
      await check();
      await check();
      // Trying again would not help: only a person can lift it, and the answer says as much.
      expect(await press(who)).toEqual({ ok: false, reason: 'payment_held' });
      expect(told).toEqual([`Stripe does not tell the state of a licence checkout, and the account cannot buy until the case is resolved. Account ${who.accountId}, checkout session ${id}.`]);
      await admin.query('UPDATE machine_payment_problems SET resolved_at = now() WHERE session_id = $1', [id]);
      expect((await press(who)).ok).toBe(true);
      server.world.sessionStates.set(id, kept);
    });

    it('lets go at once of a test-mode session that a live key does not know', async () => {
      const who = await seed();
      const id = await bought(who);
      await due(who);
      server.world.sessionStates.delete(id);
      process.env.STRIPE_SECRET_KEY = 'sk_live_FAKE_TEST_ONLY';
      expect((await press(who)).ok).toBe(true);
      expect(await problems(who)).toEqual([]);
    });

    it('does not keep a person waiting over a failed read when the session can still be closed, which proves it was not paid', async () => {
      const who = await seed();
      const id = await bought(who);
      server.world.failNext.push(500);
      expect((await press(who)).ok).toBe(true);
      expect(state(id).status).toBe('expired');
    });

    it('tells the operator once of money for a closed account, with ids only, and keeps the case until a sink is there', async () => {
      const who = await seed();
      const id = await bought(who);
      const intent = pay(id);
      await admin.query('UPDATE accounts SET deleted_at = now() WHERE id = $1', [who.accountId]);
      await completed(id);
      expect(await problems(who)).toEqual([{ session_id: id, reason: 'account_closed', told: false }]);
      told.length = 0;
      await due(who);
      await check(null);
      expect(await problems(who)).toEqual([expect.objectContaining({ told: false })]);
      await check();
      await check();
      expect(told).toEqual([`A licence payment made no licence: the account is closed. Account ${who.accountId}, checkout session ${id}, payment ${intent}.`]);
      expect(await problems(who)).toEqual([expect.objectContaining({ told: true })]);
    });

    it('tells the operator of a payment that had been reversed first', async () => {
      const who = await seed();
      const id = await bought(who);
      await refunded(pay(id));
      await completed(id);
      told.length = 0;
      await due(who);
      await check();
      expect(told).toEqual([expect.stringContaining('already been refunded or disputed')]);
    });
  });

  describe('many presses', () => {
    it('asks about an expired session once, and never inside a database transaction', async () => {
      const who = await seed();
      const first = await bought(who);
      let inTransaction = 0;
      server.world.onRequest = async () => {
        inTransaction += (await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction' AND query ILIKE '%machine_check%'")).rows.length;
      };
      for (let i = 0; i < 4; i += 1) await bought(who);
      expect(inTransaction).toBe(0);
      expect(server.seen.filter((r) => r.path === `/v1/checkout/sessions/${first}`).length).toBe(1);
    });

    it('lets one request of an account run at a time', async () => {
      const who = await seed();
      const answers = await Promise.all([press(who), press(who)]);
      expect(answers.filter((a) => a.ok).length).toBe(1);
      expect(answers.find((a) => !a.ok)).toEqual({ ok: false, reason: 'checkout_in_progress' });
    });

    it('stops an account after twenty in an hour', async () => {
      const who = await seed();
      for (let i = 0; i < 20; i += 1) await bought(who);
      const sessions = server.world.checkoutSessions.length;
      expect(await press(who)).toEqual({ ok: false, reason: 'too_many_attempts' });
      expect(server.world.checkoutSessions.length).toBe(sessions);
      await admin.query("UPDATE machine_checkout_accounts SET window_start = now() - interval '61 minutes' WHERE account_id = $1", [who.accountId]);
      await bought(who);
    });
  });

  describe('a failed bank payment', () => {
    it.each(['told by the event', 'whose event never arrived'])('is the end of that session, %s', async (how) => {
      const who = await seed();
      const id = await bought(who);
      pay(id, 'unpaid');
      state(id).intent_status = 'requires_payment_method';
      if (how === 'told by the event') {
        expect((await completed(id, 'checkout.session.async_payment_failed')).body).toEqual({ received: true, handled: true });
        delete state(id).intent_status;
      }
      expect((await press(who)).ok).toBe(true);
    });
  });

  describe('an inquiry, where no money is taken', () => {
    const dispute = (type: string, intent: string, id: string, status: string) => send(`charge.dispute.${type}`, { object: 'dispute', id, payment_intent: intent, status });

    it.each(['the same', 'a new'])('takes nothing back; as a dispute under %s id it does', async (which) => {
      const who = await seed();
      const id = await bought(who);
      const intent = pay(id);
      await completed(id);
      const inquiry = `dp_${randomUUID()}`;
      await dispute('created', intent, inquiry, 'warning_needs_response');
      await dispute('updated', intent, inquiry, 'warning_under_review');
      await dispute('closed', intent, inquiry, 'warning_closed');
      expect((await held(who)).length).toBe(1);
      await dispute('updated', intent, which === 'the same' ? inquiry : `dp_${randomUUID()}`, 'needs_response');
      expect(await held(who)).toEqual([]);
    });
  });

  it('lets an account read its own purchases for its export, and neither another’s nor a provider id', async () => {
    const [who, other] = [await seed(), await seed()];
    await bought(who);
    await bought(other);
    const read = (columns: string) => withTenant(appPool, who.accountId, who.userId, async (tenant) => (await tenant.query(`SELECT ${columns} FROM machine_checkouts`)).rows);
    expect(await read('account_id, kind, people_included, licence_id, ended_as, created_at')).toEqual([expect.objectContaining({ account_id: who.accountId, kind: 'personal' })]);
    for (const column of ['session_id', 'price_id', 'payment_intent_id']) await expect(read(column)).rejects.toThrow('permission denied');
  });

  describe('disputes', () => {
    async function paidFor() {
      const who = await seed();
      const id = await bought(who);
      const intent = pay(id);
      await completed(id);
      return { who, intent, first: (await licences(who))[0]!.id as string };
    }

    it('takes the licence back when opened; a won one changes nothing until a person gives it again, and a replayed event takes nothing from that', async () => {
      const { who, intent, first } = await paidFor();
      const dispute = `dp_${randomUUID()}`;
      await disputed(intent, dispute);
      expect(await held(who)).toEqual([]);
      await expect(regrant(first)).rejects.toThrow('still open');
      await closed(intent, dispute, 'won');
      expect(await held(who)).toEqual([]);
      expect((await notes(who, 'licence.dispute_won')).length).toBe(1);
      const again = (await regrant(first)).rows[0]!.id;
      await disputed(intent, dispute);
      await closed(intent, dispute, 'won');
      expect((await held(who)).map((l) => l.id)).toEqual([again]);
    });

    it('does not give it again while a second dispute of the same purchase is open, however early that one arrived', async () => {
      const { who, intent, first } = await paidFor();
      const [one, two] = [`dp_${randomUUID()}`, `dp_${randomUUID()}`];
      await disputed(intent, one);
      await disputed(intent, two);
      await closed(intent, one, 'won');
      await expect(regrant(first)).rejects.toThrow('still open');
      await closed(intent, two, 'won');
      await regrant(first);
      expect((await held(who)).length).toBe(1);
    });

    it('takes the licence given in its place back at a later dispute, and at a lost one', async () => {
      const { who, intent, first } = await paidFor();
      const one = `dp_${randomUUID()}`;
      await disputed(intent, one);
      await closed(intent, one, 'won');
      await regrant(first);
      const two = `dp_${randomUUID()}`;
      await disputed(intent, two);
      expect(await held(who)).toEqual([]);
      await closed(intent, two, 'lost');
      await expect(regrant(first)).rejects.toThrow();
    });

    it('takes it back for a lost dispute whose opening never arrived, and does not give it again', async () => {
      const { who, intent, first } = await paidFor();
      await closed(intent, `dp_${randomUUID()}`, 'lost');
      expect(await held(who)).toEqual([]);
      await expect(regrant(first)).rejects.toThrow('still open or was lost');
    });

    it('never leaves a licence held when a second dispute and the giving again happen at the same moment', async () => {
      for (let round = 0; round < 10; round += 1) {
        const { who, intent, first } = await paidFor();
        const one = `dp_${randomUUID()}`;
        await disputed(intent, one);
        await closed(intent, one, 'won');
        const second = `dp_${randomUUID()}`;
        const [, told] = await Promise.allSettled(round % 2 ? [regrant(first), disputed(intent, second)] : [disputed(intent, second), regrant(first)]).then((r) => (round % 2 ? r : [r[1]!, r[0]!]));
        // The database may pick one of the two to try again (a deadlock it broke): Stripe sends its event again.
        if (told!.status === 'rejected') await disputed(intent, second);
        expect(await held(who), `round ${round}`).toEqual([]);
      }
    });
  });

  describe('a second press', () => {
    it('closes the earlier open session before it makes another', async () => {
      const who = await seed();
      const first = await bought(who);
      const second = await bought(who);
      expect(second).not.toBe(first);
      expect(state(first).status).toBe('expired');
    });

    it('turns an earlier session that was paid into its licence, and makes no second session', async () => {
      const who = await seed();
      const id = await bought(who);
      pay(id);
      const before = server.world.checkoutSessions.length;
      expect(await press(who)).toEqual({ ok: false, reason: 'licence_bought' });
      expect((await held(who)).length).toBe(1);
      expect(server.world.checkoutSessions.length).toBe(before);
      await completed(id);
      expect((await licences(who)).length).toBe(1);
    });

    it('does the same for one paid in the very moment it is being closed', async () => {
      const who = await seed();
      const id = await bought(who);
      server.world.onRequest = (req) => {
        if (req.path.endsWith('/expire')) pay(id);
      };
      expect(await press(who)).toEqual({ ok: false, reason: 'licence_bought' });
      expect((await held(who)).length).toBe(1);
    });

    it('says so, and notes it for a person, when it cannot tell whether the earlier one was paid', async () => {
      const who = await seed();
      const id = await bought(who);
      const before = server.world.checkoutSessions.length;
      server.world.onRequest = (req) => {
        // The expiry and the second look both fail.
        if (req.path.endsWith('/expire')) server.world.failNext.push(500, 500);
      };
      expect(await press(who)).toEqual({ ok: false, reason: 'payment_uncertain' });
      expect(server.world.checkoutSessions.length).toBe(before);
      expect((await notes(who, 'licence.checkout_unclear')).map((n) => n.payload)).toEqual([expect.objectContaining({ session_id: id })]);
    });

    it('waits for a payment that is on its way', async () => {
      const who = await seed();
      pay(await bought(who), 'unpaid');
      expect(await press(who)).toEqual({ ok: false, reason: 'payment_pending' });
    });

    it('is refused while a bought licence of that kind has a free place, and allowed once every place is in use', async () => {
      const who = await seed();
      const id = await bought(who);
      pay(id);
      await completed(id);
      expect(await press(who)).toEqual({ ok: false, reason: 'licence_free_place' });
      expect((await press(who, 'business')).ok).toBe(true);
      await useAPlace(who, (await licences(who))[0]!.id);
      expect((await press(who)).ok).toBe(true);
    });
  });
});
