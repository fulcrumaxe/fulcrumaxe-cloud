import type { Pool, PoolClient } from 'pg';
import { withTenant } from '@fx/db/src/withTenant.js';
import { raiseLimitFromLabel, ENVELOPE_ASK_RAISE } from './envelopeRaise.js';

/**
 * D#6: what is true NOW about a "raise the limit or stop the item" question (spend_past_envelope), in one place. The worker's tick closes a question nothing
 * waits on, the answer route refuses a press on one, and the read words it. Nothing is stored: it is all derived from the rows.
 */

/**
 * A run row of ours that has not reserved its money yet (the row is written first, `reserve()` comes after it, and both its reservations and its estimated charge
 * are one transaction). Such a run has started nothing: a start that dies here must not count as work under way. A runner run (the person's own machine) reserves
 * nothing at all, so it is never in this state. `r` is the alias of the agent_runs row.
 */
export const runNotReservedSql = (r: string): string =>
  `(${r}.status = 'pending' AND ${r}.runtime <> 'runner'
     AND NOT EXISTS (SELECT 1 FROM spend_reservations nr WHERE nr.account_id = ${r}.account_id AND nr.run_id = ${r}.id)
     AND NOT EXISTS (SELECT 1 FROM envelope_run_charges nc WHERE nc.account_id = ${r}.account_id AND nc.run_id = ${r}.id))`;

/** A run that did start work: not refused, not cancelled, not paused (a pause happens only before a run runs) and not still waiting for its reservation. */
const startedSql = (r: string): string => `(${r}.status NOT IN ('refused_spend', 'cancelled', 'paused') AND NOT ${runNotReservedSql(r)})`;

/**
 * Whether an owner or admin raised the limit after the question was asked, to at least the figure its button offered (a change on the card or in settings, which
 * answers no question). That raise is their answer: the question holds nothing from then on. It stays listed, worded as covered, with "keep the limit and
 * continue" (answering it can restart a run no sweep looks at), and the tick closes it once nothing waits. The limit as it stands now is read, so a later
 * lower one holds again; a figure that cannot be read from the label holds. A weekly question from an earlier week holds nothing either (`weekRenewedAskSql`).
 * `a` is the alias of the decision_asks row.
 */
export const raisedPastAskSql = (a: string): string =>
  `(${weekRenewedAskSql(a)} OR EXISTS (SELECT 1 FROM envelope_pause_asks rp
     JOIN work_items rw ON rw.account_id = ${a}.account_id AND rw.id = ${a}.work_item_id AND rw.envelope_id = rp.envelope_id
     JOIN LATERAL (SELECT v.version, v.amount_usd, v.created_by FROM approval_envelopes v WHERE v.account_id = rp.account_id AND v.id = rp.envelope_id ORDER BY v.version DESC LIMIT 1) rv ON true
     JOIN account_members rm ON rm.account_id = rp.account_id AND rm.user_id = rv.created_by AND rm.role IN ('owner', 'admin')
    WHERE rp.account_id = ${a}.account_id AND rp.ask_id = ${a}.id AND rv.version > rp.envelope_version
      AND rv.amount_usd >= (SELECT substring(o->>'label' from '^Raise the limit to \\$([0-9]{1,9}\\.[0-9]{2})$')::numeric
                              FROM jsonb_array_elements(${a}.options) o WHERE o->>'id' = '${ENVELOPE_ASK_RAISE}' LIMIT 1)))`;

/**
 * Whether the question was asked about the weekly auto-start limit in an earlier week. That week's use no longer counts (it renews Monday 00:00 UTC, as
 * `weekStartUtc` has it), so what the question said is over: the item is tried again, and a step that still does not fit is asked about anew. `a` as above.
 */
export const weekRenewedAskSql = (a: string): string =>
  `(${a}.raised_at < date_trunc('week', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
    AND EXISTS (SELECT 1 FROM envelope_pause_asks wp
       JOIN approval_envelopes we ON we.account_id = wp.account_id AND we.id = wp.envelope_id AND we.version = wp.envelope_version
      WHERE wp.account_id = ${a}.account_id AND wp.ask_id = ${a}.id AND we.scope = 'weekly_autostart'))`;

/** The code of the fact written with a question asked at a split, before any part was built (`split_estimate:<ask id>` is its key). */
export const SPLIT_ESTIMATE_CODE = 'split_estimate_asked';
export const splitEstimateKey = (askId: string): string => `split_estimate:${askId}`;

/** The question was asked at a split (it carries that fact), whatever has happened since. `a` as above. */
export const splitAskSql = (a: string): string =>
  `EXISTS (SELECT 1 FROM work_item_driver_events se WHERE se.account_id = ${a}.account_id AND se.work_item_id = ${a}.work_item_id AND se.kind = 'platform_check'
       AND se.code = '${SPLIT_ESTIMATE_CODE}' AND se.dedupe_key = 'split_estimate:' || ${a}.id::text)`;

/**
 * Whether a real shortfall of the item or of one of its parts stands: an open spending question that was not asked at a split, or a refused start that no later
 * run of the same role has made good. While one does, a split asks nothing: its estimate question would take that one's place and hold nothing.
 */
