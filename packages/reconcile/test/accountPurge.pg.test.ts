import https from 'node:https';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { seedAccount } from '@fx/db/test/helpers/seed.js';
import { STRIPE_API_VERSION, reconcileStripeClient } from '@fx/billing';
import { ACCOUNT_PURGE_JOB, createAccountPurge, runTick, type ReportError } from '../src/index.js';
import { startStrictStripe, type FakeSubscription, type StrictStripe } from './helpers/strictStripe.js';

/**
 * D#454 H6d against real Postgres and the REAL stripe SDK talking, over TLS, to the strict Stripe fake: the purge job lists the customer's subscriptions from Stripe
 * (the mirrored id is not trusted), cancels every live one first (and only the secret key can), purges only after Stripe confirms every one is ended, leaves everything it cannot confirm for the next tick, honours a cancel that lands
 * in between, and works through its list in batches. What account_purge itself deletes is in packages/db/test/account-purge.pg.test.ts.
 */
const RK = 'rk_test_purge_restricted_key_0001';
const SK = 'sk_test_purge_secret_key_000001';

describe('account_purge reconcile job', () => {
  let admin: Pool;
  let platformOps: Pool;
  let stripeServer: StrictStripe;
  const accounts: string[] = [];
  const reports: { err: unknown; ctx: { stage: string; route: string; code?: string } }[] = [];
  const report: ReportError = (err, ctx) => {
    reports.push({ err, ctx });
  };

  beforeAll(async () => {
    admin = createPool(process.env.DATABASE_URL!);
    platformOps = createPool(process.env.DATABASE_URL_PLATFORM_OPS!);
    stripeServer = await startStrictStripe({ pinnedVersion: STRIPE_API_VERSION, keys: { [RK]: 'restricted', [SK]: 'secret' } });
  });
  afterAll(async () => {
    await stripeServer.close();
    await admin.end();
    await platformOps.end();
  });
  beforeEach(async () => {
    reports.length = 0;
    stripeServer.seen.length = 0;
    stripeServer.world.customers.clear();
    stripeServer.world.subscriptions.length = 0;
    stripeServer.world.failNext.length = 0;
    stripeServer.world.ignoreWrites = false;
    stripeServer.world.dropWriteReplies = 0;
    stripeServer.world.onRequest = undefined;
    stripeServer.forgetKeys();
    await admin.query(`UPDATE reconcile_jobs SET cursor = NULL, next_due_at = now() - interval '1 second', lease_owner = NULL, lease_expires_at = NULL, last_result_code = NULL, last_full_pass_at = NULL WHERE name = $1`, [ACCOUNT_PURGE_JOB]);
  });
  afterEach(async () => {
    // An account this test left open must not be picked up by the next one.
    await admin.query(`UPDATE accounts SET deletion_requested_at = NULL, deletion_due_at = NULL, deletion_sub_cancel_set = false WHERE id = ANY($1::uuid[]) AND purged_at IS NULL`, [accounts]);
  });

  const client = (key = SK) => reconcileStripeClient(key, { host: '127.0.0.1', port: stripeServer.port, protocol: 'https', httpAgent: new https.Agent({ ca: stripeServer.ca }) });
  const job = (o: { stripe?: ReturnType<typeof client> | null; perRun?: number; pageLimit?: number } = {}) =>
    createAccountPurge({ stripe: o.stripe === undefined ? client() : o.stripe, reportError: report, ...(o.perRun ? { perRun: o.perRun } : {}), ...(o.pageLimit ? { pageLimit: o.pageLimit } : {}) });
  const tick = (j = job()) => runTick({ pool: platformOps, jobs: [j], enabled: true, reportError: report });
  const jobRow = async () => (await admin.query(`SELECT cursor, last_result_code, last_full_pass_at FROM reconcile_jobs WHERE name = $1`, [ACCOUNT_PURGE_JOB])).rows[0];
  const state = async (id: string) => (await admin.query('SELECT purged_at, deleted_at, deletion_due_at, (SELECT count(*)::int FROM repos WHERE account_id = $1) AS repos FROM accounts WHERE id = $1', [id])).rows[0];
  const purged = async (id: string) => (await state(id)).purged_at !== null;

  interface Seeded { id: string; sub: string | null }
  /** An account whose owner asked to delete it 20 days ago (so the 14-day window ended 6 days ago), with a subscription on file when asked. */
  async function due(opts: { sub?: 'live' | 'ended' | 'none'; window?: 'past' | 'future' | 'none' } = {}): Promise<Seeded> {
    const id = randomUUID();
    const c: PoolClient = await admin.connect();
    try {
      await seedAccount(c, id);
      accounts.push(id);
      let sub: string | null = null;
      if (opts.sub === 'live' || opts.sub === 'ended') {
        sub = `sub_${randomUUID().replace(/-/g, '')}`;
        const cus = `cus_test_${id}`;
        stripeServer.world.customers.add(cus);
        const s: FakeSubscription = {
          id: sub, customer: cus, status: opts.sub === 'live' ? 'active' : 'canceled', created: 1_700_000_000, ended_at: opts.sub === 'live' ? null : 1_700_100_000,
          cancel_at_period_end: opts.sub === 'live', current_period_end: 1_900_000_000, livemode: false, priceId: 'price_starter_test',
        };
        stripeServer.world.subscriptions.push(s);
        await c.query(`UPDATE accounts SET stripe_customer_id = $3, stripe_subscription_id = $2, stripe_subscription_status = 'active' WHERE id = $1`, [id, sub, cus]);
      }
      // A seeded account carries a customer id; one that never billed through Stripe has none.
      if (sub === null) await c.query('UPDATE accounts SET stripe_customer_id = NULL, stripe_subscription_id = NULL WHERE id = $1', [id]);
      const window = opts.window ?? 'past';
      if (window === 'past') await c.query(`UPDATE accounts SET deletion_requested_at = now() - interval '20 days', deletion_due_at = now() - interval '6 days' WHERE id = $1`, [id]);
      if (window === 'future') await c.query(`UPDATE accounts SET deletion_requested_at = now() - interval '1 day', deletion_due_at = now() + interval '3 seconds' WHERE id = $1`, [id]);
      return { id, sub };
    } finally {
      c.release();
    }
  }
  /** A customer for the account that Stripe knows (or not), with the mirror left as given. Returns the customer id. */
  async function customerOf(a: Seeded, o: { known?: boolean; mirror?: string | null } = {}): Promise<string> {
    const cus = `cus_test_${a.id}`;
    if (o.known !== false) stripeServer.world.customers.add(cus);
    await admin.query(`UPDATE accounts SET stripe_customer_id = $2, stripe_subscription_id = $3 WHERE id = $1`, [a.id, cus, o.mirror ?? null]);
    return cus;
  }
  let createdAt = 1_700_000_000;
  /** A subscription on Stripe's side that the account's mirror may or may not name. */
  function stripeHas(customer: string, status: FakeSubscription['status']): FakeSubscription {
    const s: FakeSubscription = {
      id: `sub_${randomUUID().replace(/-/g, '')}`, customer, status, created: ++createdAt, ended_at: status === 'canceled' ? 1_700_100_000 : null,
      cancel_at_period_end: false, current_period_end: 1_900_000_000, livemode: false, priceId: 'price_starter_test',
    };
    stripeServer.world.subscriptions.push(s);
    return s;
  }
  const stripeSub = (a: Seeded): FakeSubscription => stripeServer.world.subscriptions.find((s) => s.id === a.sub)!;
  const calls = () => stripeServer.seen.map((r) => `${r.method} ${r.path}`);

  it('is seeded to run once a day', async () => {
    expect((await admin.query(`SELECT interval_seconds FROM reconcile_jobs WHERE name = $1`, [ACCOUNT_PURGE_JOB])).rows[0].interval_seconds).toBe(86_400);
  });

  it('purges a due account that has no subscription, touches Stripe not at all, and completes its pass', async () => {
    const a = await due({ sub: 'none' });
    expect((await state(a.id)).repos).toBeGreaterThan(0);
    const out = await tick();
    expect(out.results).toEqual([{ job: ACCOUNT_PURGE_JOB, result: 'ok' }]);
    expect(reports.map((r) => String(r.err))).toEqual([]);
    expect(await purged(a.id)).toBe(true);
    expect((await state(a.id)).repos).toBe(0);
    expect(stripeServer.seen).toEqual([]);
    expect(reports).toEqual([]);
    const row = await jobRow();
    expect(row.cursor).toBeNull();
    expect(row.last_full_pass_at).not.toBeNull();
  });

  it('hard-cancels a live subscription FIRST (no proration, no invoice, a keyed call on the secret key), and purges only after Stripe says canceled', async () => {
    const a = await due({ sub: 'live' });
    let purgedAtCancel: boolean | undefined;
    stripeServer.world.onRequest = async (req) => {
      if (req.method === 'DELETE') purgedAtCancel = await purged(a.id);
    };
    expect((await tick()).results).toEqual([{ job: ACCOUNT_PURGE_JOB, result: 'ok' }]);
    expect(calls()).toEqual(['GET /v1/subscriptions', `DELETE /v1/subscriptions/${a.sub}`]);
    const list = stripeServer.seen[0]!;
    expect(list.headers['authorization']).toBe(`Bearer ${SK}`); // the purge's own secret-key client, not the read-only reconcile key
    expect(Object.fromEntries(list.query)).toEqual({ customer: `cus_test_${a.id}`, status: 'all', limit: '100' });
    const cancel = stripeServer.seen[1]!;
    expect(purgedAtCancel).toBe(false); // the account was still whole when Stripe was asked
    expect(cancel.headers['authorization']).toBe(`Bearer ${SK}`);
    expect(cancel.headers['stripe-version']).toBe(STRIPE_API_VERSION);
    expect(cancel.headers['idempotency-key']).toMatch(new RegExp(`^account-purge-cancel:${a.id}:\\d+:${a.sub}$`));
    expect(Object.fromEntries(new URLSearchParams([...cancel.query, ...new URLSearchParams(cancel.body)]))).toEqual({ prorate: 'false', invoice_now: 'false' });
    expect(stripeSub(a).status).toBe('canceled');
    expect(await purged(a.id)).toBe(true);
  });

  it('a subscription Stripe already shows as ended is not cancelled again', async () => {
    const a = await due({ sub: 'ended' });
    await tick();
    expect(calls()).toEqual(['GET /v1/subscriptions']);
    expect(await purged(a.id)).toBe(true);
  });

  it('an account with a server that still has a public address is reported and left alone; once the server is deleted it is purged', async () => {
    const a = await due({ sub: 'none' });
    const server = randomUUID();
    await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [server, `${server}@example.test`]);
    await admin.query(`INSERT INTO machine_provider_credentials (id, account_id, provider, ciphertext, nonce, wrapped_dek, kek_version, token_hint, created_by)
      VALUES ($1, $2, 'hetzner_cloud', '\\x01', decode(repeat('00', 12), 'hex'), '\\x01', 1, 'abcd', $1)`, [server, a.id]);
    await admin.query(`INSERT INTO managed_servers (id, account_id, kind, credential_id, name, server_type, location, status, price_hourly_gross, price_monthly_gross, ipv4_monthly_gross, currency, net_kind, net_domain, created_by)
      VALUES ($1, $2, 'hetzner_cloud', $1, 'fx-public', 'cx32', 'fsn1', 'orphaned', 0.01, 1, 0.1, 'EUR', 'tunnel', 'ws.example.test', $1)`, [server, a.id]);
    await tick();
    expect(await purged(a.id)).toBe(false);
    expect(reports).toHaveLength(1);
    await admin.query(`UPDATE managed_servers SET status = 'deleted', deleted_at = now() WHERE id = $1`, [server]);
    await admin.query(`UPDATE reconcile_jobs SET cursor = NULL, next_due_at = now() - interval '1 second' WHERE name = $1`, [ACCOUNT_PURGE_JOB]);
    await tick();
    expect(await purged(a.id)).toBe(true);
  });

  describe('the customer\'s subscriptions are listed from Stripe; the mirrored id is not trusted', () => {
    it('a NULL mirror with a live subscription on the customer: the subscription is cancelled and only then is the account purged', async () => {
      const a = await due({ sub: 'none' });
      const cus = await customerOf(a, { mirror: null });
      const live = stripeHas(cus, 'active');
      expect((await admin.query('SELECT stripe_subscription_id FROM accounts WHERE id = $1', [a.id])).rows[0].stripe_subscription_id).toBeNull();
      expect((await tick()).results).toEqual([{ job: ACCOUNT_PURGE_JOB, result: 'ok' }]);
      expect(calls()).toEqual(['GET /v1/subscriptions', `DELETE /v1/subscriptions/${live.id}`]);
      expect(live.status).toBe('canceled');
      expect(await purged(a.id)).toBe(true);
      expect(reports).toEqual([]);
    });

    it('a stale mirror (it names an old ended subscription) with a newer live one: the live one is cancelled, the ended one is left', async () => {
      const a = await due({ sub: 'none' });
      const cus = await customerOf(a);
      const old = stripeHas(cus, 'canceled');
      const live = stripeHas(cus, 'past_due');
      await admin.query('UPDATE accounts SET stripe_subscription_id = $2 WHERE id = $1', [a.id, old.id]);
      await tick();
      expect(calls()).toEqual(['GET /v1/subscriptions', `DELETE /v1/subscriptions/${live.id}`]);
      expect(live.status).toBe('canceled');
      expect(await purged(a.id)).toBe(true);
    });

    it('two live subscriptions: both are cancelled, each with its own key, and the account is purged after both; an incomplete_expired one is already ended', async () => {
      const a = await due({ sub: 'none' });
      const cus = await customerOf(a);
      const [one, two] = [stripeHas(cus, 'active'), stripeHas(cus, 'trialing')];
      const dead = stripeHas(cus, 'incomplete_expired');
      await tick();
      expect(calls().filter((c) => c.startsWith('DELETE')).sort()).toEqual([`DELETE /v1/subscriptions/${one.id}`, `DELETE /v1/subscriptions/${two.id}`].sort());
      const keys = stripeServer.seen.filter((r) => r.method === 'DELETE').map((r) => r.headers['idempotency-key']);
      expect(new Set(keys).size).toBe(2);
      expect([one.status, two.status, dead.status]).toEqual(['canceled', 'canceled', 'incomplete_expired']);
      expect(await purged(a.id)).toBe(true);
    });

    it('two live subscriptions where the second cancel fails: the account is NOT purged, the failure is reported, and the next pass finishes it', async () => {
      const a = await due({ sub: 'none' });
      const cus = await customerOf(a);
      const [one, two] = [stripeHas(cus, 'active'), stripeHas(cus, 'active')];
      let deletes = 0;
      stripeServer.world.onRequest = (req) => {
        if (req.method === 'DELETE' && ++deletes === 2) stripeServer.world.failNext.push(500);
      };
      expect((await tick()).results).toEqual([{ job: ACCOUNT_PURGE_JOB, result: 'ok' }]);
      expect(await purged(a.id)).toBe(false);
      expect(reports).toHaveLength(1);
      expect([one.status, two.status].sort()).toEqual(['active', 'canceled']);
      stripeServer.world.onRequest = undefined;
      await admin.query(`UPDATE reconcile_jobs SET next_due_at = now() - interval '1 second' WHERE name = $1`, [ACCOUNT_PURGE_JOB]);
      await tick();
      expect([one.status, two.status]).toEqual(['canceled', 'canceled']);
      expect(await purged(a.id)).toBe(true);
    });

    it('the list is followed over every page (starting_after), so a live subscription on a later page is found', async () => {
      const a = await due({ sub: 'none' });
      const cus = await customerOf(a);
      // Created oldest first; Stripe lists newest first, so with two per page: page 1 = [d, c], page 2 = [b, z].
      const z = stripeHas(cus, 'canceled');
      const b = stripeHas(cus, 'active');
      const c = stripeHas(cus, 'canceled');
      const d = stripeHas(cus, 'active');
      await tick(job({ pageLimit: 2 }));
      const lists = stripeServer.seen.filter((r) => r.method === 'GET');
      expect(lists.map((r) => r.query.get('limit'))).toEqual(['2', '2']);
      expect(lists.map((r) => r.query.get('starting_after'))).toEqual([null, c.id]);
      expect([b.status, d.status, c.status, z.status]).toEqual(['canceled', 'canceled', 'canceled', 'canceled']);
      expect(stripeServer.seen.filter((r) => r.method === 'DELETE')).toHaveLength(2);
      expect(await purged(a.id)).toBe(true);
    });

    it('a customer with no subscription at all is purged after one list; a subscription id on file with no customer id is left alone, reported, and Stripe is not called', async () => {
      const bare = await due({ sub: 'none' });
      await customerOf(bare);
      const orphan = await due({ sub: 'none' });
      await admin.query(`UPDATE accounts SET stripe_subscription_id = 'sub_orphan' WHERE id = $1`, [orphan.id]);
      await tick();
      expect(await purged(bare.id)).toBe(true);
      expect(await purged(orphan.id)).toBe(false);
      expect(reports.map((r) => r.ctx.code)).toEqual(['no_customer']);
      expect(calls()).toEqual(['GET /v1/subscriptions']);
    });

    it('a list that fails (a customer Stripe does not know: 404) leaves the account whole and reported, and does not stop the one after it', async () => {
      const lost = await due({ sub: 'none' });
      await customerOf(lost, { known: false });
      const fine = await due({ sub: 'none' });
      expect((await tick()).results).toEqual([{ job: ACCOUNT_PURGE_JOB, result: 'ok' }]);
      expect(await purged(lost.id)).toBe(false);
      expect(await purged(fine.id)).toBe(true);
      expect(reports).toHaveLength(1);
    });
  });

  describe('when Stripe cannot confirm, nothing is purged and the next pass tries again', () => {
    it('a failed cancel (5xx): the account stays whole and is reported, the pass completes (the job is not due again at once), and the next pass sends the same key and purges', async () => {
      const a = await due({ sub: 'live' });
      let failed = false;
      stripeServer.world.onRequest = (req) => {
        if (req.method === 'DELETE' && !failed) {
          failed = true;
          stripeServer.world.failNext.push(500);
        }
      };
      expect((await tick()).results).toEqual([{ job: ACCOUNT_PURGE_JOB, result: 'ok' }]);
      expect(await purged(a.id)).toBe(false);
      expect((await state(a.id)).repos).toBeGreaterThan(0);
      expect(reports).toHaveLength(1);
      expect(stripeSub(a).status).toBe('active');
      // The pass is complete: no cursor, and the job is next due a day on, not on every tick (one failing account must not keep it running).
      expect((await admin.query(`SELECT next_due_at > now() + interval '23 hours' AS later, cursor FROM reconcile_jobs WHERE name = $1`, [ACCOUNT_PURGE_JOB])).rows[0]).toEqual({ later: true, cursor: null });
      await admin.query(`UPDATE reconcile_jobs SET next_due_at = now() - interval '1 second' WHERE name = $1`, [ACCOUNT_PURGE_JOB]);
      expect((await tick()).results).toEqual([{ job: ACCOUNT_PURGE_JOB, result: 'ok' }]);
      const keys = stripeServer.seen.filter((r) => r.method === 'DELETE').map((r) => r.headers['idempotency-key']);
      expect(keys).toHaveLength(2);
      expect(new Set(keys).size).toBe(1);
      expect(await purged(a.id)).toBe(true);
    });

    it('a cancel whose answer was lost is retried with the same key, Stripe replays the first result, and the account is purged', async () => {
      const a = await due({ sub: 'live' });
      stripeServer.world.dropWriteReplies = 1; // Stripe applies the cancel, the answer never arrives
      expect((await tick()).results).toEqual([{ job: ACCOUNT_PURGE_JOB, result: 'ok' }]);
      const keys = stripeServer.seen.filter((r) => r.method === 'DELETE').map((r) => r.headers['idempotency-key']);
      expect(keys).toHaveLength(2);
      expect(new Set(keys).size).toBe(1);
      expect(stripeSub(a).status).toBe('canceled');
      expect(await purged(a.id)).toBe(true);
    });

    it('an answer that is not canceled is not a confirmation', async () => {
      const a = await due({ sub: 'live' });
      stripeServer.world.ignoreWrites = true; // the fake answers 200 and changes nothing
      expect((await tick()).results).toEqual([{ job: ACCOUNT_PURGE_JOB, result: 'ok' }]);
      expect(await purged(a.id)).toBe(false);
      expect(reports.map((r) => r.ctx.code)).toEqual(['stripe_unconfirmed']);
    });

    it('a read that fails (a 429) changes nothing and sends no cancel', async () => {
      const a = await due({ sub: 'live' });
      stripeServer.world.failNext.push(429);
      expect((await tick()).results).toEqual([{ job: ACCOUNT_PURGE_JOB, result: 'ok' }]);
      expect(calls()).toEqual(['GET /v1/subscriptions']);
      expect(reports).toHaveLength(1);
      expect(await purged(a.id)).toBe(false);
    });

    it('the read-only reconcile key cannot cancel: the fake refuses the write, and nothing is purged', async () => {
      const a = await due({ sub: 'live' });
      expect((await tick(job({ stripe: client(RK) }))).results).toEqual([{ job: ACCOUNT_PURGE_JOB, result: 'ok' }]);
      expect(reports).toHaveLength(1);
      expect(stripeServer.seen.map((r) => r.method)).toEqual(['GET', 'DELETE']);
      expect(stripeSub(a).status).toBe('active');
      expect(await purged(a.id)).toBe(false);
    });

    it('no Stripe key at all: an account with a Stripe customer is left alone and reported, one without is still purged', async () => {
      const withSub = await due({ sub: 'live' });
      const without = await due({ sub: 'none' });
      expect((await tick(job({ stripe: null }))).results).toEqual([{ job: ACCOUNT_PURGE_JOB, result: 'ok' }]);
      expect(await purged(withSub.id)).toBe(false);
      expect(await purged(without.id)).toBe(true);
      expect(reports.map((r) => r.ctx.code)).toEqual(['not_configured']);
      expect(stripeServer.seen).toEqual([]);
    });
  });

  describe('what is not due, or no longer due', () => {
    it('an account in its window, one with no request, and a cancelled request are all left alone, while a due one is purged in the same tick', async () => {
      // The two with a live subscription are the ones that matter: Stripe must not be asked to cancel anything for an account that is not due.
      const early = await due({ sub: 'live', window: 'future' });
      const none = await due({ sub: 'none', window: 'none' });
      const cancelled = await due({ sub: 'live' });
      await admin.query('UPDATE accounts SET deletion_requested_at = NULL, deletion_due_at = NULL WHERE id = $1', [cancelled.id]);
      const ready = await due({ sub: 'none' });
      await tick();
      expect(await purged(ready.id)).toBe(true);
      for (const a of [early, none, cancelled]) expect((await state(a.id)).repos, a.id).toBeGreaterThan(0);
      expect(stripeServer.seen).toEqual([]);
    });

    it('the clock: an account inside its window is untouched; once the window has passed, the next tick purges it', async () => {
      const a = await due({ sub: 'none', window: 'future' });
      await tick();
      expect(await purged(a.id)).toBe(false);
      // Time passes: the request and its due date move a day into the past, as they would a day later.
      await admin.query(`UPDATE accounts SET deletion_requested_at = deletion_requested_at - interval '2 days', deletion_due_at = deletion_due_at - interval '2 days' WHERE id = $1`, [a.id]);
      await admin.query(`UPDATE reconcile_jobs SET next_due_at = now() - interval '1 second' WHERE name = $1`, [ACCOUNT_PURGE_JOB]);
      await tick();
      expect(await purged(a.id)).toBe(true);
    });

    it('a deletion cancelled while Stripe was being asked is honoured: the purge re-checks under its lock and deletes nothing (the subscription, already ended, stays ended)', async () => {
      const a = await due({ sub: 'live' });
      stripeServer.world.onRequest = async (req) => {
        // cancelAccountDeletion's effect on the stamps, landing between the list read and the purge.
        if (req.method === 'DELETE') await admin.query('UPDATE accounts SET deletion_requested_at = NULL, deletion_due_at = NULL, deletion_sub_cancel_set = false WHERE id = $1', [a.id]);
      };
      expect((await tick()).results).toEqual([{ job: ACCOUNT_PURGE_JOB, result: 'ok' }]);
      expect(await purged(a.id)).toBe(false);
      expect((await state(a.id)).repos).toBeGreaterThan(0);
    });
  });

  describe('batches and failures', () => {
    it('works through its list a batch at a time, resuming after the last account it handled, and wraps when the list is empty', async () => {
      const [x, y] = [await due({ sub: 'none' }), await due({ sub: 'none' })];
      const first = await tick(job({ perRun: 1 }));
      expect(first.results).toEqual([{ job: ACCOUNT_PURGE_JOB, result: 'budget' }]);
      const cursor = (await jobRow()).cursor as string;
      expect(cursor).toBe([x.id, y.id].sort()[0]);
      expect([await purged(x.id), await purged(y.id)].filter(Boolean)).toHaveLength(1);
      expect((await tick(job({ perRun: 1 }))).results).toEqual([{ job: ACCOUNT_PURGE_JOB, result: 'budget' }]);
      expect((await tick(job({ perRun: 1 }))).results).toEqual([{ job: ACCOUNT_PURGE_JOB, result: 'ok' }]);
      expect(await purged(x.id) && (await purged(y.id))).toBe(true);
      expect((await jobRow()).cursor).toBeNull();
    });

    it('an account that holds claim records is reported and left alone BEFORE Stripe is asked anything (no cancel, no list), and does not stop the rest of the list', async () => {
      const refused = await due({ sub: 'live' });
      await admin.query(`INSERT INTO claim_fundings (account_id, claim_ref, listing_ref, kind, cap_model_usd, cap_compute_usd) VALUES ($1, $2, $3, 'self', 1, 1)`, [refused.id, randomUUID(), randomUUID()]);
      const fine = await due({ sub: 'none' });
      expect((await tick()).results).toEqual([{ job: ACCOUNT_PURGE_JOB, result: 'ok' }]);
      expect(await purged(refused.id)).toBe(false);
      expect(await purged(fine.id)).toBe(true);
      expect(reports.map((r) => r.ctx.code)).toEqual(['claims_held']);
      expect(stripeServer.seen).toEqual([]);
      expect(stripeSub(refused).status).toBe('active');
    });

    it('an account the function itself refuses (a claim record that landed after the read) is reported and does not stop the rest of the list', async () => {
      const refused = await due({ sub: 'none' });
      const fine = await due({ sub: 'none' });
      const real = job();
      // The claim record lands between the candidate read and the purge call.
      const racing = { ...real, async run(ctx: Parameters<typeof real.run>[0]) {
        const pool = { query: async (sql: string, args?: unknown[]) => {
          const out = await ctx.pool.query(sql, args as never);
          if (sql.includes('FROM accounts')) await admin.query(`INSERT INTO claim_fundings (account_id, claim_ref, listing_ref, kind, cap_model_usd, cap_compute_usd) VALUES ($1, $2, $3, 'self', 1, 1)`, [refused.id, randomUUID(), randomUUID()]);
          return out;
        } };
        return real.run({ ...ctx, pool: pool as never });
      } };
      expect((await tick(racing)).results).toEqual([{ job: ACCOUNT_PURGE_JOB, result: 'ok' }]);
      expect(await purged(refused.id)).toBe(false);
      expect(await purged(fine.id)).toBe(true);
      expect(reports).toHaveLength(1);
    });

    it('26 failing accounts and one good one: the pass moves past every failure, the good one is purged, each failure is reported once, and the job then waits for its next day', async () => {
      const failing: Seeded[] = [];
      for (let i = 0; i < 26; i++) {
        const a = await due({ sub: 'none' });
        await customerOf(a, { known: false }); // Stripe answers 404 for the customer: this account can never be confirmed
        failing.push(a);
      }
      const good = await due({ sub: 'none' });
      const first = await tick();
      expect(first.results).toEqual([{ job: ACCOUNT_PURGE_JOB, result: 'budget' }]); // 25 looked at, the cursor is past them all
      expect((await jobRow()).cursor).not.toBeNull();
      expect((await tick()).results).toEqual([{ job: ACCOUNT_PURGE_JOB, result: 'ok' }]);
      expect(await purged(good.id)).toBe(true);
      for (const a of failing) expect(await purged(a.id), a.id).toBe(false);
      expect(reports).toHaveLength(26);
      expect((await jobRow()).cursor).toBeNull();
      expect((await admin.query(`SELECT next_due_at > now() + interval '23 hours' AS later FROM reconcile_jobs WHERE name = $1`, [ACCOUNT_PURGE_JOB])).rows[0].later).toBe(true);
      expect((await tick()).results).toEqual([{ job: ACCOUNT_PURGE_JOB, result: 'not_due' }]);
    });
  });
});
