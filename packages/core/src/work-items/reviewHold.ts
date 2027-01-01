/**
 * Whether an item at Needs a person is there because a reviewer kept ending without a verdict (`escalated`, code `reviewer_no_verdict`), as the stage
 * table's `no_verdict_hold` fact. Derived from the driver events, never stamped: the NEWEST escalation since the item last reached Needs a person decides,
 * so a later escalation for another cause (or a later move into Needs a person with no escalation) ends the hold. The route, the worker's perform and the
 * workflow's load all ask this one query, so they cannot disagree.
 */
import type { PoolClient } from 'pg';
import type { WorkItemTransitionReviewer } from './stages.js';
import { HELD_UPDATE_CODES, REPLACE_ROUND_CODES, REPUBLISH_BRANCH_MOVED } from './baseSync.js';
import { depsHostSql } from '../runActions/depsCause.js';

/** The stops that raise the "someone pushed" question (D#598 P1g-3a): a lease that failed at the push, and a Replace round that ended without a landed update (no change, tip moved, any other refusal). Any of them re-enters the review. */
const BRANCH_QUESTION_CODES: readonly string[] = [REPUBLISH_BRANCH_MOVED, ...REPLACE_ROUND_CODES];

export const NO_VERDICT_ESCALATION_CODE = 'reviewer_no_verdict';

/**
 * A reviewer said it could not verify some criteria in its environment (`escalated`, code `reviewer_unverifiable`; reasons: the roles; run_id: the reviewer's run,
 * whose stored envelope holds the criteria and why). The item is at Needs a person and no fix round was started. The person verifies the criteria themselves and
 * merges or closes on GitHub. It is a review hold only with a reason below: otherwise pressing Approve would read the same answer and nothing else could change.
 */
export const UNVERIFIABLE_ESCALATION_CODE = 'reviewer_unverifiable';

/**
 * Added to that escalation's reasons, after the roles. With one of them Approve re-enters the review: the stored answers are reused and the checks are read again,
 * so checks that have since run on the same commit count. It also lets the card say why the checks did not stand in for the test: they did not run the suites for this
 * change (`ci_no_cover`), or the only checks were those of a paired item's private copy, which leaves the product suites out (`ci_private_copy`).
 */
export const UNVERIFIABLE_NO_COVER_REASON = 'ci_no_cover';
export const UNVERIFIABLE_PRIVATE_COPY_REASON = 'ci_private_copy';

/** The card's words for those reasons, or null when the stop carries neither. Fixed text. */
export function noCoverSentence(reasons: readonly string[]): string | null {
  if (reasons.includes(UNVERIFIABLE_PRIVATE_COPY_REASON)) return "There is no public pull request yet, and the private copy's checks leave the tests out, so nothing has tested this: it is not a pass. The change to merge is the public pull request, once it is open.";
  if (reasons.includes(UNVERIFIABLE_NO_COVER_REASON)) return 'The checks on this commit do not show that the tests for this change ran (a check was skipped, or the public copy was not built from this commit), so they do not stand in: it is not a pass.';
  return null;
}

/**
 * D#694 B6-5: escalations the merge queue made (a used-up retry, or the host's silence for the bound). The pull request is open and nothing is wrong with the build, so
 * Approve / Queue again re-enters the review (the reviewers' rows of the head are found by their keys; the gate then runs again), exactly as for a reviewer with no verdict.
 */
export const QUEUE_ESCALATION_CODES: readonly string[] = ['merge_queue_retry_used', 'merge_queue_no_answer'];

export async function readReviewHold(client: Pick<PoolClient, 'query'>, workItemId: string): Promise<boolean> {
  const { code, reasons } = await readEscalation(client, workItemId);
  if (code === UNVERIFIABLE_ESCALATION_CODE) return noCoverSentence(reasons) !== null;
  // A held update a person has since pushed: the review reads the change again.
  if (code !== null && HELD_UPDATE_CODES.includes(code)) return readHeldUpdateSent(client, workItemId);
  if (code === null) return (await readStoppedFrom(client, workItemId)) !== null;
  return code === NO_VERDICT_ESCALATION_CODE ||(code !== null && QUEUE_ESCALATION_CODES.includes(code)) || (code !== null && BRANCH_QUESTION_CODES.includes(code) && (await readBranchAnswerHold(client, workItemId)));
}

