/**
 * D#6 (M4): the operator's cases about checkouts whose state can't be learned (machine_payment_problems). A case is raised only when it lasts, comes back a day after a person has resolved it if nothing
 * changed, and closes itself once the state is known again; the operator is told of that too, if the case had been told.
 */
import type { Pool } from 'pg';

/** How long every read of a session has to fail before it is the operator's case. One server error or time-out is not. */
export const UNREADABLE_AFTER_HOURS = 24;

/**
 * After this long nothing more is asked of anyone: the record of a purged account's session goes, with a last word to the operator, and a resolved case is no longer brought up again. A bank payment
 * settles within weeks and a card dispute is normally over within about 120 days, so nothing expected is still on its way then.
 */
export const GIVE_UP_AFTER_DAYS = 180;

/** The one case about the Stripe key being refused, for the whole app. Not a session id. */
export const KEY_CASE = 'stripe_key';

type Db = Pick<Pool, 'query'>;
export type SessionTable = 'machine_checkouts' | 'machine_purged_sessions';

/**
 * A case that had closed is a new one. One that a person has resolved and that is the same as before is only told again, a day after the resolution or the last reminder: the person has looked and
 * decided, so the resolution stands and it does not block.
 */
const RAISE_AGAIN = `ON CONFLICT (session_id) DO UPDATE SET reason = EXCLUDED.reason, told_at = NULL,
    created_at = CASE WHEN p.reason = EXCLUDED.reason THEN p.created_at ELSE now() END,
    resolved_at = CASE WHEN p.reason = EXCLUDED.reason THEN p.resolved_at END,
    reminded_at = CASE WHEN p.reason = EXCLUDED.reason THEN now() END
  WHERE p.reason IN ('closed', 'read_after_all')
     OR (p.reason = EXCLUDED.reason AND p.resolved_at > now() - make_interval(days => ${GIVE_UP_AFTER_DAYS}) AND greatest(p.resolved_at, p.reminded_at) <= now() - make_interval(hours => $2::int))`;

/** A purged account's session still on record after the limit: the operator is told once more, and the record with its account id goes. */
export async function giveUpOnPurged(db: Db, sessionId: string): Promise<void> {
  const old = `FROM machine_purged_sessions WHERE session_id = $1 AND purged_at <= now() - make_interval(days => ${GIVE_UP_AFTER_DAYS})`;
  await db.query(
    `INSERT INTO machine_payment_problems AS p (session_id, account_id, reason) SELECT session_id, account_id, 'given_up' ${old}
     ON CONFLICT (session_id) DO UPDATE SET reason = EXCLUDED.reason, told_at = NULL, resolved_at = NULL, reminded_at = NULL WHERE p.reason IN ('unreadable', 'closed', 'read_after_all', 'left_open')`,
    [sessionId],
  );
  await db.query(`DELETE ${old}`, [sessionId]);
}

/** The two statements are written out so that a check of the source can read which table is written. */
const UPDATE_OF: Record<SessionTable, string> = { machine_checkouts: 'UPDATE machine_checkouts', machine_purged_sessions: 'UPDATE machine_purged_sessions' };

/** The state of this session is still not known. A refused key says nothing about the session, so that is one case for all of them. */
export async function stillUnknown(db: Db, table: SessionTable, sessionId: string, keyRefused = false): Promise<void> {
  // Two clocks: a single refusal after a day of failing reads, or the other way round, raises nothing.
  const since = keyRefused ? 'refused_since' : 'unreadable_since';
  await db.query(`${UPDATE_OF[table]} SET ${since} = now() WHERE session_id = $1 AND ${since} IS NULL`, [sessionId]);
  const about = keyRefused ? `'${KEY_CASE}', NULL, 'key_refused'` : "session_id, account_id, 'unreadable'";
  await db.query(
    `INSERT INTO machine_payment_problems AS p (session_id, account_id, reason)
       SELECT ${about} FROM ${table} WHERE session_id = $1 AND ${since} <= now() - make_interval(hours => $2::int) ${RAISE_AGAIN}`,
    [sessionId, UNREADABLE_AFTER_HOURS],
  );
}

/** A case of that kind has nothing left to do: one the operator was told of is kept until they have been told that too, any other goes. */
export async function closeCase(db: Db, sessionId: string, reason: 'unreadable' | 'key_refused' | 'left_open' | 'paid_leaving' | 'paid_earlier' = 'unreadable'): Promise<void> {
  await db.query("UPDATE machine_payment_problems SET reason = 'closed', told_at = NULL WHERE session_id = $1 AND reason = $2 AND told_at IS NOT NULL AND resolved_at IS NULL", [sessionId, reason]);
  await db.query('DELETE FROM machine_payment_problems WHERE session_id = $1 AND reason = $2', [sessionId, reason]);
}

/** A person resolved the case as not paid, and the session turns out paid or being paid: that is news, and the account may have paid twice meanwhile. */
export async function readAfterAll(db: Db, sessionId: string): Promise<void> {
  await db.query("UPDATE machine_payment_problems SET reason = 'read_after_all', told_at = NULL, resolved_at = NULL, reminded_at = NULL WHERE session_id = $1 AND reason = 'unreadable' AND resolved_at IS NOT NULL", [sessionId]);
}

/** The state is known: the run of failures is over and the session's case closes. */
export async function nowKnown(db: Db, table: SessionTable, sessionId: string): Promise<void> {
  await db.query(`${UPDATE_OF[table]} SET unreadable_since = NULL, refused_since = NULL WHERE session_id = $1 AND (unreadable_since IS NOT NULL OR refused_since IS NOT NULL)`, [sessionId]);
  await closeCase(db, sessionId);
}
