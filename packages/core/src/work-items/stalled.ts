import { SPEC_JUDGED_CODE, SPEC_NAMED_CODE } from './specApproval.js';
import { CHECK_NOT_RUN_SANDBOX_CHANGES_SENTENCE, checkNotRunSandboxFixSentence } from './checkFailure.js';
import type { Pool, PoolClient } from 'pg';
import { buildsWithoutIssueSql } from './buildIdentity.js';
import { readHeldRestackSentence } from './restackHold.js';
import { hasPushAttemptLeft, MAX_RESTACKS, RESTACK_CURES, RESTACK_EVENT } from '../repos/planePushRecord.js';
import { assertActiveMembership } from '../tenancy/scopedAccess.js';
import { withTenant } from '../tenancy/withTenant.js';
import { advanceActionFor } from './advance.js';
import { specOfItemSql, TERMINAL_WORK_ITEM_STAGES } from './stages.js';
import { readSplitState, type SplitHoldKind } from './splitComplete.js';
import { SESSION_OVERWRITTEN_SENTENCE } from './baseSync.js';
import { STACKED_MERGED_OFF_MAIN, STACKED_MERGED_OFF_MAIN_SENTENCE } from './stackedMerge.js';
import { CONFLICT_ROUND_UNAVAILABLE_SENTENCE } from './conflictRound.js';
import { CI_CANCELLED_PREFIX, CI_MISSING_PREFIX, CI_REPLACED_PREFIX, CI_MORE_PREFIX, decodeCheckName, CI_RUNNING_PREFIX, protectedFileNote } from './driverEvents.js';
import { blockingReasons, isQueuedSql, removedByPerson } from './mergeReadiness.js';
import { CLOSE_ON_GITHUB_STAGES } from './operatorActions.js';
import { noCoverSentence, readReviewHold } from './reviewHold.js';
import { fixedCauseSentence } from './activity.js';
import { BUILD_REPORT_MISSING_SENTENCE, FIX_REPORT_MISSING_SENTENCE } from './reportMissing.js';
import { depsHostSql } from '../runActions/depsCause.js';
import { cleanWorkItemTitle } from './title.js';
import { stillRedSentence } from './fixStuck.js';
import { UNVERIFIABLE_LIST_UNREAD_REASON, VERDICTS_DIFFER_REASON } from './unverifiable.js';
import { REVIEW_INCOMPLETE } from './reviewNote.js';
import { JOB_FAILED_CODES, RESPEC_JOB_FAILED_CODE, jobFailuresSpentSql } from './jobFailed.js';
import { readWakeCheck } from '../repos/publishWakeCheck.js';
import { NEWER_MAIN_REFUSALS } from '../repos/publicChangeCopy.js';
import { readTransientOutlook, type PushOutlook } from '../repos/publishTransient.js';

/**
 * Stalled items: an item whose stage expects the pipeline to carry on by itself, but whose workflow has ended (or is parked) with no run live, no question
 * waiting for an answer and no request of a person in flight. Nothing is stored for this list. An item is on it while the facts below hold, so the row
 * leaves by itself when the item moves, a run starts, or a person answers.
 *
 * Three kinds of evidence, strongest first:
 *   1. The newest driver fact is one the workflow writes on its way out: it stopped (`stopped`), handed over (`escalated`), or a start was refused or failed
 *      (`build_refused`, `fix_round_refused`, `fix_round_failed`, `resume_refused`).
 *   2. The newest fact is a merge gate answer "ready, a person merges" whose reasons include one that is not "a person presses merge" (the pull request is a draft, its
 *      checks are not green yet, the public copy is not open yet, a review did not pass: mergeReadiness.ts). The workflow ended on that answer and nothing asks the gate again.
 *   3. The newest fact is a wait (`stage_waiting`) that stopped being refreshed: a live workflow refreshes it at every ask, and the parked-stage sweep does
 *      while a limit still denies the start, so a stale one means neither is looking.
 *   4. At a stage with a workflow in flight, nothing at all happened for longer than the longest wait a workflow makes silently (the two-hour CI wait).
 *
 * The action is the card's own top button: it is the stage driver's table (advance.ts) that says what pressing it does, and the Pipeline app's labels
 * name it. This file adds no authority; the row's button calls the same approve route.
 */

/** The stages whose next step is the pipeline's own, plus Needs a person (a stop whose workflow has ended). */
export const STALL_STAGES: readonly string[] = Object.freeze(['spec_ready', 'in_progress', 'pr_opened', 'changes_requested', 'review_passed', 'needs_human']);

/** Stages at which a workflow is normally in flight, so silence is itself the evidence (evidence kind 4). */
const SILENT_STAGES: readonly string[] = Object.freeze(['in_progress', 'pr_opened', 'changes_requested', 'review_passed']);

/** The buttons of the two early stages, which are listed only for a failed job (the Pipeline app's own words). */
export const JOB_FAILED_LABELS: Readonly<Record<string, string>> = Object.freeze({
  triaged: 'Approve and start',
  discussing: 'Try the Spec again',
});

/**
 * What is said when the job failed. `button` is the one the row offers; without one, an item with no issue number can only be closed. A failed re-spec is tried
 * again with Re-spec on the card, never by building from the old Spec. A reader who may not start work is told who can, not what to press.
 */
export function jobFailedSentence(f: { button: string | null; hasIssue: boolean; respec: boolean; mayStart: boolean }): string {
  const lead = `The app's job ${f.respec ? 'to write the Spec again' : 'for this item'} failed, so nothing is running.`;
  if (!f.respec && !f.hasIssue) return `${lead} ${f.mayStart ? 'You' : 'An owner or admin'} can close the item.`;
  if (!f.respec && f.button === null) return `${lead} Open its card to see what can be done.`;
  if (!f.mayStart) return `${lead} An owner or admin can start it again.`;
  return `${lead} ${f.respec ? 'Open its card and press Re-spec to try again.' : `Press ${f.button} to try again.`}`;
}

/** A wait fact older than this is not being refreshed (workflows refresh every minute or five; the sweep every fifteen). */
export const STALE_WAIT_MS = 30 * 60_000;
/** Longer than the longest silent wait of a workflow (the two-hour CI wait) plus a margin. */
export const SILENT_MS = 150 * 60_000;

/** A merge order the runner was handed, a moved head or a pull request found closed: its own worker is done long before this (an order's deadline is 60 minutes). */
export const GATE_QUIET_MS = 2 * 60 * 60_000;
/** GitHub's merge queue with no merge and no removal on record: as long as the repository is held for one pull request (24 hours). A later enqueue of the same commit is then a new fact. */
export const QUEUE_QUIET_MS = 24 * 60 * 60_000;
/** A wait for another pull request's numbered files: past the 24 hours that one may hold the repository. */
export const ORDER_QUIET_MS = 25 * 60 * 60_000;

const CHECK_AGAIN = 'Press Check the merge: a pull request still in the queue waits on, one that left it is checked again and queued or merged if everything passes, and one already merged or closed is picked up within a few minutes.';
export const QUEUE_QUIET_SENTENCE = `This pull request was sent to GitHub's merge queue more than 24 hours ago, and no merge or removal has reached the app. ${CHECK_AGAIN}`;
export const HOLD_ENDED_SENTENCE = `The app held other merges back while GitHub's merge queue had this pull request, and stopped holding them after 24 hours with no merge or removal on record. ${CHECK_AGAIN}`;

const NOT_OPEN_SENTENCE = 'The merge check found this pull request already merged or closed, but the item has not moved. Look at the pull request on GitHub.';

/** The newest merge fact is not a "ready" answer and is older than its worker needs. `press` false: the card's button would change nothing here. Null: still a wait. */
function quietMergeFact(code: string | null, age: number): { why: string; press: boolean } | null {
  if (code === 'merge_hold_expired') return { why: HOLD_ENDED_SENTENCE, press: true };
  if (code === 'merge_delegated') return age > GATE_QUIET_MS ? { why: 'The merge was handed to your runner more than 2 hours ago and no result came back. Press Check the merge to run the check again.', press: true } : null;
  if (code === 'head_moved') return age > GATE_QUIET_MS ? { why: 'The pull request got a new commit during the merge check, and nothing has reviewed it since. Press Check the merge to go on.', press: true } : null;
  if (code === 'pr_not_open' || code === 'merged') return age > GATE_QUIET_MS ? { why: NOT_OPEN_SENTENCE, press: false } : null;
  if (code === 'ordered_resource_waiting' || code === 'ordered_resource_unknown') {
    return age > ORDER_QUIET_MS ? { why: "This pull request has waited more than a day to merge after another one's numbered files, or to learn which those are. The app keeps looking by itself: merge or close the pull request it waits for, on GitHub.", press: false } : null;
  }
  return null;
}

