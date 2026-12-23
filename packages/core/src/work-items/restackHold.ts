import type { PoolClient } from 'pg';
import { automaticRestartHolds } from '../decisions/childLaunch.js';
import { MAX_RESTACKS, RESTACK_CURES, RESTACK_EVENT, restackBlock } from '../repos/planePushRecord.js';
import { operatorVerdict, type OperatorFacts } from './operatorActions.js';
import { readStartBlock, type StartBlock } from './startBlock.js';

/**
 * Why a restack round (packages/worker restack.ts) may not start with nobody pressing. Read from the rows each time, so nothing is left to clear when a person
 * answers or a setting changes; what is stored is that such a start was held (`RESTACK_HELD_EVENT`, on the item's executor run) and that the hold was since
 * taken (`RESTACK_RELEASED_EVENT`, on the same run): claimed by the one start, or given up with why it can never start. Every reader needs a `withTenant` transaction.
 */
export const RESTACK_HELD_EVENT = 'plane.restack_held';
export const RESTACK_RELEASED_EVENT = 'plane.restack_released';

export type RestackHold = StartBlock | 'spend_question_open' | 'start_needs_person';

export async function readRestackHold(client: PoolClient, accountId: string, workItemId: string): Promise<RestackHold | null> {
  const block = await readStartBlock(client, workItemId);
  if (block !== null) return block;
  // An unanswered spending question, the item's own or (for a planned pull request) its parent's: the round would be refused for money.
  const open = await client.query(
    `SELECT 1 FROM decision_asks a JOIN work_items w ON w.account_id = a.account_id AND w.id = $2
      WHERE a.account_id = $1 AND a.decision_type = 'spend_past_envelope' AND a.state IN ('open', 'overdue')
        AND (a.work_item_id = w.id OR (w.planned_pr_key IS NOT NULL AND w.follow_up_id IS NULL AND a.work_item_id = w.parent_id)) LIMIT 1`,
    [accountId, workItemId],
  );
  if (open.rows.length > 0) return 'spend_question_open';
  return (await automaticRestartHolds(client, accountId, workItemId)) ? null : 'start_needs_person';
}

type Ended = 'approval' | 'no_round' | 'attempts';
/** A claim with nothing after it for this long is taken to be lost (the process died, or the give-back failed) and may be taken once more. */
const LOST_AFTER = "interval '30 minutes'";
/** A hold older than this that still cannot be decided no longer asks for a pass of its own. */
const UNDECIDED_AFTER = "interval '1 day'";
/** The newest event is a claim that may still be lost: not an ending, not already the second try, and no driver fact has said the start arrived. */
const OPEN_CLAIM = `(e.kind = $5 AND e.payload->>'ended' IS NULL AND e.payload->>'retaken' IS NULL
    AND NOT EXISTS (SELECT 1 FROM work_item_driver_events d WHERE d.account_id = w.account_id AND d.work_item_id = w.id AND d.created_at > e.created_at))`;
type WriteEvent = (client: PoolClient, accountId: string, runId: string, kind: string, payload: Record<string, unknown>) => Promise<void>;

const BY_HAND = 'merge main into the branch on its pull request yourself, then press Try the push again';
const LEAD = 'Refused: this change has to take in the main branch before it can be published.';
const NOT_BY_ITSELF = `${LEAD} The cloud is not doing that by itself: `;
const PRESS = 'until an owner or admin presses Request changes';
const WHY: Readonly<Record<RestackHold, string>> = {
  stopped_by_person: `you stopped this item at its spending question, so it waits ${PRESS}`,
  parent_halted: `the item this pull request is part of was cancelled, so it waits ${PRESS}`,
  parent_ended: `the item this pull request is part of is closed or already merged, so it waits ${PRESS}`,
  spend_question_open: 'a spending question about it is not answered yet, so it waits for your answer',
  start_needs_person: 'your settings no longer allow this pull request to be started for you, so it waits until they do again or an owner or admin presses Request changes',
};
const NO_ATTEMPT = `${LEAD} The push has been tried three times, so close this item and start the change as a new one.`;
const NO_ROUND = `${NOT_BY_ITSELF}it has no round left for that, so ${BY_HAND}.`;

