import type { Pool } from 'pg';

/** The five engine kinds an email can carry (migration 1163). The same list is the CHECK on engine_notify_prefs. */
export const ENGINE_NOTIFY_KINDS = ['halt_applied', 'agent_blocked', 'gate_failed', 'command_not_confirmed', 'machine_quiet'] as const;
export type EngineNotifyKind = (typeof ENGINE_NOTIFY_KINDS)[number];
export type AskNotifyItemKind = 'ask_first' | 'ask_reminder';
/** Everything `notify_deliveries` can hold a row for. */
export type NotifyItemKind = EngineNotifyKind | AskNotifyItemKind;

/** The most one pass lists; the definers refuse a limit outside 1..500. */
export const NOTIFY_OWED_LIMIT = 500;

/** One person who is still owed a message about one item (migration 1163). Ids, enums, one whole number and the address; no repo text. */
export interface NotifyOwed {
  accountId: string;
  userId: string;
  email: string;
  kind: NotifyItemKind;
  /** The dedupe key (a session and seq, a command id, an ask id). Never shown in the email. */
  ref: string;
  /** The halt epoch (`halt_applied`) or the PR number (`gate_failed`); null for every other kind. */
  num: number | null;
  /** The repo the item belongs to (migration 1166), an opaque id; null for an ask raised with no repo. Only ever used to build a link, never shown as text. */
  repoId: string | null;
}

/**
 * Engine events the owners and admins are still owed, across tenants, oldest first (`engine_notify_owed`). A read only. A person who turned the kind off, or already has a
 * delivery row for the item, is not listed, so an item with no one owed drops out by itself.
 */
export async function listEngineNotifyOwed(pool: Pick<Pool, 'query'>, limit: number = NOTIFY_OWED_LIMIT, accountId: string | null = null): Promise<NotifyOwed[]> {
  const { rows } = await pool.query<{ o_account_id: string; o_user_id: string; o_email: string; o_kind: EngineNotifyKind; o_ref: string; o_num: string | null; o_repo_id: string | null }>(
    'SELECT o_account_id, o_user_id, o_email, o_kind, o_ref, o_num, o_repo_id FROM engine_notify_owed($1::integer, $2::uuid)',
    [limit, accountId],
  );
  return rows.map((r) => ({ accountId: r.o_account_id, userId: r.o_user_id, email: r.o_email, kind: r.o_kind, ref: r.o_ref, num: r.o_num === null ? null : Number(r.o_num), repoId: r.o_repo_id }));
}

/** With an account id the list is that account's only (the sender re-reads it inside its transaction, under the account lock, so membership changes since the tick began are honoured). */
/** The asks (open: first email; overdue: the one reminder) each owner and admin is still owed (`ask_notify_owed`). `proceed_recommended` asks are never listed. */
export async function listAskNotifyOwed(pool: Pick<Pool, 'query'>, limit: number = NOTIFY_OWED_LIMIT, accountId: string | null = null): Promise<NotifyOwed[]> {
  const { rows } = await pool.query<{ o_account_id: string; o_user_id: string; o_email: string; o_kind: AskNotifyItemKind; o_ref: string; o_repo_id: string | null }>(
    'SELECT o_account_id, o_user_id, o_email, o_kind, o_ref, o_repo_id FROM ask_notify_owed($1::integer, $2::uuid)',
    [limit, accountId],
  );
  return rows.map((r) => ({ accountId: r.o_account_id, userId: r.o_user_id, email: r.o_email, kind: r.o_kind, ref: r.o_ref, num: null, repoId: r.o_repo_id }));
}

/**
 * Records that one person's message about one item was accepted (`emailed`) or refused for good. True only for the caller that made the row. For an ask the definer also sets the
 * ask's own stamp once every owner and admin has a row.
 */
export async function recordNotifyDelivery(pool: Pick<Pool, 'query'>, accountId: string, userId: string, kind: NotifyItemKind, ref: string, emailed: boolean): Promise<boolean> {
  const { rows } = await pool.query<{ made: boolean }>('SELECT notify_delivery_record($1::uuid, $2::uuid, $3::text, $4::text, $5::boolean) AS made', [accountId, userId, kind, ref, emailed]);
  return rows[0]?.made === true;
}