/**
 * Gate reasons that time or a later step can clear: the pull request is still a draft, its checks have not finished, or the public copy is not open yet.
 * A gate answer with one of these is not "ready": it ended before it could pass, and it is asked again by the event that clears the reason (packages/worker gateReask.ts), or by pressing the card's button.
 */
export const TRANSIENT_GATE_REASONS: readonly string[] = Object.freeze(['pr_draft', 'ci_not_green', 'public_pr_not_open', 'public_head_unrecorded', 'merge_queue_unreadable', 'pr_author_unverified', 'merge_repo_busy', 'item_busy', 'ordered_resource_unreadable', 'check_not_run', 'label_hold']);

/** The gate stops that only a person ends (the card's banner words them the same way). Still in TRANSIENT_GATE_REASONS, because the gate is asked again when a push moves the stamp. */
const PERSON_HEAD_WORDS: Readonly<Record<string, string>> = Object.freeze({
  public_head_unrecorded: "the public pull request's latest commit isn't the one the platform pushed",
  public_head_not_reviewed: "the public pull request doesn't hold exactly what was reviewed",
});

/** D#694 B5: gate reasons with a sentence of their own (every other code is shown with its underscores as spaces). */
const GATE_REASON_WORDS: Readonly<Record<string, string>> = Object.freeze({
  removed_from_merge_queue_by_you: 'you removed it from the merge queue: press Queue again or Check the merge to put it back',
  removed_from_merge_queue_by_person: 'a person removed it from the merge queue: press Queue again or Check the merge to put it back',
  removed_from_merge_queue_unknown: 'it left the merge queue and who removed it is not known: press Queue again or Check the merge to put it back',
  merge_queue_unreadable: "GitHub's merge queue state could not be read; try again or merge by hand",
  merge_repo_busy: 'another merge on this repository was still finishing',
  changes_requested_by_person: 'you asked for changes to this version, so it is not merged: a new version is reviewed first. If none arrives, press Request changes again, or push a new commit',
  change_request_not_taken: 'no fix run has taken up the change you asked for, so nothing is merged: press Request changes again to start one, or an owner or admin can withdraw your note under Drafts to decide',
  item_busy: 'another step on this item was still finishing, so nothing was merged',
  item_sent_back: 'this item was sent back or is waiting for you, so it is not merged by itself: take it on from its card, or merge it yourself on GitHub',
  label_hold: "a pull request of this item has the label do-not-merge or wip, so the app won't merge it: take the label off every pull request of the item and it goes on by itself; if it doesn't, press Check the merge",
  protected_file_outside_spec: "the change touches a protected file that the Spec's file list does not name (CI settings, the platform's own safety code, or a file agents take instructions from: CLAUDE.md, AGENTS.md, .claude), so a person has to merge it",
  file_list_incomplete: 'the list of changed files could not be read in full, so a person has to merge it',
  protected_spec_unapproved: 'the change touches protected files and no approval from before the build was given on the screen that shows this version of the Spec, so a person has to merge it',
  spec_unapproved_files_unread: 'the list of changed files could not be read in full and no approval from before the build was given on the screen that shows this version of the Spec, so a person has to merge it',
  protected_spec_unapproved_armed: "GitHub's auto-merge is on for this pull request, and no approval from before the build was given on the screen that shows this version of the Spec (protected files, or a file list not read in full): switch auto-merge off, press Check the merge, then merge it yourself",
  ordered_resource_unreadable: "the order of this repository's migrations could not be checked",
  // D#6 CLOUD-POSTS-FX-GATE1 PR 1c: not transient; the item waits for a person.
  gate1_status_foreign: "the public pull request's Gate 1 check was posted by someone other than the platform",
  // A clearing pass is the repository's check command as it is now, on this commit, from a runner an owner or admin registered.
  check_failed: "a runner's check failed, no fix was started, and the current check command has not passed on this commit on a runner an owner or admin registered: press Run the check again if the card offers it, merge it yourself on GitHub, or, while this repository's work runs on your runner, press Request changes if the card offers it; if your branch protection requires our review status, GitHub may not let you merge past it, or only as an admin",
  check_failed_old_runner: "a check failed on a runner too old to say which commit it checked: update the runner, then press Run the check again, or Request changes if the card offers it, or merge it yourself on GitHub; if your branch protection requires our review status, GitHub may not let you merge past it, or only as an admin",
  check_not_run: "the current check command has not passed on this commit on a runner an owner or admin registered: a green required check of your own also counts if no workflow file changed, or press Run the check again if the card offers it, merge it yourself on GitHub, or, while this repository's work runs on your runner, press Request changes if the card offers it; a runner too old to say which commit it checked cannot clear this, so update the runner; if your branch protection requires our review status, GitHub may not let you merge past it, or only as an admin",
});

/** The label of the card's top button, per stage (the Pipeline app's own words; a test pins the two lists equal). */
export const STALL_ACTION_LABELS: Readonly<Record<string, string>> = Object.freeze({
  spec_ready: 'Approve the Spec and build',
  in_progress: 'Check the build',
  pr_opened: 'Approve and review',
  changes_requested: 'Continue the review',
  review_passed: 'Check the merge',
});

/** What a person shrinks when a job is too large to send to a runner; the build card and the reviewer-start card both say it. */
const JOB_TOO_LARGE_SHRINK = "Shrink the Spec's file list or the context it pulls in (pinned files, memory, long task text)";

/** The card's words for a reviewer that could not run the tests; `button` is what a person presses to start it again. */
function reviewerEnvironmentWords(button: string): string {
  return `A reviewer could not run the tests, so the review stopped. Once the tests can run, press ${button}: that reviewer starts again on the same commit, up to 3 runs in all. If an earlier review round on this commit asked for changes, those come first, in a fix round. If it reported findings, or has used its 3 runs, press Request changes or push a commit instead. This item gives up its build slot while it waits, and counts toward the limit again when you go on.`;
}

/** The card's words when one start's review rounds are used up; `button` is what a person presses for new ones. */
function reviewRoundsUsedWords(button: string): string {
  return `The review used up all its rounds for one start, so it stopped without building anything more that it could not review. Press ${button} to go on with new rounds.`;
}