/** The sentence of a hold. `roundsUsed`: Request changes would be refused, so it is not offered. */
export function restackHoldSentence(hold: RestackHold, roundsUsed = false): string {
  if (!roundsUsed || hold === 'spend_question_open') return `${NOT_BY_ITSELF}${WHY[hold]}.`;
  const why = hold === 'start_needs_person' ? 'your settings no longer allow this pull request to be started for you' : WHY[hold].slice(0, WHY[hold].indexOf(', so it waits'));
  return `${NOT_BY_ITSELF}${why}. It has used all its fix rounds, so ${BY_HAND}.`;
}

/**
 * The idempotency keys under which the product files a run-action request in a person's name, or in the dial's: the dial's launch, a launched piece (the released-pieces
 * pass, the dial's retry, and a person's Approve of a piece sent with no key of its own, which the row cannot tell apart), the reversal's rebuild and the restart after a
 * setup request's check. A writer that files without a press must use one of these; packages/db/test/run-action-writers.test.ts holds them to it.
 */
export const AUTOMATIC_REQUEST_KEYS = Object.freeze(['dial:', 'child:', 'reversal:', 'setup_request_restart:'] as const);

/**
 * A person asked for the item to be worked on after `since` (the three arguments are SQL expressions): a session's Start or Continue request, filed under no key of the
 * product's, that was not refused and did not fail. Anything else reads as no person, so a hold stays. A request row that has been purged reads the same way.
 */
export const personAskedSql = (account: string, item: string, since: string): string =>
  `SELECT 1 FROM run_action_requests q
    WHERE q.account_id = ${account} AND q.target_id = ${item} AND q.kind IN ('advance_work_item', 'continue_work_item') AND q.principal_kind = 'session'
      AND q.state NOT IN ('refused', 'failed') AND q.created_at > ${since}
      AND NOT (COALESCE(q.idempotency_key, '') ~ '^(${AUTOMATIC_REQUEST_KEYS.join('|')})')`;

/**
 * The newest of the two events of each item whose push still stands refused for something a restack cures, leaving out an item that a run has followed or that a
 * person has since started (their start takes the owed round in, before its run exists too).
 */
const HELD_SQL = (extra: string): string => `SELECT w.id, e.run_id, e.kind, e.payload->>'ended' AS ended, ${OPEN_CLAIM} AS open_claim,
        e.created_at < clock_timestamp() - ${LOST_AFTER} AS lost_long, e.created_at < clock_timestamp() - ${UNDECIDED_AFTER} AS undecided_long FROM work_items w
   JOIN plane_pushes p ON p.account_id = w.account_id AND p.work_item_id = w.id AND p.state = 'refused' AND p.managed_by_person_at IS NULL AND p.code = ANY($3::text[])
   JOIN LATERAL (SELECT e.run_id, e.kind, e.payload, e.created_at FROM run_events e JOIN agent_runs r ON r.account_id = e.account_id AND r.id = e.run_id
                  WHERE e.account_id = w.account_id AND r.work_item_id = w.id AND e.kind IN ($4, $5) ORDER BY r.created_at DESC, e.seq DESC LIMIT 1) e ON true
  WHERE w.account_id = $1 AND ($2::uuid IS NULL OR w.id = $2) AND w.halted_at IS NULL AND w.stage NOT IN ('merged', 'closed', 'closed_unmerged')
    AND NOT EXISTS (SELECT 1 FROM agent_runs x WHERE x.account_id = w.account_id AND x.work_item_id = w.id AND x.created_at > e.created_at AND x.status NOT IN ('refused_spend', 'cancelled'))
    AND NOT EXISTS (${personAskedSql('w.account_id', 'w.id', 'e.created_at')})
    ${extra}`;

interface HeldEvent {
  run_id: string;
  kind: string;
  ended: Ended | null;
  open_claim: boolean;
  lost_long: boolean;
  undecided_long: boolean;
}

async function readEvent(client: PoolClient, accountId: string, workItemId: string): Promise<HeldEvent | null> {
  const { rows } = await client.query<HeldEvent>(HELD_SQL(''), [accountId, workItemId, RESTACK_CURES, RESTACK_HELD_EVENT, RESTACK_RELEASED_EVENT]);
  return rows[0] ?? null;
}

/**
 * The account's held restacks that the pass may look at, in id order after `after`, `HELD_PAGE` at a time: read page by page until one is short. One that only a
 * person's own start lifts (a stop, a parent that will not be built) is not among them.
 */
export const HELD_PAGE = 50;
export async function readHeldRestacks(client: PoolClient, accountId: string, after: string): Promise<string[]> {
  const { rows } = await client.query<{ id: string }>(
    HELD_SQL(`AND (e.kind = $4 OR ${OPEN_CLAIM}) AND w.id > $6 AND work_item_start_block(w.id) IS NULL ORDER BY w.id LIMIT $7`),
    [accountId, null, RESTACK_CURES, RESTACK_HELD_EVENT, RESTACK_RELEASED_EVENT, after, HELD_PAGE],
  );
  return rows.map((r) => r.id);
}

