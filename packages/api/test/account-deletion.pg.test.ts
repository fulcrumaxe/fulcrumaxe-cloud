import https from 'node:https';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { insertApiToken } from '@fx/core/src/tokens/service.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { STRIPE_API_VERSION, reconcileStripeClient, DELETION_GRACE_DAYS, type StripeLike } from '@fx/billing';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { accountDeps } from '../src/routes/account.js';
import { billingLinkDeps } from '../src/routes/billing.js';
import { generateToken, displayHint } from '../src/tokens/format.js';
import { hashToken } from '../src/tokens/resolve.js';
import { startStrictStripe, type StrictStripe } from '../../billing/test/helpers/strictStripe.js';
import { seedAccountWithMember } from './helpers/seed.js';

interface Who { accountId: string; userId: string }
const SK = 'sk_test_account_delete_0001';

/**
 * PH-3.13 H6c: `POST /api/v1/account/delete` and `/delete/cancel` through the real dispatcher against real Postgres, with the REAL stripe SDK
 * talking over TLS to the strict Stripe fake (test mode, pinned Stripe-Version, secret key only for writes, Idempotency-Key semantics).
 * Not faked faithfully: proration, invoices and the rest of the subscription object; the real period end is not simulated (a test sets the
 * subscription's status to `canceled` to stand for a period that ran out).
 */