/** Code words that read badly as a sentence; every other code is shown with its underscores as spaces. */
export const STOP_WORDS: Readonly<Record<string, string>> = Object.freeze({
  hold_owner_unknown: "This item is held, but we could not tell who set its pull request to merge on GitHub, so we left it. Open the pull request and remove it from the queue or turn off auto-merge.",
  split_envelope_short: "Waiting for the account's budget to cover the first run. The pull requests of this Spec are made as soon as it does.",
  [STACKED_MERGED_OFF_MAIN]: STACKED_MERGED_OFF_MAIN_SENTENCE,
  not_started_runner_daily_limit: "A reviewer couldn't start because the runner's daily limit was reached, so the review stopped before it could finish.",
  not_started_account_not_active: "A reviewer couldn't start because the account is not active, so the review stopped before it could finish. Make the account active again, then continue the review from this card.",
  not_started_model_connection_not_ok: "A reviewer couldn't start because the model connection is not working, so the review stopped before it could finish. Reconnect or replace the model key, then continue the review from this card.",
  not_started_no_model: "A reviewer couldn't start because no model is set for this reviewer's role, so the review stopped before it could finish. Choose a model for the role in Roles, then continue the review from this card.",
  not_started_model_budget_unset: "A reviewer couldn't start because the reviewer's role has no model budget, so the review stopped before it could finish. Set one in Roles > Limits, then continue the review from this card.",
  not_started_no_repo: "A reviewer couldn't start because the repository is no longer connected, so the review stopped before it could finish. Connect it again in Repos, then continue the review from this card.",
  not_started_no_installation: "A reviewer couldn't start because the GitHub App is not installed on the repository, so the review stopped before it could finish. Install it on GitHub, then continue the review from this card.",
  not_started_installation_not_writable: "A reviewer couldn't start because the GitHub App has no write access to the repository, so the review stopped before it could finish. Give it write access on GitHub, then continue the review from this card.",
  not_started_public_repo: "A reviewer couldn't start because the repository is public and the runner does not run work on public repositories, so the review stopped before it could finish. Change where this repository's work runs in Repos, then continue the review from this card.",
  not_started_limits_exceed_sandbox: "A reviewer couldn't start because the role's run limits are higher than the sandbox allows, so the review stopped before it could finish. Lower them in Roles > Limits, then continue the review from this card.",
  not_started_job_too_large: `A reviewer couldn't start because its job is too large to send to a runner, so the review stopped before it could finish and nothing was run. ${JOB_TOO_LARGE_SHRINK}, then continue the review from this card.`,
  not_started_no_capable_runner: "A reviewer couldn't start because none of the runners that cover this repository can take this kind of step yet, so the review stopped before it could finish and nothing was run. Update the runner on your machine to the latest version, then continue the review from this card.",
  not_started_verified_consent_stale: "A reviewer couldn't start because the repository's cloud-verified consent no longer matches the current wording, so the review stopped before it could finish. Accept it again in Repos, then continue the review from this card.",
  not_started_sandbox_reaping: "A reviewer still couldn't start after about four hours of waiting, because the build's sandbox was still being cleaned up, so the review stopped. Continue the review from this card to try again.",
  not_started_repo_visibility_unknown: "A reviewer still couldn't start after about four hours of waiting, because GitHub did not say whether the repository is public or private, so the review stopped. Continue the review from this card to try again.",
  not_started_execution_mode_changed: "A reviewer still couldn't start after about four hours of waiting, because where this repository runs work kept changing, so the review stopped. Continue the review from this card to try again.",
  not_started_worker_unavailable: "A reviewer still couldn't start after about four hours of waiting, because the pipeline's worker was unavailable, so the review stopped. Continue the review from this card to try again.",
  not_started_starter_unavailable: "A reviewer still couldn't start after about four hours of waiting, because the service that starts runs was unavailable, so the review stopped. Continue the review from this card to try again.",
  review: 'The review stopped before it could finish.',
  review_quiet_period_unsettled: 'The review was still waiting for the pull request to stop changing when the pipeline gave up waiting.',
  reviewer_not_started: "A reviewer couldn't start, so the review stopped before it could finish.",
  merge_gate: 'The merge check stopped before it could decide.',
  merge_queue_retry_used: "GitHub's merge queue removed this pull request again after the one automatic retry, so the pipeline stopped for a person.",
  review_key_missing: 'The review needs a model key and there is none, so it did not start.',
  build_no_pull_request: 'The build finished without opening a pull request.',
  build_no_change: 'Nothing needed changing.',
  build_wait_timeout: 'The build ran out of time and was stopped.',
  build_check_rounds_used: "The build's checks kept failing and the automatic fixes are used up.",
  build_scope_violation: "The build changed files outside the Spec's file list, so the pull request was closed and its branch kept. Open the card for the files.",
  build_report_block_missing: BUILD_REPORT_MISSING_SENTENCE,
  fix_report_block_missing: FIX_REPORT_MISSING_SENTENCE,
  fix_cannot_in_code: 'A fix round changed nothing: the agent says the finding cannot be fixed in the code. Open the card for the reason.',
  session_overwritten: SESSION_OVERWRITTEN_SENTENCE,
  build_scope_unknown: "The build contained a file change the Spec's file list check cannot judge, so the pull request was closed and its branch kept. Open the card for the details.",
  max_fix_rounds: 'The reviewers asked for changes more times than the automatic fix rounds allow.',
  branch_answer_rounds_used: "Your answer about the public branch was recorded, but the automatic fix rounds are used up, so the pull request was not updated. Keep their version, or update the branch yourself.",
  fix_no_change_repeated: "Two fix rounds in a row changed nothing, so the pipeline stopped trying.",
  reviewer_fail: "A reviewer could not approve this change. Open that reviewer's run to read what it found.",
  reviewer_no_verdict: 'A reviewer kept ending without a verdict.',
  reviewer_unverifiable: 'A reviewer could not check some of the criteria in its environment.',
  reviewer_environment: reviewerEnvironmentWords("this item's review button (Approve and review, Continue the review or Check the merge)"),
  review_rounds_used: reviewRoundsUsedWords("this item's review button (Approve and review, Continue the review or Check the merge)"),
  wait_timeout: 'A fix round ran out of time and was stopped.',
  check_not_run_sandbox_fix: 'A fix round could not be checked: the computer could not start the closed-off area the check runs in. The review button starts it again.',
  check_not_run_sandbox_changes: CHECK_NOT_RUN_SANDBOX_CHANGES_SENTENCE,
  halted: 'The work was halted.',
  stopped_by_person: 'You stopped this: the spending question was answered with stop, so nothing more will start. To go on, start it again from this card. Raise the budget first if it still does not fit.',
  parent_halted: 'The item this pull request is part of was cancelled, so nothing more will start here. If you still want this pull request, start it from this card.',
  parent_ended: 'The item this pull request is part of is closed or already merged, so nothing more will start here. If you still want this pull request and the card offers Approve, press it. If not, close it.',
  follow_up_source_closed: 'The item this follow-up came from was closed, so nothing more is built, reviewed or merged for it unless you start it. A pull request already open stays for you.',
  start_needs_person: 'Your settings no longer allow this pull request to be started for you, as it was the first time. To go on, start it from this card.',
  conflict_round_unavailable: CONFLICT_ROUND_UNAVAILABLE_SENTENCE,
  stack_parent_no_pull_request: 'The item this work builds on has no pull request yet, so this did not start. Build that item until it has a pull request, then start this one again.',
  stack_parent_closed: 'The pull request this work builds on was closed without merging, so this did not start. Reopen that pull request on GitHub, then start this one again.',
  stack_parent_merged_off_main: "The pull request this work builds on was merged into a branch other than main, so this did not start. Nothing can be done from here on this item: plan the change again as a new item once that work is in main.",
  stack_parent_branch_unusable: 'The branch this work builds on is not in this repository, so it cannot be built on and this did not start. Nothing can be done from here.',
  stack_parent_merged_no_record: 'The item this work builds on is already merged, but no pull request on its branch is on record, so this did not start on top of it. Nothing can be done from here: plan this work as a new item.',
  stack_parent_head_moved: 'The pull request this work builds on changed while this was starting, so it did not start. Start it again once that pull request has settled.',
  stack_parent_unreadable: 'The pull request this work builds on could not be read, so this did not start. Start it again in a few minutes.',
  stack_parent_publish_refused: "That item's change wasn't published, so this did not start. Publish it again from that item, with Try the push again or Build again, whichever it offers, then start this one again.",
  stack_base_unavailable: 'The pull request this work builds on could not be checked just now, so this did not start. Start it again in a few minutes.',
  stack_runtime_unsupported: 'This item builds on a runner, which cannot build on top of a pull request that is still open, so this did not start. Start it again once that pull request has merged, or an owner or admin can change where this repository\'s work runs in Repos, then start this one again. If this item was handed off to a runner, that won\'t change it.',
  ordered_resource_path_too_long: "A file this pull request adds has a path longer than 512 characters, which the check on numbered files cannot read, so the pull request was not merged. Rename or remove that file on the pull request's branch, push a new commit, then press Check the merge.",
  writeback_changed_by_other: "Someone else changed the pull request that updates this repository's plan, so the platform stopped updating the plan. Merge or close that pull request on GitHub, and plan updates carry on.",
  refused_spend: "A spending limit refused a step the merge check needed to start, so the pull request was not merged. Raise the limit, then push a new commit to the pull request's branch and press Check the merge; or merge it yourself on GitHub.",
  renumber_out_of_scope: "The automatic renumbering of this pull request's new numbered files changed more than those files, so the pipeline stopped and did not merge. Undo the extra changes on the pull request's branch and number the new files above the highest on the main branch, then push and press Check the merge.",
  ordered_resource_unreadable: "The platform could not read this repository to check the order of its numbered files, so it stopped before merging. Push a new commit to the pull request's branch and press Check the merge to run the check again; or merge it yourself on GitHub.",
  merge_queue_no_answer: "GitHub's merge queue gave no answer for too long, so the pipeline stopped for a person. Press Queue again to check the pull request and queue it again.",
  removed_from_merge_queue: "A person took this pull request out of GitHub's merge queue and it has not been put back, so the pipeline stopped. Press Queue again to check it and queue it again, or merge it yourself on GitHub.",
  merge_call_refused: "GitHub refused to merge this pull request for a reason the pipeline cannot act on, so it stopped for a person. Clear what blocks it on GitHub and merge it there, or push a new commit to its branch and press Check the merge to have the pipeline try again.",
  ci_not_green: "The checks on this pull request had not passed (one failed, or they had not finished in time), so the pipeline stopped before merging. Fix the failing check, or run it again, on GitHub; when a check finishes the merge is tried again by itself.",
  ci_wait_timeout: 'The checks on this pull request had not finished after two hours of waiting, so the pipeline stopped for a person. Open the pull request on GitHub, see which check is stuck and run it again, then press Check the merge.',
  job_too_large: `This Spec's job is too large to send to a runner, so the build did not start and nothing was run. ${JOB_TOO_LARGE_SHRINK}, then Re-spec or Build again.`,
  parent_has_children: 'This item still has planned pull requests in progress, so the new Spec does not build it. They stay as they are: decide what happens to them, then start the work again.',
  parent_splits: 'This Spec is split into several pull requests, so this item is not built itself. Each planned pull request is built as its own item once the Spec is approved.',
});

