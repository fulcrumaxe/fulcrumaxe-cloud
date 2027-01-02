import { lostCheckSql } from './checkFailure.js';
import type { PoolClient } from 'pg';
import { markWorkPending } from '../pendingWork.js';
import { markParityDueForHold } from '../repos/planeParityDue.js';
import { isPersonOnlyStop, SLOT_RELEASE_STAGES } from './slotRelease.js';
import { ACTOR_YOU, PERSON_REQUEUE_REASON, QUEUE_AGAIN_ACTION, queueAuditAtSql, queuePressSql } from './queueIntent.js';

/**
 * D#483 P3: the stage driver's recorded decisions (work_item_driver_events, migration 0709), as facts a read route can
 * show. Fixed vocabulary only: a `kind`, a snake_case `code`, snake_case `reasons`, a commit id, a PR number, a round
 * number and a run id. There is nowhere to put text a model, an issue author or a reviewer wrote, and `recordDriverEvent`
 * refuses a value the table would refuse (so a bad value is a thrown error in the caller's test, not a silent drop).
 *
 * Why this store and not run_action_requests.outcome: that outcome is written once, when the approval is performed
 * ("started"); the review, the fix rounds and the merge happen hours later in the workflow. Why not the transitions
 * table: several of these never move a stage. See the migration's header.
 *
 * What each kind means, and the code / reasons it carries:
 *   build_refused         the build could not start. code: the refusal reason (no_model, spend_refused, ...).
 *   build_waiting         one poll of a build that is waiting: for a slot (S5-c1) or for a spending limit (S5-k1: account_budget_reached, compute_cap_reached, item_cap_reached, run_limit_below_estimate). code: the wait reason. The latest one's age says whether the item is still waiting.
 *   stage_waiting        D#483 S5-k1b: one ask of a start that is waiting, at any stage (`stage`: see WAITING_STAGES). code: the wait reason (a spend pause, or a
 *                         build slot reason); attempt: the attempt number of the ask. Replaces `build_waiting` for every new write; the readers take the latest of both
 *                         kinds, and a `build_waiting` row reads as the build stage. The latest one's age says whether the item is still waiting, and the parked-stage
 *                         sweep refreshes it while a limit still denies the start.
 *   review_started        reviewers were started on a head. reasons: the roles (code_reviewer, acceptance_tester, ...).
 *   security_review_required  a security review is required for this head. reasons: why (item_critical, a trigger code, reviewer_flag).
 *   review_verdicts       the verdicts of one review round. reasons: `<role>_<verdict>` per role (code_reviewer_pass).
 *   fix_round_started     an executor fix round began (round, run_id).
 *   fix_round_refused     a fix round could not start. code: the reason.
 *   fix_pushed_nothing    a fix run left the PR head unchanged. code: rereview (the reviewers that asked for the fix look again at the same head, once per head)
 *                         | fix_no_change_repeated (a second such fix on that head; the driver stopped, with an `escalated` event of the same code).
 *   fix_round_failed      the fix run ended without success. code: the run status.
 *   escalated             handed to a person. code: max_fix_rounds | reviewer_fail | fix_no_change_repeated | reviewer_no_verdict (a reviewer's runs on the
 *                         head kept ending without a verdict; reasons: per reviewer its role, then how its last run ended, e.g. code_reviewer, resource_limit).
 *                         | reviewer_unverifiable (a reviewer could not verify some criteria in its environment; reasons: its roles; run_id: its run, which holds the
 *                         criteria and why. No fix round was started and nothing was recorded as its verdict).
 *   review_status        the `fulcrumaxe/review` commit status. code: posted | skipped | failed.
 *   merge_gate            the merge gate's outcome. code: its outcome; reasons: its block codes.
 *   merged_by_gate        the gate itself merged the pull request (a merge by a person has no such row).
 *                         merge_gate, merged_by_gate and merge_enqueued also carry `dial_version` (migration 0990): the merge dial's version the gate read for that decision.
 *   stopped               the driver stopped for a reason that is none of the above. code: the reason (`reviewer_environment`: a reviewer could not run the tests; reasons: its roles; no verdict was recorded).
 *   pr_head_pushed        the pull request's head moved to this commit (head_sha, pr_number). A person's push seen as pull_request.synchronize, or one the
 *                         driver itself saw (code: observed). Its created_at, the database clock, starts the quiet period of a cloud-verified review.
 *   correction_applied    the build or fix run carried accepted run notes (D#597 CC-3; migration 0788). run_id: the run; reasons: the notes' ids as codes
 *                         (`c` + the id without hyphens). Ids only: the text of a note never reaches this store.
 *   resume_refused        D#7 DP11c: a resume of a parked item did not happen. code: the fixed reason (ask_no_run, prompt_not_retained, principal_not_authorised,
 *                         work_item_not_resumable, resume_pause_expired, resume_failed, or the start's own closed code). The item sits where the question left it; the
 *                         activity read shows the newest such code while no run of the item is live. Written by the resume performer alone.
 *   head_refresh          D#519 MQ3-b-2: the merge queue's refresh of the branch needed no delta review. code: main_side_only (the merge touched none of the pull request's files).
 *   main_guard            D#519 MQ-MAIN-RED-GUARD: the merge queue did not merge because the default branch's tip is failing its checks (code: main_red) or has no
 *                         CI result after the wait (code: main_ci_unknown). reasons: the failing check's name as a code, then `check_run_<id>` for the link. Nothing is stored as truth: the queue reads the tip again at each tick.
 *   platform_check        the invariant sweep found a platform defect on this item's run (D#597 CC-8; migration 0776). code: stage_not_moved | no_activity |
 *                         usage_not_recorded; run_id: the run. Written by the sweep alone, never by the driver.
 *   merge_enqueued        D#694 B5: the merge gate put the pull request into GitHub's merge queue (code: queue | auto_merge, how it was accepted). head_sha, pr_number and the queue
 *                         entry id GitHub answered with (queue_entry_id; none for auto_merge). Ids only.
 *   merge_dequeued        D#694: GitHub took the queue entry out without merging it (pull_request.dequeued; B6-2). code: the host's reason as a plain code (`dequeueReasonCode`, `unspecified` when it gave none);
 *                         reasons: `actor_user` | `actor_app`; head_sha, pr_number; queue_entry_id when the head is the one the gate enqueued. One row per delivery, so the rows for a head count its removals.
 *   merged_via_queue      D#694: the merge queue merged the pull request (B6-2: written by the pull_request.closed delivery of an item that has a merge_enqueued fact; one row per pull request and head).
 *                         head_sha: the head GitHub merged. If it differs from the enqueued head an `escalated` fact (code: merged_head_differs) is written beside it. queue_entry_id names the entry.
 *   verify_started       D#6 V1 (migration 1003): the post-merge verify stage started checking the merged item (run_id: the tester run; head_sha: the merge commit; pr_number). Written with the row's move.
 *   verify_passed         every journey of the item's verify row passed with evidence.
 *   verify_failed         a journey found a defect. reasons: the failing journey ids as codes (c1, s_sign_in).
 *   spec_build_by_dial    D#587 (migration 1224): the repository's `approve_spec_build` dial (`act`) let the build follow the published Spec with no second click. code: the dial's value (dial_act);
 *                         attempt/reasons empty. One row per item and Spec version (dedupe key), written by the start gate before the build starts.
 *   verify_unverified     the check could not be made. code: the closed reason (no_browser, deploy_failed, commit_not_deployed, ...); never a pass.
 */