export async function realShortfallStands(client: PoolClient, accountId: string, workItemId: string): Promise<boolean> {
  const { rows } = await client.query<{ stands: boolean }>(
    `WITH items AS (SELECT w.id FROM work_items w WHERE w.account_id = $1 AND (w.id = $2 OR (w.parent_id = $2 AND w.planned_pr_key IS NOT NULL))
                       AND w.stage NOT IN ('merged', 'closed_unmerged', 'closed'))
     SELECT EXISTS (SELECT 1 FROM items i JOIN decision_asks a ON a.account_id = $1 AND a.work_item_id = i.id AND a.decision_type = 'spend_past_envelope'
                     WHERE a.state IN ('open', 'overdue') AND NOT ${splitAskSql('a')} AND NOT ${raisedPastAskSql('a')})
         OR EXISTS (SELECT 1 FROM items i JOIN agent_runs f ON f.account_id = $1 AND f.work_item_id = i.id AND f.status = 'refused_spend'
                     WHERE NOT EXISTS (SELECT 1 FROM agent_runs l WHERE l.account_id = $1 AND l.work_item_id = i.id AND l.role = f.role AND l.created_at > f.created_at AND ${startedSql('l')}))
        AS stands`,
    [accountId, workItemId],
  );
  return rows[0]!.stands;
}

/**
 * A question asked at the split is about an estimate: nothing has been refused yet, and the parts that fit are built and merged while it is unanswered. It holds
 * nothing until a start of the item or of a part is refused for money: a refused run does that by itself, and a refusal that writes no run turns the question
 * into the usual one (envelopeAsk.ts). `a` as above.
 */
export const estimateOnlyAskSql = (a: string): string =>
  `(${splitAskSql(a)}
    AND NOT EXISTS (SELECT 1 FROM work_items si JOIN agent_runs sr ON sr.account_id = si.account_id AND sr.work_item_id = si.id
       WHERE si.account_id = ${a}.account_id AND (si.id = ${a}.work_item_id OR si.parent_id = ${a}.work_item_id) AND sr.status = 'refused_spend' AND sr.created_at > ${a}.raised_at))`;

export interface SpendAskFacts {
  workItemId: string;
  envelopeId: string;
  /** The current limit and its version. */
  limitUsd: number;
  version: number;
  /** The version the question was asked under, and the figure its button offered. */
  askedVersion: number | null;
  askedUsd: number | null;
  raisedAt: Date;
  /** It was asked about the weekly auto-start limit, which no answer raises; `weekRenewed`: in a week that is over (`weekRenewedAskSql`). */
  weekly: boolean;
  weekRenewed: boolean;
}

/** The facts of one open or answered spending question, or null when it is not one or its item no longer draws on the limit it was asked about. */
export async function readSpendAskFacts(client: PoolClient, accountId: string, askId: string): Promise<SpendAskFacts | null> {
  const { rows } = await client.query<{ work_item_id: string; envelope_id: string; amount_usd: string; version: number; asked_version: number | null; options: { id: string; label: string }[]; raised_at: string; weekly: boolean; week_renewed: boolean }>(
    `SELECT a.work_item_id, w.envelope_id, e.amount_usd::text, e.version, a.options, e.scope = 'weekly_autostart' AS weekly, ${weekRenewedAskSql('a')} AS week_renewed,
            to_char(a.raised_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS raised_at,
            (SELECT p.envelope_version FROM envelope_pause_asks p WHERE p.account_id = a.account_id AND p.ask_id = a.id AND p.envelope_id = w.envelope_id LIMIT 1) AS asked_version
       FROM decision_asks a
       JOIN work_items w ON w.account_id = a.account_id AND w.id = a.work_item_id
       JOIN LATERAL (SELECT v.amount_usd, v.version, v.scope FROM approval_envelopes v WHERE v.account_id = a.account_id AND v.id = w.envelope_id ORDER BY v.version DESC LIMIT 1) e ON true
      WHERE a.account_id = $1 AND a.id = $2 AND a.decision_type = 'spend_past_envelope'`,
    [accountId, askId],
  );
  const r = rows[0];
  if (r === undefined) return null;
  return {
    workItemId: r.work_item_id,
    envelopeId: r.envelope_id,
    limitUsd: Number(r.amount_usd),
    version: r.version,
    askedVersion: r.asked_version,
    askedUsd: raiseLimitFromLabel(r.options.find((o) => o.id === ENVELOPE_ASK_RAISE)?.label ?? ''),
    // The database's own microsecond text, so "after the question" is compared exactly.
    raisedAt: r.raised_at as unknown as Date,
    weekly: r.weekly,
    weekRenewed: r.week_renewed,
  };
}

/**
 * Does work of this question still wait? The work is the item and, for a split item, its planned pieces (follow-ups included). A finished item waits on nothing.
 * Otherwise something waits when any of these holds:
 *
 *  1. a start was refused by a limit or otherwise and no later run of the same role on that item has started (`refused_spend` is every refused start);
 *  2. a piece has not started at all, and either the limit does not cover what was asked, or only money holds it (it is on the limit, or nothing blocks it);
 *  3. the item has no pieces and no run of it has started since the question was asked.
 *
 * A piece that ran and failed, waits for a person, and was never refused is not waiting on this question. Must run inside a `withTenant` transaction.
 */