/** D#694 B6-3: fixed words for a pull request GitHub's merge queue took out and nothing has put back. No text from GitHub is in it. */
export const DEQUEUED_SENTENCE = "GitHub's merge queue removed this pull request and it has not been put back in the queue.";

const humanise = (code: string): string => code.replace(/_/g, ' ');

const CI_WAIT_REASON_WORDS: Readonly<Record<string, string>> = Object.freeze({
  wrong_head: 'the checks were for a different version of the pull request',
  incomplete_snapshot: "GitHub's list of checks was incomplete",
  check_running: 'a check was still running',
  status_pending: 'a status was still pending',
  check_cancelled: 'the only failed checks belonged to a run that was cancelled or started again',
  gate1_waiting: "the cloud's Gate 1 was still waiting for a full CI run",
  gate1_attest_off: "the cloud's Gate 1 is turned off for this repository",
});

/** Said for a check of whose name nothing visible is left. */
const NO_NAME = 'a check without a readable name';

/** The card's words for a `ci_wait_timeout` stop: what was still missing, from the fixed reason words and the `missing_<check>` names the stop carries. Pure. */
export function ciWaitTimeoutWords(reasons: readonly string[], button = 'Continue the review'): string {
  const namedBy = (prefix: string) => reasons.filter((r) => r.startsWith(prefix)).map((r) => {
    const name = decodeCheckName(r.slice(prefix.length));
    return name.trim() === '' ? NO_NAME : `"${name}"`;
  });
  const counted = reasons.find((r) => r.startsWith(CI_MORE_PREFIX))?.slice(CI_MORE_PREFIX.length);
  const more = counted === undefined ? '' : counted === '1' ? ' 1 more check or reason is not named here.' : ` ${counted} more checks or reasons are not named here.`;
  const red = ' If it ends red, pressing the button starts a fix round for the failed checks.';
  // A cancelled run is cleared by running all of CI again, so it is said alone.
  const cancelled = namedBy(CI_CANCELLED_PREFIX);
  if (cancelled.length > 0) {
    const one = cancelled.length === 1;
    const replaced = namedBy(CI_REPLACED_PREFIX);
    const newer = replaced.length === 0 ? '' : ` A newer run of ${replaced.join(', ')} exists, but the cancelled one still counts.`;
    return `After two hours of waiting, ${one && cancelled[0] === NO_NAME ? NO_NAME : `the ${one ? 'check' : 'checks'} ${cancelled.join(', ')}`} ${one ? 'was' : 'were'} still red only because ${one ? 'its run was' : 'their runs were'} cancelled or started again, so the pipeline stopped for a person.${newer}${more} Open the CI run on GitHub and press "Re-run all jobs" (re-running only a job that sums up the others fails again). When it is green, press ${button} here.${red}`;
  }
  const names = reasons.filter((r) => r.startsWith(CI_MISSING_PREFIX)).map((r) => r.slice(CI_MISSING_PREFIX.length));
  const parts = reasons.filter((r) => CI_WAIT_REASON_WORDS[r] !== undefined).map((r) => CI_WAIT_REASON_WORDS[r]!);
  if (names.length > 0) parts.push(`the required ${names.length === 1 ? 'check' : 'checks'} ${names.join(', ')} never reported`);
  else if (reasons.includes('required_missing')) parts.push('a required check never reported');
  const live = reasons.filter((r) => r.startsWith(CI_RUNNING_PREFIX)).map((r) => r.slice(CI_RUNNING_PREFIX.length));
  if (live.length > 0) parts.push(`the ${live.length === 1 ? 'check' : 'checks'} ${live.join(', ')} had not reported finished`);
  if (parts.length === 0) return STOP_WORDS.ci_wait_timeout!;
  return `After two hours of waiting, ${parts.join(' and ')}, so the pipeline stopped for a person.${more} Open the pull request on GitHub, start or run the check again, then press ${button}.${red}`;
}

/** How long a refused first push may wait for the private default branch before a person is told. The push still goes by itself afterwards. */
export const PRIVATE_BEHIND_WAIT_MS = 2 * 60 * 60_000;
export const PRIVATE_BEHIND_SENTENCE = "The private repository doesn't have the last merged change yet, so this change has not been published. Bring the private repository up to date with the public one; the cloud then publishes it by itself.";
export const MAIN_MOVED_SENTENCE = 'The public repository moved on, so this change has not been published, and the cloud will not publish it by itself. Open the card to see what to do.';
export const STACKED_WAITS_SENTENCE = 'This change is stacked on another pull request and has not been published yet. The cloud tries it again by itself when that pull request is updated, or has merged and the private repository has its work. Open the card to see where it stands.';
export const STACKED_PARENT_BEHIND_SENTENCE = "The pull request this change was stacked on has merged, but the private repository doesn't have its work yet, so this change has not been published. Bring the private repository up to date with the public one; the cloud then publishes it by itself.";

export const PUBLISH_STOPPED_SENTENCE = 'This change has not been published, and the cloud has stopped trying by itself. Open the card to see why, then press Try the push again.';
export const PUBLISH_APPROVE_STALLED_SENTENCE = 'This change has not been published: a person has to approve it again first. Open the card to see why.';
export const PUBLISH_BRANCH_STALLED_SENTENCE = 'This change has not been published: someone else changed its branch. Open the card to see what to do.';
export const PUBLISH_CLOSED_STALLED_SENTENCE = 'The pull request for this change was closed, and the cloud will not open another by itself. Open the card to see what to do.';
export const OPEN_STOPPED_SENTENCE ='The change is pushed but its public pull request is not open, and the cloud has stopped trying by itself. Open the card, then press Open the pull request again.';

export interface StallFacts {
  /** The item's publish that GitHub did not answer (publishTransient.ts): whether the platform still tries by itself, and since when it has stood. */
  publishRetry?: PushOutlook | null;
  /** The item's first public push was refused for a public main that had moved on: since when, whether the platform still tries by itself, and the words for a stacked piece. */
  mainRefused?: { at: Date; selfPush: boolean; why?: string } | null;
  stage: string;
  halted: boolean;
  /** Why nothing may start by itself (migration 1239), or null. Absent reads as null. */
  startBlock?: string | null;
  liveRun: boolean;
  pendingRequest: boolean;
  waitingAsk: boolean;
  /** The newest driver fact, or null when the item has none. */
  last: { kind: string; code: string | null; reasons: readonly string[]; at: Date; installHost?: string | null } | null;
  /** The newest sign of life: a driver fact, a run, or the item itself. */
  lastActivity: Date;
  now: Date;
  /** D#694 B6-3: the item is waiting in GitHub's merge queue (derived, mergeReadiness.ts). Absent reads as false. */
  queued?: boolean;
  /** When the newest enqueue was recorded; only read where `queued`. */
  enqueuedAt?: Date | null;
  /** The item's open PUBLIC pull request (a paired item), which the merge gate judges instead of the private copy. Absent for an item that is not paired. */
  judgedPr?: number;
  /** A planned part at Triaged that a person should hear about: `part_closed` or `part_not_arrived` (`planned_pr_child_hold`). */
  partHold?: string | null;
  /** A split item whose parts have all stopped moving, one of which does not count (`readSplitState`). */
  splitHold?: { kind: SplitHoldKind; part: string; since: Date } | null;
  /** The row's button, and whether the item can be started by a number: an issue's, or its discussion's. Only the words for a failed job use them. */
  button?: string | null;
  hasIssue?: boolean;
  /** Whether the reader may start work (owner or admin); only the words for a failed job use it. */
  mayStart?: boolean;
  /** The item has a fact a sweep of the worker starts from (a recorded wait, a gate answer, a held ask): one may still start a failed job again. */
  sweepMayHold?: boolean;
  /** A part of a split item built on another part that has not ended, or has only just ended: the merge gate holding it for that alone is a wait. */
  waitsOnOpenPart?: boolean;
}