export const DRIVER_EVENT_KINDS = [
  'build_refused',
  'build_waiting',
  'stage_waiting',
  'review_started',
  'security_review_required',
  'review_verdicts',
  'fix_round_started',
  'fix_round_refused',
  'fix_pushed_nothing',
  'fix_round_failed',
  'escalated',
  'review_status',
  'merge_gate',
  'merged_by_gate',
  'stopped',
  'pr_head_pushed',
  'platform_check',
  'correction_applied',
  'resume_refused',
  'head_refresh',
  'main_guard',
  'merge_enqueued',
  'merge_dequeued',
  'merged_via_queue',
  'verify_started',
  'verify_passed',
  'verify_failed',
  'verify_unverified',
  'spec_build_by_dial',
] as const;

/**
 * D#587 live bug 141: the `stopped` fact a split parent's children were NOT made for, because the account's budget left this month is below what the first run reserves.
 * One fact per Spec version (the writer dedupes), so a pass that finds it again writes nothing and reports nothing. It is a wait, not a refusal: the stage gate does not
 * count it as one, and the first pass after the budget is raised makes the children.
 */
export const SPLIT_BUDGET_SHORT_CODE = 'split_envelope_short';

/**
 * D#519 MQ4-b (C7): the `fix_round_started` events that count against the review side's fix-round limit. A merge-conflict round writes the same event kind, with a
 * `fix:<head>:<action>:c<round>` key; it is bounded by the queue entry's own conflict-round limit and must not use up a review fix round. The events carry no round
 * kind of their own, so the `:c<round>` suffix of the key (right after the action id, which is a UUID) is what tells them apart. `alias` is the table alias in the query.
 */
export function reviewFixRoundsSql(alias: string): string {
  if (!/^[a-z][a-z0-9_]{0,15}$/.test(alias)) throw new Error('reviewFixRoundsSql: bad alias');
  // A round whose check could not run for want of a sandbox on the runner judged nothing, so it uses up none of the plan's rounds.
  return `${alias}.kind = 'fix_round_started' AND ${alias}.dedupe_key !~ '^fix:[0-9a-f]{40,64}:[0-9a-f-]{36}:c[0-9]+(:|$)' AND NOT EXISTS (SELECT 1 FROM run_checks lost WHERE lost.account_id = ${alias}.account_id AND lost.run_id = ${alias}.run_id AND ${lostCheckSql('lost')})`;
}

/** D#694 B5 (migration 0938): the kinds that may carry a queue entry id. */
export const QUEUE_EVENT_KINDS: readonly DriverEventKind[] = ['merge_enqueued', 'merge_dequeued', 'merged_via_queue'];
/** Migration 0990: the kinds that may carry the merge dial's version. */
export const GATE_DIAL_KINDS: readonly DriverEventKind[] = ['merge_gate', 'merged_by_gate', 'merge_enqueued'];
const QUEUE_ENTRY_RE = /^[A-Za-z0-9_=-]{1,100}$/;
export type DriverEventKind = (typeof DRIVER_EVENT_KINDS)[number];

