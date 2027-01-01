// D#6: the certificate orders of an account in the last day, and when a waiting server may next be asked for. Orders Cloudflare answered, taken or refused, count into one number for the account
// (FX_TUNNEL_ORDERS_PER_DAY), apart from the number of new public servers a day. Deleted servers count too: their rows stay, so making a server again starts nothing afresh.
import type { PoolClient } from "pg";
import { ADDRESS_WAIT_SECONDS, addressRefusedWaitMinutes } from "./workspaces.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** When each of the account's orders of the last day was sent, oldest first. */
export async function orderTimesToday(c: PoolClient, accountId: string): Promise<Date[]> {
  const { rows } = await c.query<{ at: Date }>(
    "SELECT t.at FROM managed_servers s, unnest(s.address_order_times) AS t(at) WHERE s.account_id = $1 AND t.at > now() - interval '24 hours' ORDER BY t.at", [accountId]);
  return rows.map((r) => r.at);
}

/** Writes down `n` orders sent just now for one server, and drops those older than a day. */
export async function recordOrders(c: PoolClient, accountId: string, serverId: string, n: number): Promise<void> {
  if (n <= 0) return;
  await c.query(
    `UPDATE managed_servers SET address_order_times = ARRAY(SELECT t FROM unnest(address_order_times) AS t WHERE t > now() - interval '24 hours') || array_fill(now(), ARRAY[$3::int])
      WHERE account_id = $1 AND id = $2`, [accountId, serverId, n]);
}

export interface AddressNext {
  /** When the next order may be sent. */
  at: Date;
  /** Until when the server goes on waiting. */
  ends: Date;
  /** The day's number is what holds it back, not the wait after a failure. */
  limited: boolean;
}

/** The wait after the failures in a row, or the day's number if that lasts longer. */
export function addressNext(server: { failures: number; failedAt: Date | null; createdAt: Date }, orders: readonly Date[], perDay: number): AddressNext {
  const waited = server.failures > 0 && server.failedAt !== null ? server.failedAt.getTime() + addressRefusedWaitMinutes(server.failures) * 60_000 : 0;
  // Room for one more once the oldest of those over the number is a day old. A number of zero leaves no room at all.
  const freed = orders.length >= perDay ? (perDay > 0 ? orders[orders.length - perDay]!.getTime() : Date.now()) + DAY_MS : 0;
  return { at: new Date(Math.max(waited, freed)), ends: new Date(server.createdAt.getTime() + ADDRESS_WAIT_SECONDS * 1000), limited: freed > waited };
}