export interface Stall {
  /** A closed code for the evidence: `stopped`, `handed_over`, `refused`, `gate_not_ready`, `wait_stale`, `silent`, `needs_person`. */
  code: string;
  /** What stopped, in the cloud's own plain words. No text from a model or an issue is in it. */
  why: string;
  since: Date;
  /** What stopped it is the app's own failed job: the card says the row's sentence. */
  jobFailed?: true;
  /** The card's button would change nothing, so the row offers none. */
  noPress?: true;
}

const REFUSAL_KINDS: readonly string[] = ['build_refused', 'fix_round_refused', 'fix_round_failed', 'resume_refused'];

function minutes(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 90) return `${m} minutes`;
  return `${Math.round(m / 60)} hours`;
}

/** A gate reason's words; a protected-file stop names the file where the gate noted it. */
function gateWords(reason: string, all: readonly string[]): string {
  const words = GATE_REASON_WORDS[reason] ?? humanise(reason);
  const file = reason === 'protected_file_outside_spec' ? all.map(protectedFileNote).find((note) => note !== null) : undefined;
  return file === undefined || file === null ? words : `${words}: ${decodeCheckName(file)}`;
}

/** How long a merged part may stay out of the private repository before a person is shown the part that waits for it. It goes on waiting either way. */
export const PART_ARRIVAL_NOTICE = '2 hours';

/** What is said about a planned part that is not moving (`planned_pr_child_hold`, migration 1261). Its card names the other part. */
export const PART_HOLD_WORDS: Readonly<Record<string, string>> = Object.freeze({
  part_closed: 'A part this one needs was closed without being merged, so it does not start by itself. Open its card: start it if it can be built without that part, or close it.',
  part_not_arrived: 'A part this one needs merged more than two hours ago and has not arrived in the private repository, so this one still waits. Bring the private repository up to date with the public one; it then goes on by itself. If it has arrived and this one still waits (the repository may be too large to check, or the public one not connected here), start it from its card.',
});

/** What is said about a split item that does not close by itself because of one part (splitComplete.ts). */
export const SPLIT_HOLD_WORDS: Readonly<Record<SplitHoldKind, (part: string) => string>> = Object.freeze({
  closed_unmerged: (part: string) => `The part “${part}” was closed without being merged, so this item does not close by itself. If the work is not needed, or has been done another way, close this item; otherwise plan that part again as a new item.`,
  closed: (part: string) => `The part “${part}” was closed without being merged, so this item does not close by itself. Reopen that part, or close this item.`,
  off_main: (part: string) => `The part “${part}” was merged into a branch other than main, so this item does not close by itself. Once you see that change in main, close this item.`,
  unknown: (part: string) => `It is not on record whether “${part}” reached main, so this item does not close by itself. Check main, then close this item.`,
});

/** Pure: whether the facts describe a stalled item, and what to say about it. */
export function classifyStall(f: StallFacts): Stall | null {
  if (f.partHold !== undefined && f.partHold !== null) {
    if (f.halted || f.liveRun || f.pendingRequest || f.waitingAsk) return null;
    return { code: 'stopped', why: PART_HOLD_WORDS[f.partHold]!, since: f.lastActivity };
  }
  const jobFailed = f.last?.kind === 'stopped' && JOB_FAILED_CODES.includes(f.last.code ?? '');
  if (!STALL_STAGES.includes(f.stage) && !(jobFailed && Object.hasOwn(JOB_FAILED_LABELS, f.stage))) return null;
  if (f.halted || f.liveRun || f.pendingRequest || f.waitingAsk) return null;
  if (f.splitHold !== undefined && f.splitHold !== null) return { code: 'stopped', why: SPLIT_HOLD_WORDS[f.splitHold.kind](f.splitHold.part), since: f.splitHold.since };
  if (f.publishRetry && !f.publishRetry.goesOn) {
    const held = f.publishRetry.stop;
    const why = held === 'approval' ? PUBLISH_APPROVE_STALLED_SENTENCE : held === 'branch_changed' ? PUBLISH_BRANCH_STALLED_SENTENCE : held === 'closed_pr' ? PUBLISH_CLOSED_STALLED_SENTENCE
      : f.publishRetry.state === 'refused' ? PUBLISH_STOPPED_SENTENCE : OPEN_STOPPED_SENTENCE;
    return { code: 'refused', why, since: f.publishRetry.at };
  }
  const last = f.last;
  const sentenceFor = (code: string | null, fallback: string, reasons: readonly string[] = []): string => {
    if (code === 'ci_wait_timeout') return ciWaitTimeoutWords(reasons, STALL_ACTION_LABELS[f.stage] ?? 'Continue the review');
    const red = code === 'fix_no_change_repeated' ? stillRedSentence(reasons) : null;
    if (red !== null) return red;
    // A project that can never be installed: the row says what the card says.
    const fixed = fixedCauseSentence(code, reasons, { host: last?.installHost });
    if (fixed !== null) return fixed;
    if (code === 'reviewer_unverifiable' && reasons.includes(REVIEW_INCOMPLETE)) return 'A review was continued and left points unchecked, so it did not finish. A person needs to check them, then merge or close the pull request on GitHub, or press Request changes on its card.';
    if (code === 'reviewer_unverifiable' && reasons.includes(VERDICTS_DIFFER_REASON)) return 'A reviewer gave two different verdicts in one review. A person needs to check the change, then merge or close the pull request on GitHub.';
    if (code === 'reviewer_unverifiable' && reasons.includes(UNVERIFIABLE_LIST_UNREAD_REASON)) return 'A reviewer could not check something and gave no list of it that can be read. Check the change yourself, then merge or close the pull request on GitHub, or press Request changes on its card.';
    const noCover = code === 'reviewer_unverifiable' ? noCoverSentence(reasons) : null;
    if (noCover !== null) return `${STOP_WORDS.reviewer_unverifiable} ${noCover} Press Continue the review to read the checks again (no reviewer runs again), or verify it yourself and merge or close the pull request on GitHub, or press Request changes on its card.`;
    // The sentence names the one button this stage really shows (Needs a person only gets here held for the review).
    if (code === 'reviewer_environment') return reviewerEnvironmentWords(STALL_ACTION_LABELS[f.stage] ?? 'Continue the review');
    if (code === 'review_rounds_used') return reviewRoundsUsedWords(STALL_ACTION_LABELS[f.stage] ?? 'Continue the review');
    if (code === 'check_not_run_sandbox_fix') return checkNotRunSandboxFixSentence(f.stage) ?? STOP_WORDS[code]!;
    if (code !== null && STOP_WORDS[code] !== undefined) return STOP_WORDS[code]!;
    // `not_started_<reason>`: a reviewer was refused at the start (older facts end in the reviewer's role instead of a reason).
    if (code !== null && code.startsWith('not_started_')) return `A reviewer couldn't start (${humanise(code.slice('not_started_'.length))}), so the review stopped before it could finish.`;
    return code !== null ? `${fallback} (${humanise(code)}).` : `${fallback}.`;
  };

  // The queue counts as working only for as long as it may take.
  const queueAge = f.queued === true && f.enqueuedAt ? f.now.getTime() - f.enqueuedAt.getTime() : 0;
  const queueQuiet = queueAge > QUEUE_QUIET_MS;

  // Ahead of every waiting fact: a stopped item is not waiting for a limit or a slot, and no time has to pass before it says so.
  if (f.startBlock !== undefined && f.startBlock !== null) {
    return { code: 'stopped', why: STOP_WORDS[f.startBlock] ?? sentenceFor(f.startBlock, 'The pipeline stopped'), since: last?.at ?? f.lastActivity };
  }
  if (jobFailed) {
    // Something is still running or about to: GitHub's merge queue has it, or a sweep that starts from the item's recorded wait has not had its two passes yet.
    if ((f.queued === true && !queueQuiet) || (f.sweepMayHold === true && f.now.getTime() - last!.at.getTime() < STALE_WAIT_MS)) return null;
    const why = jobFailedSentence({ button: f.button ?? null, hasIssue: f.hasIssue !== false, respec: last!.code === RESPEC_JOB_FAILED_CODE, mayStart: f.mayStart !== false });
    return { code: 'stopped', why, since: last!.at, jobFailed: true };
  }
  if (last !== null && last.kind === 'stopped' && last.code !== 'waiting_on_answer') {
    return { code: 'stopped', why: sentenceFor(last.code, 'The pipeline stopped', last.reasons), since: last.at };
  }
  if (last !== null && last.kind === 'escalated') {
    return { code: 'handed_over', why: sentenceFor(last.code, 'The pipeline handed this to a person', last.reasons), since: last.at };
  }
  if (last !== null && REFUSAL_KINDS.includes(last.kind)) {
    const base = last.kind === 'build_refused' ? "The build couldn't start" : last.kind === 'fix_round_failed' ? 'The fix round ended without finishing' : last.kind === 'resume_refused' ? "The work couldn't be resumed" : "The fix round couldn't start";
    return { code: 'refused', why: sentenceFor(last.code, base), since: last.at };
  }
  // D#694 B6-3: waiting in GitHub's merge queue is active work, however many other facts were written after the enqueue (B6-4 bounds how long).
  // Quiet for too long, it is a person's, unless a newer merge answer names what blocks it (read below).
  if (f.queued === true) {
    if (!queueQuiet) return null;
    // The button was pressed and the merge check found the pull request not open: pressing it again changes nothing.
    if (last?.kind === 'merge_gate' && last.code === 'pr_not_open') return { code: 'wait_stale', why: NOT_OPEN_SENTENCE, since: last.at, noPress: true };
    const blocked = last?.kind === 'merge_gate' && last.code === 'ready_human_merges' && blockingReasons(last.reasons).length > 0;
    if (!blocked) return { code: 'wait_stale', why: last?.code === 'merge_hold_expired' ? HOLD_ENDED_SENTENCE : QUEUE_QUIET_SENTENCE, since: last?.at ?? f.enqueuedAt! };
  }
  // A removal nothing has answered: a person's is a stop at once; GitHub's own is the pipeline's turn to queue it again (one automatic retry), so it is given the stale-wait time first.
  if (last !== null && last.kind === 'merge_dequeued' && (removedByPerson(last.reasons) || f.now.getTime() - last.at.getTime() > STALE_WAIT_MS)) {
    return { code: 'dequeued', why: DEQUEUED_SENTENCE, since: last.at };
  }
  // The same answer frees the item's build slot (slotRelease.ts), so an item waiting here for a person never blocks other builds; the card and the slot agree that nothing the pipeline does moves it.
  if (last !== null && last.kind === 'merge_gate' && last.code === 'ready_human_merges') {
    const transient = blockingReasons(last.reasons);
    // Live bug 138: a public head the platform did not push (or that is not what was reviewed) is not a wait. Nothing asks again for it, and the cloud never records such a head for itself: a person merges on GitHub.
    const personHead = transient.find((r) => PERSON_HEAD_WORDS[r] !== undefined);
    if (personHead !== undefined) {
      return { code: 'gate_not_ready', why: `The merge check stopped for a person: ${PERSON_HEAD_WORDS[personHead]}. A person has to merge${f.judgedPr !== undefined ? ' public pull request #' + String(f.judgedPr) : ' it'} on GitHub.`, since: last.at };
    }
    // A publish the platform is still trying by itself is a wait, not yet a person's.
    if (f.publishRetry?.goesOn === true && transient.includes('public_pr_not_open')) return null;
    // No public pull request because the first push was refused for a public main that had moved on: a wait while the cloud can still push by itself, then the true reason.
    if (f.mainRefused && transient.includes('public_pr_not_open')) {
      const { at, selfPush, why } = f.mainRefused;
      if (selfPush && f.now.getTime() - at.getTime() < PRIVATE_BEHIND_WAIT_MS) return null;
      return { code: 'gate_not_ready', why: why ?? (selfPush ? PRIVATE_BEHIND_SENTENCE : MAIN_MOVED_SENTENCE), since: at };
    }
    // A runner check that holds the merge is named as that: nothing was early, and the item has left the merge-ready list.
    const check = transient.find((r) => r === 'label_hold' || r.startsWith('check_failed') || (r === 'check_not_run' && !transient.includes('ci_not_green')));
    if (check !== undefined) return { code: 'gate_not_ready', why: `The app holds the merge: ${GATE_REASON_WORDS[check]}.`, since: last.at };
    if (f.waitsOnOpenPart === true && transient.length > 0 && transient.every((r) => r === 'stacked_on_open_pr' || /^stacked_on_pr_[0-9]+$/.test(r))) return null;
    if (transient.length > 0) {
      // True at any age: whether the app has asked again by itself depends on the answer and on how old it is, so the row says only what a person can press.
      const words = transient.map((r) => gateWords(r, last.reasons)).join(', ');
      return {
        code: 'gate_not_ready',
        why: `The merge check ran ${f.judgedPr !== undefined ? 'on public pull request #' + String(f.judgedPr) + ' before it was ready' : 'before the pull request was ready'} (${words}).${/\bpress /.test(words) ? '' : ' Press Check the merge to ask again.'}`,
        since: last.at,
      };
    }
  }
  // A pull request ready for a person has its own row in the merge-ready list, however old. Every other merge fact is a wait for as long as its worker needs, and no longer.
  if (last !== null && last.kind === 'merge_gate') {
    const quiet = quietMergeFact(last.code, f.now.getTime() - last.at.getTime());
    return quiet === null ? null : { code: 'wait_stale', why: quiet.why, since: last.at, ...(quiet.press ? {} : { noPress: true as const }) };
  }
  if (last !== null && last.kind === 'merge_enqueued') return null;
  if (last !== null && last.kind === 'stage_waiting' && f.now.getTime() - last.at.getTime() > STALE_WAIT_MS) {
    return { code: 'wait_stale', why: `This was waiting for a limit or a free slot, but nothing has asked again for ${minutes(f.now.getTime() - last.at.getTime())}.`, since: last.at };
  }
  if (f.stage === 'needs_human') {
    // A stop whose workflow has ended. The newest fact, when there is one, was handled above; this is the stage's own word.
    return { code: 'needs_person', why: 'The pipeline stopped here and is waiting for a person to decide what happens next.', since: last?.at ?? f.lastActivity };
  }
  if (SILENT_STAGES.includes(f.stage) && f.now.getTime() - f.lastActivity.getTime() > SILENT_MS) {
    return { code: 'silent', why: `Nothing has happened for ${minutes(f.now.getTime() - f.lastActivity.getTime())} and no agent is working on it.`, since: f.lastActivity };
  }
  return null;
}