describe('PH-3.13 H6c: account deletion request and cancel', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  let stripe: StrictStripe;

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    process.env.FX_SESSION_SECRET = 's'.repeat(32);
    accountDeps.getPlatformOpsPool = () => platformOpsPool;
    stripe = await startStrictStripe({ pinnedVersion: STRIPE_API_VERSION, keys: { [SK]: 'secret' } });
    billingLinkDeps.getStripe = () => reconcileStripeClient(SK, { host: '127.0.0.1', port: stripe.port, protocol: 'https', httpAgent: new https.Agent({ ca: stripe.ca }) }) as unknown as StripeLike;
  });
  beforeEach(() => {
    stripe.seen.length = 0;
    stripe.world.subscriptions.length = 0;
    stripe.world.failNext.length = 0;
    stripe.world.dropWriteReplies = 0;
    stripe.forgetKeys();
  });
  afterEach(async () => {
    stripe.world.onRequest = undefined;
    await admin.query('DROP TRIGGER IF EXISTS fail_deletion_stamp ON accounts');
  });
  afterAll(async () => {
    delete process.env.FX_SESSION_SECRET;
    await stripe.close();
    admin.release();
    await adminPool.end();
    await appUserPool.end();
    await platformOpsPool.end();
  });

  async function call(path: string, who: Who | string, body?: unknown, signedInMsAgo = 0): Promise<Response> {
    const h = new Headers({ 'content-type': 'application/json' });
    if (typeof who === 'string') h.set('authorization', `Bearer ${who}`);
    else h.set('cookie', `${SESSION_COOKIE_NAME}=${await signSession(who, process.env, { now: () => Date.now() - signedInMsAgo })}`);
    return handleApiRequest(new Request(`http://localhost${path}`, { method: 'POST', headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), appUserPool, platformOpsPool, ROUTES);
  }
  const del = (who: Who | string, confirm: string | undefined, signedInMsAgo = 0) => call('/api/v1/account/delete', who, confirm === undefined ? {} : { confirm }, signedInMsAgo);
  const cancel = (who: Who | string) => call('/api/v1/account/delete/cancel', who);
  const code = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;
  const audits = async (accountId: string, action: string) => (await admin.query(`SELECT actor, payload FROM audit_log WHERE account_id = $1 AND action = $2`, [accountId, action])).rows as { actor: string; payload: Record<string, unknown> }[];
  const acct = async (accountId: string) =>
    (await admin.query<{ status: string; requested: Date | null; due: Date | null; paused: Date | null; cancel_set: boolean }>(
      `SELECT status, deletion_requested_at AS requested, deletion_due_at AS due, owner_paused_at AS paused, deletion_sub_cancel_set AS cancel_set FROM accounts WHERE id = $1`,
      [accountId],
    )).rows[0]!;
  const writes = () => stripe.seen.filter((r) => r.method === 'POST');
  const keys = async (accountId: string) => Number((await admin.query<{ n: string }>(`SELECT (SELECT count(*) FROM model_connections WHERE account_id = $1) + (SELECT count(*) FROM vercel_connections WHERE account_id = $1) AS n`, [accountId])).rows[0]!.n);

  /** An owner (login `octocat`) whose account holds a live subscription, a model key and a Vercel token. */
  async function seed(opts: { sub?: 'active' | 'canceled' | null; endingAlready?: boolean } = {}): Promise<Who & { sub: string | null }> {
    const o = await seedAccountWithMember(admin, { role: 'owner' });
    await admin.query(`UPDATE users SET github_login = 'octocat' WHERE id = $1`, [o.userId]);
    await admin.query(`INSERT INTO model_connections (account_id, provider, key_ciphertext, key_nonce, wrapped_dek, kek_version, key_fingerprint) VALUES ($1, 'anthropic', $2, $3, $4, 1, $5)`, [o.accountId, Buffer.from('C'), Buffer.from('N'), Buffer.from('W'), `fp-${o.accountId}`]);
    await admin.query(`INSERT INTO vercel_connections (id, account_id, token_ciphertext, token_nonce, wrapped_dek, kek_version, token_fingerprint, created_by) VALUES ($1, $2, $3, $4, $5, 1, $6, $7)`, [randomUUID(), o.accountId, Buffer.from('C'), Buffer.from('N'), Buffer.from('W'), `vfp-${o.accountId}`, o.userId]);
    const status = opts.sub === undefined ? 'active' : opts.sub;
    if (status === null) return { ...o, sub: null };
    const sub = `sub_${randomUUID().replace(/-/g, '')}`;
    const customer = `cus_test_${o.accountId}`;
    stripe.world.customers.add(customer);
    stripe.world.subscriptions.push({ id: sub, customer, status, created: 1, ended_at: null, cancel_at_period_end: opts.endingAlready === true, current_period_end: 2_000_000_000, livemode: false, priceId: 'price_x' });
    await admin.query(`UPDATE accounts SET stripe_subscription_id = $2, stripe_subscription_status = $3, stripe_cancel_at_period_end = $4 WHERE id = $1`, [o.accountId, sub, status, opts.endingAlready === true]);
    return { ...o, sub };
  }
  const stripeEnding = (sub: string) => stripe.world.subscriptions.find((s) => s.id === sub)!.cancel_at_period_end;

  it('a request by the owner opens a 14-day window: stamps, pause, keys removed, Stripe set to end with the period, one audit row, and the member banner date', async () => {
    const o = await seed();
    const res = await del(o, 'octocat');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toMatch(/no-store/);
    const body = (await res.json()) as { due_at: string; subscription: string; parts: { part: string; result: string }[]; installations: unknown[] };
    expect(body.subscription).toBe('ends_with_period');
    expect(body.parts.map((p) => [p.part, p.result])).toEqual([['model_key', 'disconnected'], ['vercel', 'disconnected'], ['hetzner', 'not_connected']]);
    expect(DELETION_GRACE_DAYS).toBe(14);

    const a = await acct(o.accountId);
    expect(a.status).toBe('paused');
    expect(a.requested).not.toBeNull();
    expect(a.paused!.getTime()).toBe(a.requested!.getTime());
    expect((await admin.query<{ same: boolean }>(`SELECT owner_paused_at = deletion_requested_at AS same FROM accounts WHERE id = $1`, [o.accountId])).rows[0]!.same).toBe(true);
    expect(new Date(body.due_at).getTime()).toBe(a.due!.getTime());
    const days = (await admin.query<{ d: string }>(`SELECT (deletion_due_at = deletion_requested_at + interval '14 days')::text AS d FROM accounts WHERE id = $1`, [o.accountId])).rows[0]!.d;
    expect(days).toBe('true');
    expect(a.cancel_set).toBe(true);
    expect(await keys(o.accountId)).toBe(0);

    // Stripe: one write, to this subscription, with the pinned version and an idempotency key (the fake refuses a call without the version).
    expect(stripeEnding(o.sub!)).toBe(true);
    expect(writes()).toHaveLength(1);
    expect(writes()[0]!.path).toBe(`/v1/subscriptions/${o.sub}`);
    expect(writes()[0]!.headers['idempotency-key']).toMatch(/^account-delete-request:/);
    expect(writes()[0]!.headers['stripe-version']).toBe(STRIPE_API_VERSION);

    const rows = await audits(o.accountId, 'account.delete_requested');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor).toBe(o.userId);
    expect(rows[0]!.payload).toEqual({ due_at: a.due!.toISOString(), grace_days: 14, subscription: 'ends_with_period' });

    // Every member can read the date (the banner), and the owner's confirmation text.
    const member = await seedAccountWithMember(admin, { role: 'member' });
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')`, [o.accountId, member.userId]);
    const get = await handleApiRequest(
      new Request('http://localhost/api/v1/account', { headers: { cookie: `${SESSION_COOKIE_NAME}=${await signSession({ accountId: o.accountId, userId: member.userId }, process.env)}` } }),
      appUserPool, platformOpsPool, ROUTES,
    );
    const acc = (await get.json()) as { deletion_due_at: string | null; deletion_confirm_text: string };
    expect(acc.deletion_due_at).toBe(a.due!.toISOString());
    expect(acc.deletion_confirm_text).toBe('octocat');
  });

  it('the typed confirmation is checked on the server: a wrong, empty or missing one is refused and changes nothing (the right one works in any case)', async () => {
    const o = await seed();
    for (const typed of ['octocat2', 'delete', ' ']) {
      const res = await del(o, typed);
      expect(res.status, typed).toBe(422);
      expect(await code(res)).toBe('confirmation_mismatch');
    }
    expect((await del(o, undefined)).status).toBe(422);
    const a = await acct(o.accountId);
    expect([a.requested, a.due, a.paused]).toEqual([null, null, null]);
    expect(await keys(o.accountId)).toBe(2);
    expect(writes()).toHaveLength(0);
    expect(await audits(o.accountId, 'account.delete_requested')).toHaveLength(0);
    expect((await del(o, '  OctoCat ')).status).toBe(200);
  });

  it('only an owner, in a session signed in within 15 minutes, may ask; an admin, a member, a token and an old sign-in change nothing', async () => {
    const o = await seed();
    const adminUser = await seedAccountWithMember(admin, { role: 'member' });
    const memberUser = await seedAccountWithMember(admin, { role: 'member' });
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')`, [o.accountId, adminUser.userId, memberUser.userId]);
    expect(await code(await del({ accountId: o.accountId, userId: adminUser.userId }, 'octocat'))).toBe('insufficient_role');
    expect(await code(await del({ accountId: o.accountId, userId: memberUser.userId }, 'octocat'))).toBe('insufficient_role');
    const tok = generateToken();
    await insertApiToken(appUserPool, { accountId: o.accountId, createdBy: o.userId, tokenHash: hashToken(tok), displayHint: displayHint(tok), scopes: ['read'], expiresAt: new Date(Date.now() + 86_400_000) });
    expect(await code(await del(tok, 'octocat'))).toBe('session_required');
    const old = await del(o, 'octocat', 16 * 60 * 1000);
    expect(old.status).toBe(403);
    expect(await code(old)).toBe('reauth_required');
    const a = await acct(o.accountId);
    expect([a.requested, a.paused]).toEqual([null, null]);
    expect(await keys(o.accountId)).toBe(2);
    expect(writes()).toHaveLength(0);
    expect(await audits(o.accountId, 'account.delete_requested')).toHaveLength(0);
  });

  it('a second request during the window is 409 deletion_pending and changes nothing: the stamps, the Stripe setting and the audit trail stay as the first left them', async () => {
    const o = await seed();
    expect((await del(o, 'octocat')).status).toBe(200);
    const first = await acct(o.accountId);
    const res = await del(o, 'octocat');
    expect(res.status).toBe(409);
    expect(await code(res)).toBe('deletion_pending');
    const again = await acct(o.accountId);
    expect([again.requested, again.due]).toEqual([first.requested, first.due]);
    expect(writes()).toHaveLength(1);
    expect(await audits(o.accountId, 'account.delete_requested')).toHaveLength(1);
  });

  it('two requests at the same moment: one opens the window, the other is refused, and one audit row is written', async () => {
    const o = await seed();
    const [a, b] = await Promise.all([del(o, 'octocat'), del(o, 'octocat')]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(await audits(o.accountId, 'account.delete_requested')).toHaveLength(1);
    expect((await acct(o.accountId)).requested).not.toBeNull();
  });

  it('cancel by an admin clears the stamps, lifts the pause, and puts the Stripe subscription back to continuing; a member cannot, and nothing to cancel is 409', async () => {
    const o = await seed();
    expect(await code(await cancel(o))).toBe('no_deletion_pending');
    await del(o, 'octocat');
    const adminUser = await seedAccountWithMember(admin, { role: 'member' });
    const memberUser = await seedAccountWithMember(admin, { role: 'member' });
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')`, [o.accountId, adminUser.userId, memberUser.userId]);
    expect(await code(await cancel({ accountId: o.accountId, userId: memberUser.userId }))).toBe('insufficient_role');
    expect((await acct(o.accountId)).requested).not.toBeNull();

    const res = await cancel({ accountId: o.accountId, userId: adminUser.userId });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ subscription: 'none', still_paused: false });
    const a = await acct(o.accountId);
    expect([a.requested, a.due, a.paused, a.cancel_set, a.status]).toEqual([null, null, null, false, 'active']);
    expect(stripeEnding(o.sub!)).toBe(false);
    expect(writes().at(-1)!.headers['idempotency-key']).toMatch(/^account-delete-cancel:/);
    const rows = await audits(o.accountId, 'account.delete_cancelled');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor).toBe(adminUser.userId);
    // The keys the request removed are not brought back, and a new request can be made.
    expect(await keys(o.accountId)).toBe(0);
    expect((await del(o, 'octocat')).status).toBe(200);
    expect(await audits(o.accountId, 'account.delete_requested')).toHaveLength(2);
  });

  it('what the owner had set before is left alone: an earlier pause survives a request and its cancel, and a subscription already set to end is not touched', async () => {
    const o = await seed({ endingAlready: true });
    await admin.query(`UPDATE accounts SET owner_paused_at = now() - interval '2 days' WHERE id = $1`, [o.accountId]);
    const before = (await acct(o.accountId)).paused!.getTime();
    const res = await del(o, 'octocat');
    expect(((await res.json()) as { subscription: string }).subscription).toBe('already_ending');
    expect(writes()).toHaveLength(0);
    expect((await acct(o.accountId)).cancel_set).toBe(false);
    expect((await acct(o.accountId)).paused!.getTime()).toBe(before);
    const cancelled = await cancel(o);
    expect(cancelled.status).toBe(200);
    expect(((await cancelled.json()) as { still_paused: boolean }).still_paused).toBe(true);
    expect(writes()).toHaveLength(0);
    expect(stripeEnding(o.sub!)).toBe(true);
    const a = await acct(o.accountId);
    expect(a.paused!.getTime()).toBe(before);
    expect(a.status).toBe('paused');
  });

  it('an account with no subscription is requested and cancelled without any Stripe call, and one whose period ran out during the window says so on cancel', async () => {
    const none = await seed({ sub: null });
    expect(((await (await del(none, 'octocat')).json()) as { subscription: string }).subscription).toBe('none');
    expect(await (await cancel(none)).json()).toEqual({ subscription: 'none', still_paused: false });
    expect(stripe.seen).toHaveLength(0);

    const o = await seed();
    await del(o, 'octocat');
    stripe.seen.length = 0;
    stripe.world.subscriptions.find((s) => s.id === o.sub)!.status = 'canceled';
    await admin.query(`UPDATE accounts SET stripe_subscription_status = 'canceled' WHERE id = $1`, [o.accountId]);
    const res = await cancel(o);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ subscription: 'ended', still_paused: false });
    expect(stripe.seen).toHaveLength(0);
    expect((await acct(o.accountId)).requested).toBeNull();
  });

  /** Fails the next Stripe WRITE (the read that decides is left alone), and lets a test run something at that moment. */
  const failWrite = (status: number, during?: () => Promise<void>) => {
    stripe.world.onRequest = async (req) => {
      if (req.method !== 'POST') return;
      stripe.world.onRequest = undefined;
      await during?.();
      stripe.world.failNext.push(status);
    };
  };

  it('Stripe refusing the request (a 4xx: nothing applied) rolls the stamp back (pause lifted, one cancelled row naming billing) so a retry starts clean; failing on the cancel keeps the window open and a retry completes it', async () => {
    const o = await seed();
    failWrite(400);
    const failed = await del(o, 'octocat');
    expect(failed.status).toBe(502);
    expect(JSON.stringify(await failed.json())).not.toMatch(/sub_|cus_|stripe/i);
    let a = await acct(o.accountId);
    expect([a.requested, a.due, a.paused, a.cancel_set, a.status]).toEqual([null, null, null, false, 'active']);
    expect(await keys(o.accountId)).toBe(2);
    expect(stripeEnding(o.sub!)).toBe(false);
    expect((await audits(o.accountId, 'account.delete_cancelled')).map((r) => r.payload)).toEqual([{ subscription: 'none', reason: 'billing_unavailable' }]);
    expect((await del(o, 'octocat')).status).toBe(200);

    failWrite(429);
    expect((await cancel(o)).status).toBe(502);
    a = await acct(o.accountId);
    expect(a.requested).not.toBeNull();
    expect(stripeEnding(o.sub!)).toBe(true);
    expect(await audits(o.accountId, 'account.delete_cancelled')).toHaveLength(1);
    expect((await cancel(o)).status).toBe(200);
    expect(stripeEnding(o.sub!)).toBe(false);
  });

  it('Stripe applying the change but every reply being lost (or a 5xx) keeps the request OPEN with the flag, says so in a 502, and the cancel undoes whatever Stripe applied; a retry stays 409', async () => {
    const o = await seed();
    stripe.world.dropWriteReplies = 10;
    const lost = await del(o, 'octocat');
    expect(lost.status).toBe(502);
    expect(await code(lost)).toBe('billing_unconfirmed');
    expect(stripeEnding(o.sub!)).toBe(true);
    let a = await acct(o.accountId);
    expect([a.requested === null, a.paused === null, a.cancel_set]).toEqual([false, false, true]);
    expect(await audits(o.accountId, 'account.delete_cancelled')).toHaveLength(0);
    expect(await code(await del(o, 'octocat'))).toBe('deletion_pending');
    // The cancel sends "do not end" with its own key; once replies flow again it lands.
    stripe.world.dropWriteReplies = 0;
    const res = await cancel(o);
    expect(res.status).toBe(200);
    expect(stripeEnding(o.sub!)).toBe(false);
    a = await acct(o.accountId);
    expect([a.requested, a.paused, a.cancel_set]).toEqual([null, null, false]);

    // A 409 (key still being processed) is ambiguous too: the write can still land.
    const q = await seed();
    failWrite(409, async () => {
      stripe.world.subscriptions.find((x) => x.id === q.sub)!.cancel_at_period_end = true; // Stripe applied it, then answered 409
    });
    expect(await code(await del(q, 'octocat'))).toBe('billing_unconfirmed');
    expect((await acct(q.accountId)).requested).not.toBeNull();
    expect(stripeEnding(q.sub!)).toBe(true);
    expect((await cancel(q)).status).toBe(200);
    expect(stripeEnding(q.sub!)).toBe(false);

    // A 5xx is ambiguous too.
    const p = await seed();
    failWrite(503);
    expect(await code(await del(p, 'octocat'))).toBe('billing_unconfirmed');
    expect((await acct(p.accountId)).requested).not.toBeNull();
  });

  it('a rollback never clears a request that was replaced while Stripe was answering', async () => {
    const o = await seed();
    let replaced = 0;
    failWrite(400, async () => {
      const r = await admin.query<{ t: Date }>(`UPDATE accounts SET deletion_requested_at = clock_timestamp(), deletion_due_at = clock_timestamp() + interval '14 days' WHERE id = $1 RETURNING deletion_requested_at AS t`, [o.accountId]);
      replaced = r.rows[0]!.t.getTime();
    });
    expect((await del(o, 'octocat')).status).toBe(502);
    const a = await acct(o.accountId);
    expect(a.requested).not.toBeNull();
    expect(a.requested!.getTime()).toBe(replaced);
    expect(await audits(o.accountId, 'account.delete_cancelled')).toHaveLength(0);
  });

  it('a subscription that stopped being live while the request was being read is refused inside the transaction: nothing is stamped and Stripe is not written', async () => {
    const o = await seed();
    stripe.world.onRequest = async (req) => {
      if (req.method !== 'GET') return;
      stripe.world.onRequest = undefined;
      await admin.query(`UPDATE accounts SET stripe_subscription_status = 'canceled' WHERE id = $1`, [o.accountId]);
    };
    expect((await del(o, 'octocat')).status).toBe(502);
    const a = await acct(o.accountId);
    expect([a.requested, a.paused, a.cancel_set]).toEqual([null, null, false]);
    expect(writes()).toHaveLength(0);
    expect(await audits(o.accountId, 'account.delete_requested')).toHaveLength(0);
  });

  it('a webhook changing the mirror between the steps never changes the outcome: the cancel after a request always leaves the subscription not ending', async () => {
    const o = await seed();
    // The webhook lands while the request's own Stripe write is in flight (after the stamp, before the answer).
    stripe.world.onRequest = async (req) => {
      if (req.method !== 'POST') return;
      stripe.world.onRequest = undefined;
      await admin.query(`UPDATE accounts SET stripe_cancel_at_period_end = true WHERE id = $1`, [o.accountId]);
    };
    expect((await del(o, 'octocat')).status).toBe(200);
    expect((await acct(o.accountId)).cancel_set).toBe(true);
    expect((await cancel(o)).status).toBe(200);
    expect(stripeEnding(o.sub!)).toBe(false);
  });

  it('the decision is made from the live subscription, not the mirror: a mirror that says ending while Stripe says not still records the flag, and one that says not ending while Stripe says ending does not', async () => {
    const stale = await seed();
    await admin.query(`UPDATE accounts SET stripe_cancel_at_period_end = true WHERE id = $1`, [stale.accountId]);
    expect(((await (await del(stale, 'octocat')).json()) as { subscription: string }).subscription).toBe('ends_with_period');
    expect((await acct(stale.accountId)).cancel_set).toBe(true);
    await cancel(stale);
    expect(stripeEnding(stale.sub!)).toBe(false);

    const live = await seed({ endingAlready: true });
    await admin.query(`UPDATE accounts SET stripe_cancel_at_period_end = false WHERE id = $1`, [live.accountId]);
    stripe.seen.length = 0;
    expect(((await (await del(live, 'octocat')).json()) as { subscription: string }).subscription).toBe('already_ending');
    expect((await acct(live.accountId)).cancel_set).toBe(false);
    expect(writes()).toHaveLength(0);
    await cancel(live);
    expect(writes()).toHaveLength(0);
    expect(stripeEnding(live.sub!)).toBe(true);
  });

  it('the Stripe keys are made from the account and the request\'s own stamp: the same on every attempt of that request, different for the next request', async () => {
    const o = await seed();
    await del(o, 'octocat');
    const stamp = (await acct(o.accountId)).requested!.getTime();
    expect(writes().at(-1)!.headers['idempotency-key']).toBe(`account-delete-request:${o.accountId}:${stamp}`);
    failWrite(500);
    await cancel(o);
    await cancel(o);
    const cancelKeys = writes().filter((r) => /cancel/.test(r.headers['idempotency-key'] ?? '')).map((r) => r.headers['idempotency-key']);
    expect(cancelKeys).toEqual([`account-delete-cancel:${o.accountId}:${stamp}`, `account-delete-cancel:${o.accountId}:${stamp}`]);
    await del(o, 'octocat');
    expect(writes().at(-1)!.headers['idempotency-key']).not.toBe(`account-delete-request:${o.accountId}:${stamp}`);
  });

  it('a cancel that finds a different request than the one it read changes nothing and answers 409 deletion_changed', async () => {
    const o = await seed();
    await del(o, 'octocat');
    const before = (await acct(o.accountId)).requested!.getTime();
    // While the cancel is at Stripe, the request is replaced by another one.
    stripe.world.onRequest = async (req) => {
      if (req.method !== 'POST') return;
      stripe.world.onRequest = undefined;
      await admin.query(`UPDATE accounts SET deletion_requested_at = clock_timestamp(), deletion_due_at = clock_timestamp() + interval '14 days' WHERE id = $1`, [o.accountId]);
    };
    const res = await cancel(o);
    expect(res.status).toBe(409);
    expect(await code(res)).toBe('deletion_changed');
    const a = await acct(o.accountId);
    expect(a.requested).not.toBeNull();
    expect(a.requested!.getTime()).toBeGreaterThan(before);
    expect(await audits(o.accountId, 'account.delete_cancelled')).toHaveLength(0);
  });

  it('GET /account tells each member their role, so the window offers only what they may do', async () => {
    const o = await seed({ sub: null });
    const member = await seedAccountWithMember(admin, { role: 'member' });
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')`, [o.accountId, member.userId]);
    const roleOf = async (userId: string) => {
      const res = await handleApiRequest(new Request('http://localhost/api/v1/account', { headers: { cookie: `${SESSION_COOKIE_NAME}=${await signSession({ accountId: o.accountId, userId }, process.env)}` } }), appUserPool, platformOpsPool, ROUTES);
      return ((await res.json()) as { your_role: string }).your_role;
    };
    expect([await roleOf(o.userId), await roleOf(member.userId)]).toEqual(['owner', 'member']);
  });

  it('a database failure while stamping the request leaves Stripe untouched and nothing open; the retry succeeds', async () => {
    const o = await seed();
    await admin.query(`CREATE OR REPLACE FUNCTION fail_deletion_stamp() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.deletion_requested_at IS NOT NULL THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$`);
    await admin.query(`CREATE TRIGGER fail_deletion_stamp BEFORE UPDATE ON accounts FOR EACH ROW EXECUTE FUNCTION fail_deletion_stamp()`);
    const res = await del(o, 'octocat');
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(writes()).toHaveLength(0);
    expect(stripeEnding(o.sub!)).toBe(false);
    let a = await acct(o.accountId);
    expect([a.requested, a.paused, a.cancel_set]).toEqual([null, null, false]);
    expect(await keys(o.accountId)).toBe(2);
    expect(await audits(o.accountId, 'account.delete_requested')).toHaveLength(0);
    await admin.query('DROP TRIGGER fail_deletion_stamp ON accounts');
    expect((await del(o, 'octocat')).status).toBe(200);
    a = await acct(o.accountId);
    expect(a.cancel_set).toBe(true);
    await cancel(o);
    expect(stripeEnding(o.sub!)).toBe(false);
  });

  it('while the window is open the account cannot be resumed (409 deletion_pending); after the cancel it can be paused and resumed as before', async () => {
    const o = await seed();
    await del(o, 'octocat');
    const resume = await call('/api/v1/account/resume', o);
    expect(resume.status).toBe(409);
    expect(await code(resume)).toBe('deletion_pending');
    expect((await acct(o.accountId)).paused).not.toBeNull();
    await cancel(o);
    expect((await call('/api/v1/account/pause', o)).status).toBe(200);
    expect((await call('/api/v1/account/resume', o)).status).toBe(200);
  });

  it('a key that cannot be removed still opens the window and is reported by name; the others go', async () => {
    const o = await seed();
    const cred = (await admin.query<{ id: string }>(`INSERT INTO machine_provider_credentials (account_id, provider, ciphertext, nonce, wrapped_dek, kek_version, token_hint, created_by) VALUES ($1, 'hetzner_cloud', $2, $3, $4, 1, 'abcd', $5) RETURNING id`, [o.accountId, Buffer.from('H'), Buffer.alloc(12), Buffer.from('W'), o.userId])).rows[0]!.id;
    expect(cred).toBeTruthy();
    await admin.query(`CREATE OR REPLACE FUNCTION fail_hetzner_removal() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$`);
    await admin.query(`CREATE TRIGGER fail_hetzner_removal BEFORE UPDATE ON machine_provider_credentials FOR EACH ROW EXECUTE FUNCTION fail_hetzner_removal()`);
    try {
      const res = await del(o, 'octocat');
      expect(res.status).toBe(200);
      const body = (await res.json()) as { parts: { part: string; result: string; message: string }[] };
      expect(body.parts.find((p) => p.part === 'hetzner')!.result).toBe('failed');
      expect(body.parts.find((p) => p.part === 'hetzner')!.message).not.toMatch(/injected/);
      expect(body.parts.filter((p) => p.result === 'disconnected').map((p) => p.part)).toEqual(['model_key', 'vercel']);
      expect((await acct(o.accountId)).requested).not.toBeNull();
    } finally {
      await admin.query('DROP TRIGGER fail_hetzner_removal ON machine_provider_credentials');
    }
  });

  it('allows 5 requests an hour per account: the sixth is 429 with Retry-After', async () => {
    const o = await seed({ sub: null });
    for (let i = 0; i < 5; i++) expect((await del(o, 'wrong')).status).toBe(422);
    const res = await del(o, 'octocat');
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await acct(o.accountId)).requested).toBeNull();
  });

  it('the stamps are all or nothing: the database refuses a due date without a request, a due date before it, and the Stripe flag without a request', async () => {
    const o = await seed({ sub: null });
    for (const set of ['deletion_due_at = now()', 'deletion_requested_at = now(), deletion_due_at = now() - interval \'1 day\'', 'deletion_sub_cancel_set = true']) {
      await expect(admin.query(`UPDATE accounts SET ${set} WHERE id = $1`, [o.accountId]), set).rejects.toThrow(/accounts_deletion_stamps_check/);
    }
  });
});