/** D#694 B6-2: the stored code of a pull request's `dequeued` reason when GitHub gave none. */
export const DEQUEUE_UNSPECIFIED = 'unspecified';
/** `merge_dequeued`: the platform took its own arm back because a hold was saved after it (holdDisarm.ts). Not a removal: it uses up no retry. */
export const PLATFORM_HOLD_CODE = 'platform_hold';
/** `platform_check`: a hold left a person's own auto-merge or queue entry standing, and the card says so. */
export const PERSON_ARM_LEFT_CODE = 'person_arm_left';
/**
 * `platform_check`: what a hold's read of GitHub last found, when it did not take everything back (`queuedAgain` is instead GitHub's delivery of an enqueue the arm's own key already holds). The card is made from the newest of these, so each state ends with
 * the next reading. `owner_unknown` is also `escalated`, so a person is told.
 */
/** A reason on a `platform_check` of a label take-back: the label came off before the take-back was answered, so the label holds nothing now. */
export const LABEL_OFF_REASON = 'label_off';

export const HOLD_SEEN = Object.freeze({ nothingArmed: 'hold_nothing_armed', couldNot: 'hold_could_not', retrying: 'hold_retrying', ownerUnknown: 'hold_owner_unknown', merged: 'hold_merged', queuedAgain: 'hold_queued_again', stillArmed: 'hold_still_armed', personLeft: PERSON_ARM_LEFT_CODE });
/** On a `merge_enqueued` fact read back from GitHub's queue, not made by the merge gate: the entry is not known to be ours. */
export const SEEN_IN_QUEUE_REASON = 'seen_in_queue';

/** The dedupe key of the gate ask recorded BEFORE a hold's take-back is sent to GitHub: this, then the arm's (`merge_enqueued`) sequence (packages/worker holdDisarm.ts). */
export const TAKE_BACK_ASK_KEY = 'held:dq:arm:';
/** `platform_check`: the same record for a hold that starts nothing again, so it has its own code and key (holdDisarm.ts), with the arm's sequence after the key. */
export const TAKE_BACK_ASKED_CODE = 'take_back_asked';
export const TAKE_BACK_ASKED_KEY = 'held:asked:arm:';
/** A reason on a `platform_hold` fact: GitHub did not answer a dequeue of ours with success (only auto-merge was switched off, or the entry was already gone). */
export const NO_DEQUEUE_REASON = 'no_dequeue';

/** A reason on a `hold_could_not` record: GitHub refused our dequeue, so we know we did not take the entry out. */
export const DEQUEUE_REFUSED_REASON = 'dequeue_refused';
/** The queue's own failure reasons, a closed list. A removal carrying one is GitHub's doing, whoever the sender is; any other may be ours when our answer was lost. */
export const QUEUE_FAILURE_CODES: readonly string[] = ['merge_conflict', 'ci_failure', 'ci_timeout', 'failed_checks', 'branch_protections', 'git_tree_invalid', 'invalid_merge_commit'];

/** SQL, true when `a` is a record made before a take-back of the arm that was newest when removal `r` was recorded. The arm's sequence is the key's fourth part. */
const takeBackAskSql = (a: string, r: string): string =>
  `${a}.account_id = ${r}.account_id AND ${a}.work_item_id = ${r}.work_item_id AND ${a}.kind = 'platform_check' AND ${a}.code IN ('gate_ask_held', '${TAKE_BACK_ASKED_CODE}')
   AND (starts_with(${a}.dedupe_key, '${TAKE_BACK_ASK_KEY}') OR starts_with(${a}.dedupe_key, '${TAKE_BACK_ASKED_KEY}'))
   AND split_part(${a}.dedupe_key, ':', 4) = (SELECT max(e.seq)::text FROM (SELECT seq FROM work_item_driver_events WHERE account_id = ${r}.account_id AND work_item_id = ${r}.work_item_id AND kind = 'merge_enqueued' AND seq < ${r}.seq) e)`;

/** SQL, true when `h` records a dequeue of the head of removal `r` that GitHub answered with success. */
export const answeredDequeueSql = (h: string, r: string): string =>
  `${h}.account_id = ${r}.account_id AND ${h}.work_item_id = ${r}.work_item_id AND ${h}.kind = 'merge_dequeued' AND ${h}.code = '${PLATFORM_HOLD_CODE}' AND ${h}.head_sha = ${r}.head_sha AND NOT ('${NO_DEQUEUE_REASON}' = ANY(${h}.reasons))
   AND NOT EXISTS (SELECT 1 FROM work_item_driver_events n WHERE n.account_id = ${r}.account_id AND n.work_item_id = ${r}.work_item_id AND (n.kind = 'merge_enqueued' OR (n.kind = 'platform_check' AND n.code = '${HOLD_SEEN.queuedAgain}')) AND n.seq > least(${h}.seq, ${r}.seq) AND n.seq < greatest(${h}.seq, ${r}.seq))`;

/**
 * SQL, true when removal `r` is our own dequeue: it says nothing about a person or about the queue. The take-back's own fact is one; so is GitHub's report of it,
 * before or after the answer: the FIRST removal since the record made before an answered dequeue (since the answer, where there is no such record). A report that
 * comes before the answer needs that record. One answer excuses one removal, and never the Remove button's.
 */