export interface StalledItem {
  workItemId: string;
  title: string | null;
  stage: string;
  code: string;
  why: string;
  /** The card's top button for this stage, or null when no automatic step applies (a person has to choose another action on the card). */
  actionLabel: string | null;
  since: Date;
}

export interface StalledCtx {
  pool: Pool;
  principal: { accountId: string; userId: string; tokenId?: string };
}

interface Row {
  id: string;
  title: string | null;
  stage: string;
  kind: string | null;
  discussion_id: string | null;
  follow_up: boolean;
  child: boolean;
  provenance: string;
  repo_id: string | null;
  has_run: boolean;
  waits_on_open_part: boolean;
  sweep_may_hold: boolean;
  has_issue: boolean;
  superseded: boolean;
  has_spec: boolean;
  halted: boolean;
  start_block: string | null;
  part_hold: string | null;
  live_run: boolean;
  pending_request: boolean;
  waiting_ask: boolean;
  last_kind: string | null;
  last_code: string | null;
  last_reasons: string[] | null;
  last_at: Date | null;
  install_host: string | null;
  last_activity: Date;
  queued: boolean;
  enqueued_at: Date | null;
  /** The open public pull request of a paired item, or null. */
  public_pr: number | null;
  /** The stage Needs a person was entered from (null at any other stage, or none recorded). */
  needs_human_from: string | null;
}

/** The label for the card's top button at this stage, asked of the stage driver's own table; null when it does not advance here. */
export function stallActionLabel(stage: string, facts: { discussionId: string | null; kind: string | null; hasSpec: boolean; noVerdictHold: boolean; followUp?: boolean; prOpen?: boolean; child?: boolean; jobFailed?: boolean }): string | null {
  const verdict = advanceActionFor({ stage, discussion_id: facts.discussionId, kind: facts.kind, has_spec: facts.hasSpec, no_verdict_hold: facts.noVerdictHold, ...(facts.followUp === true ? { follow_up: true } : {}), ...(facts.child === true ? { child: true } : {}) });
  if (!verdict.ok) return null;
  if (stage === 'needs_human') {
    if (verdict.action === 'review') return 'Continue the review';
    // D#6 REPUBLISH-TRANSIENT-RETRY: with the pull request still open a rebuild stops at it (`rebuild_pr_open`), so the press is a dead end. What works there is Request changes (#724, #733), which needs the
    // person's note and so is not a one-press button: the row offers nothing and says to open the card, which lists it.
    return facts.prOpen === true ? null : 'Build again';
  }
  return STALL_ACTION_LABELS[stage] ?? (facts.jobFailed === true ? JOB_FAILED_LABELS[stage] ?? null : null);
}

