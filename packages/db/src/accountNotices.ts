import type { Pool } from 'pg';

type TenantClient = Pick<Pool, 'query'>;

/** One notice as the Inbox reads it: a kind and one id, never text (migration 1062). */
export interface AccountNoticeRow {
  id: string;
  kind: string;
  ref: string | null;
  created_at: string;
}

/** The most one read returns. A person has a handful; the cap only keeps a runaway poster from making the read large. */
export const ACCOUNT_NOTICES_MAX = 100;

/**
 * The caller's own notices that are still showing, newest first. Run inside `withTenant`: the row policy (1062's recipient_select) keys the rows to the session's account and
 * user, so another person's or another account's notice is never returned; the account and user are not passed here on purpose.
 */
export async function listAccountNotices(client: TenantClient): Promise<AccountNoticeRow[]> {
  const { rows } = await client.query<{ id: string; kind: string; ref: string | null; created_at: Date }>(
    `SELECT id, kind, ref, created_at FROM account_notices WHERE dismissed_at IS NULL ORDER BY created_at DESC, id DESC LIMIT $1::int`,
    [ACCOUNT_NOTICES_MAX],
  );
  return rows.map((r) => ({ id: r.id, kind: r.kind, ref: r.ref, created_at: r.created_at.toISOString() }));
}

/**
 * Dismisses one of the caller's own notices. True when the notice is the caller's (a second dismissal is also true and keeps the first time); false when there is no such notice for
 * the caller: it does not exist, belongs to someone else or to another account, which the update policy (1169's recipient_dismiss) makes indistinguishable. Run inside `withTenant`.
 */
export async function dismissAccountNotice(client: TenantClient, id: string): Promise<boolean> {
  const { rowCount } = await client.query(`UPDATE account_notices SET dismissed_at = COALESCE(dismissed_at, now()) WHERE id = $1::uuid`, [id]);
  return (rowCount ?? 0) > 0;
}