export const answersPlatformHoldSql = (r: string): string =>
  `(COALESCE(${r}.code, '') = '${PLATFORM_HOLD_CODE}' OR (NOT ('${ACTOR_YOU}' = ANY(${r}.reasons)) AND EXISTS (SELECT 1 FROM work_item_driver_events h WHERE ${answeredDequeueSql('h', r)}
     AND NOT EXISTS (SELECT 1 FROM work_item_driver_events j WHERE ${takeBackAskSql('j', r)} AND j.seq > ${r}.seq AND j.seq < h.seq)
     AND (h.seq <= ${r}.seq OR EXISTS (SELECT 1 FROM work_item_driver_events i WHERE ${takeBackAskSql('i', r)} AND i.seq < ${r}.seq
       AND NOT EXISTS (SELECT 1 FROM work_item_driver_events c WHERE c.account_id = ${r}.account_id AND c.work_item_id = ${r}.work_item_id AND c.kind = 'platform_check' AND c.code = '${HOLD_SEEN.couldNot}' AND c.seq > i.seq AND c.seq < ${r}.seq)))
     AND NOT EXISTS (SELECT 1 FROM work_item_driver_events q WHERE q.account_id = ${r}.account_id AND q.work_item_id = ${r}.work_item_id AND q.kind = 'merge_dequeued'
           AND NOT (COALESCE(q.code, '') = ANY(ARRAY['${[PLATFORM_HOLD_CODE, ...DEQUEUE_SUCCESS_CODES].join("', '")}'])) AND q.seq < ${r}.seq
           AND q.seq > COALESCE((SELECT max(a.seq) FROM work_item_driver_events a WHERE ${takeBackAskSql('a', r)} AND a.seq < least(${r}.seq, h.seq)), h.seq)))))`;

/**
 * SQL, true when removal `r` follows a take-back of ours for that arm and carries none of the queue's own failure reasons: unless `answersPlatformHoldSql` says it
 * is ours, it holds like a person's (queueRemovalHold.ts). A record since that the entry is still armed, or that GitHub refused the dequeue, ends the take-back.
 */
export const unconfirmedTakeBackSql = (r: string): string =>
  `(NOT (COALESCE(${r}.code, '') = ANY(ARRAY['${QUEUE_FAILURE_CODES.join("', '")}'])) AND NOT ('${ACTOR_YOU}' = ANY(${r}.reasons))
    AND EXISTS (SELECT 1 FROM work_item_driver_events k WHERE ${takeBackAskSql('k', r)} AND k.seq < ${r}.seq
      AND NOT EXISTS (SELECT 1 FROM work_item_driver_events n WHERE n.account_id = ${r}.account_id AND n.work_item_id = ${r}.work_item_id AND n.seq > k.seq AND n.kind = 'platform_check'
            AND ((n.code IN ('${HOLD_SEEN.queuedAgain}', '${HOLD_SEEN.stillArmed}') AND n.seq < ${r}.seq) OR (n.code = '${HOLD_SEEN.couldNot}' AND '${DEQUEUE_REFUSED_REASON}' = ANY(n.reasons)))
            AND NOT EXISTS (SELECT 1 FROM work_item_driver_events e WHERE e.account_id = ${r}.account_id AND e.work_item_id = ${r}.work_item_id AND e.kind = 'merge_enqueued' AND e.seq > k.seq AND e.seq < n.seq))))`;

/**
 * SQL, true when GitHub's report of removal `r` is here before anything about the take-back it follows: our own answer is still to come. It is not counted against
 * the queue's one retry until then (the merge check is held all the while, `unconfirmedTakeBackSql`). Only the newest take-back asked for before `r` counts:
 * what an earlier attempt found says nothing about this one.
 */
const takeBackInFlightSql = (r: string): string =>
  `(${unconfirmedTakeBackSql(r)} AND NOT EXISTS (SELECT 1 FROM work_item_driver_events k JOIN work_item_driver_events o ON o.account_id = k.account_id AND o.work_item_id = k.work_item_id AND o.seq > k.seq
      WHERE ${takeBackAskSql('k', r)} AND k.seq < ${r}.seq
        AND NOT EXISTS (SELECT 1 FROM work_item_driver_events m WHERE ${takeBackAskSql('m', r)} AND m.seq > k.seq AND m.seq < ${r}.seq) AND (o.code ='${PLATFORM_HOLD_CODE}' OR (o.kind = 'platform_check' AND o.code = ANY(ARRAY['${Object.values(HOLD_SEEN).join("', '")}'])))))`;
/** D#694 B6-2: dequeue reasons that are the queue's success (GitHub dequeues an entry it merged): they end nothing and stop nothing. */
export const DEQUEUE_SUCCESS_CODES: readonly string[] = ['merge', 'already_merged'];
/**
 * D#694 B6-2: GitHub's `dequeued` reason as a plain code. Only the first 200 characters are read, control characters and anything outside [a-z0-9_] become `_`,
 * and a reason that leaves nothing is `unspecified`. The text is never parsed for a decision beyond comparing this code with the success codes above.
 */
export function dequeueReasonCode(reason: unknown): string {
  if (typeof reason !== 'string') return DEQUEUE_UNSPECIFIED;
  const plain = reason.slice(0, 200).toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  return plain === '' ? DEQUEUE_UNSPECIFIED : toCode(plain);
}

/**
 * D#694 B6-3 and B6-6: who removed a pull request from the merge queue, the one rule the webhook (`queueActor`) and the reconcile (`removalActor`) both use. The host's own
 * reason is the primary signal: `manual` is a person. Only when the host gave no reason does the sender's type decide (a `User`). Any other reason is the queue's own doing,
 * whoever the sender is.
 */
export function queueRemovalActor(reasonCode: string | null, senderType: unknown): 'user' | 'app' {
  if (reasonCode === 'manual') return 'user';
  return (reasonCode === null || reasonCode === DEQUEUE_UNSPECIFIED) && senderType === 'User' ? 'user' : 'app';
}