export async function spendAskStillWaits(client: PoolClient, accountId: string, facts: Pick<SpendAskFacts, 'workItemId' | 'limitUsd' | 'askedUsd' | 'raisedAt'>): Promise<boolean> {
  const covered = facts.askedUsd !== null && facts.limitUsd >= facts.askedUsd;
  const { rows } = await client.query<{ waits: boolean }>(
    `WITH x AS (SELECT w.id, w.stage FROM work_items w WHERE w.account_id = $1 AND w.id = $2),
          items AS (
            SELECT w.id, w.stage, w.envelope_id, w.planned_pr_key, w.follow_up_id, (w.id <> $2) AS piece FROM work_items w
             WHERE w.account_id = $1 AND (w.id = $2 OR (w.parent_id = $2 AND w.planned_pr_key IS NOT NULL))
               AND w.stage NOT IN ('merged', 'closed_unmerged', 'closed'))
     SELECT EXISTS (SELECT 1 FROM x WHERE x.stage NOT IN ('merged', 'closed_unmerged', 'closed')) AND (
       EXISTS (SELECT 1 FROM items i JOIN agent_runs f ON f.account_id = $1 AND f.work_item_id = i.id AND f.status = 'refused_spend'
                WHERE NOT EXISTS (SELECT 1 FROM agent_runs l WHERE l.account_id = $1 AND l.work_item_id = i.id AND l.role = f.role AND l.created_at > f.created_at AND ${startedSql('l')}))
       OR EXISTS (SELECT 1 FROM items i
                   WHERE i.piece AND i.stage = 'triaged'
                     AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.account_id = $1 AND r.work_item_id = i.id AND r.status NOT IN ('cancelled', 'paused') AND NOT ${runNotReservedSql('r')})
                     AND (NOT $3::boolean OR i.envelope_id IS NOT NULL
                          OR CASE WHEN i.follow_up_id IS NOT NULL THEN COALESCE(follow_up_child_blocker(i.id), 'needs_person_approval') = 'needs_person_approval'
                                  ELSE planned_pr_child_blocker(i.id) IS NULL END))
       OR (NOT EXISTS (SELECT 1 FROM work_items c WHERE c.account_id = $1 AND c.parent_id = $2 AND c.planned_pr_key IS NOT NULL)
           AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.account_id = $1 AND r.work_item_id = $2 AND r.created_at > $4::timestamptz AND ${startedSql('r')}))
     ) AS waits`,
    [accountId, facts.workItemId, covered, facts.raisedAt],
  );
  return rows[0]!.waits;
}

/** A newer open question about the same item: only the newest is answered, the older ones are closed. */
export async function hasNewerSpendAsk(client: PoolClient, accountId: string, askId: string): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM decision_asks a JOIN decision_asks n ON n.account_id = a.account_id AND n.work_item_id = a.work_item_id AND n.decision_type = a.decision_type
      WHERE a.account_id = $1 AND a.id = $2 AND n.id <> a.id AND n.state IN ('open', 'overdue') AND (n.raised_at, n.id) > (a.raised_at, a.id) LIMIT 1`,
    [accountId, askId],
  );
  return rows.length > 0;
}

export type SpendAskClose = 'work_moved_on' | 'limit_covered' | 'superseded';

/**
 * Closes one open spending question when nothing waits on it (or a newer one stands), and says why; null when it stays. Runs on the RECEIPT login in one tenant
 * transaction, under the same lock the question is raised under and then the limit's own lock, so a question is never closed between a refusal and its "already
 * asked" answer, nor while a run is being admitted. The close itself is the database's (migration 1234): it writes the audit row and never touches an answer.
 */
export async function closeSpendAskIfDone(pool: Pool, accountId: string, askId: string): Promise<SpendAskClose | null> {
  return withTenant(pool, accountId, async (client) => {
    const before = await readSpendAskFacts(client, accountId, askId);
    if (before === null) return null;
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${accountId}:envelope_ask:${before.workItemId}:${before.envelopeId}:${before.version}`]);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${accountId}:envelope:${before.envelopeId}`]);
    // Read again under the locks: a limit lowered in between is judged as it is now.
    const facts = await readSpendAskFacts(client, accountId, askId);
    if (facts === null) return null;
    let reason: SpendAskClose;
    if (!(await spendAskStillWaits(client, accountId, facts))) reason = facts.askedUsd !== null && facts.limitUsd >= facts.askedUsd ? 'limit_covered' : 'work_moved_on';
    else if (await hasNewerSpendAsk(client, accountId, askId)) reason = 'superseded';
    else return null;
    const { rows } = await client.query<{ moved: boolean }>('SELECT decision_ask_withdraw_spend($1::uuid, $2::text) AS moved', [askId, reason]);
    return rows[0]!.moved ? reason : null;
  });
}
