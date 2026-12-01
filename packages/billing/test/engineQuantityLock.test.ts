import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type Stripe from 'stripe';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lockEngineQuantity } from '@fx/core/src/onboarding/liveEngines.js';
import { createPool } from '../src/pg.js';
import { applyFetchedSubscription, readFetchClock } from '../src/subscriptionSync.js';
import type { PriceMap } from '../src/priceMap.js';
import { seedAccount } from './helpers/seed.js';
import { fakeSubscription } from './helpers/stripeFixtures.js';

const ENGINE = 'price_test_engine_lock';
const PRICES: PriceMap = new Map([['price_starter_test', 'starter']]);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * FU-374: the webhook (and the reconciler) mirrors the engine item's quantity into `accounts.engine_quantity`. That write takes the account's engine count lock, the key every placement and every start takes,
 * so it never lands between a count and the insert it guards. Real Postgres, the real platform_ops role, a fake subscription object, no network.
 */
describe('the engine quantity mirror takes the engine count lock [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let ops: Pool;
  beforeAll(async () => {
    adminPool = createPool(process.env.BILLING_DATABASE_URL!);
    admin = await adminPool.connect();
    ops = createPool(process.env.BILLING_DATABASE_URL_PLATFORM_OPS!);
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), ops.end()]);
  });

  async function account(): Promise<{ accountId: string; cus: string }> {
    const accountId = randomUUID();
    await seedAccount(admin, accountId, { status: 'active' });
    return { accountId, cus: `cus_test_${accountId}` };
  }
  const subscription = (a: { cus: string }, quantity: number): Stripe.Subscription => {
    const s = fakeSubscription({ id: `sub_${randomUUID().replaceAll('-', '')}`, customer: a.cus });
    (s.items.data as unknown[]).push({ id: 'si_engine', price: { id: ENGINE }, quantity });
    return s;
  };
  const quantity = async (accountId: string): Promise<number> => Number((await admin.query('SELECT engine_quantity AS q FROM accounts WHERE id = $1', [accountId])).rows[0].q);
  const apply = async (a: { cus: string }, q: number, enginePriceIds: string[] = [ENGINE]) =>
    applyFetchedSubscription({ platformOpsPool: ops, livemode: false, priceMap: PRICES, enginePriceIds }, subscription(a, q), await readFetchClock(ops));
  /** A transaction that takes the engine count lock (and writes the quantity, when given) and holds it until `release`: a placement, a start or a quantity change as the others see it. */
  async function holder(accountId: string, q?: number): Promise<{ release: () => Promise<void> }> {
    const c = await adminPool.connect();
    await c.query('BEGIN');
    await lockEngineQuantity(c, accountId);
    if (q !== undefined) await c.query('UPDATE accounts SET engine_quantity = $2 WHERE id = $1', [accountId, q]);
    return {
      release: async () => {
        try {
          await c.query('COMMIT');
        } finally {
          c.release();
        }
      },
    };
  }

  it('waits for a start that holds the lock, then writes the quantity', async () => {
    const a = await account();
    const start = await holder(a.accountId);
    let done = false;
    const run = apply(a, 4).finally(() => {
      done = true;
    });
    await sleep(500);
    expect(done).toBe(false);
    expect(await quantity(a.accountId)).toBe(0);
    await start.release();
    expect(await run).toMatchObject({ applied: true });
    expect(await quantity(a.accountId)).toBe(4);
  });

  it('another account holding the lock does not hold it up (the key is per account)', async () => {
    const a = await account();
    const other = await account();
    const start = await holder(other.accountId);
    try {
      const t = Date.now();
      expect(await apply(a, 3)).toMatchObject({ applied: true });
      expect(Date.now() - t).toBeLessThan(400);
    } finally {
      await start.release();
    }
  });

  it('a sync that carries no quantity (no engine price configured) writes nothing about engines and takes no lock', async () => {
    const a = await account();
    const start = await holder(a.accountId);
    try {
      const t = Date.now();
      expect(await apply(a, 3, [])).toMatchObject({ applied: true });
      expect(Date.now() - t).toBeLessThan(400);
    } finally {
      await start.release();
    }
    expect(await quantity(a.accountId)).toBe(0);
  });

  it('no deadlock between syncs and holders that take the lock and then write the account row, repeated', async () => {
    const codes: string[] = [];
    for (let i = 0; i < 6; i++) {
      const a = await account();
      const change = async (n: number): Promise<string> => {
        const c = await adminPool.connect();
        try {
          await c.query('BEGIN');
          await lockEngineQuantity(c, a.accountId);
          await c.query('UPDATE accounts SET engine_quantity = $2 WHERE id = $1', [a.accountId, n]);
          await c.query('COMMIT');
          return 'ok';
        } catch (e) {
          await c.query('ROLLBACK').catch(() => undefined);
          return (e as { code?: string }).code ?? String(e);
        } finally {
          c.release();
        }
      };
      const sync = (n: number): Promise<string> => apply(a, n).then(() => 'ok', (e: { code?: string }) => e.code ?? String(e));
      codes.push(...(await Promise.all([sync(3), change(1), sync(4), change(2), sync(5)])));
    }
    expect(codes.filter((c) => c !== 'ok')).toEqual([]);
  });
});
