import type { Pool } from 'pg';
import { assertActiveMembership } from '../tenancy/scopedAccess.js';
import { withTenant } from '../tenancy/withTenant.js';
import { cleanWorkItemTitle } from '../work-items/title.js';
import { ENVELOPE_ASK_RAISE, keepLimitLabel, limitCoversSentence, raiseLimitFromLabel } from './envelopeRaise.js';
import { readSpendAskFacts, spendAskStillWaits, type SpendAskFacts } from './spendAskState.js';

/** D#7 DP11b: the asks waiting for an answer. Only `open` and `overdue` asks are ever returned (R6). */
export interface PendingAsk {
  id: string;
  workItemId: string;
  decisionType: string;
  /** `opens`: choosing it is not an answer; it takes the person to where that is set. */
  options: { id: string; label: string; opens?: 'weekly_limit' }[];
  proposed: string;
  /** As stored: still wrapped in its untrusted-content delimiters. Show it as quoted text, never as instructions. */
  rationale: string;
  answerDueAt: Date;
  timeoutOutcome: 'stop_and_flag' | 'proceed_recommended';
  state: 'open' | 'overdue';
  /** D#7 DW-R7: for a "run on a member's plan" ask, the person whose plan it is and the only one who may answer; null for every other ask. A name, never null. */
  planHolder: { id: string | null; name: string } | null;
  /**
   * The item the question belongs to, read now from the item's own row: its repository, issue number and title, each null when the item has none. The title is
   * customer text (cleaned and cut to one line): render it as text only. It is never stored on the ask.
   */
  item: { repository: string | null; number: number | null; title: string | null };
  /** A fixed sentence about what is true now, or null. Set when a "raise the limit" question offers a figure the current limit already reaches. */
  notice: string | null;
}

export interface PendingAsksCtx {
  pool: Pool;
  principal: { accountId: string; userId: string; tokenId?: string };
}

export const CHANGE_WEEKLY_LABEL = 'Change the weekly limit';

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;

/** Where the previous page ended, in the list's own order: overdue first, then due time, then id. `answerDueAt` is the database's own microsecond text. */
export interface PendingAskCursor {
  overdue: boolean;
  answerDueAt: string;
  id: string;
}

interface Row extends Omit<PendingAsk, 'workItemId' | 'decisionType' | 'answerDueAt' | 'timeoutOutcome' | 'planHolder' | 'item' | 'notice'> {
  repo_owner: string | null;
  repo_name: string | null;
  item_number: string | number | null;
  item_title: string | null;
  /** The current limit of the envelope a spend question was asked about, while the item still draws on it; null for every other ask. */
  limit_usd: string | null;
  plan_holder: { id: string | null; name: string } | null;
  /** What replaces the stored words of a spending question they no longer describe; absent while they still do. */
  spend_now?: { rationale: string; moved: boolean } | null;
  /** For a spending question: whether it is about the weekly auto-start limit, and whether its week is over. */
  week?: { weekly: boolean; renewed: boolean };
  work_item_id: string;
  decision_type: string;
  answer_due_at: Date;
  due_text: string;
  timeout_outcome: PendingAsk['timeoutOutcome'];
}

const dollars = (usd: number): string => `$${usd.toFixed(2)}`;

/** Fixed words and figures for a spending question whose stored words are out of date, or null while they are still true (same limit, something still waits). */
function spendAskWords(facts: SpendAskFacts, waits: boolean): { rationale: string; moved: boolean } | null {
  // `moved` also takes the "nothing needs raising" notice away: there is nothing left to do at all.
  if (!waits) return { moved: true, rationale: 'Nothing is waiting for this answer. This question closes by itself.' };
  if (facts.askedUsd !== null && facts.limitUsd >= facts.askedUsd) return { moved: false, rationale: 'This was asked under earlier figures, and some of the work has not started yet.' };
  if (facts.weekRenewed) return { moved: false, rationale: 'This was asked in an earlier week. The weekly limit counts from zero again, so the item can be tried again.' };
  if (facts.askedVersion !== null && facts.askedVersion !== facts.version) {
    if (facts.weekly) return { moved: false, rationale: `The weekly limit was changed after this was asked. It is now ${dollars(facts.limitUsd)}${facts.askedUsd === null ? '' : `, below the ${dollars(facts.askedUsd)} this question asked for`}. Change it in Autonomy, or stop the item.` };
    return { moved: false, rationale: `The limit was changed after this was asked. It is now ${dollars(facts.limitUsd)}${facts.askedUsd === null ? '' : `, below the ${dollars(facts.askedUsd)} this question asked for`}. Set the limit on the item, or stop the item.` };
  }
  return null;
}

/**
 * The tenant's pending asks: overdue first, then by due time, as a keyset page. `nextCursor` is set only when more exist after the page.
 * An ask that turns overdue between two pages jumps to the front, so a reader that must not miss one re-reads from the start.
 */