/** A second reason on a removal fact whose head could not be tied to what was sent: the recorded head says nothing about which change was taken out. */
export const HEAD_UNKNOWN = 'head_unknown';

/**
 * The reason a removal fact carries: a recent Remove press of the head is "you"; otherwise the removal's actor. The webhook and the reconcile both write it this way.
 * `unknown`: nothing says who. It is treated as a person's (held, never retried) and worded as unknown.
 */
export function removalFactReason(byYou: boolean, actor: 'user' | 'app' | 'unknown'): string {
  return byYou ? ACTOR_YOU : `actor_${actor}`;
}

/**
 * D#694 B6-3: the removals of one head of one pull request, oldest first, as `reasons` (`actor_user` | `actor_app` | `actor_you`). GitHub's success reasons are left out, so the count of these is the count of
 * times the queue took the head out WITHOUT merging it: the number the one-automatic-retry rule is derived from (never a stored counter).
 * B6-5: the rule counts only the removals NEWER than a person's queue press (`queuePressSql`: Check the merge or Queue again), and newer than a Queue again (the newest `merge_enqueued` of the head that carries `person_requeue`, or, until the gate has
 * made that enqueue, the Queue again audit row), so earlier removals no longer block the retry. `all: true` lists every removal (the enqueue facts' dedupe keys count those).
 */
export async function listHeadRemovals(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string, headSha: string, prNumber: number, opts: { all?: boolean } = {}): Promise<Array<{ reasons: string[] }>> {
  const { rows } = await client.query<{ reasons: string[] }>(
    `SELECT r.reasons FROM work_item_driver_events r
      WHERE r.account_id = $1 AND r.work_item_id = $2 AND r.kind = 'merge_dequeued' AND r.head_sha = $3 AND r.pr_number = $5 AND NOT (COALESCE(r.code, '') = ANY($4::text[]))
        AND ($6::boolean OR NOT (${answersPlatformHoldSql('r')} OR ${takeBackInFlightSql('r')}))
        AND ($6::boolean
             OR (r.seq > COALESCE((SELECT max(q.seq) FROM work_item_driver_events q WHERE q.account_id = $1 AND q.work_item_id = $2 AND q.kind = 'merge_enqueued' AND q.head_sha = $3 AND q.pr_number = $5 AND $7 = ANY(q.reasons)), 0)
                 AND r.created_at > COALESCE(${queueAuditAtSql(QUEUE_AGAIN_ACTION, '$2', '$5', '$3')}, '-infinity'::timestamptz)))${opts.all === true ? '' : `
        AND NOT ${queuePressSql('r.account_id', 'r.work_item_id', 'r.pr_number', 'r.head_sha', 'r.created_at')}`}
      ORDER BY r.seq`,
    [accountId, workItemId, headSha, [...DEQUEUE_SUCCESS_CODES], prNumber, opts.all === true, PERSON_REQUEUE_REASON],
  );
  return rows;
}

/**
 * How many times an arm of this head may have gone since its first enqueue: what the key of a new enqueue fact counts. Each removal, and each look of a hold
 * (packages/worker holdDisarm.ts): a take-back whose reply was lost, with no removal delivery, leaves only that, and any look hides the arm before it from the next
 * sweep. Without it the next arm of the head would be the same fact as the last, and a later hold would have no new arm to take back. It says nothing about who removed anything.
 */
export async function enqueueGeneration(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string, headSha: string, prNumber: number): Promise<number> {
  const removals = await listHeadRemovals(client, accountId, workItemId, headSha, prNumber, { all: true });
  const { rows } = await client.query<{ n: string }>(
    `SELECT count(*) AS n FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'platform_check' AND code = ANY($3::text[]) AND head_sha = $4 AND pr_number = $5`,
    [accountId, workItemId, Object.values(HOLD_SEEN), headSha, prNumber],
  );
  // An enqueue more than 24 hours old with no merge and no removal (a removal that never reached us, or a queue that never answered): the next one is a new fact.
  const old = await client.query<{ n: string }>(
    `SELECT count(*) AS n FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'merge_enqueued' AND head_sha = $3 AND pr_number = $4 AND created_at < now() - interval '24 hours'`,
    [accountId, workItemId, headSha, prNumber],
  );
  return removals.length + Number(rows[0]?.n ?? 0) + Number(old.rows[0]?.n ?? 0);
}

/**
 * D#694 B6-5: the cycle a merge-queue escalation of this head belongs to: how many of its enqueues answered a person's Queue again. Each exhaustion (a used-up retry,
 * or the host's silence) after another Queue again is a new escalation row, so the key carries the cycle; the first keeps the plain per-head key.
 */
export async function personRequeueCycle(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string, headSha: string): Promise<number> {
  const { rows } = await client.query<{ n: string }>(
    `SELECT count(*) AS n FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'merge_enqueued' AND head_sha = $3 AND $4 = ANY(reasons)`,
    [accountId, workItemId, headSha, PERSON_REQUEUE_REASON],
  );
  return Number(rows[0]?.n ?? 0);
}

/** The dedupe key of a merge-queue escalation (`queue_retry_used`, `queue_no_answer`) of one head in one cycle (`personRequeueCycle`). */
export const queueEscalationKey = (prefix: 'queue_retry_used' | 'queue_no_answer', headSha: string, cycle: number): string => (cycle === 0 ? `${prefix}:${headSha}` : `${prefix}:${headSha}:c${cycle}`);