/**
 * A person's Stop took the item to Needs a person from a pull-request stage, so its own pull request is open and built: pressing on reviews it again (open findings
 * lead to the fix round as usual) instead of refusing a second build. Derived from the move the Stop made; a later move or stop for another cause ends it. A branch
 * a person has taken over is theirs, not the app's.
 */
export interface StoppedReview {
  stage: 'pr_opened' | 'changes_requested' | 'review_passed';
  /** The reviewer the move into that stage named (the two review stages name one, `pr_opened` none). */
  reviewer: WorkItemTransitionReviewer | null;
}

async function readStoppedFrom(client: Pick<PoolClient, 'query'>, workItemId: string): Promise<StoppedReview | null> {
  const { rows } = await client.query<StoppedReview>(
    `SELECT m.from_stage AS stage,
            (SELECT r.reviewer FROM work_item_transitions r WHERE r.work_item_id = $1::uuid AND r.to_stage = m.from_stage AND r.reviewer IS NOT NULL ORDER BY r.at DESC, r.created_at DESC LIMIT 1) AS reviewer
       FROM (SELECT t.account_id, t.from_stage, t.source_ref FROM work_item_transitions t
                     WHERE t.work_item_id = $1::uuid AND t.to_stage = 'needs_human' ORDER BY t.at DESC, t.created_at DESC LIMIT 1) m
       JOIN run_action_requests q ON q.account_id = m.account_id AND m.source_ref = 'run-action:' || q.id::text AND q.kind = 'cancel_work_item'
      WHERE m.from_stage IN ('pr_opened', 'changes_requested', 'review_passed')
        AND NOT EXISTS (SELECT 1 FROM plane_pushes p WHERE p.work_item_id = $1::uuid AND p.managed_by_person_at IS NOT NULL)`,
    [workItemId],
  );
  return rows[0] ?? null;
}

/** The moves that put a stopped item back where Stop found it. Not a new round of anything: the fix-round count leaves them out. */
export const STOP_RESUME_REF_PREFIX = 'stop-resume:';

/**
 * The stage a person's Stop took the item from, when that Stop is still what holds it at Needs a person; else null. Pressing on puts the item back there first: a
 * review and its fix round work from that stage, and the verdicts already recorded for this head are not recorded (and so not moved on) a second time.
 */
export async function readStoppedReviewStage(client: Pick<PoolClient, 'query'>, workItemId: string): Promise<StoppedReview | null> {
  return (await readEscalation(client, workItemId)).code === null ? readStoppedFrom(client, workItemId) : null;
}