export async function listPendingAsks(
  ctx: PendingAsksCtx,
  opts: { limit?: number; cursor?: PendingAskCursor } = {},
): Promise<{ asks: PendingAsk[]; nextCursor: PendingAskCursor | null }> {
  const limit = opts.limit ?? DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new RangeError(`listPendingAsks: limit must be 1..${MAX_LIMIT}`);
  const { accountId, userId, tokenId } = ctx.principal;
  const c = opts.cursor;
  const rows = await withTenant(ctx.pool, accountId, userId, tokenId, async (client) => {
    await assertActiveMembership(client, accountId, userId);
    const res = await client.query<Row>(
      `SELECT a.id, a.work_item_id, a.decision_type, a.options, a.proposed, a.rationale, a.answer_due_at, a.timeout_outcome, a.state,
              r.gh_owner AS repo_owner, r.gh_name AS repo_name, w.gh_number AS item_number, w.title AS item_title,
              CASE WHEN a.decision_type = 'spend_past_envelope' THEN
                (SELECT e.amount_usd::text FROM envelope_pause_asks p JOIN approval_envelopes e ON e.account_id = p.account_id AND e.id = p.envelope_id
                  WHERE p.account_id = a.account_id AND p.ask_id = a.id AND p.envelope_id = w.envelope_id ORDER BY e.version DESC LIMIT 1)
              END AS limit_usd,
              to_char(answer_due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS due_text,
              (SELECT jsonb_build_object('id', p.plan_holder, 'name', COALESCE(NULLIF(u.name, ''), NULLIF(u.github_login, ''), CASE WHEN u.id IS NULL THEN 'a former team member' ELSE 'a team member' END))
                 FROM runner_plan_asks p LEFT JOIN users u ON u.id = p.plan_holder WHERE p.ask_id = a.id) AS plan_holder
         FROM decision_asks a
         LEFT JOIN work_items w ON w.account_id = a.account_id AND w.id = a.work_item_id
         LEFT JOIN repos r ON r.account_id = w.account_id AND r.id = w.repo_id
        WHERE a.account_id = $1::uuid AND a.state IN ('open', 'overdue')
          -- A member-plan ask (D#7 DW-R7) is moot once its run is no longer waiting for that approval (cancelled, claimed, or approved on the Runs card): read from the run, not stamped.
          AND (decision_type <> 'runner_run_on_member_plan'
               OR EXISTS (SELECT 1 FROM agent_runs r WHERE r.account_id = a.account_id AND r.id = a.run_id AND r.status = 'pending' AND r.approved_by IS NULL))
          AND ($3::boolean IS NULL
               OR (a.state = 'overdue') < $3::boolean
               OR ((a.state = 'overdue') = $3::boolean AND (a.answer_due_at, a.id) > ($4::timestamptz, $5::uuid)))
        ORDER BY (a.state = 'overdue') DESC, a.answer_due_at, a.id
        LIMIT $2::integer`,
      [accountId, limit + 1, c ? c.overdue : null, c ? c.answerDueAt : null, c ? c.id : null],
    );
    // What is true now about each spending question (bounded by the page).
    for (const r of res.rows) {
      if (r.decision_type !== 'spend_past_envelope') continue;
      const facts = await readSpendAskFacts(client, accountId, r.id);
      if (facts === null) continue;
      r.spend_now = spendAskWords(facts, await spendAskStillWaits(client, accountId, facts));
      r.week = { weekly: facts.weekly, renewed: facts.weekRenewed };
    }
    return res.rows;
  });
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    asks: page.map((r) => {
      // Read now, never stored: a limit raised since, or a figure the limit already reaches, is not offered as a "raise".
      const limit = r.limit_usd === null ? null : Number(r.limit_usd);
      const offered = raiseLimitFromLabel(r.options.find((o) => o.id === ENVELOPE_ASK_RAISE)?.label ?? '');
      const covered = limit !== null && offered !== null && limit >= offered;
      // The raise button is not one on the weekly limit, which no answer raises: it leads to where that limit is set, or, once its week is over, just goes on.
      const goOn = covered || (r.week?.renewed === true && limit !== null && limit > 0);
      const shown = (o: { id: string; label: string }): PendingAsk['options'][number] => {
        if (o.id !== ENVELOPE_ASK_RAISE) return { id: o.id, label: o.label };
        if (goOn) return { id: o.id, label: keepLimitLabel(limit!) };
        return r.week?.weekly === true ? { id: o.id, label: CHANGE_WEEKLY_LABEL, opens: 'weekly_limit' } : { id: o.id, label: o.label };
      };
      return {
      id: r.id,
      workItemId: r.work_item_id,
      decisionType: r.decision_type,
      options: r.options.map(shown),
      item: {
        repository: r.repo_owner && r.repo_name ? `${r.repo_owner}/${r.repo_name}` : null,
        number: r.item_number === null ? null : Number(r.item_number),
        title: cleanWorkItemTitle(r.item_title),
      },
      notice: covered && r.spend_now?.moved !== true ? limitCoversSentence(limit) : null,
      proposed: r.proposed,
      rationale: r.spend_now?.rationale ?? r.rationale,
      answerDueAt: r.answer_due_at,
      timeoutOutcome: r.timeout_outcome,
      state: r.state,
      planHolder: r.plan_holder,
      };
    }),
    nextCursor: rows.length > limit && last ? { overdue: last.state === 'overdue', answerDueAt: last.due_text, id: last.id } : null,
  };
}