export async function isRestackHeld(client: PoolClient, accountId: string, workItemId: string): Promise<boolean> {
  return (await readEvent(client, accountId, workItemId))?.kind === RESTACK_HELD_EVENT;
}

/** For the pass: whether a claim is too young to be taken as lost, and whether this has waited too long to be worth a pass of its own. */
export async function readRestackWait(client: PoolClient, accountId: string, workItemId: string): Promise<{ claimRecent: boolean; undecidedLong: boolean }> {
  const event = await readEvent(client, accountId, workItemId);
  return { claimRecent: event !== null && event.open_claim && !event.lost_long, undecidedLong: event?.undecided_long === true };
}

/** Takes the hold, for the one start of it or because it can never start (`ended`); a lost claim is taken once more. True for exactly one caller: the event is written under the run's row lock. */
export async function claimHeldRestack(client: PoolClient, accountId: string, workItemId: string, write: WriteEvent, ended?: Ended | 'other'): Promise<boolean> {
  const seen = await readEvent(client, accountId, workItemId);
  if (seen === null) return false;
  await client.query('SELECT 1 FROM agent_runs WHERE account_id = $1 AND id = $2 FOR UPDATE', [accountId, seen.run_id]);
  const now = await readEvent(client, accountId, workItemId);
  if (now === null) return false;
  const lost = now.open_claim && now.lost_long;
  if (now.kind !== RESTACK_HELD_EVENT && !lost) return false;
  await write(client, accountId, seen.run_id, RESTACK_RELEASED_EVENT, { ...(ended === undefined ? {} : { ended }), ...(lost ? { retaken: true } : {}) });
  return true;
}

/** Puts a claimed hold back, when the start it was claimed for failed. */
export async function returnHeldRestack(client: PoolClient, accountId: string, workItemId: string, write: WriteEvent): Promise<void> {
  const seen = await readEvent(client, accountId, workItemId);
  if (seen !== null && seen.kind === RESTACK_RELEASED_EVENT) await write(client, accountId, seen.run_id, RESTACK_HELD_EVENT, {});
}

/** The card's sentence for a restack that is held, or was held and can never start; null otherwise. It offers only what a person can still do. */
export async function readHeldRestackSentence(client: PoolClient, accountId: string, workItemId: string, facts: OperatorFacts | null = null): Promise<string | null> {
  const event = await readEvent(client, accountId, workItemId);
  if (event === null || (event.kind === RESTACK_RELEASED_EVENT && event.ended === null)) return null;
  const { rows } = await client.query<{ stage: string; attempts: number; rounds: number }>(
    `SELECT w.stage,
            (SELECT count(*)::int FROM plane_push_attempts a JOIN plane_pushes p ON p.account_id = a.account_id AND p.id = a.plane_push_id WHERE p.account_id = w.account_id AND p.work_item_id = w.id AND a.kind = 'push') AS attempts,
            (SELECT count(*)::int FROM run_events e JOIN agent_runs r ON r.account_id = e.account_id AND r.id = e.run_id WHERE e.account_id = w.account_id AND r.work_item_id = w.id AND e.kind = $3 AND r.status NOT IN ('refused_spend', 'cancelled')) AS rounds
       FROM work_items w WHERE w.account_id = $1 AND w.id = $2`,
    [accountId, workItemId, RESTACK_EVENT],
  );
  const item = rows[0];
  if (item === undefined) return null;
  if (restackBlock({ stage: item.stage, halted: false, managedByPerson: false, pushAttempts: item.attempts }) === 'attempts') return NO_ATTEMPT;
  if (item.rounds >= MAX_RESTACKS || event.ended === 'no_round') return NO_ROUND;
  const verdict = facts === null ? null : operatorVerdict('request_changes', facts);
  const roundsUsed = verdict !== null && !verdict.ok && verdict.reason === 'rounds';
  if (event.ended === 'approval') return `${NOT_BY_ITSELF}the approval it was started under no longer stands, so ${roundsUsed ? BY_HAND : 'an owner or admin presses Request changes to run it'}.`;
  const hold = await readRestackHold(client, accountId, workItemId);
  return hold === null ? null : restackHoldSentence(hold, roundsUsed);
}