/** An update landed after the newest held-update escalation. Derived from the rows, so a later stop needs its own answer. */
async function readHeldUpdateSent(client: Pick<PoolClient, 'query'>, workItemId: string): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM plane_pushes p JOIN plane_push_attempts a ON a.account_id = p.account_id AND a.plane_push_id = p.id AND a.kind = 'fix_round' AND a.outcome = 'updated'
      WHERE p.work_item_id = $1::uuid AND a.created_at > (SELECT max(e.created_at) FROM work_item_driver_events e WHERE e.work_item_id = $1::uuid AND e.kind = 'escalated' AND e.code = ANY($2::text[])) LIMIT 1`,
    [workItemId, HELD_UPDATE_CODES],
  );
  return rows.length > 0;
}

/** The newest escalation's code since the item last reached Needs a person, or null. */
export async function readEscalationCode(client: Pick<PoolClient, 'query'>, workItemId: string): Promise<string | null> {
  return (await readEscalation(client, workItemId)).code;
}

/** `headMoved`: a push recorded after the stop left the pull request on another commit than the one the stop is about. */
export async function readEscalation(client: Pick<PoolClient, 'query'>, workItemId: string): Promise<{ code: string | null; reasons: readonly string[]; headMoved: boolean; installHost: string | null }> {
  const { rows } = await client.query<{ code: string | null; reasons: string[] | null; head_moved: boolean; install_host: string | null }>(
    `SELECT e.code, e.reasons, ${depsHostSql('e.account_id', 'e.run_id')} AS install_host,
            COALESCE((SELECT p.head_sha <> e.head_sha FROM work_item_driver_events p WHERE p.work_item_id = e.work_item_id AND p.kind = 'pr_head_pushed' AND p.seq > e.seq ORDER BY p.seq DESC LIMIT 1), false) AS head_moved
       FROM work_item_driver_events e
      WHERE e.work_item_id = $1::uuid AND e.kind = 'escalated'
        AND e.created_at >= COALESCE((SELECT max(t.created_at) FROM work_item_transitions t WHERE t.work_item_id = $1::uuid AND t.to_stage = 'needs_human'), '-infinity'::timestamptz)
      ORDER BY e.seq DESC LIMIT 1`,
    [workItemId],
  );
  return { code: rows[0]?.code ?? null, reasons: rows[0]?.reasons ?? [], headMoved: rows[0]?.head_moved ?? false, installHost: rows[0]?.install_host ?? null };
}

/**
 * D#598 P1g-3a-2: an item at Needs a person because a fix round's update was refused at the push (the lease failed: `republish_branch_moved`), whose "someone pushed to
 * the public branch" request a person has since answered (Replace or Keep) and nothing has answered again. Derived from the rows, never stamped, so it ends by itself: a review
 * or round moves the item out of Needs a person, a later stop needs its own answer (the answer must be newer than the stop), a new question (an open request), a withdrawal or
 * the undo of Keep (the push record no longer follows the answered request) all turn it off. Either answer re-enters the review (`readReviewHold` counts it); the private
 * change the refused round made is already on the private branch.
 */
export async function readBranchAnswerHold(client: Pick<PoolClient, 'query'>, workItemId: string): Promise<boolean> {
  return readAnswered(client, workItemId, false);
}

/**
 * The same, for Replace only: the push record holds the authorization the person confirmed. That is the one answer that asks for a fix round, because only a round's end
 * publishes (with the lease on that head). Keep marks the branch as managed, nothing can publish to it, and a paid round would do nothing: it gets the plain review.
 */
export async function readBranchAnswerRound(client: Pick<PoolClient, 'query'>, workItemId: string): Promise<boolean> {
  return readAnswered(client, workItemId, true);
}

async function readAnswered(client: Pick<PoolClient, 'query'>, workItemId: string, replaceOnly: boolean): Promise<boolean> {
  const code = await readEscalationCode(client, workItemId);
  if (code === null || !BRANCH_QUESTION_CODES.includes(code)) return false;
  const { rows } = await client.query(
    `SELECT 1 FROM work_items w
       JOIN plane_pushes p ON p.account_id = w.account_id AND p.work_item_id = w.id AND p.pr_number IS NOT NULL
       JOIN setup_requests q ON q.id = p.answered_request_id AND q.kind = 'branch_pushed_by_person' AND q.state = 'done' AND q.resolution = 'marked_done'
      WHERE w.id = $1::uuid AND w.stage = 'needs_human'
        AND ($2::boolean = false OR (p.replace_authorized_head IS NOT NULL AND p.managed_by_person_at IS NULL))
        AND q.resolved_at >= COALESCE((SELECT max(t.created_at) FROM work_item_transitions t WHERE t.work_item_id = w.id AND t.to_stage = 'needs_human'), '-infinity'::timestamptz)
        AND NOT EXISTS (SELECT 1 FROM setup_requests o WHERE o.work_item_id = w.id AND o.kind = 'branch_pushed_by_person' AND o.state = 'open')
      LIMIT 1`,
    [workItemId, replaceOnly],
  );
  return rows.length > 0;
}