/** The item (alias `w`) can be started by a number: its own issue's, its parent's, or its discussion's. */
const startableSql = (w: string): string =>
  `(${w}.gh_number IS NOT NULL OR (${w}.planned_pr_key IS NOT NULL AND EXISTS (SELECT 1 FROM work_items n WHERE n.account_id = ${w}.account_id AND n.id = ${w}.parent_id AND n.gh_number IS NOT NULL))
    OR ${buildsWithoutIssueSql(w)})`;

/** The refusals of a piece stacked on another pull request that the platform still acts on: its parent's next publish, or the restack once the parent merged (worker restack.ts). */
const STACKED_RETRIED: readonly string[] = ['base_diverged', 'parent_not_on_default'];

/**
 * For each item whose first public push stands refused for a main that had moved on: since when it has waited, and whether the platform still tries by itself.
 * The wait starts at the first refusal of the unbroken run of them: the push record's own time moves with every try.
 */
async function readRefusedFirstPushes(client: PoolClient, accountId: string, ids: string[]): Promise<Map<string, NonNullable<StallFacts['mainRefused']>>> {
  const waiting = [...new Set([...NEWER_MAIN_REFUSALS, ...RESTACK_CURES])];
  const { rows } = await client.query<{ id: string; push_id: string; code: string; stacked: boolean; parent_stage: string | null; managed: boolean; pushes: number; rounds: number; since: Date }>(
    `SELECT w.id, p.id AS push_id, p.code, w.stack_parent_id IS NOT NULL AS stacked, sp.stage AS parent_stage, p.managed_by_person_at IS NOT NULL AS managed,
            (SELECT count(*)::int FROM plane_push_attempts a WHERE a.account_id = p.account_id AND a.plane_push_id = p.id AND a.kind = 'push') AS pushes,
            (SELECT count(*)::int FROM run_events e JOIN agent_runs r ON r.account_id = e.account_id AND r.id = e.run_id
              WHERE e.account_id = w.account_id AND r.work_item_id = w.id AND e.kind = $5 AND r.status NOT IN ('refused_spend', 'cancelled')) AS rounds,
            COALESCE((SELECT min(COALESCE(a.finished_at, a.created_at)) FROM plane_push_attempts a
                       WHERE a.account_id = p.account_id AND a.plane_push_id = p.id AND a.kind = 'push' AND a.outcome = ANY($3::text[])
                         AND a.created_at > COALESCE((SELECT max(b.created_at) FROM plane_push_attempts b
                                                       WHERE b.account_id = p.account_id AND b.plane_push_id = p.id AND b.kind = 'push' AND b.outcome <> ALL($3::text[])), '-infinity')), p.updated_at) AS since
       FROM plane_pushes p
       JOIN work_items w ON w.account_id = p.account_id AND w.id = p.work_item_id
       LEFT JOIN work_items sp ON sp.account_id = w.account_id AND sp.id = w.stack_parent_id
      WHERE p.account_id = $1 AND p.work_item_id = ANY($2::uuid[]) AND p.state = 'refused' AND p.pr_number IS NULL
        AND (p.code = ANY($4::text[]) OR (w.stack_parent_id IS NOT NULL AND p.code = ANY($6::text[])))
      ORDER BY p.created_at, p.id`,
    [accountId, ids, waiting, [...NEWER_MAIN_REFUSALS], RESTACK_EVENT, [...STACKED_RETRIED]],
  );
  const out = new Map<string, NonNullable<StallFacts['mainRefused']>>();
  for (const p of rows) {
    if (!p.stacked) {
      const wake = await readWakeCheck(client, accountId, p.id, p.push_id);
      out.set(p.id, { at: p.since, selfPush: wake.ok && wake.note === null });
      continue;
    }
    // The wake's own check refuses every stacked piece: what tries one again is its parent's publish and the restack.
    const tried = STACKED_RETRIED.includes(p.code) && hasPushAttemptLeft(p.pushes) && !p.managed && p.rounds < MAX_RESTACKS
      && p.parent_stage !== 'closed' && p.parent_stage !== 'closed_unmerged';
    const held = tried ? await readHeldRestackSentence(client, accountId, p.id) : null;
    const why = held ?? (tried ? (p.code === 'parent_not_on_default' ? STACKED_PARENT_BEHIND_SENTENCE : STACKED_WAITS_SENTENCE) : null);
    out.set(p.id, { at: p.since, selfPush: tried && held === null, ...(why !== null ? { why } : {}) });
  }
  return out;
}

/** Oldest stop first would bury the new ones: newest first. `total` counts every stalled item, shown or not. */
export async function listStalledItems(ctx: StalledCtx, opts: { limit: number; now?: Date }): Promise<{ items: StalledItem[]; total: number }> {
  if (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 500) throw new RangeError('listStalledItems: limit must be 1..500');
  const found = await stalledItems(ctx, opts.now ?? new Date(), null);
  found.sort((a, b) => b.since.getTime() - a.since.getTime() || a.workItemId.localeCompare(b.workItemId));
  return { items: found.slice(0, opts.limit).map(({ jobFailed: _, ...item }) => item), total: found.length };
}

/** The sentence of the item's row when what stopped it is the app's own failed job, for its card; null otherwise. */
export async function readJobFailedSentence(ctx: StalledCtx, workItemId: string, now: Date = new Date()): Promise<string | null> {
  return (await stalledItems(ctx, now, workItemId)).find((i) => i.jobFailed)?.why ?? null;
}

