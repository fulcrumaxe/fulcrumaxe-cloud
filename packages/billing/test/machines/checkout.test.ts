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
import { stillUnknown } from '../../src/machines/cases.js';
import { ACCOUNT_CONFIRM_NAME_SQL, cancelAccountDeletion, requestAccountDeletion } from '../../src/accountDeletion.js';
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
      ['STRIPE_SECRET_KEY', '  ', 'personal'], ['STRIPE_WEBHOOK_SECRET', ' \n', 'personal'], ['APP_ORIGIN', '  ', 'personal'],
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

  it('on a deployment that sells only licences, answers every other event and leaves it alone', async () => {
    const who = await seed();
    const before = (await admin.query('SELECT * FROM accounts WHERE id = $1', [who.accountId])).rows[0];
    const body = JSON.stringify({ id: `evt_${randomUUID()}`, object: 'event', type: 'customer.subscription.updated', livemode: false, created: 1, data: { object: { id: 'sub_x', object: 'subscription', customer: `cus_test_${who.accountId}`, status: 'canceled' } } });
    const answer = await handleStripeWebhookRequest(body, signTestPayload(body, SECRET), { stripe, webhookSecret: SECRET, platformOpsPool: opsPool, livemode: false, licencesOnly: true });
    expect(answer).toEqual({ status: 200, body: { received: true, handled: false, reason: 'not_served_here' } });
    expect((await admin.query('SELECT * FROM accounts WHERE id = $1', [who.accountId])).rows[0]).toEqual(before);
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
      told.length = 0;
      await check();
      await check();
      expect(await problems(who)).toEqual([]);
      expect(told).toEqual([expect.stringContaining(`closed by itself, there is nothing to do about it. Account ${who.accountId}, checkout session ${id}.`)]);
    });

    it('makes a case of a state that stays open although reading works, as with a key that may not read disputes', async () => {
      const who = await seed();
      const id = await bought(who);
      pay(id);
      state(id).disputes = [{ id: `dp_${randomUUID()}`, status: 'needs_response' }];
      await due(who);
      const noDisputes = { ...stripe, checkout: stripe.checkout, disputes: { list: async () => Promise.reject(Object.assign(new Error('refused'), { statusCode: 403 })) } } as unknown as StripeLike;
      const run = () => checkMachineCheckouts({ pool: opsPool, stripe: noDisputes, tell: async (text) => void told.push(text), msLeft: () => 60_000 });
      told.length = 0;
      await run();
      expect(told).toEqual([]);
      await failingFor(id, 25);
      await run();
      await run();
      expect(await problems(who)).toEqual([{ session_id: id, reason: 'unreadable', told: true }]);
      expect(told.length).toBe(1);
      expect(await held(who)).toEqual([]);
    });

    it('tells of a key refused for a day once for all sessions, and that it is accepted again', async () => {
      const [first, second] = [await seed(), await seed()];
      const ids = [await bought(first), await bought(second)];
      await due(first);
      await admin.query("UPDATE machine_checkouts SET ended_as = NULL, created_at = now() - interval '26 hours' WHERE session_id = $1", [ids[1]]);
      const keyCases = async () => (await admin.query("SELECT account_id, reason FROM machine_payment_problems WHERE session_id = 'stripe_key'")).rows;
      told.length = 0;
      server.world.failNext.push(401, 401);
      await check();
      expect(await keyCases()).toEqual([]);
      for (const id of ids) await admin.query("UPDATE machine_checkouts SET refused_since = now() - interval '25 hours' WHERE session_id = $1", [id]);
      server.world.failNext.push(401, 401);
      await check();
      server.world.failNext.push(401, 401);
      await check();
      expect(await keyCases()).toEqual([{ account_id: null, reason: 'key_refused' }]);
      expect(told).toEqual([expect.stringContaining('refused the key for a day')]);
      told.length = 0;
      await check();
      await check();
      expect(await keyCases()).toEqual([]);
      expect(told).toEqual([expect.stringContaining('closed by itself, there is nothing to do about it. The Stripe key.')]);
    });

    /** An unreadable session whose case the operator was told of, as it was before it went unreadable. */
    async function unreadableCase() {
      const who = await seed();
      const id = await bought(who);
      await due(who);
      const kept = state(id);
      server.world.sessionStates.delete(id);
      await failingFor(id, 25);
      told.length = 0;
      await check();
      const resolvedFor = (hours: number) => admin.query('UPDATE machine_payment_problems SET resolved_at = now() - make_interval(hours => $2::int) WHERE session_id = $1', [id, hours]);
      return { who, id, kept, resolvedFor };
    }

    it('only tells again of a resolved case that is unchanged a day later, and once a day: the resolution stands and blocks nothing', async () => {
      const { who, id, resolvedFor } = await unreadableCase();
      await resolvedFor(23);
      await check();
      expect(told.length).toBe(1);
      await resolvedFor(25);
      await check();
      await check();
      expect(told.length).toBe(2);
      expect(told[1]).toContain('Your resolution stands; these reminders end');
      expect(told[1]).not.toContain('blocked');
      expect((await press(who)).ok).toBe(true);
      await admin.query("UPDATE machine_payment_problems SET reminded_at = now() - interval '25 hours' WHERE session_id = $1", [id]);
      await admin.query('UPDATE machine_payment_problems SET resolved_at = now() - interval \'49 hours\' WHERE session_id = $1', [id]);
      await check();
      expect(told.length).toBe(3);
      // And no more once the limit has passed.
      await admin.query("UPDATE machine_payment_problems SET resolved_at = now() - interval '181 days', reminded_at = now() - interval '25 hours' WHERE session_id = $1", [id]);
      await check();
      expect(told.length).toBe(3);
    });

    it.each([['unpaid', 'payment_pending'], ['paid', null]] as const)('tells of a resolved session that turns out %s, and a payment on its way blocks again', async (paid, refusal) => {
      const { who, id, kept, resolvedFor } = await unreadableCase();
      await resolvedFor(1);
      server.world.sessionStates.set(id, kept);
      pay(id, paid);
      told.length = 0;
      await check();
      await check();
      expect(told).toEqual([expect.stringContaining(`can be read after all, and it is paid or its payment is on its way: check that the account has not paid twice. Account ${who.accountId}, checkout session ${id}.`)]);
      expect(await problems(who)).toEqual([]);
      if (refusal) expect(await press(who)).toEqual({ ok: false, reason: refusal });
      else expect((await held(who)).length).toBe(1);
    });

    it('closes the case of an unreadable session that a new press could close', async () => {
      const who = await seed();
      const id = await bought(who);
      await due(who);
      await failingFor(id, 25);
      server.world.failNext.push(500);
      told.length = 0;
      await check();
      server.world.failNext.push(500);
      expect((await press(who)).ok).toBe(true);
      await check();
      expect(await problems(who)).toEqual([]);
      expect(told.at(-1)).toContain('closed by itself');
    });

    it('lets the server role delete only cases that close by themselves', async () => {
      const who = await seed();
      const id = await bought(who);
      await admin.query("INSERT INTO machine_payment_problems (session_id, account_id, reason) VALUES ($1, $2, 'reversed')", [id, who.accountId]);
      expect((await opsPool.query('DELETE FROM machine_payment_problems WHERE session_id = $1', [id])).rowCount).toBe(0);
      expect((await problems(who)).length).toBe(1);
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
      expect(told).toEqual([`The state of a licence checkout cannot be told, and the account cannot buy another until it is known or the case is resolved (a bank payment known to be on its way keeps that so even then). Account ${who.accountId}, checkout session ${id}.`]);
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

  describe('money that arrives when there is no checkout row any more', () => {
    const told: string[] = [];
    const check = () => checkMachineCheckouts({ pool: opsPool, stripe, tell: async (text) => void told.push(text), msLeft: () => 60_000 });
    const problemsOf = async (id: string) =>
      (await admin.query('SELECT account_id, payment_intent_id, reason, amount, currency FROM machine_payment_problems WHERE session_id = $1', [id])).rows;
    const leftBehind = async (id: string) => (await admin.query('SELECT session_id, account_id FROM machine_purged_sessions WHERE session_id = $1', [id])).rows;
    /** Nothing of another test is due or untold. */
    async function quiet(except: string): Promise<void> {
      await admin.query("UPDATE machine_checkouts SET ended_as = 'expired' WHERE licence_id IS NULL AND ended_as IS NULL AND session_id <> $1", [except]);
      await admin.query('DELETE FROM machine_purged_sessions WHERE session_id <> $1', [except]);
      await admin.query('UPDATE machine_payment_problems SET told_at = now() WHERE told_at IS NULL');
      told.length = 0;
    }
    /** A bank payment on its way, and then the account really purged. */
    async function purged() {
      const who = await seed();
      const id = await bought(who);
      const intent = pay(id, 'unpaid');
      await completed(id);
      await admin.query("UPDATE accounts SET deletion_requested_at = now() - interval '20 days', deletion_due_at = now() - interval '6 days' WHERE id = $1", [who.accountId]);
      await opsPool.query('SELECT account_purge($1::uuid)', [who.accountId]);
      expect(await checkouts(who)).toEqual([]);
      expect(await leftBehind(id)).toEqual([{ session_id: id, account_id: who.accountId }]);
      await quiet(id);
      return { who, id, intent };
    }
    async function nothingBroughtBack(who: SeededTenant): Promise<void> {
      expect(await licences(who)).toEqual([]);
      expect(await checkouts(who)).toEqual([]);
      expect((await admin.query('SELECT purged_at IS NOT NULL AS purged FROM accounts WHERE id = $1', [who.accountId])).rows).toEqual([{ purged: true }]);
    }

    it.each(['the payment event', 'the regular check'])('tells of a payment on a purged account once, when %s finds it', async (finder) => {
      const { who, id, intent } = await purged();
      pay(id);
      if (finder === 'the payment event') {
        await completed(id, 'checkout.session.async_payment_succeeded');
        await completed(id, 'checkout.session.async_payment_succeeded');
      }
      await check();
      await check();
      expect(await problemsOf(id)).toEqual([{ account_id: who.accountId, payment_intent_id: intent, reason: 'account_closed', amount: null, currency: null }]);
      expect(told).toEqual([expect.stringContaining(`payment ${intent}`)]);
      expect(await leftBehind(id)).toEqual([]);
      await nothingBroughtBack(who);
    });

    it.each(['the failure event', 'the regular check'])('says nothing of a payment that failed, when %s finds it', async (finder) => {
      const { who, id } = await purged();
      state(id).intent_status = 'requires_payment_method';
      if (finder === 'the failure event') await send('checkout.session.async_payment_failed', { id, object: 'checkout.session' });
      else await check();
      await check();
      expect(await problemsOf(id)).toEqual([]);
      expect(told).toEqual([]);
      expect(await leftBehind(id)).toEqual([]);
      await nothingBroughtBack(who);
    });

    it('gives up on a purged account’s session that cannot be settled for 180 days, says so once, and keeps nothing', async () => {
      const { who, id } = await purged();
      server.world.sessionStates.delete(id);
      const purgedFor = (days: number) => admin.query('UPDATE machine_purged_sessions SET purged_at = now() - make_interval(days => $2::int) WHERE session_id = $1', [id, days]);
      await purgedFor(179);
      await check();
      expect((await leftBehind(id)).length).toBe(1);
      await purgedFor(181);
      await check();
      await check();
      expect(told).toEqual([expect.stringContaining(`is no longer asked about: this is the last word on it, check it at Stripe. Account ${who.accountId}, checkout session ${id}.`)]);
      expect(await leftBehind(id)).toEqual([]);
      expect(await problemsOf(id)).toEqual([]);
    });

    it('still tells of a payment that replaces a case while its message is being sent', async () => {
      const { who, id, intent } = await purged();
      await admin.query("INSERT INTO machine_payment_problems (session_id, account_id, reason) VALUES ($1, $2, 'unreadable')", [id, who.accountId]);
      await admin.query('DELETE FROM machine_purged_sessions WHERE session_id = $1', [id]);
      const sent: string[] = [];
      const run = () =>
        checkMachineCheckouts({
          pool: opsPool, stripe, msLeft: () => 60_000,
          tell: async (text) => {
            if (sent.push(text) === 1) await admin.query("UPDATE machine_payment_problems SET reason = 'account_closed', payment_intent_id = $2, told_at = NULL WHERE session_id = $1", [id, intent]);
          },
        });
      await run();
      await run();
      await run();
      expect(sent).toEqual([expect.stringContaining('cannot be told'), expect.stringContaining(`payment ${intent}`)]);
    });

    it('counts a refused key and a failing read apart, so one of either kind raises nothing early', async () => {
      const first = await purged();
      const second = await purged();
      // A day goes by for whatever clock is running.
      const dayPasses = (id: string) =>
        admin.query("UPDATE machine_purged_sessions SET unreadable_since = unreadable_since - interval '25 hours', refused_since = refused_since - interval '25 hours' WHERE session_id = $1", [id]);
      // A day of refused key, then one failing read.
      await stillUnknown(opsPool, 'machine_purged_sessions', first.id, true);
      await dayPasses(first.id);
      await stillUnknown(opsPool, 'machine_purged_sessions', first.id);
      // A day of failing reads, then one refusal.
      await stillUnknown(opsPool, 'machine_purged_sessions', second.id);
      await dayPasses(second.id);
      await stillUnknown(opsPool, 'machine_purged_sessions', second.id, true);
      expect(await problemsOf(first.id)).toEqual([]);
      expect((await admin.query("SELECT 1 FROM machine_payment_problems WHERE session_id IN ($1, $2, 'stripe_key')", [first.id, second.id])).rowCount).toBe(0);
    });

    it('says of a purged account only that its checkout is asked about again, not that it cannot buy', async () => {
      const { who, id } = await purged();
      server.world.sessionStates.delete(id);
      await admin.query("UPDATE machine_purged_sessions SET unreadable_since = now() - interval '25 hours' WHERE session_id = $1", [id]);
      await check();
      expect(told).toEqual([expect.stringContaining(`cannot be told; it is asked about again for up to 180 days after the purge. Account ${who.accountId}`)]);
      expect(told.join()).not.toContain('cannot buy');
    });

    it('does not let the server role turn a case about money into one it may delete', async () => {
      const who = await seed();
      const id = await bought(who);
      await admin.query("INSERT INTO machine_payment_problems (session_id, account_id, reason) VALUES ($1, $2, 'account_closed')", [id, who.accountId]);
      for (const reason of ['closed', 'unreadable', 'read_after_all', 'given_up', 'key_refused']) {
        await expect(opsPool.query('UPDATE machine_payment_problems SET reason = $2 WHERE session_id = $1', [id, reason])).rejects.toThrow('a case about money keeps such a reason');
      }
    });

    it('puts a payment for a licence price it has no record of before the operator, with ids and amount only, and leaves other prices alone', async () => {
      const who = await seed();
      const id = await bought(who);
      await admin.query('DELETE FROM machine_checkouts WHERE session_id = $1', [id]);
      await quiet('none');
      const intent = pay(id);
      const event = () => send('checkout.session.completed', { id, object: 'checkout.session', mode: 'payment', payment_status: 'paid', payment_intent: intent, amount_total: 1234, currency: 'usd' });
      state(id).params['line_items[0][price]'] = 'price_something_else';
      await event();
      expect(await problemsOf(id)).toEqual([]);
      // One that is no longer sold is still ours.
      state(id).params['line_items[0][price]'] = 'price_old';
      await event();
      await event();
      await check();
      await check();
      expect(await problemsOf(id)).toEqual([{ account_id: null, payment_intent_id: intent, reason: 'unknown_session', amount: '1234', currency: 'usd' }]);
      expect(told).toEqual([expect.stringContaining(`No account, checkout session ${id}, payment ${intent}, amount 1234 usd.`)]);
      expect(await licences(who)).toEqual([]);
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
      // The first is held inside the provider call, so the others certainly arrive while it runs. (Two presses merely started together can also run one after the other, which is allowed.)
      let entered!: () => void;
      let release!: () => void;
      const inside = new Promise<void>((resolve) => (entered = resolve));
      const held = new Promise<void>((resolve) => (release = resolve));
      const sessions = Object.create(stripe.checkout.sessions) as Record<string, unknown>;
      sessions.create = async (...args: unknown[]) => {
        entered();
        await held;
        return (stripe.checkout.sessions.create as (...a: unknown[]) => unknown).apply(stripe.checkout.sessions, args);
      };
      const slow = { ...stripe, checkout: { sessions } } as unknown as StripeLike;
      const first = createMachineLicenceCheckout({ pool: opsPool, principal: { accountId: who.accountId, userId: who.userId } }, { kind: 'personal', successPath: '/ok', cancelPath: '/no', stripe: slow, appPool });
      await inside;
      for (const other of await Promise.all([press(who), press(who)])) expect(other).toEqual({ ok: false, reason: 'checkout_in_progress' });
      release();
      expect((await first).ok).toBe(true);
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

  describe('an account that is to be deleted', () => {
    const told: string[] = [];
    const check = () => checkMachineCheckouts({ pool: opsPool, stripe, tell: async (text) => void told.push(text), msLeft: () => 60_000 });
    const toldOf = (who: SeededTenant) => told.filter((text) => text.includes(who.accountId));
    const casesOf = async (who: SeededTenant) =>
      (await admin.query('SELECT session_id, reason, payment_intent_id FROM machine_payment_problems WHERE account_id = $1 ORDER BY created_at', [who.accountId])).rows;
    const ctx = (who: SeededTenant) => ({ pool: opsPool, principal: { accountId: who.accountId, userId: who.userId } });
    async function askToDelete(who: SeededTenant) {
      const confirm = (await admin.query<{ n: string }>(`SELECT (${ACCOUNT_CONFIRM_NAME_SQL}) AS n`, [who.accountId])).rows[0]!.n;
      expect(await requestAccountDeletion(ctx(who), { accountId: who.accountId, confirm, stripe: () => stripe })).toMatchObject({ ok: true });
    }
    const keep = async (who: SeededTenant) => expect(await cancelAccountDeletion(ctx(who), { accountId: who.accountId, stripe: () => stripe })).toMatchObject({ ok: true });
    async function purge(who: SeededTenant): Promise<void> {
      await admin.query("UPDATE accounts SET deletion_requested_at = now() - interval '20 days', deletion_due_at = now() - interval '6 days' WHERE id = $1", [who.accountId]);
      await opsPool.query('SELECT account_purge($1::uuid)', [who.accountId]);
    }
    /** The provider answers every read and expiry of a session with a server error. */
    const noAnswer = () => {
      server.world.onRequest = (req) => {
        if (req.path.startsWith('/v1/checkout/sessions/')) server.world.failNext.push(500);
      };
    };
    const answers = () => {
      server.world.onRequest = undefined;
      server.world.failNext.length = 0;
    };

    it('closes an open checkout when the deletion is asked for, with nothing for the operator', async () => {
      const who = await seed();
      const id = await bought(who);
      await askToDelete(who);
      expect(state(id).status).toBe('expired');
      expect(await casesOf(who)).toEqual([]);
    });

    it('tells the operator of a payment already made, keeps it past the purge, and reminds every day', async () => {
      const who = await seed();
      const id = await bought(who);
      const intent = pay(id);
      await askToDelete(who);
      expect((await held(who)).length).toBe(1);
      expect(await casesOf(who)).toEqual([{ session_id: id, reason: 'paid_leaving', payment_intent_id: intent }]);
      await check();
      await check();
      expect(toldOf(who)).toEqual([expect.stringMatching(/^A licence was paid for on an account that is to be deleted/)]);
      await purge(who);
      await admin.query("UPDATE machine_payment_problems SET told_at = now() - interval '25 hours' WHERE session_id = $1", [id]);
      await check();
      await check();
      expect(toldOf(who)).toHaveLength(2);
      expect(toldOf(who)[1]).toMatch(/^Still unresolved\. A licence was paid for/);
      await admin.query("UPDATE machine_payment_problems SET resolved_at = now(), told_at = now() - interval '25 hours' WHERE session_id = $1", [id]);
      await check();
      expect(toldOf(who)).toHaveLength(2);
    });

    it.each([['refunded'], ['disputed']])('closes the case and stops reminding once the payment is %s, also after the purge', async (how) => {
      for (const purged of [false, true]) {
        const who = await seed();
        const id = await bought(who);
        const intent = pay(id);
        await askToDelete(who);
        await check();
        if (purged) await purge(who);
        await (how === 'refunded' ? refunded(intent) : disputed(intent));
        await check();
        await admin.query("UPDATE machine_payment_problems SET told_at = now() - interval '25 hours' WHERE session_id = $1", [id]);
        await check();
        expect((await casesOf(who)).filter((c) => c.reason === 'paid_leaving')).toEqual([]);
        expect(toldOf(who).filter((text) => text.startsWith('Still unresolved. A licence was paid for'))).toEqual([]);
      }
    });

    it('raises the case again when deletion is asked for again, once per request, and not for money that went back', async () => {
      const who = await seed();
      const id = await bought(who);
      const intent = pay(id);
      await askToDelete(who);
      await check();
      for (const round of [2, 3]) {
        await keep(who);
        await check();
        expect((await casesOf(who)).filter((c) => c.reason === 'paid_earlier')).toEqual([]);
        await askToDelete(who);
        await check();
        await check();
        // The licence may have been in use since, so nothing tells the operator to refund it.
        expect(await casesOf(who)).toEqual([{ session_id: id, reason: 'paid_earlier', payment_intent_id: intent }]);
        const told = toldOf(who).filter((text) => text.startsWith('Look at this'));
        expect(told).toHaveLength(round - 1);
        expect(told[0]).toContain('do not refund it without looking');
        expect(toldOf(who).filter((text) => text.startsWith('A licence was paid for'))).toHaveLength(1);
      }
      // A dispute during this request, then won: still something to look at, not to refund.
      const dispute = `dp_${randomUUID()}`;
      await disputed(intent, dispute);
      expect((await casesOf(who)).filter((c) => c.reason === 'paid_earlier')).toEqual([]);
      await closed(intent, dispute, 'won');
      expect(await casesOf(who)).toEqual([expect.objectContaining({ reason: 'paid_earlier' })]);
      await refunded(intent);
      expect((await casesOf(who)).filter((c) => c.reason === 'paid_earlier')).toEqual([]);
      await keep(who);
      await askToDelete(who);
      expect((await casesOf(who)).filter((c) => c.reason === 'paid_earlier')).toEqual([]);
    });

    it.each([['before the purge', false], ['after the purge', true]])('raises the case again when a dispute is won, %s', async (_name, purged) => {
      const who = await seed();
      const id = await bought(who);
      const intent = pay(id);
      const dispute = `dp_${randomUUID()}`;
      await askToDelete(who);
      await check();
      if (purged) await purge(who);
      await disputed(intent, dispute);
      expect((await casesOf(who)).filter((c) => c.reason === 'paid_leaving')).toEqual([]);
      await closed(intent, dispute, 'won');
      await closed(intent, dispute, 'won');
      await check();
      await check();
      expect(await casesOf(who)).toEqual([expect.objectContaining({ session_id: id, reason: 'paid_leaving', payment_intent_id: intent })]);
      expect(toldOf(who).filter((text) => text.startsWith('A licence was paid for'))).toHaveLength(2);
    });

    it('raises nothing for a won dispute once the deletion is cancelled, or while a second one is open', async () => {
      const who = await seed();
      const id = await bought(who);
      const intent = pay(id);
      const [first, second] = [`dp_${randomUUID()}`, `dp_${randomUUID()}`];
      await askToDelete(who);
      await disputed(intent, first);
      await disputed(intent, second);
      await closed(intent, first, 'won');
      expect(await casesOf(who)).toEqual([]);
      await keep(who);
      await closed(intent, second, 'won');
      expect(await casesOf(who)).toEqual([]);
    });

    it('raises nothing on a deletion request for a licence that was paid for before any was pending', async () => {
      const who = await seed();
      const id = await bought(who);
      pay(id);
      await completed(id);
      await askToDelete(who);
      expect(await casesOf(who)).toEqual([]);
    });

    it('lets a person who cancels the deletion keep what they paid for', async () => {
      const who = await seed();
      const id = await bought(who);
      pay(id);
      await askToDelete(who);
      await keep(who);
      await completed(id);
      expect((await licences(who)).map((l) => l.held)).toEqual([true]);
      expect(await casesOf(who)).toEqual([]);
      await check();
      expect(toldOf(who)).toEqual([]);
    });

    it('makes a case of a checkout it cannot close, which a later payment replaces', async () => {
      const who = await seed();
      const id = await bought(who);
      noAnswer();
      await askToDelete(who);
      answers();
      expect(await casesOf(who)).toEqual([{ session_id: id, reason: 'left_open', payment_intent_id: null }]);
      const intent = pay(id);
      await completed(id);
      expect(await casesOf(who)).toEqual([{ session_id: id, reason: 'paid_leaving', payment_intent_id: intent }]);
    });

    it('closes that case by itself when the deletion is cancelled, also after the operator was told', async () => {
      const who = await seed();
      await bought(who);
      noAnswer();
      await askToDelete(who);
      answers();
      await check();
      await keep(who);
      await check();
      await check();
      expect(toldOf(who)).toEqual([expect.stringContaining('could not be closed'), expect.stringContaining('closed by itself')]);
      expect(await casesOf(who)).toEqual([]);
    });

    it('still tells of money that arrives after the purge on a checkout it could not close', async () => {
      const who = await seed();
      const id = await bought(who);
      noAnswer();
      await askToDelete(who);
      answers();
      await purge(who);
      expect((await casesOf(who)).map((c) => c.reason)).toEqual(['left_open']);
      const intent = pay(id);
      await completed(id);
      expect(await casesOf(who)).toEqual([{ session_id: id, reason: 'account_closed', payment_intent_id: intent }]);
    });

    it('closes the session of a purchase that a deletion request overtook', async () => {
      const who = await seed();
      let made = '';
      const sessions = stripe.checkout.sessions;
      const overtaken = {
        ...stripe,
        checkout: {
          sessions: {
            create: async (...args: Parameters<typeof sessions.create>) => {
              const session = await sessions.create(...args);
              made = session.id;
              await admin.query("UPDATE accounts SET deletion_requested_at = now(), deletion_due_at = now() + interval '14 days' WHERE id = $1", [who.accountId]);
              return session;
            },
            retrieve: sessions.retrieve!.bind(sessions),
            expire: sessions.expire!.bind(sessions),
          },
        },
      } as unknown as StripeLike;
      const result = await createMachineLicenceCheckout(ctx(who), { kind: 'personal', successPath: '/ok', cancelPath: '/no', stripe: overtaken, appPool });
      expect(result).toEqual({ ok: false, reason: 'deletion_pending' });
      expect(state(made).status).toBe('expired');
    });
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
