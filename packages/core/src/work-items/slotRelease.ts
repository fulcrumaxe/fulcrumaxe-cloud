/**
 * An item whose pull request is stopped for a person holds no build slot.
 *
 * Three facts count as that stop: `escalated`, a `stopped` fact with one of the codes below, and the merge check's answer `ready_human_merges` (only a person can merge
 * it, on GitHub). The last one is what an item at `review_passed` writes while it waits for that person, sometimes for weeks; before it counted, such an item held the
 * only build slot of a runner repository and every other item on it waited (live bug 145).
 *
 * A slot is for work that is moving. At the review stages (`pr_opened`, `changes_requested`, `review_passed`) the item normally waits on reviewers or on the merge
 * check; when the driver has stopped there and only a person can restart it, the slot would sit idle (on a runner repository held to one build, that stops every other
 * build on the repository). So such an item stops counting toward the repository and account limits while its stop is the newest thing on its record.
 *
 * Nothing is stored for this. The item is released while the facts below hold and counts again the moment any later driver fact is written (a review started, a head
 * pushed, a fix round, a merge check ...): the person pressing "continue the review" on the card, or a push of theirs, does that. It does not wait for a slot to
 * restart: like a lowered limit, the count may then be over the limit and the next claim waits until it is back under. The stage never changes.
 *
 * The pipeline's slot code imports this module (@fx/core cannot import that package); a test there pins the stage lists equal.
 */

/** The stages at which a stop can release a slot. `in_progress` is a live build: its stops move the item to Needs a person, which holds none. */
export const SLOT_RELEASE_STAGES: readonly string[] = Object.freeze(['pr_opened', 'changes_requested', 'review_passed']);

import { notJobFailedSql } from './jobFailed.js';

/** `stopped` codes that really end in Needs a person at a review stage (stalled.ts STOP_WORDS words each). Any `not_started_*` code is also one. A code that nothing writes as `stopped`, or that a later step can clear on its own, must not be added: it would free the slot of an item about to merge. */
export const SLOT_RELEASING_STOP_CODES: readonly string[] = Object.freeze([
  'reviewer_environment',
  'review_quiet_period_unsettled',
  'review_key_missing',
  'review_rounds_used',
  // A fix round whose check the runner's computer could not start a sandbox for: nothing starts again without a person's press.
  'check_not_run_sandbox_fix',
  'check_not_run_sandbox_changes',
]);

/** True for a driver fact that only a person can restart (the facts `slotReleasedSql` looks for). */
export function isPersonOnlyStop(kind: string, code: string | null): boolean {
  if (kind === 'merge_gate' && code === 'ready_human_merges') return true;
  return kind === 'escalated' || (kind === 'stopped' && code !== null && (SLOT_RELEASING_STOP_CODES.includes(code) || code.startsWith('not_started_')));
}

/** Written only by the platform sweep: never a sign the item moved, so it is skipped when finding the newest fact. */
const SWEEP_ONLY_KINDS: readonly string[] = Object.freeze(['platform_check']);

/**
 * Driver facts that mean the item moved after the merge check answered `ready_human_merges`. A repeated answer from the gate writes no fact (it is deduped), so a waiting note
 * (`stage_waiting`) after the answer is not movement; these five are. The worker's gateReask.ts keeps a longer list (it also has `escalated` and `stopped`, which the
 * newest-fact rule above already decides); a test in packages/worker pins this list equal to that one without those two.
 */
export const GATE_ANSWER_MOVED_ON_KINDS: readonly string[] = Object.freeze(['pr_head_pushed', 'review_started', 'review_verdicts', 'fix_round_started', 'merged_by_gate']);

const quoted = (xs: readonly string[]): string => xs.map((x) => `'${x}'`).join(', ');

/**
 * SQL (a boolean expression) that is true when the work item row `alias` is released: at a release stage and its newest driver fact (not a sweep note) is either an
 * `escalated` fact (handed to a person), a `merge_gate` fact `ready_human_merges` (a person merges) or a `stopped` fact with one of the codes above. `alias` is a trusted identifier from the caller's own query, never input.
 * It is also true when the newest `merge_gate` fact is `ready_human_merges` and no fact in GATE_ANSWER_MOVED_ON_KINDS came after it (live bug 146: the sibling-conflict wake
 * writes `stage_waiting` and asks the gate again, the gate gives the same answer, the answer is deduped, and the waiting note must not take the slot back).
 * The whole expression is wrapped in one more pair of parentheses because `holdsSlotSql` puts NOT in front of it. The expression takes no parameters.
 */
export function slotReleasedSql(alias: string): string {
  return `((${alias}.stage IN (${quoted(SLOT_RELEASE_STAGES)}) AND EXISTS (
    SELECT 1 FROM (
      SELECT x.kind, x.code FROM work_item_driver_events x
       WHERE x.account_id = ${alias}.account_id AND x.work_item_id = ${alias}.id AND x.kind NOT IN (${quoted(SWEEP_ONLY_KINDS)}) AND ${notJobFailedSql('x.code')}
       ORDER BY x.seq DESC LIMIT 1
    ) nf
     WHERE nf.kind = 'escalated' OR (nf.kind = 'merge_gate' AND nf.code = 'ready_human_merges') OR (nf.kind = 'stopped' AND (nf.code IN (${quoted(SLOT_RELEASING_STOP_CODES)}) OR nf.code LIKE 'not\\_started\\_%'))
  )) OR (${alias}.stage IN (${quoted(SLOT_RELEASE_STAGES)}) AND EXISTS (
    SELECT 1 FROM (
      SELECT g.seq, g.code FROM work_item_driver_events g
       WHERE g.account_id = ${alias}.account_id AND g.work_item_id = ${alias}.id AND g.kind = 'merge_gate'
       ORDER BY g.seq DESC LIMIT 1
    ) lg
     WHERE lg.code = 'ready_human_merges' AND NOT EXISTS (
       SELECT 1 FROM work_item_driver_events y
        WHERE y.account_id = ${alias}.account_id AND y.work_item_id = ${alias}.id AND y.seq > lg.seq
          AND y.kind IN (${quoted(GATE_ANSWER_MOVED_ON_KINDS)})
     )
  )))`;
}

/** SQL: the item holds a slot: it sits at one of `stagesParam` (a `text[]` parameter, e.g. `$3::text[]`) and is not released. */
export function holdsSlotSql(alias: string, stagesParam: string): string {
  return `(${alias}.stage = ANY(${stagesParam}) AND NOT ${slotReleasedSql(alias)})`;
}