/** The one rule for both reads: every stalled item, or only the named one. */
async function stalledItems(ctx: StalledCtx, now: Date, only: string | null): Promise<(StalledItem & { jobFailed: boolean })[]> {
  const { accountId, userId, tokenId } = ctx.principal;
  let mayStart = false;
  const rows = await withTenant(ctx.pool, accountId, userId, tokenId, async (client) => {
    await assertActiveMembership(client, accountId, userId);
    const role = (await client.query<{ role: string }>('SELECT role FROM account_members WHERE account_id = $1 AND user_id = $2', [accountId, userId])).rows[0]?.role;
    mayStart = role === 'owner' || role === 'admin';
    const res = await client.query<Row>(
      `SELECT w.id, w.title, w.stage, CASE WHEN w.planned_pr_key IS NULL THEN d.kind ELSE w.kind END AS kind, w.discussion_id, (w.follow_up_id IS NOT NULL) AS follow_up,
              (w.planned_pr_key IS NOT NULL AND w.follow_up_id IS NULL) AS child, w.provenance, w.repo_id,
              EXISTS (SELECT 1 FROM agent_runs r WHERE r.work_item_id = w.id AND r.status <> 'cancelled') AS has_run,
              (w.planned_pr_key IS NOT NULL AND EXISTS (SELECT 1 FROM work_items sp WHERE sp.account_id = w.account_id AND sp.id = w.stack_parent_id AND (sp.stage <> ALL($6::text[])
                -- A part that has just ended: the gate is being asked again about this one, so it is still a wait for that long.
                OR EXISTS (SELECT 1 FROM work_item_transitions t WHERE t.account_id = sp.account_id AND t.work_item_id = sp.id AND t.to_stage = ANY($6::text[]) AND t.created_at > $8::timestamptz)))) AS waits_on_open_part,
              (e.code = ANY($4::text[]) AND EXISTS (SELECT 1 FROM work_item_driver_events s WHERE s.account_id = w.account_id AND s.work_item_id = w.id
                  AND (s.kind IN ('build_waiting', 'stage_waiting', 'merge_gate', 'spec_build_by_dial') OR(s.kind = 'platform_check' AND s.code IN ('gate_ask_held', 'setup_restart_held', 'sibling_ask_held'))))
                -- A job that keeps failing is nobody's any more (stageApprovalGate): the row shows at once.
                AND NOT ${jobFailuresSpentSql('w.account_id', 'w.id')}) AS sweep_may_hold,
              ${startableSql('w')} AS has_issue,
              -- A start or a run after the job failed: someone has started it again, and the failure says nothing any more.
              (COALESCE(e.code = ANY($4::text[]), false) AND (EXISTS (SELECT 1 FROM run_action_requests q WHERE q.account_id = w.account_id AND q.target_id = w.id AND q.kind NOT IN ('cancel_run', 'cancel_work_item') AND q.created_at > e.created_at)
                  OR EXISTS (SELECT 1 FROM agent_runs r WHERE r.work_item_id = w.id AND r.created_at > e.created_at))) AS superseded,
              EXISTS (SELECT 1 FROM spec_versions s WHERE s.account_id = w.account_id AND s.erased_at IS NULL AND ${specOfItemSql('s', 'w')}) AS has_spec,
              w.halted_at IS NOT NULL AS halted,
              work_item_start_block(w.id) AS start_block,
              CASE WHEN w.stage = 'triaged' THEN planned_pr_child_hold(w.id, $3::interval) END AS part_hold,
              EXISTS (SELECT 1 FROM agent_runs r WHERE r.work_item_id = w.id AND r.status NOT IN ('succeeded', 'failed', 'timed_out', 'killed_spend', 'refused_spend', 'cancelled')) AS live_run,
              EXISTS (SELECT 1 FROM run_action_requests q WHERE q.target_id = w.id AND q.state IN ('accepted', 'claimed')) AS pending_request,
              EXISTS (SELECT 1 FROM decision_asks a WHERE a.work_item_id = w.id AND a.state IN ('open', 'overdue')) AS waiting_ask,
              e.kind AS last_kind, e.code AS last_code, e.reasons AS last_reasons, e.created_at AS last_at,
              ${depsHostSql('w.account_id', 'e.run_id')} AS install_host,
              ${isQueuedSql('w.account_id', 'w.id')} AS queued,
              (SELECT q.created_at FROM work_item_driver_events q WHERE q.account_id = w.account_id AND q.work_item_id = w.id AND q.kind = 'merge_enqueued' ORDER BY q.seq DESC LIMIT 1) AS enqueued_at,
              (SELECT p.pr_number FROM plane_pushes p WHERE p.account_id = w.account_id AND p.work_item_id = w.id AND p.pr_number IS NOT NULL
                  AND p.state NOT IN ('pr_closed', 'pr_merged', 'scope_refused') ORDER BY p.created_at DESC, p.id DESC LIMIT 1) AS public_pr,
              (SELECT t.from_stage FROM work_item_transitions t WHERE t.work_item_id = w.id AND t.to_stage = 'needs_human' ORDER BY t.at DESC, t.created_at DESC LIMIT 1) AS needs_human_from,
              GREATEST(w.updated_at, e.created_at, (SELECT max(r.updated_at) FROM agent_runs r WHERE r.work_item_id = w.id)) AS last_activity
         FROM work_items w
         LEFT JOIN discussions d ON d.id = w.discussion_id
         LEFT JOIN LATERAL (SELECT v.kind, v.code, v.reasons, v.created_at, v.run_id FROM work_item_driver_events v
                             WHERE v.account_id = w.account_id AND v.work_item_id = w.id
                               -- That an automatic start was held (heldStarts.ts) says nothing new about where the item stands.
                               AND v.code IS DISTINCT FROM 'gate_ask_held' AND v.code IS DISTINCT FROM 'setup_restart_held' AND v.code IS DISTINCT FROM 'sibling_ask_held' AND v.code IS DISTINCT FROM 'take_back_asked'
                               -- Neither do the notes of which Spec version a press named or the merge check judged (specApproval.ts).
                               AND v.code IS DISTINCT FROM '${SPEC_NAMED_CODE}' AND v.code IS DISTINCT FROM '${SPEC_JUDGED_CODE}' ORDER BY v.seq DESC LIMIT 1) e ON true
        WHERE w.account_id = $1::uuid AND w.provenance = 'internal' AND w.repo_id IS NOT NULL
          AND ($7::uuid IS NULL OR w.id = $7::uuid)
          -- An item approved from a proposal has no issue number and goes by its discussion. One with neither is left out: the approve route would refuse it.
          AND ((w.stage = ANY($2::text[]) AND ${startableSql('w')})
               -- A planned part at Triaged is listed only while the database says a person should hear about its wait.
               OR (w.stage = 'triaged' AND w.planned_pr_key IS NOT NULL AND w.follow_up_id IS NULL AND planned_pr_child_hold(w.id, $3::interval) IS NOT NULL)
               -- A split item need not have an issue number.
               OR (w.stage = 'spec_ready' AND EXISTS (SELECT 1 FROM work_items c WHERE c.account_id = w.account_id AND c.parent_id = w.id AND c.planned_pr_key IS NOT NULL))
               -- A part of a split item is listed like an item with an issue of its own.
               OR (w.planned_pr_key IS NOT NULL AND w.follow_up_id IS NULL AND w.stage = ANY($2::text[]))
               -- A failed job is listed whatever the item's number, at the early stages too.
               OR (e.kind = 'stopped' AND e.code = ANY($4::text[]) AND w.stage = ANY($5::text[])))`,
      [accountId, [...STALL_STAGES], PART_ARRIVAL_NOTICE, [...JOB_FAILED_CODES], [...STALL_STAGES, ...Object.keys(JOB_FAILED_LABELS)], [...TERMINAL_WORK_ITEM_STAGES], only, new Date(now.getTime() - STALE_WAIT_MS)],
    );
    const splitHolds = new Map<string, NonNullable<StallFacts['splitHold']>>();
    for (const r of res.rows) {
      if (r.stage !== 'spec_ready') continue;
      const split = await readSplitState(client, accountId, r.id, now.getTime());
      if (split.state === 'held') splitHolds.set(r.id, { kind: split.kind, part: split.part, since: split.since });
    }
    // Needs a person holds for a missing verdict (Approve re-enters the review) or is a build to run again: the one definition the approve route uses.
    const holds = new Set<string>();
    for (const r of res.rows) if (r.stage === 'needs_human' && (await readReviewHold(client, r.id))) holds.add(r.id);
    const mainRefused = await readRefusedFirstPushes(client, accountId, res.rows.map((r) => r.id));
    const publish = await readTransientOutlook(client, accountId, res.rows.map((r) => r.id));
    return res.rows.map((r) => ({ ...r, hold: holds.has(r.id), split_hold: splitHolds.get(r.id) ?? null, main_refused: mainRefused.get(r.id) ?? null, publish_retry: publish.get(r.id) ?? null }));
  });
  const found: (StalledItem & { jobFailed: boolean })[] = [];
  for (const r of rows) {
    const failedJob = !r.superseded && r.last_kind === 'stopped' && JOB_FAILED_CODES.includes(r.last_code ?? '');
    // A held split item is never built itself; for a fixed install cause the reviewers would end the same way again; with no issue number behind it the card offers no start.
    // After a failed job the card must really offer the start: it wants an internal item with a repository, and a part that already has a run is not started a second time from Triaged.
    const cardRefuses = failedJob && (r.provenance !== 'internal' || r.repo_id === null || (r.child && r.stage === 'triaged' && r.has_run));
    // A publish the platform gave up on is pressed on the card, not with the stage's start.
    const button = r.publish_retry?.goesOn === false || r.split_hold !== null || !r.has_issue || cardRefuses || (failedJob && r.last_code === RESPEC_JOB_FAILED_CODE) || fixedCauseSentence(r.last_code, r.last_reasons ?? []) !== null
      ? null
      : stallActionLabel(r.stage, { discussionId: r.discussion_id, kind: r.kind, hasSpec: r.has_spec, noVerdictHold: r.hold, followUp: r.follow_up, child: r.child, jobFailed: failedJob, prOpen: r.stage === 'needs_human' && r.needs_human_from !== null && CLOSE_ON_GITHUB_STAGES.includes(r.needs_human_from) });
    const stall = classifyStall({
      button,
      hasIssue: r.has_issue,
      waitsOnOpenPart: r.waits_on_open_part,
      sweepMayHold: r.sweep_may_hold === true,
      mayStart,
      stage: r.stage,
      halted: r.halted,
      startBlock: r.follow_up && r.start_block === 'parent_ended' ? 'follow_up_source_closed' : r.start_block,
      partHold: r.part_hold,
      splitHold: r.split_hold,
      liveRun: r.live_run,
      pendingRequest: r.pending_request,
      waitingAsk: r.waiting_ask,
      last: r.superseded || r.last_kind === null || r.last_at === null ? null :{ kind: r.last_kind, code: r.last_code, reasons: r.last_reasons ?? [], at: r.last_at, installHost: r.install_host },
      lastActivity: r.last_activity,
      now,
      queued: r.queued,
      enqueuedAt: r.enqueued_at,
      ...(r.public_pr !== null ? { judgedPr: r.public_pr } : {}),
      mainRefused: r.main_refused,
      publishRetry: r.publish_retry,
    });
    if (stall === null) continue;
    found.push({
      workItemId: r.id,
      title: cleanWorkItemTitle(r.title),
      stage: r.stage,
      code: stall.code,
      why: stall.why,
      actionLabel: stall.noPress === true ? null : button,
      since: stall.since,
      jobFailed: stall.jobFailed === true,
    });
  }
  return found;
}