/**
 * D#694 B6-3: the dedupe key of an enqueue fact. The first enqueue of a head is `enqueued:<head>`; one made after `removals` removals of that head is a new fact
 * (`enqueued:<head>:r<n>`), or the retry would find the first fact and write nothing, and the item would never read as queued again. Only the merge gate writes the later ones: the webhook's `enqueued`
 * keeps the first key, so a replayed old delivery after a removal cannot write a fresh enqueue fact and make a removed head read as queued again.
 */
export const enqueueDedupeKey = (headSha: string, removals: number): string => (removals === 0 ? `enqueued:${headSha}` : `enqueued:${headSha}:r${removals}`);

const ENQUEUE_KEY = /^enqueued:([0-9a-f]{40}|[0-9a-f]{64})(?::r[0-9]+)?$/;

/**
 * The head that was sent to the host's queue, which is the one its merge has to be compared with: the head in the enqueue fact's key (`enqueueDedupeKey`). On one plane it is also
 * the fact's `head_sha`. On a paired item the gate's fact holds the private head the reviewers judged in `head_sha`, and keys on the public head it sent. A key that names no head
 * answers `head_sha`, so a paired merge whose public head is not known does not match.
 */
export const enqueuedHead = (dedupeKey: string, headSha: string): string => ENQUEUE_KEY.exec(dedupeKey)?.[1] ?? headSha;

/** D#483 S5-k1b: the starts that can wait on a limit (migration 0845's check lists the same seven; a test holds the two equal). */
export const WAITING_STAGES = ['build', 'classify', 'spec', 'respec', 'review', 'fix_round', 'panel'] as const;
export type WaitingStage = (typeof WAITING_STAGES)[number];
export const MAX_WAITING_ATTEMPT = 100_000;

const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_REASONS = 20;

export interface DriverEventInput {
  workItemId: string;
  kind: DriverEventKind;
  /** Makes a replayed step a no-op: one row per (work item, kind, dedupeKey). */
  dedupeKey: string;
  code?: string | null;
  reasons?: readonly string[];
  headSha?: string | null;
  prNumber?: number | null;
  round?: number | null;
  runId?: string | null;
  /** `stage_waiting` only: which start is waiting. */
  stage?: WaitingStage | null;
  /** `stage_waiting` only: the attempt number of the ask. */
  attempt?: number | null;
  /** The three queue kinds only: GitHub's node id of the queue entry (migration 0938). */
  queueEntryId?: string | null;
  /** The merge gate's own facts only (`GATE_DIAL_KINDS`, migration 0990): the version of the merge dial the gate read when it decided (0 = no row, the catalogue default). The receipt names this version, never a re-read. */
  dialVersion?: number | null;
  /** A merge-conflict `stopped` fact only (migration 0957): the conflicted paths and the base branch. Both are checked by the table, so a bad one fails the write. */
  detail?: { conflictFiles?: readonly string[]; baseRef?: string | null };
}

/** A code made safe for the store: lower-cased, anything outside [a-z0-9_] to `_`, leading digit prefixed. For turning a hyphenated role or verdict into a code. */
export function toCode(text: string): string {
  const c = text.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  const withLead = /^[a-z]/.test(c) ? c : `x${c}`;
  return withLead.slice(0, 64);
}

/** The prefix of a `ci_wait_timeout` stop reason that names a required check that never reported (`missing_fx_gate1`). */
export const CI_MISSING_PREFIX = 'missing_';
/** The prefix of a `ci_wait_timeout` stop reason that names a check that had not reported finished (`running_pr_gates`). */
export const CI_RUNNING_PREFIX = 'running_';
const NAME_ESCAPES: Readonly<Record<string, string>> = { ' ': 's', '-': 'd', _: 'u', '(': 'o', ')': 'c', '/': 'f', '.': 'p', ':': 'l', ',': 'k' };
const NAME_UNESCAPES: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(NAME_ESCAPES).map(([ch, key]) => [key, ch]));

/**
 * A check's name as a plain code that can be read back, so the card shows it as GitHub does (`check-tests (1/4)`), at most `max` characters. Lower case letters
 * and digits stand for themselves; anything else is `_` and a letter (`_q` for a capital, `_x` and four hex digits for the rest). A name cut to fit ends `_z`.
 */
