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