export function encodeCheckName(name: string, max: number): string {
  const units = Array.from({ length: name.length }, (_, i) => name[i]!).map((ch) =>
    /^[a-z0-9]$/.test(ch) ? ch : NAME_ESCAPES[ch] !== undefined ? `_${NAME_ESCAPES[ch]}` : /^[A-Z]$/.test(ch) ? `_q${ch.toLowerCase()}` : `_x${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const whole = units.join('');
  if (whole.length <= max) return whole;
  let out = '';
  for (const unit of units) {
    if (out.length + unit.length > max - 2) break;
    out += unit;
  }
  return `${out}_z`;
}

/** The name `encodeCheckName` stored. Characters that draw nothing or turn the text around (Unicode Cc, Cf, Zl, Zp) are left out: a name must not reorder the card's sentence. */
export function decodeCheckName(code: string): string {
  const name = code.replace(/_(?:x([0-9a-f]{4})|q([a-z])|([a-z]))/g, (_, hex: string | undefined, upper: string | undefined, key: string | undefined) => {
    if (hex !== undefined) return String.fromCharCode(parseInt(hex, 16));
    if (upper !== undefined) return upper.toUpperCase();
    return key === 'z' ? '...' : (NAME_UNESCAPES[key!] ?? '');
  });
  // After the whole name is back together: a format character outside the first plane was stored as two halves.
  return name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '');
}

/**
 * What starts a `merge_gate` note that names the protected file of a `protected_file_outside_spec` stop: a note beside that reason, never a reason of its own.
 * Two underscores, because no gate reason holds two in a row (`file_list_incomplete` is a reason) and an encoded path never does; a test goes through every reason.
 */
const PROTECTED_FILE_PREFIX = 'file__';

/** The path a note names, as stored; null when the text is a reason and not a note. The one place that tells them apart. */
export function protectedFileNote(reason: string): string | null {
  return reason.startsWith(PROTECTED_FILE_PREFIX) ? reason.slice(PROTECTED_FILE_PREFIX.length) : null;
}

/** The note for `path`, within a code's length: the whole path where it fits, else the file's own name. */
export function protectedFileReason(path: string): string {
  const max = 64 - PROTECTED_FILE_PREFIX.length;
  const whole = encodeCheckName(path, path.length * 7);
  return PROTECTED_FILE_PREFIX + (whole.length <= max ? whole : encodeCheckName(path.slice(path.lastIndexOf('/') + 1), max));
}

/** The last reason of a list that was cut: how many are not named. */
export const CI_MORE_PREFIX = 'more_';

/** The prefix of a reason that names a check still red only because its run was cancelled or runs again (`cancelled_check_static`). */
export const CI_CANCELLED_PREFIX = 'cancelled_';
/** The prefix of a reason that names such a check where a newer run of the same name is on the head. */
export const CI_REPLACED_PREFIX = 'replaced_';
const CI_WAIT_WORDS: ReadonlySet<string> = new Set(['wrong_head', 'incomplete_snapshot', 'check_running', 'status_pending', 'required_missing', 'check_cancelled', 'gate1_waiting', 'gate1_attest_off']);

/**
 * The `reasons` of a `ci_wait_timeout` stop: the wait's fixed reason words, then one `missing_<check name as a code>` per required check that never reported
 * (names only: a public check's name, made a plain code, so a hyphen reads as an underscore). Anything else is dropped; at most 5 names.
 */
export function ciWaitStopReasons(reasons: readonly string[] | undefined, missing: readonly string[] | undefined, running?: readonly string[], cancelled?: readonly string[], replaced?: readonly string[]): string[] {
  const words = (reasons ?? []).filter((r) => CI_WAIT_WORDS.has(r));
  const names = [...new Set((missing ?? []).slice(0, 5).map((n) => toCode(n).slice(0, 64 - CI_MISSING_PREFIX.length)))].map((c) => CI_MISSING_PREFIX + c);
  const live = [...new Set((running ?? []).slice(0, 5).map((n) => toCode(n).slice(0, 64 - CI_RUNNING_PREFIX.length)))].map((c) => CI_RUNNING_PREFIX + c);
  const named = (prefix: string, list: readonly string[] | undefined) => [...new Set((list ?? []).slice(0, 5).map((n) => encodeCheckName(n, 64 - prefix.length)))].map((c) => prefix + c);
  // A fact holds only so many reasons, and one too long is refused whole: the list is cut, the cancelled names are kept first, and the rest are counted.
  const all = [...new Set(words), ...named(CI_CANCELLED_PREFIX, cancelled), ...named(CI_REPLACED_PREFIX, replaced), ...names, ...live];
  const unnamed = Math.max(0, new Set(cancelled ?? []).size - 5);
  if (unnamed === 0 && all.length <= MAX_REASONS) return all;
  const kept = all.slice(0, MAX_REASONS - 1);
  return [...kept, `${CI_MORE_PREFIX}${all.length - kept.length + unnamed}`];
}

export function assertDriverEvent(e: DriverEventInput): void {
  if (!(DRIVER_EVENT_KINDS as readonly string[]).includes(e.kind)) throw new Error('driver event: unknown kind');
  if (typeof e.dedupeKey !== 'string' || e.dedupeKey.length < 1 || e.dedupeKey.length > 200) throw new Error('driver event: bad dedupe key');
  if (e.code != null && !CODE_RE.test(e.code)) throw new Error('driver event: code is not a plain code');
  const reasons = e.reasons ?? [];
  if (reasons.length > MAX_REASONS || !reasons.every((r) => CODE_RE.test(r))) throw new Error('driver event: reasons are not plain codes');
  if (e.headSha != null && !SHA_RE.test(e.headSha)) throw new Error('driver event: head is not a commit id');
  if (e.prNumber != null && !(Number.isSafeInteger(e.prNumber) && e.prNumber > 0 && e.prNumber < 2_000_000_000)) throw new Error('driver event: bad PR number');
  if (e.round != null && !(Number.isInteger(e.round) && e.round >= 0 && e.round <= 20)) throw new Error('driver event: bad round');
  if (e.kind === 'stage_waiting') {
    if (e.stage == null || !(WAITING_STAGES as readonly string[]).includes(e.stage)) throw new Error('driver event: a stage_waiting fact names its stage');
    if (e.code == null) throw new Error('driver event: a stage_waiting fact names its wait reason');
  } else if (e.stage != null || e.attempt != null) {
    throw new Error('driver event: only a stage_waiting fact carries a stage or an attempt');
  }
  if (e.queueEntryId != null) {
    if (!QUEUE_EVENT_KINDS.includes(e.kind)) throw new Error('driver event: only a queue fact carries a queue entry id');
    if (typeof e.queueEntryId !== 'string' || !QUEUE_ENTRY_RE.test(e.queueEntryId)) throw new Error('driver event: queue entry id is not a node id');
  }
  if (e.dialVersion != null) {
    if (!GATE_DIAL_KINDS.includes(e.kind)) throw new Error('driver event: only a merge gate fact carries a dial version');
    if (!Number.isSafeInteger(e.dialVersion) || e.dialVersion < 0 || e.dialVersion > 2_147_483_647) throw new Error('driver event: bad dial version');
  }
  if (e.attempt != null && !(Number.isInteger(e.attempt) && e.attempt >= 0 && e.attempt <= MAX_WAITING_ATTEMPT)) throw new Error('driver event: bad attempt');
}

/**
 * Appends one event on a tenant-scoped client (the caller's `withTenant`). A repeat of the same (work item, kind,
 * dedupeKey) writes nothing and answers `recorded: false`.
 */
export async function recordDriverEvent(client: PoolClient, accountId: string, e: DriverEventInput): Promise<{ recorded: boolean }> {
  assertDriverEvent(e);
  const r = await client.query(
    `INSERT INTO work_item_driver_events (account_id, work_item_id, kind, code, reasons, head_sha, pr_number, round, run_id, dedupe_key, stage, attempt, queue_entry_id, dial_version)
     VALUES ($1, $2, $3, $4, $5::text[], $6, $7, $8, $9, $10, $11, $12, $13, $14)
     ON CONFLICT (account_id, work_item_id, kind, dedupe_key) DO NOTHING RETURNING id`,
    [accountId, e.workItemId, e.kind, e.code ?? null, [...(e.reasons ?? [])], e.headSha ?? null, e.prNumber ?? null, e.round ?? null, e.runId ?? null, e.dedupeKey, e.stage ?? null, e.attempt ?? null, e.queueEntryId ?? null, e.dialVersion ?? null],
  );
  // A replayed answer too: a person's press on an unchanged pull request is one.
  if (e.kind === 'merge_gate') await markParityDueForHold(client, { accountId, workItemId: e.workItemId, reasons: e.reasons ?? [] });
  const d = e.detail;
  if (r.rowCount === 1 && d !== undefined && ((d.conflictFiles?.length ?? 0) > 0 || (d.baseRef ?? null) !== null)) {
    await client.query(`INSERT INTO work_item_driver_event_details (driver_event_id, account_id, conflict_files, base_ref) VALUES ($1, $2, $3::text[], $4)`, [r.rows[0].id, accountId, [...(d.conflictFiles ?? [])], d.baseRef ?? null]);
  }
  // A stop only a person can restart frees the item's build slot (slotRelease.ts). An orphaned waiter has nothing left that asks again, so wake the parked-stage sweep now
  // rather than at its next pass (a hint, as in recordStage: the sweep reads the rows). Only the first write of the fact does; a replay wakes nothing.
  if (r.rowCount === 1 && isPersonOnlyStop(e.kind, e.code ?? null)) {
    const at = await client.query('SELECT stage FROM work_items WHERE id = $1 AND account_id = $2', [e.workItemId, accountId]);
    if (at.rows[0] !== undefined && SLOT_RELEASE_STAGES.includes(at.rows[0].stage)) void markWorkPending('stage-resume-sweep', { kick: true });
  }
  return { recorded: r.rowCount === 1 };
}

export interface DriverEventRow {
  kind: DriverEventKind;
  code: string | null;
  reasons: string[];
  head_sha: string | null;
  pr_number: number | null;
  round: number | null;
  run_id: string | null;
  at: string;
}

/** The newest `limit` events of one item, oldest first. For the insight view's read side. */
export async function listDriverEvents(client: PoolClient, workItemId: string, limit = 100): Promise<DriverEventRow[]> {
  const { rows } = await client.query<{ kind: DriverEventKind; code: string | null; reasons: string[]; head_sha: string | null; pr_number: number | null; round: number | null; run_id: string | null; created_at: Date }>(
    `SELECT kind, code, reasons, head_sha, pr_number, round, run_id, created_at
       FROM work_item_driver_events WHERE work_item_id = $1 ORDER BY seq DESC LIMIT $2::int`,
    [workItemId, Math.min(Math.max(limit, 1), 500)],
  );
  return rows
    .map((r) => ({ kind: r.kind, code: r.code, reasons: r.reasons, head_sha: r.head_sha, pr_number: r.pr_number, round: r.round, run_id: r.run_id, at: r.created_at.toISOString() }))
    .reverse();
}

/**
 * The reasons of the gate's newest `ready_human_merges` answer written at or after `since` (a plane merge order's creation time), or null when there is none. The go phase writes one answer per
 * order (its dedupe key names the order), so an order placed on a head the gate already answered for still finds its own.
 */
export async function readGateBlockReasonsSince(client: PoolClient, accountId: string, workItemId: string, since: Date): Promise<string[] | null> {
  const r = await client.query<{ reasons: string[] }>(
    `SELECT reasons FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'merge_gate' AND code = 'ready_human_merges' AND created_at >= $3 ORDER BY seq DESC LIMIT 1`,
    [accountId, workItemId, since],
  );
  return r.rows[0]?.reasons ?? null;
}

/** SPEC-REFUSED-SILENT: the `stopped` code a first (panel) Spec leaves when the project manager file list could not be read, even after the step one automatic retry. */
export const SPEC_LIST_UNREADABLE_CODE = "spec_list_unreadable";
