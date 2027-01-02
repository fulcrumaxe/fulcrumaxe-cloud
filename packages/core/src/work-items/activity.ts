import { noteLeftOpen, readReviewNote, REVIEW_INCOMPLETE } from './reviewNote.js';
import { readChainNote } from './reviewNoteChain.js';
import { readNotShownSentence } from './behaviourList.js';
import { readClosingSentence, readLeftToPartsSentence } from './partContext.js';
import { readOverlapWaitSentence } from './overlapUpdate.js';
import { SPEC_JUDGED_CODE, SPEC_NAMED_CODE } from './specApproval.js';
import { REFUSAL_REASON_SQL, refusalField } from '../runs/refusal.js';
import type { Pool, PoolClient } from 'pg';
import { isItemWaitingOnAnswer } from '@fx/db/src/decisionAsks.js';
import { clampForVisibility, type ClampVisibility } from '@fx/db/src/publicRepoClamp.js';
import { NotFoundError } from '../tenancy/errors.js';
import { DEPS_CAUSE_WORDS, DEPS_SERVER_DOWN_WORDS, afterModelCause, depsCauseHelp, depsCauseOf, depsCauseWords, depsHostSql, depsServerDownSql, type InstallNote } from '../runActions/depsCause.js';
import { withTenant } from '../tenancy/withTenant.js';
import { holdsSlotSql } from './slotRelease.js';
import { TERMINAL_WORK_ITEM_STAGES } from './stages.js';
import { ENVELOPE_ASK_RAISE, raiseLimitFromLabel } from '../decisions/envelopeRaise.js';
import { estimateOnlyAskSql, raisedPastAskSql } from '../decisions/spendAskState.js';
import { HANDOFF_KIND, PROGRESS_EVENT_KINDS, RUNNER_EVENT_KIND, RUNNER_STATE_TYPES, RUNNER_WAITING_KIND, buildFeed } from '../onboarding/previewProgress.js';
import { RUNNER_USAGE_COLUMN, runnerUsageStateOf, toRunnerUsage, type RunnerUsage, type RunnerUsageState } from '../runs/runnerUsage.js';
import { commandIsClean } from '@fx/runtime/src/toolActivity.js';
import { redactText } from '@fx/runtime/src/redact.js';
import { setupPauseFor, type SetupHold, type SetupRequest } from '../setup-requests/store.js';
import { parseAcceptanceScope } from '../specs/acceptanceScope.js';
import { changeMarkWords, PERSON_WHY, withoutChangeTags, YOURS_NOTES } from '../verify/changeMark.js';
import { approvalPointsIn } from '../verify/journeys.js';
import { readStartHoldSentence } from './heldStarts.js';
import { readPublicChange, type PublicChange } from '../repos/publicChange.js';
import { readMergeHoldSentence } from './mergeHold.js';
import { readStartDecision, type StartDecision } from './startDecision.js';
import { readItemReceipts, type ItemReceipts } from './itemReceipts.js';
import { readItemVerify, readVerifySource, type ItemVerify, type VerifySource } from './itemVerify.js';
import { readVerifyAttempt, type VerifyAttemptDetail } from './verifyDetail.js';
import { MONTHLY_BUDGET_PARKED_STOP, RUN_LIMIT_PARKED_STOP, continuationStopSentence } from './continuationStops.js';
import { BASE_SYNC_CONFLICT, BASE_SYNC_UNAVAILABLE, BASE_SYNC_UNAVAILABLE_SENTENCE, FIX_ROUND_REFUSAL_FALLBACK_SENTENCE, FIX_ROUND_STOP_SENTENCE, fixRoundRefusalSentence, REPUBLISH_BASE_MISSING, REPUBLISH_BRANCH_MOVED, REPUBLISH_FAILED, REPUBLISH_FAILED_SENTENCE, REPUBLISH_NO_CHANGE, REPUBLISH_PARTS_NOT_SHOWN,REPUBLISH_REPLACE_NO_CHANGE, REPUBLISH_REPLACE_FAILED, REPUBLISH_REPLACE_TIP_MOVED, REPUBLISH_PAIRING_OFF, REPUBLISH_PR_CLOSED, REPUBLISH_PR_MERGED, REPUBLISH_STACKED_UNSUPPORTED, REPUBLISH_STACK_PARENT_ENDED, REPUBLISH_STACK_PARENT_CLOSED, REPUBLISH_STACK_PARENT_OPEN, REPUBLISH_STACK_PARENT_OFF_MAIN, REPUBLISH_STACK_PARENT_NO_PULL_REQUEST, REPUBLISH_TIP_MOVED, SESSION_OVERWRITTEN, republishFailedSentence } from './baseSync.js';
import { readPublishScanHalt, PUBLIC_BRANCH_MOVED, PUBLIC_BRANCH_MOVED_SENTENCE, PUBLIC_HEAD_UNAVAILABLE, PUBLIC_HEAD_UNAVAILABLE_SENTENCE } from '../repos/planePushRecord.js';
import { CHECK_FAILED_OUTSIDE_CHANGE, CHECK_FAILED_OUTSIDE_CHANGE_SENTENCE, CHECK_NOT_RUN_OUT_OF_SCOPE, CHECK_NOT_RUN_OUT_OF_SCOPE_SENTENCE, CHECK_NOT_RUN_SANDBOX, CHECK_NOT_RUN_SANDBOX_CHANGES, CHECK_NOT_RUN_SANDBOX_CHANGES_SENTENCE, LOST_ROUNDS_SENTENCE, lostRoundsInARow, CHECK_NOT_RUN_SANDBOX_FIX, checkNotRunSandboxFixSentence, CHECK_NOT_RUN_SANDBOX_SENTENCE, SCOPE_WIDENED_EVENT, readOutOfScopeFiles, checkFailureFiles, CHECK_FAILURE_FILES_MAX, type CheckFailureFiles, type OutOfScopeFiles } from './checkFailure.js';
import { WORKSPACE_REPLACED_EVENT } from './workspaceReplaced.js';
import { OWN_CHECK_EVENT } from './ownCheck.js';
import { BEHAVIOUR_RUNS_EVENT } from './behaviourRuns.js';
import { TREE_CHANGED_EVENT } from './treeCheck.js';
import { DISPATCH_REFUSED_EVENT, SANDBOX_BUSY_SENTENCE, dispatchRefusalSentence } from './dispatchRefusal.js';
import { SCOPE_REFUSAL_EVENT, parseScopeRefusal, scopeRefusalSentence } from './scopeRefusal.js';
import { openPrStopSentence } from './baseSync.js';
import { STACKED_MERGED_OFF_MAIN, STACKED_MERGED_OFF_MAIN_SENTENCE } from './stackedMerge.js';
import { NO_CHANGE_CLOSE_REF_PREFIX, NO_CHANGE_FAILURE_CODE, WAITS_CLOSE_REF_PREFIX, noChangeReason, noChangeSentence, waitsSentence } from './noChange.js';
import { FIX_CANNOT_IN_CODE, fixCannotSentence, fixCannotStep, fixRoundsUsedSentence, stillRedSentence, type Objection } from './fixStuck.js';
import { KEY_ADVICE, KEY_REFUSAL_KIND, publishScanHaltSentence, republishFailedReason, scanRefusalPlaces } from '../repos/publicChangeCopy.js';
import type { PlaneRefusalEntry } from '../repos/planePushRecord.js';
import { UNVERIFIABLE_ESCALATION_CODE, noCoverSentence } from './reviewHold.js';
import { SPEC_LIST_UNREADABLE_CODE, SPLIT_BUDGET_SHORT_CODE } from './driverEvents.js';
import { buildStartsByItself } from './stageApprovalGate.js';
import { BUILD_REPORT_MISSING_SENTENCE, BUILD_REPORT_MISSING_STOP_CODE, FIX_REPORT_MISSING_SENTENCE, FIX_REPORT_MISSING_STOP_CODE } from './reportMissing.js';
import { jobFailuresSpentSql, notJobFailedSql } from './jobFailed.js';
import { readUnverifiable } from './unverifiable.js';
import { SPLIT_COMPLETE_REASON, SPLIT_COMPLETE_REF_PREFIX, SPLIT_ISSUE_LEFT_REASON, SPLIT_ISSUE_LEFT_REF_PREFIX } from './splitComplete.js';
import { BACK_TO_DISCUSSION_REF_PREFIX, CLOSE_REASON_MAX, REQUEST_CHANGES_NOTE_MAX, REQUEST_CHANGES_REF_PREFIX, approveBlockedFor, closeOnGithub, operatorActionsFor, operatorVerdict, readOperatorFacts, type ApproveBlockedCode, type OperatorAction } from './operatorActions.js';

/**
 * What the pipeline is doing for one work item, read for the Pipeline app's detail panel. Read only: every value here
 * was recorded by something else (the panel's signed comments, the newest Spec, the item's agent runs and the events
 * those runs recorded, the run-action requests aimed at the item). Nothing is derived from the clock, and a step that
 * left no record has no row (the app says nothing about it rather than inventing it).
 *
 * Bounded everywhere: the newest `MAX_RUNS` runs, `MAX_COMMENTS` comments, `MAX_STEPS` run-action rows, at most
 * `MAX_EVENTS_PER_RUN` recorded events per run, and every text is cut to its cap. Model text (comments, Spec, run
 * summaries) is returned as plain text for the caller to show as text only.
 *
 * Activity lines come from the preview's fixed templates (`buildFeed`): a path or search term that passes its checks,
 * never model text, file contents, command output, tokens or URLs. The one addition is a shell command's first line,
 * which the runner stores only when redaction would not change it (`safeCommandLine` in @fx/runner); it is checked
 * again here against the line's shape, so an odd stored value cannot widen what is shown.
 */
export const ACTIVITY_LIMITS = {
  maxRuns: 20,
  maxComments: 50,
  maxSteps: 20,
  maxEventsPerRun: 200,
  maxCommentChars: 4000,
  maxSpecChars: 20000,
  maxSummaryChars: 4000,
  maxNoticeChars: 1200,
  maxCommandChars: 200,
  maxReasons: 10,
} as const;

/** What a `run_ended` line says about why, as the runner sent it (closed codes only). The API route replaces `text` with the runner protocol's sentence and drops this. */
export interface RunEndedWhy {
  reason: string;
  detail: string | null;
  size_mb: number | null;
  /** D#6 CARD-OOM-CAUSE-WORDS: on a `resource_limit` end, the memory cap in bytes the runner sent, when it sent a whole number (the protocol's words check its bounds). */
  memory_limit_bytes?: number | null;
}
export interface ActivityLine {
  at: string;
  text: string;
  /** Present only on a `run_ended` line of a runner run; never leaves the API. */
  ended?: RunEndedWhy;
}

/** The default reason a build ended: "without a pull request" is only true when the item has none. */
export function endedSentence(status: string, prNumber: number | null): string {
  const what = status.replace(/_/g, ' ');
  return prNumber !== null && prNumber > 0 ? `The executor run ${what} before the item could move on.` : `The executor run ${what} without a pull request.`;
}
/**
 * D#6 C42-3: how long a runner's lease lasts, in seconds. This is `RUNNER_LEASE_SECONDS` of the runner protocol, which @fx/core does not depend
 * on; a test in @fx/api pins the two equal. A live runner run's lease is renewed by every request the runner makes, so `lease_expires_at` minus
 * this is when the runner last checked in.
 */
export const RUNNER_LEASE_SECONDS_READ = 90;
export interface ActivityRun {
  id: string;
  role: string;
  status: string;
  usd: number | null;
  created_at: string;
  /** The `summary` of the run's AGENT_OUTPUT envelope when it has one (plain text), else null. */
  summary: string | null;
  lines: ActivityLine[];
  /** D#6 C42-3: where the run ran (`runner` for a run on a person's machine). */
  runtime: string;
  /** A refused run only (status `refused_spend`): the fixed code that says why admit refused it, else absent. */
  failure_reason?: string;
  /** A runner run only: what it would have cost at API prices (information, never spend), or null when it reported none. Absent for any other run. */
  runner_usage?: RunnerUsage | null;
  /** A runner run only: `recorded`, `not_priced` or `not_recorded` once it has ended (never a silent 0), null while it is still going. */
  runner_usage_state?: RunnerUsageState | null;
  /** A runner run only: the sentence that explains `not_priced` or `not_recorded`, else null. */
  runner_usage_note?: string | null;
  /** A runner run only: when the runner last checked in while the run is live (its lease expiry less the lease length), else null. */
  runner_checked_in_at?: string | null;
}
export interface ActivityComment {
  role: string | null;
  body: string;
  created_at: string;
}
export interface ActivityStep {
  /** The run-action request's kind, e.g. `continue_work_item`. */
  kind: string;
  /** accepted, claimed, done, refused or failed. */
  state: string;
  /** The request's recorded error code (a fixed code), or null. */
  code: string | null;
  /** A fixed result code the performer recorded in the outcome (`outcome` or `advance`), or null. */
  result: string | null;
  /** Fixed reason codes the performer recorded in the outcome, at most `maxReasons`. */
  reasons: string[];
  at: string;
  finished_at: string | null;
}
/**
 * Why the pipeline stopped and wants a person: `not_feasible` (the project manager's own reason, from the stored envelope
 * of its newest short-Spec run that judged the request not buildable, when no Spec was published after it) or
 * `needs_human` (at Needs human, the newest executor run's summary, or a fixed sentence when it left none). The reason is
 * model text: credential shapes are redacted, and it is plain text for the caller to show as text only. `check_failed` is
 * neither: at In progress, the newest recorded stop of "Check the build" says the check could not decide (GitHub could not be
 * read, or more than one pull request matched), and `reason` is a fixed sentence.
 *
 * D#6 R4d-5b (C34 section 2): `no_file_list` and `respec_failed` are about a newest Spec with no readable file list, at Spec ready or Needs a person.
 * `no_file_list`: a build was refused for it, or the newest executor run ended `scope_unknown` with that detail. `respec_failed`: the newest Re-spec's
 * project-manager list could not be read, so nothing was changed. Their `reason` is the KEY of the sentence in the runner protocol's `COPY`
 * (`specHasNoFileList`, `respecListUnreadable`), not the sentence: @fx/core has no dependency on that package, so the API route puts the words in.
 */
export interface ActivityNotice {
  /** `needs_human` only, on the outside-only check stop: the failing test files (repo-relative, capped) with each one's `Run:` hint. The API route maps it to `failed_files`. */
  failedFiles?: CheckFailureFiles;
  /** `needs_human` only, on the check-not-run `out_of_scope` stop: the files outside the Spec's list (each modified or added, capped) and how many more were left unnamed. The API route maps it to `out_of_scope_files`. */
  outOfScopeFiles?: { files: OutOfScopeFiles['files']; more: number };
  /** `needs_human` only, and only for an executor run the runner ended `resource_limit`: how it ended. The API route puts the memory-limit sentence in `reason` and drops this; it never leaves the API. */
  ended?: RunEndedWhy;
  kind: 'not_feasible' | 'needs_human' | 'check_failed' | 'no_file_list' | 'respec_failed' | 'build_slot_wait' | 'resume_refused' | 'spec_refused' | 'superseded' | 'review_limit_wait' | 'public_update_stopped' | 'spend_wait' | 'no_change';
  /** `review_limit_wait` only: when the runner's daily run limit starts again, an ISO instant (the next UTC midnight after the wait fact). The API route puts the sentence in `reason`; the card shows this instant in the viewer's zone. */
  resetsAt?: string;
  /** `superseded` only: the id of the tracked item this request moved to, or '' when that item is not one of this account's (the card then shows the sentence with no link). */
  reason: string;
  /**
   * `build_slot_wait` only (D#483): `reason` is the fixed wait code (`waiting_for_build_slot_repo` or `waiting_for_build_slot_account`, or the retired `one_build_per_repo_until_d598` on a row stored before D#483 S5-j;
   * the API route puts the sentence in) and `holder` is the item that holds the repository's slot, when the wait is for the repository's slot: its issue number
   * (null when it has none) and its stage. Null when no such item is found, and always null for the account wait.
   */
  holder?: { issue_number: number | null; stage: string } | null;
  /**
   * `build_slot_wait` only: whether the build still starts by itself after its workflow has stopped asking for a slot (four hours). True only when the worker's slot wake
   * would start it: the build stage's gate in stageApprovalGate.ts, which the worker's own decision calls too.
   * False: the build starts by itself only while the workflow asks; after that a person has to press the card's button, and the sentence says so.
   */
  autoStart?: boolean;
}

/**
 * D#483: the codes of a wait for a build slot, and how long a waiting fact counts as current. These repeat packages/pipeline buildSlots.ts
 * (BUILD_WAIT_REASONS, BUILD_SLOT_STAGES, WAITER_WINDOW_SECONDS); @fx/core cannot import that package, and a test there holds the copies equal.
 * The list also keeps the one code S5-j retired (`one_build_per_repo_until_d598`): nothing emits it now, but a wait fact stored before then still names it and must
 * keep reading as a repository wait. A test holds the list to the pipeline's reasons plus exactly that one code.
 */
export const BUILD_WAIT_NOTICE_CODES: readonly string[] = Object.freeze(['waiting_for_build_slot_repo', 'waiting_for_build_slot_account', 'one_build_per_repo_until_d598']);
export const BUILD_SLOT_HOLDING_STAGES: readonly string[] = Object.freeze(['in_progress', 'pr_opened', 'changes_requested', 'review_passed']);
export const BUILD_WAIT_FRESH_SECONDS = 180;
/**
 * A review parked for the runner's daily run limit (packages/pipeline reservationPauses.ts RUNNER_DAILY_LIMIT_PAUSE; a test holds the copies equal). The parked-stage
 * sweep refreshes the waiting fact every pass (15 minutes), so the wait is current while that fact is the item's newest and younger than three passes.
 */
export const REVIEW_LIMIT_WAIT_CODE = 'runner_daily_limit';
/**
 * The other review waits: a reviewer refused for a cause that clears by itself (packages/pipeline notStartedRefusals.ts SELF_CLEARING_REVIEW_WAITS; a test holds the copies equal).
 * The notice is the same kind; its `reason` is the fixed code (the API route puts the sentence in) and it has no `resetsAt`, because nothing here is tied to a clock.
 */
export const REVIEW_SELF_CLEARING_WAIT_CODES: readonly string[] = Object.freeze(['sandbox_reaping', 'repo_visibility_unknown', 'execution_mode_changed', 'worker_unavailable', 'starter_unavailable']);
export const REVIEW_LIMIT_WAIT_STAGES: readonly string[] = Object.freeze(['pr_opened', 'changes_requested', 'review_passed', 'needs_human']);
export const REVIEW_LIMIT_WAIT_FRESH_SECONDS = 2700;

/** The `COPY` key each Re-spec notice carries as its `reason` until the API route replaces it with the sentence. */
export const FILE_LIST_NOTICE_COPY_KEY = Object.freeze({ no_file_list: 'specHasNoFileList', respec_failed: 'respecListUnreadable' } as const);
/**
 * D#7 DP11c: a `resume_refused` notice is an answered question whose resume did not happen (the answer was saved, the item sat where the question left it). `reason`
 * is the FIXED CODE the resume recorded (`prompt_not_retained`, `principal_not_authorised`, `work_item_not_resumable`, `ask_no_run`, `fix_round_context_missing`,
 * `spec_unavailable`, `execution_mode_changed`, `resume_pause_expired`, `resume_failed`, or the start's own closed code), never a sentence: the words are the owner's
 * to approve (D#7 C22 A6 assigns the per-code sentences to DP8-f1), and the code is all this read carries until they are. Shown only while the item sits at the stage
 * the question parked it at, nothing of it is running, and no executor run is newer than the refusal.
 */
/**
 * The fixed codes the short-Spec step (packages/pipeline/src/advance/lightSpec.ts) refuses with; the worker records one as a `stopped` driver event. A
 * `spec_refused` notice carries the code (never a sentence) and the Pipeline app owns the words; a test fails when lightSpec.ts can refuse with a code missing here,
 * from the app's sentences or from the telemetry allowlist.
 * `empty_agent_output` and `clone_failed` are not Spec-step refusals: they are the run layer's failure codes for the Spec writer's own run (see LIGHT_SPEC_RUN_FAILURE_CODES).
 */
export const LIGHT_SPEC_REFUSAL_CODES: readonly string[] = Object.freeze([
  'invalid_spec_output',
  'light_answer_missing',
  'light_answer_too_large',
  'light_spec_empty',
  'light_split_flag_missing',
  'light_private_unclassified',
  'light_change_marks_missing',
  'light_no_browser_point',
  'invalid_file_scope',
  'spec_list_unreadable', // SPEC_LIST_UNREADABLE_CODE: a first panel Spec's list, recorded by the worker (the app test reads this list as quoted strings)
  'invalid_planned_prs',
  'planned_prs_too_large',
  'planned_split_missing',
  'planned_split_unflagged',
  'follow_up_too_large',
  'follow_up_spec_failed',
  'follow_up_not_feasible',
  'spec_too_large',
  'item_halted',
  'publish_failed',
  'empty_agent_output',
  'clone_failed',
]);
/** The run layer's failure codes that end the Spec writer's own run before any Spec step can refuse; `readSpecRefusal` reads them from the run's failed move. */
export const LIGHT_SPEC_RUN_FAILURE_CODES: readonly string[] = Object.freeze(['empty_agent_output', 'clone_failed']);
export const RESUME_REFUSAL_STAGES: readonly string[] = Object.freeze(['in_progress', 'changes_requested']);

export interface WorkItemActivity {
  stage: string;
  /** A customer halted this item and no person has resumed it since (the halt marker, not the stage: a halted item can sit at any stage). */
  halted: boolean;
  /** The item is parked on a question an agent asked (D#7 DP4b-2): an open or overdue ask on its newest executor run. Derived from that ask, never a stamp. */
  waiting_on_answer: boolean;
  repo: { owner: string; name: string } | null;
  issue_number: number | null;
  /**
   * The real pull request number, or null. Read from the newest run that names one: a reviewer's dispatch target, or the
   * `pr_number` a run's envelope reports. An EXECUTOR run's dispatch target is never read: the driver starts the build and
   * its fix rounds with the ISSUE number there (the sandbox is keyed on it), so it names the issue, not the pull request.
   */
  pr_number: number | null;
  /** Whether the merge gate would auto-merge this item: the same rule it applies (the JSON boolean `true`, and for external work the external guard switched off), not a guess from the stage. */
  auto_merge: boolean;
  comments: ActivityComment[];
  comments_truncated: boolean;
  spec: { version: number; body: string } | null;
  /** The item's newest runs, oldest first. */
  runs: ActivityRun[];
  runs_truncated: boolean;
  steps: ActivityStep[];
  /** Why the pipeline stopped and needs a person, or null. */
  notice: ActivityNotice | null;
  /**
   * D#598 P7c: set when the newest review round of the item was a delta re-check (the head is only a merge of the base branch; no reviewer ran for it).
   * The API route puts the approved sentence in; there is never a second full review row for such a head.
   */
  review_recheck: { kind: 'merge_only' } | null;
  /** D#598 P1f-6a: the item's change to its paired public repository, or null for an item with none. */
  public_change: PublicChange | null;
  /** D#598 P1f-5d-ui: what the branch cleanup of the item's current close did, or null when it has not recorded anything. */
  branch_cleanup: { sentence: string } | null;
  /** What a hold could and could not do about a merge already handed to GitHub (mergeHold.ts). */
  merge_hold: { sentence: string } | null;
  /** Which behaviour has no working test, where a review passed without a further fix round (behaviourList.ts). Absent where there is nothing to say. */
  not_shown?: { sentence: string };
  /** D#7 start gate (c): how the item's start was decided (asked, started by a person or by the dial, held, withdrawn), in fixed sentences. Null for an item that never went through the gate. */
  start_decision: StartDecision | null;
  /** D#7 DW-R5: the item's class 2 and class 3 receipts, newest first (at most 50), or null when it has none. */
  receipts: ItemReceipts | null;
  /** D#749 V4b: the item's newest verify row (status, reason, method, journey counts, account check, bug item), or null when verification is off for its repository or it has no row. */
  verify: (ItemVerify & { attempt_detail: VerifyAttemptDetail | null; put_back?: PutBack }) | null;
  /** D#6: on a bug item a person's "doesn't work" filed: the checked item, its pull request and the failed points (untrusted text). Absent on every other item. */
  verify_source?: VerifySource;
  /** D#598 P8c-3: the setup request the item is paused on, read in this same call (no extra request). Null when no request holds it; the API words it. */
  setup_pause: { hold: SetupHold; request: SetupRequest | null } | null;
  /** A start nobody presses for is waiting on a hold (heldStarts.ts). Absent when none is. */
  start_hold?: { sentence: string };
  /**
   * What the CALLER may do to this item now, from the one table in operatorActions.ts (the routes ask the same table): Build
   * again, Re-spec, Back to discussion, Treat as a feature, Close. Empty for a member, an external item, a live run or a stage none applies to.
   * The Pipeline app draws a button only for an action listed here.
   */
  actions: OperatorAction[];
  /** Present only on an already-sorted item at Triaged that the approve route would refuse: the card draws no approve button and says why. */
  approve_blocked?: ApproveBlockedCode;
  /**
   * Present only on an item at Spec ready whose Spec leaves a point to a person: who checks what after the merge, shown before the build is approved. `why` is the
   * app's own sentence for the Spec writer's mark, null when the point has none.
   */
  approval_check?: { total: number; browser: number; checks: number; marked: { n: number; text: string; mark: string; note?: string }[]; person:{ n: number; text: string; why: string | null }[]; nothing_by_browser: boolean; person_unlisted?: number };
  /** True when the caller could close this item but it has an open pull request: the app says to close the pull request on GitHub instead of offering Close. */
  close_on_github: boolean;
  /**
   * Why Request changes is not offered on an open pull request the caller could otherwise ask about: `live` (agents are working on it now) or `rounds` (its fix
   * rounds are used up). Null when it is offered, or when it does not apply at all (no open pull request, a member, an external item).
   */
  request_changes_blocked: 'live' | 'rounds' | null;
  /** The item's Request changes notes, newest last: who asked (`mine` when it was the caller), the note as written, and whether its fix round has taken it. */
  change_requests: ActivityChangeRequest[];
  /** D#1013: the item's closings, newest last, at most `MAX_CLOSINGS`; present only while the item has at least one. */
  closings?: ActivityClosing[];
}

/** One Request changes press. `state`: `waiting` (no fix run has taken the note yet), `sent` (the fix run `run_id` carried it), `dropped` (it was withdrawn). */
export interface ActivityChangeRequest {
  mine: boolean;
  /** The asker's name, or null when it is the caller (`mine`) or the member left. */
  name: string | null;
  note: string;
  at: string;
  state: 'waiting' | 'sent' | 'dropped';
  run_id: string | null;
}

/** At most this many Request changes notes are listed (the newest). */
export const MAX_CHANGE_REQUESTS = 10;

/** D#1013: one Close. `name` is the closer's display name, null when it was the caller (`mine`) or that member left. `reason` as written, or null. */
export interface ActivityClosing {
  mine: boolean;
  name: string | null;
  reason: string | null;
  at: string;
}

/** At most this many closings are listed (the newest). */
export const MAX_CLOSINGS = 10;

export interface ActivityCtx {
  pool: Pool;
  /** `role` is the caller's role; without it no action is offered. */
  principal: { accountId: string; userId: string; role?: string };
  /**
   * D#845 ON-10e2b: the live read of whether the item's repository is private (the read the merge gate uses). The merge gate holds a repository that is not clearly
   * private, so `auto_merge` must not say "on" for one. Absent, or a failed read: "unknown", which clamps (fail closed).
   */
  repoVisibility?: (accountId: string, repoId: string) => Promise<ClampVisibility>;
}

/** How long the card's auto-merge display reuses a visibility answer. The merge gate never uses this cache: it reads live. */
const DISPLAY_VISIBILITY_TTL_MS = 60_000;
const displayVisibility = new Map<string, { visibility: 'private' | 'public'; expires: number }>();

/** Test hook: forget every cached display answer. */
export function resetDisplayVisibilityCache(): void {
  displayVisibility.clear();
}

/**
 * The visibility the card's auto-merge line is judged by: the live read, reused for 60 seconds per repository so a card refreshing every 10 seconds does not spend the installation's GitHub calls.
 * Only a definite answer is kept; a failed, absent or unknown read is never cached (and reads as "unknown", which clamps), so the next refresh asks again.
 */
async function readDisplayVisibility(read: ActivityCtx['repoVisibility'], accountId: string, repoId: string, now: number = Date.now()): Promise<ClampVisibility> {
  if (read === undefined) return 'unknown';
  const key = `${accountId}:${repoId}`;
  const hit = displayVisibility.get(key);
  if (hit !== undefined && hit.expires > now) return hit.visibility;
  const visibility = await read(accountId, repoId).catch((): ClampVisibility => 'unknown');
  if (visibility === 'private' || visibility === 'public') displayVisibility.set(key, { visibility, expires: now + DISPLAY_VISIBILITY_TTL_MS });
  else displayVisibility.delete(key);
  return visibility;
}

/** The fixed codes the stage driver records when "Check the build" could not decide, and the sentence the card shows for each. */
const CHECK_FAILED_SENTENCES: Readonly<Record<string, string>> = Object.freeze({
  [CHECK_NOT_RUN_SANDBOX]: CHECK_NOT_RUN_SANDBOX_SENTENCE,
  check_build_unavailable: "Couldn't check the build right now. Try again in a moment.",
  check_build_ambiguous: 'More than one open pull request matches this issue\'s branch, so the build could not be checked. Close the extra one and try again.',
  // Build again, at Needs a person: the same sentence family, shown on that stage instead (see below).
  rebuild_pr_open: 'A pull request is still open for this issue\'s branch, so the build was not started again. Close that pull request on GitHub, then press Build again.',
  rebuild_check_unavailable: 'Couldn\'t check for an open pull request just now, so the build was not started again. Try again in a moment.',
});

/**
 * D#6 FU-CHECK-CROSS-SIDE-BRANCH: the driver stops (kind `stopped`) a check fix round could not start because the branch to continue is unknown, and the sentence the
 * card shows at Needs a person. Fixed text: the stop carries a code, never a branch name or an error.
 */
export const CHECK_FIX_BRANCH_STOP_CODE = 'build_check_fix_branch_unknown';
export const CHECK_FIX_BRANCH_SENTENCE =
  "The build's check failed, and its fix round could not start because the cloud could not confirm which branch to continue. Nothing was changed. Close or fix the pull request on GitHub, then press Build again.";

export { BUILD_REPORT_MISSING_SENTENCE, BUILD_REPORT_MISSING_STOP_CODE, FIX_REPORT_MISSING_SENTENCE, FIX_REPORT_MISSING_STOP_CODE };

/**
 * The review stops of a cloud-verified pull request (D#6 R5b-2a, R5b-2b-i), shown while the item sits at a pull-request stage. Each carries the KEY of
 * its sentence out of @fx/core (as the file-list notices do); the words are written once, in the runner protocol's copy, and the api route fills them in.
 */
export const REVIEW_STOP_COPY_KEY = Object.freeze({
  review_key_missing: 'reviewKeyMissing',
  review_quiet_period_unsettled: 'reviewQuietUnsettled',
  review_round_cap: 'reviewRoundCap',
  review_compute_cap: 'reviewComputeCap',
} as const);

/** The reviewers by the code a driver event carries for them, as the sentence names them. */
const REVIEWER_NAMES: Readonly<Record<string, string>> = Object.freeze({ code_reviewer: 'code reviewer', acceptance_tester: 'acceptance tester', security_reviewer: 'security reviewer', debater: 'debater' });
/** How a reviewer's last run ended, by its fixed code, as the sentence says it. A code not listed reads as the last entry's words. */
const NO_VERDICT_ENDS: Readonly<Record<string, string>> = Object.freeze({
  resource_limit: 'it was stopped at its memory limit',
  wait_timeout: 'it ran out of time',
  timed_out: 'it ran out of time',
  wall_clock_limit: 'it ran out of time',
  cancelled: 'its run was cancelled',
  runner_lost: 'the runner lost contact with it',
  agent_failed: 'its agent stopped before it finished',
  turn_limit: 'it was stopped at the turn limit',
  succeeded: 'it finished without giving a verdict',
  empty_agent_output: 'it finished without giving a verdict',
  no_verdict: 'it finished without giving a verdict',
  review_diff_unavailable: 'the change could not be shown against its base branch',
});

/**
 * The notice for an item a reviewer could not finish (`escalated` with code `reviewer_no_verdict`; reasons: role, end, per reviewer). It never says changes were
 * requested: none were. Null when the reasons name no reviewer this sentence knows.
 */
export function reviewerNoVerdictSentence(reasons: readonly string[], storedNote?: unknown, install?: InstallNote): string | null {
  const key = reasons[0] ?? '';
  const name = Object.hasOwn(REVIEWER_NAMES, key) ? REVIEWER_NAMES[key] : undefined;
  if (name === undefined) return null;
  // A project that can never be installed: no model was run, and running the reviewer again would change nothing.
  const cause = depsCauseOf(reasons);
  if (cause !== undefined && afterModelCause(cause)) return `The ${name}'s answer does not count: ${DEPS_CAUSE_WORDS[cause]}. No changes were requested. ${depsCauseHelp(cause)}`;
  if (cause !== undefined) return `The ${name} did not review this pull request: ${depsCauseWords(cause, install?.host)}. No model was run for it and no changes were requested. ${depsCauseHelp(cause)}`;
  // A pass the platform did not count: the person is told what failed and what to do about it, not only that there is no verdict.
  if (reasons[1] === 'deps_install_failed' && install?.serverDown === true) {
    return `The ${name}'s pass did not count: the project's dependencies did not install where it ran, so it may not have run the project. ${DEPS_SERVER_DOWN_WORDS} No changes were requested. An owner or admin can press Continue the review for this item on the Needs you page. Or review it yourself and merge or close it on GitHub.`;
  }
  if (reasons[1] === 'deps_install_failed' || reasons[1] === 'deps_install_unknown') {
    const what = reasons[1] === 'deps_install_failed' ? "the project's dependencies did not install where it ran" : 'we could not tell whether the project was installed where it ran';
    return `The ${name}'s pass did not count: ${what}, so it may not have run the project. It was tried again and still gave no verdict that counts. No changes were requested. The platform did not record why: check that a clean install from the committed lockfile works with only the public package registry. On a local runner, its terminal names the cause; if the registry is not allowed there, add registry.npmjs.org to .fulcrumaxe/runner-sandbox.json and have an owner or admin approve it under Sandbox allowances in the Repos app. Then an owner or admin can press Continue the review for this item on the Needs you page. Or review it yourself and merge or close it on GitHub.`;
  }
  // What the review's runs noted, shown however the last of them ended: a finding the first run made is not lost because the second one was.
  const note = readReviewNote(storedNote);
  const list = (label: string, entries: readonly string[]): string =>
    entries.length > 0 ? ` ${label}: ${entries.slice(0, 10).map((e) => safeModelText(e, 200)).join('; ')}${entries.length > 10 ? `; and ${entries.length - 10} more` : ''}.` : '';
  const noted = note ? `${list('Found wrong so far', note.findings)}${list('Not checked', note.open)}${list('Checked', note.checked)}` : '';
  // Out of time on the review's last run: there is no third, so the person is told what was and was not looked at.
  // The same where the second run was lost for another reason and the first had left findings or open points: a new review would not see them, so none starts by itself.
  const timedOut = reasons[1] === 'time_limit';
  if (timedOut || noteLeftOpen(note)) {
    const how = timedOut ? 'ran out of time and was not run again' : 'did not finish: it was continued, the second run ended without a verdict, and it was not run again';
    return `The ${name} ${how}. Nothing passed and no verdict was recorded.${note ? noted : ' What it had checked was not recorded.'} An owner or admin can press Retry on the reviewer's run (the new run is given what was noted), then Continue the review for this item on the Needs you page, which counts its verdict. Continue the review by itself starts no other run after a review that was already continued. Or review it yourself and merge or close it on GitHub.`;
  }
  const end = reasons[1] !== undefined && Object.hasOwn(NO_VERDICT_ENDS, reasons[1]) ? NO_VERDICT_ENDS[reasons[1]] : 'its run ended without a verdict';
  // A run stopped at the turn limit is not started again, so the sentence does not speak of repeated tries.
  const tries = reasons[1] === 'turn_limit' ? ', so it was not run again' : ', every time it was tried';
  return `The ${name} could not finish reviewing this pull request: ${end}${tries}. No verdict was recorded and no changes were requested.${noted} An owner or admin can press Continue the review for this item on the Needs you page; a reviewer you retried is counted then if it gave a verdict. Or review it yourself and merge or close it on GitHub.`;
}

/** The card's sentence when this stop is for a fixed install cause, else null. Such an item gets no button and no new review: it would end the same way. */
export const fixedCauseSentence = (code: string | null, reasons: readonly string[], install?: InstallNote): string | null =>
  code === 'reviewer_no_verdict' && depsCauseOf(reasons) !== undefined ? reviewerNoVerdictSentence(reasons, undefined, install) : null;

/**
 * The notice for an item a reviewer could not verify here (`escalated` with code `reviewer_unverifiable`; reasons: the roles). It lists each criterion the reviewer
 * could not check and why, from the reviewer's own stored envelope (model text: redacted, bounded, shown as text only), and says no changes were requested.
 * Null when the reasons name no reviewer this sentence knows, or the run holds no usable list.
 */
export function reviewerUnverifiableSentence(reasons: readonly string[], stored: unknown): string | null {
  const key = reasons[0] ?? '';
  const name = Object.hasOwn(REVIEWER_NAMES, key) ? REVIEWER_NAMES[key] : undefined;
  const items = readUnverifiable(stored);
  if (name === undefined) return null;
  // A continued review that left points open. Said as what it is: not a verdict, and no button stands in for the check.
  if (reasons.includes(REVIEW_INCOMPLETE)) {
    return capText([
      `The ${name} did not finish this review: it was continued, and these points were not checked. Nothing passes and no fix was started. A person needs to check ${items.length === 1 ? 'it' : 'them'}, then merge or close the pull request on GitHub, or press Request changes on its card.`,
      ...(reasons.includes('environment_failure') ? ['A reviewer also could not run the tests where it ran.'] : []),
      ...items.map((item, i) => `${i + 1}. ${safeModelText(item.criterion, 300)}`),
    ].join('\n'), 3500);
  }
  const differs =(role: string): boolean => reasons.includes(`${role}_differs`);
  // Every other reviewer that could not check is said too: the list shown is one run's, and nobody may merge thinking it is all. Said before the list, so a long one cannot cut it off.
  const others = reasons.slice(1).flatMap((role) => (!Object.hasOwn(REVIEWER_NAMES, role) ? [] : [differs(role)
    ? `The ${REVIEWER_NAMES[role]} also gave two different verdicts in this review. Nothing listed here covers that: check the change itself too.`
    : `The ${REVIEWER_NAMES[role]} also could not check something, and it is not listed here. Check the change for that too.`]));
  const withOthers = (first: string): string => [first, ...others].join('\n');
  // A run whose verdicts differ carries no list.
  if (differs(key)) return withOthers(`The ${name} gave two different verdicts in one review, so nothing was counted as a pass. A person needs to check the change, then merge or close the pull request on GitHub.`);
  if (items.length === 0) return withOthers(`The ${name} could not check something and gave no list of it that can be read, so no changes were requested and nothing was sent back to the builder. A person needs to check the change, then merge or close the pull request on GitHub.`);
  const lines = items.map((item, i) => {
    const criterion = safeModelText(item.criterion, 300);
    const reason = safeModelText(item.reason, 300);
    return `${i + 1}. ${criterion}${reason === '' ? '' : ` (could not verify because: ${reason})`}`;
  });
  const unread = Array.isArray(stored) ? stored.filter((entry) => readUnverifiable([entry]).length === 0).length : 0;
  // Both counts are said before the list, so a long list cannot cut them off.
  const cut = (Array.isArray(stored) ? stored.length - unread : 0) - items.length;
  const notShown = [
    ...(unread > 0 ? [unread === 1 ? 'One entry of the list could not be read.' : `${unread} entries of the list could not be read.`] : []),
    ...(cut > 0 ? [cut === 1 ? 'One more entry is on the list and not shown here.' : `${cut} more entries are on the list and not shown here.`] : []),
  ];
  const it = items.length === 1 && unread === 0 && cut === 0 ? 'it' : 'them';
  const why = noCoverSentence(reasons);
  return capText([
    `The ${name} could not verify ${items.length === 1 ? 'this criterion' : 'these criteria'} where it ran, so no changes were requested and nothing was sent back to the builder. ${why === null ? '' : `${why} `}${why === null ? `A person needs to verify ${it}, then merge or close the pull request on GitHub:` : `Once the tests have run on the pull request, press Continue the review on the Needs you page, or verify ${it} yourself:`}`,
    ...others,
    ...notShown,
    ...lines,
  ].join('\n'), 3500);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;
/** A stored `memory_limit_bytes` as a number: digits only (no sign, point or exponent), at most 13 of them, so it is a safe integer. Anything else is null; the protocol's words check the range. */
const memoryLimitOf = (raw: string | null): number | null => (raw !== null && /^[1-9][0-9]{0,12}$/.test(raw) ? Number(raw) : null);
/** A shell command line as stored: printable, one line, no control characters. */
const COMMAND_RE = /^[^\u0000-\u001f\u007f]{1,200}$/;

/**
 * D#6 C42-3 (gap G9): the pull request number the cloud's `done` recorded for a runner executor run, on the `run.status_changed` event the verdict move
 * writes (`viaRunnerDone`, `prNumber`). The cloud opened that pull request itself, so it outranks the agent's own envelope. Only a runner run has one;
 * for any other run this is NULL and the old rule stands. A SELECT-list item for a query over `agent_runs` (unaliased).
 */
export const RUNNER_VERDICT_PR_SQL = `(SELECT CASE WHEN e.payload->>'prNumber' ~ '^[0-9]{1,9}$' THEN e.payload->>'prNumber' END
    FROM run_events e WHERE agent_runs.runtime = 'runner' AND agent_runs.role = 'executor' AND e.run_id = agent_runs.id
     AND e.kind = 'run.status_changed' AND e.payload->>'viaRunnerDone' = 'true' AND e.payload ? 'prNumber'
    ORDER BY e.seq DESC LIMIT 1)`;

/** The fields a runner run adds to its row (none for any other run, so a sandbox run reads exactly as before). */
export function runnerFields(r: { runtime: string; status: string; lease_expires_at: Date | null; runner_usage_json: unknown }): Pick<ActivityRun, 'runner_usage' | 'runner_usage_state' | 'runner_usage_note' | 'runner_checked_in_at'> {
  const usage = toRunnerUsage(r.runtime, r.runner_usage_json);
  const state = runnerUsageStateOf(r.runtime, r.status, usage);
  if (usage === undefined || state === null) return {};
  return { runner_usage: usage, runner_usage_state: state.state, runner_usage_note: state.note, runner_checked_in_at: runnerCheckedInAt(r.status, r.lease_expires_at) };
}

/** When the runner last checked in, for a live runner run: its lease expiry less the lease length. Null once the run has ended (or before a runner holds it). */
export function runnerCheckedInAt(status: string, leaseExpiresAt: Date | null): string | null {
  return status === 'running' && leaseExpiresAt !== null ? new Date(leaseExpiresAt.getTime() - RUNNER_LEASE_SECONDS_READ * 1000).toISOString() : null;
}

/** `text` cut to `max` characters, ending in an ellipsis when it was cut. */
/** Each reviewer's newest finished run on a head (null: the newest head reviewed), for the notices that quote what they objected to. */
async function reviewerObjections(client: Pick<PoolClient, 'query'>, workItemId: string, headSha: string | null): Promise<Objection[]> {
  const { rows } = await client.query<Objection>(
    `SELECT DISTINCT ON (e.reasons[1]) e.reasons[1] AS role, r.envelope
       FROM work_item_driver_events e JOIN agent_runs r ON r.id = e.run_id AND r.work_item_id = e.work_item_id AND r.status = 'succeeded'
      WHERE e.work_item_id = $1::uuid AND e.kind = 'review_started'
        AND e.head_sha = COALESCE($2::text, (SELECT k.head_sha FROM work_item_driver_events k WHERE k.work_item_id = $1::uuid AND k.kind = 'review_started' ORDER BY k.seq DESC LIMIT 1))
      ORDER BY e.reasons[1], e.seq DESC`,
    [workItemId, headSha],
  );
  return rows;
}

/**
 * Model text leaving the API: credential shapes are redacted (CWE-532/200: a run's summary or a PM's reason can quote a
 * token it saw), then the text is cut. Redacting first means a cut can never leave half of a token behind.
 */
export function safeModelText(text: string | null | undefined, max: number): string {
  return capText(redactText(typeof text === 'string' ? text : '', []), max);
}

export function capText(text: string | null | undefined, max: number): string {
  const t = typeof text === 'string' ? text : '';
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * Like {@link capText}, but cuts by code points (`Array.from`), not UTF-16 units: a close reason is validated against
 * `CLOSE_REASON_MAX` in code points (packages/core/src/work-items/operatorMoves.ts), so cutting it back by `.length`
 * can split a surrogate pair (an emoji) in half.
 */
export function capTextCodePoints(text: string | null | undefined, max: number): string {
  const t = typeof text === 'string' ? text : '';
  const chars = Array.from(t);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : t;
}

function safeModelTextCodePoints(text: string | null | undefined, max: number): string {
  return capTextCodePoints(redactText(typeof text === 'string' ? text : '', []), max);
}

function codeOrNull(value: unknown): string | null {
  return typeof value === 'string' && CODE_RE.test(value) ? value : null;
}

/** The fixed codes a performer recorded in a run-action outcome. Anything that is not a plain code is dropped. */
export function readOutcomeCodes(outcome: unknown): { result: string | null; reasons: string[] } {
  if (outcome === null || typeof outcome !== 'object' || Array.isArray(outcome)) return { result: null, reasons: [] };
  const o = outcome as Record<string, unknown>;
  const reasons = Array.isArray(o.reasons)
    ? o.reasons.map(codeOrNull).filter((c): c is string => c !== null).slice(0, ACTIVITY_LIMITS.maxReasons)
    : [];
  return { result: codeOrNull(o.outcome) ?? codeOrNull(o.advance), reasons };
}

/** The stops of an update of the public pull request that finished the item's round: drawn as what happened, never as a failed build. */
const PUBLIC_UPDATE_STOP_CODES: readonly string[] = [REPUBLISH_TIP_MOVED, REPUBLISH_REPLACE_TIP_MOVED, REPUBLISH_PAIRING_OFF, REPUBLISH_PR_CLOSED, REPUBLISH_PR_MERGED];

/** The fixed sentence of the newest "public PR closed / already merged" stop of an item, or null. */
async function readPublicPrStop(client: PoolClient, workItemId: string): Promise<string | null> {
  const { rows } = await client.query<{ code: string }>(
    "SELECT code FROM work_item_driver_events WHERE work_item_id = $1::uuid AND kind = 'escalated' AND code = ANY($2::text[]) ORDER BY seq DESC LIMIT 1",
    [workItemId, [REPUBLISH_PR_CLOSED, REPUBLISH_PR_MERGED]],
  );
  const code = rows[0]?.code;
  return code !== undefined && Object.hasOwn(FIX_ROUND_STOP_SENTENCE, code) ? FIX_ROUND_STOP_SENTENCE[code]! : null;
}

/**
 * The activity lines of the given runs (at most `maxEventsPerRun` newest recorded events each, oldest first in each
 * list), read in one bounded query. This is the ONE place a stored command line is checked and turned into
 * "Ran: ..." / "Ran tests: ...": the Pipeline detail and the Runs detail both read their lines through here, so what
 * is shown cannot differ between them. `capped` holds the runs that had more events than were read. Must run inside
 * a `withTenant` transaction.
 */
export async function readRunLines(
  client: PoolClient,
  runIds: string[],
): Promise<{ linesByRun: Map<string, ActivityLine[]>; capped: Set<string> }> {
  const linesByRun = new Map<string, ActivityLine[]>();
  const capped = new Set<string>();
  if (runIds.length === 0) return { linesByRun, capped };
  // One bounded query for every run's recorded events (newest per run), only the fields the feed reads.
  const eventsByRun = new Map<string, Array<{ seq: number; kind: string; at: Date; fields: Record<string, string | null> }>>();
  const commandBySeq = new Map<string, string>();
  const endedBySeq = new Map<string, RunEndedWhy>();
  const ev = await client.query<{
    run_id: string;
    seq: string;
    kind: string;
    created_at: Date;
    tool: string | null;
    path: string | null;
    pattern: string | null;
    stage: string | null;
    to: string | null;
    command: string | null;
    type: string | null;
    reason: string | null;
    detail: string | null;
    size_mb: string | null;
    memory_limit_bytes: string | null;
    reset_at: string | null;
    handoff_state: string | null;
    handoff_branch: string | null;
    widened_text: string | null;
  }>(
    // D#6 C42-3: besides the progress kinds, a runner run's own states: the `runner.waiting` notice and the three `runner.event` types that say
    // where the run stands. A `runner.event` of any other type (a tool use can be 2,000 per run) is not selected, so it cannot crowd the newest rows out.
    `SELECT e.run_id, e.seq, e.kind, e.created_at, e.tool, e.path, e.pattern, e.stage, e."to", e.command, e.type, e.reason, e.detail, e.size_mb, e.memory_limit_bytes, e.reset_at, e.handoff_state, e.handoff_branch, e.widened_text
       FROM unnest($1::uuid[]) AS r(id)
      CROSS JOIN LATERAL (
        SELECT run_id, seq, kind, created_at,
               left(payload->>'tool', 32) AS tool, left(payload->>'path', 200) AS path, left(payload->>'pattern', 200) AS pattern,
               left(payload->>'stage', 32) AS stage, left(payload->>'to', 32) AS "to", left(payload->>'command', 201) AS command,
               CASE WHEN kind = $5::text THEN left(payload->>'type', 32) END AS type, CASE WHEN kind = $5::text THEN left(payload->>'reason', 64) END AS reason,
               CASE WHEN kind = $5::text THEN left(payload->>'detail', 64) END AS detail, CASE WHEN kind = $5::text THEN left(payload->>'size_mb', 6) END AS size_mb,
               CASE WHEN kind = $5::text THEN left(payload->>'memory_limit_bytes', 14) END AS memory_limit_bytes,
               CASE WHEN kind = $5::text THEN left(payload->>'reset_at', 40) END AS reset_at,
               CASE WHEN kind = $7::text THEN left(payload->>'state', 32) END AS handoff_state, CASE WHEN kind = $7::text THEN left(payload->>'branch', 80) END AS handoff_branch,
               CASE WHEN kind IN ($8::text, $9::text, $10::text, $11::text, $12::text) THEN left(payload->>'text', 700) END AS widened_text
          FROM run_events
         WHERE run_id = r.id
           AND (kind = ANY($2::text[]) OR kind = $4::text OR kind = $7::text OR kind = $8::text OR kind = $9::text OR kind = $10::text OR kind = $11::text OR kind = $12::text OR (kind = $5::text AND payload->>'type' = ANY($6::text[])))
         ORDER BY seq DESC LIMIT $3::int
      ) e`,
    [runIds, [...PROGRESS_EVENT_KINDS], ACTIVITY_LIMITS.maxEventsPerRun, RUNNER_WAITING_KIND, RUNNER_EVENT_KIND, [...RUNNER_STATE_TYPES], HANDOFF_KIND, SCOPE_WIDENED_EVENT, WORKSPACE_REPLACED_EVENT, OWN_CHECK_EVENT, BEHAVIOUR_RUNS_EVENT, TREE_CHANGED_EVENT],
  );
  for (const e of ev.rows) {
    const list = eventsByRun.get(e.run_id) ?? [];
    list.push({ seq: Number(e.seq), kind: e.kind, at: e.created_at, fields: { tool: e.tool, path: e.path, pattern: e.pattern, stage: e.stage, to: e.to, type: e.type, reason: e.reason, detail: e.detail, size_mb: e.size_mb, reset_at: e.reset_at, handoff_state: e.handoff_state, handoff_branch: e.handoff_branch, widened_text: e.widened_text } });
    if (e.kind === RUNNER_EVENT_KIND && e.type === 'run_ended' && e.reason !== null && CODE_RE.test(e.reason)) {
      const size = e.size_mb !== null && /^[0-9]{1,6}$/.test(e.size_mb) ? Number(e.size_mb) : null;
      endedBySeq.set(`${e.run_id}:${Number(e.seq)}`, { reason: e.reason, detail: e.detail !== null && CODE_RE.test(e.detail) ? e.detail : null, size_mb: size, memory_limit_bytes: memoryLimitOf(e.memory_limit_bytes) });
    }
    eventsByRun.set(e.run_id, list);
    if (e.command !== null && e.kind === 'agent.activity' && COMMAND_RE.test(e.command) && commandIsClean(e.command)) {
      commandBySeq.set(`${e.run_id}:${Number(e.seq)}`, `${e.tool === 'test' ? 'Ran tests' : 'Ran'}: ${e.command}`);
    }
  }
  for (const id of runIds) {
    const evs = eventsByRun.get(id) ?? [];
    if (evs.length >= ACTIVITY_LIMITS.maxEventsPerRun) capped.add(id);
    // Bug 150: a widening of the build's file list is a plain line of its own, in the order it happened (its text is written by the platform from validated paths; nothing else is shown for it).
    // A replaced workspace, the builder's own check and the run of the tester's named tests are the same kind of line: a sentence written by the platform.
    const widened = evs.filter((e) => (e.kind === SCOPE_WIDENED_EVENT || e.kind === WORKSPACE_REPLACED_EVENT || e.kind === OWN_CHECK_EVENT || e.kind === BEHAVIOUR_RUNS_EVENT || e.kind === TREE_CHANGED_EVENT) && e.fields.widened_text).map((e) => ({ seq: e.seq, at: e.at.toISOString(), text: e.fields.widened_text! }));
    linesByRun.set(
      id,
      [...buildFeed(evs, null), ...widened]
        .sort((a, b) => a.seq - b.seq)
        .map((l) => {
          const ended = endedBySeq.get(`${id}:${l.seq}`);
          return { at: l.at, text: commandBySeq.get(`${id}:${l.seq}`) ?? l.text, ...(ended ? { ended } : {}) };
        }),
    );
  }
  return { linesByRun, capped };
}

/**
 * D#7 DP11c: the newest fixed code a refused or failed resume left on the item, while it still counts: no run of the item is live, and no executor run was made
 * after the refusal (a person's Approve or Build again, or a resume that went through, ends it). Null when there is none.
 */
async function readResumeRefusal(client: PoolClient, workItemId: string): Promise<string | null> {
  const row = (
    await client.query<{ code: string | null }>(
      `SELECT e.code FROM work_item_driver_events e
        WHERE e.work_item_id = $1::uuid AND e.kind = 'resume_refused'
          AND e.created_at > COALESCE((SELECT max(r.created_at) FROM agent_runs r WHERE r.work_item_id = $1::uuid AND r.role = 'executor'), '-infinity'::timestamptz)
          AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.work_item_id = $1::uuid AND r.status NOT IN ('succeeded', 'failed', 'timed_out', 'killed_spend', 'refused_spend', 'cancelled'))
        ORDER BY e.seq DESC LIMIT 1`,
      [workItemId],
    )
  ).rows[0];
  return row?.code != null && CODE_RE.test(row.code) ? row.code : null;
}

/**
 * The newest short-Spec refusal code of an item still at Triaged: a `stopped` event recorded after its latest move into Triaged, with no run live. A code outside
 * LIGHT_SPEC_REFUSAL_CODES reads as `refused` (the app then shows its generic sentence). Null when there is none.
 */
async function readSpecRefusal(client: PoolClient, workItemId: string): Promise<string | null> {
  const row = (
    await client.query<{ code: string | null }>(
      `SELECT x.code FROM (
          SELECT e.code, e.created_at FROM work_item_driver_events e
           WHERE e.work_item_id = $1::uuid AND e.kind = 'stopped' AND e.code IS NOT NULL AND e.code <> 'not_feasible' AND e.dedupe_key LIKE 'light:%'
          UNION ALL
          -- The Spec writer's run itself failed with a fixed code of the run layer (no output, or the repository could not be copied): no step wrote a stop for it.
          SELECT v.payload->>'failureReason' AS code, v.created_at FROM agent_runs a
            JOIN run_events v ON v.account_id = a.account_id AND v.run_id = a.id AND v.kind = 'run.status_changed' AND v.payload->>'to' = 'failed'
           WHERE a.work_item_id = $1::uuid AND a.role = 'project-manager' AND a.status = 'failed' AND v.payload->>'failureReason' = ANY($2::text[])
        ) x
        WHERE x.created_at > COALESCE((SELECT max(t.created_at) FROM work_item_transitions t WHERE t.work_item_id = $1::uuid AND t.to_stage = 'triaged'), '-infinity'::timestamptz)
          AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.work_item_id = $1::uuid AND r.status NOT IN ('succeeded', 'failed', 'timed_out', 'killed_spend', 'refused_spend', 'cancelled'))
        ORDER BY x.created_at DESC LIMIT 1`,
      [workItemId, [...LIGHT_SPEC_RUN_FAILURE_CODES]],
    )
  ).rows[0];
  if (row?.code == null) return null;
  return LIGHT_SPEC_REFUSAL_CODES.includes(row.code) ? row.code : 'refused';
}

/**
 * SPEC-REFUSED-SILENT: the stop a first (panel) Spec leaves at Discussing when its file list could not be read: a `stopped` fact after the item's latest move into
 * Discussing, with nothing live. Fixed code only (the app owns the words); null when there is none, or the item is not at Discussing.
 */
async function readSpecListStop(client: PoolClient, workItemId: string, stage: string): Promise<string | null> {
  if (stage !== 'discussing') return null;
  const found = await client.query(
    `SELECT 1 FROM work_item_driver_events e
      WHERE e.work_item_id = $1::uuid AND e.kind = 'stopped' AND e.code = $2::text
        AND e.created_at > COALESCE((SELECT max(t.created_at) FROM work_item_transitions t WHERE t.work_item_id = $1::uuid AND t.to_stage = 'discussing'), '-infinity'::timestamptz)
        AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.work_item_id = $1::uuid AND r.status NOT IN ('succeeded', 'failed', 'timed_out', 'killed_spend', 'refused_spend', 'cancelled'))
      LIMIT 1`,
    [workItemId, SPEC_LIST_UNREADABLE_CODE],
  );
  return found.rowCount === 1 ? SPEC_LIST_UNREADABLE_CODE : null;
}

/** The card's sentence for an item whose newest move into Closed or Needs a person was a build that changed nothing; null for every other item. The reason is the agent's own, shown as text. */
async function readNoChangeStop(client: PoolClient, workItemId: string, stage: string): Promise<string | null> {
  if (stage !== 'closed' && stage !== 'needs_human') return null;
  const ref = (
    await client.query<{ source_ref: string | null }>(
      'SELECT source_ref FROM work_item_transitions WHERE work_item_id = $1::uuid AND to_stage = $2::text ORDER BY created_at DESC, id DESC LIMIT 1',
      [workItemId, stage],
    )
  ).rows[0]?.source_ref;
  const prefixes = stage === 'closed' ? [NO_CHANGE_CLOSE_REF_PREFIX, WAITS_CLOSE_REF_PREFIX] : [`build_failed:${NO_CHANGE_FAILURE_CODE}:`];
  const prefix = prefixes.find((p) => ref?.startsWith(p));
  if (!ref || prefix === undefined) return null;
  const run = ref.slice(prefix.length);
  const envelope = UUID_RE.test(run)
    ? (await client.query<{ envelope: unknown }>('SELECT envelope FROM agent_runs WHERE id = $1::uuid AND work_item_id = $2::uuid', [run, workItemId])).rows[0]?.envelope
    : null;
  const said = noChangeReason(envelope);
  const shown = said === null ? null : safeModelText(said, ACTIVITY_LIMITS.maxNoticeChars);
  return prefix === WAITS_CLOSE_REF_PREFIX ? waitsSentence(shown) : noChangeSentence(stage, shown);
}

/**
 * A request the pipeline retired in favour of its tracked item (a closed move sourced `superseded:<root>`). Returns the root's id when it is a work item of the
 * SAME account as this one, '' when the record names none that is (a malformed id, or one of another account: never linked), and null when the item was not retired so.
 */
async function readSupersededRoot(client: PoolClient, workItemId: string): Promise<string | null> {
  const t = (
    await client.query<{ root: string }>(
      `SELECT substr(source_ref, length('superseded:') + 1) AS root FROM work_item_transitions
        WHERE work_item_id = $1::uuid AND to_stage = 'closed' AND starts_with(source_ref, 'superseded:')
        ORDER BY created_at DESC, id DESC LIMIT 1`,
      [workItemId],
    )
  ).rows[0];
  if (!t) return null;
  if (!UUID_RE.test(t.root)) return '';
  const root = (
    await client.query<{ id: string }>(
      `SELECT r.id FROM work_items r JOIN work_items me ON me.account_id = r.account_id WHERE r.id = $1::uuid AND me.id = $2::uuid AND r.id <> me.id`,
      [t.root.toLowerCase(), workItemId],
    )
  ).rows[0];
  return root?.id ?? '';
}

/**
 * The item's review is parked for the runner's daily run limit (or a self-clearing refusal, below): its newest driver fact of any kind (the Spec notes of specApproval.ts aside) is the review's waiting fact with that code, and it is current.
 * Anything written after it (the reviewers started, a stop) ends the notice. `resetsAt` is the next UTC midnight after the fact, the boundary the runner counts days by.
 */
async function readReviewLimitWait(client: PoolClient, workItemId: string, stage: string, halted: boolean): Promise<ActivityNotice | null> {
  if (halted || !REVIEW_LIMIT_WAIT_STAGES.includes(stage)) return null;
  const fact = (
    await client.query<{ kind: string; stage: string | null; code: string | null; fresh: boolean; resets_at: Date }>(
      `SELECT e.kind, e.stage, e.code, (e.created_at > now() - make_interval(secs => $2::int)) AS fresh,
              ((date_trunc('day', e.created_at AT TIME ZONE 'UTC') + interval '1 day') AT TIME ZONE 'UTC') AS resets_at
         FROM work_item_driver_events e WHERE e.work_item_id = $1::uuid AND e.code IS DISTINCT FROM '${SPEC_NAMED_CODE}' AND e.code IS DISTINCT FROM '${SPEC_JUDGED_CODE}'
          -- A failed job of the app ends no wait while a sweep may still start the review (jobFailed.ts).
          AND (${notJobFailedSql('e.code')} OR ${jobFailuresSpentSql('e.account_id', 'e.work_item_id')})
        ORDER BY e.seq DESC LIMIT 1`,
      [workItemId, REVIEW_LIMIT_WAIT_FRESH_SECONDS],
    )
  ).rows[0];
  if (!fact || !fact.fresh || fact.kind !== 'stage_waiting' || fact.stage !== 'review' || fact.code === null) return null;
  if (REVIEW_SELF_CLEARING_WAIT_CODES.includes(fact.code)) return { kind: 'review_limit_wait', reason: fact.code };
  if (fact.code !== REVIEW_LIMIT_WAIT_CODE) return null;
  return { kind: 'review_limit_wait', reason: '', resetsAt: fact.resets_at.toISOString() };
}

/**
 * The item stands on an open spending question: its own, or the one asked on its parent for the limit they share. Derived from that question, so it goes with it.
 * The figure is the one on the question's own button, and the newest question wins. A limit only this item draws on: that figure is enough. A limit others draw
 * on can be used up further before anyone answers, so there it is not promised. Fixed words and a figure; everyone who may open the card may see the item's spend.
 */
async function readSpendWaitNotice(client: PoolClient, workItemId: string, stage: string, halted: boolean): Promise<ActivityNotice | null> {
  if (halted || (TERMINAL_WORK_ITEM_STAGES as readonly string[]).includes(stage)) return null;
  const { rows } = await client.query<{ label: string | null; shared: boolean; weekly: boolean }>(
    `SELECT (SELECT o->>'label' FROM jsonb_array_elements(a.options) o WHERE o->>'id' = $2) AS label,
            EXISTS (SELECT 1 FROM work_items x WHERE x.envelope_id = q.envelope_id AND x.id <> q.id) AS shared,
            EXISTS (SELECT 1 FROM approval_envelopes v WHERE v.id = q.envelope_id AND v.scope = 'weekly_autostart') AS weekly
       FROM work_items w
       JOIN decision_asks a ON a.account_id = w.account_id AND (a.work_item_id = w.id OR (w.planned_pr_key IS NOT NULL AND a.work_item_id = w.parent_id))
       JOIN work_items q ON q.account_id = a.account_id AND q.id = a.work_item_id
      WHERE w.id = $1::uuid AND (q.id = w.id OR q.envelope_id = w.envelope_id) AND a.decision_type = 'spend_past_envelope' AND a.state IN ('open', 'overdue')
        AND NOT ${estimateOnlyAskSql('a')} AND NOT ${raisedPastAskSql('a')}
      ORDER BY a.raised_at DESC, a.id DESC LIMIT 1`,
    [workItemId, ENVELOPE_ASK_RAISE],
  );
  const usd = rows[0]?.label ? raiseLimitFromLabel(rows[0].label) : null;
  if (usd === null) return null;
  const figure = `$${usd.toFixed(2)}`;
  const reason = rows[0]!.weekly
    ? `This item is waiting: its next step does not fit the weekly auto-start limit, which an answer cannot raise. Raise it to at least ${figure} in Autonomy, then answer the question in Needs you. Other items draw on that limit too.`
    : rows[0]!.shared
      ? `This item is waiting: its next step does not fit its spend limit. The question in Needs you asks to raise it to ${figure}. Other items draw on this limit too, so more may be needed by the time it is answered.`
      : `This item is waiting: its next step does not fit its spend limit. A limit of ${figure} is enough. Answer the question in Needs you.`;
  return { kind: 'spend_wait', reason };
}

/**
 * D#483: an item at Spec ready or Needs a person whose build is waiting for a slot. The worker leaves one waiting fact (`stage_waiting`, stage `build`; `build_waiting`
 * before D#483 S5-k1b) on every ask of the wait, so the item is waiting while its LATEST such fact names a slot reason and is younger than three polls. A halted item
 * is not waiting. For a repository wait the holder is the oldest other item that holds a slot on the repository. Fixed codes and numbers only.
 */
async function readBuildWaitNotice(client: PoolClient, workItemId: string, stage: string, halted: boolean, repoId: string | null): Promise<ActivityNotice | null> {
  if ((stage !== 'spec_ready' && stage !== 'needs_human' && stage !== 'triaged') || halted) return null;
  const fact = (
    await client.query<{ code: string | null; fresh: boolean }>(
      `SELECT e.code, (e.created_at > now() - make_interval(secs => $2::int)) AS fresh FROM work_item_driver_events e
        WHERE e.work_item_id = $1::uuid AND e.kind IN ('build_waiting', 'stage_waiting') AND COALESCE(e.stage, 'build') = 'build'
        ORDER BY e.seq DESC LIMIT 1`,
      [workItemId, BUILD_WAIT_FRESH_SECONDS],
    )
  ).rows[0];
  if (!fact || !fact.fresh || fact.code === null || !BUILD_WAIT_NOTICE_CODES.includes(fact.code)) return null;
  const autoStart = await buildStartsByItself(client, workItemId);
  if (fact.code === 'waiting_for_build_slot_account' || repoId === null) return { kind: 'build_slot_wait', reason: fact.code, holder: null, autoStart };
  const holder = (
    await client.query<{ gh_number: string | null; stage: string }>(
      `SELECT h.gh_number, h.stage FROM work_items h
        WHERE h.repo_id = $2::uuid AND h.id <> $1::uuid AND ${holdsSlotSql('h', '$3::text[]')}
          AND h.account_id = (SELECT account_id FROM work_items WHERE id = $1::uuid)
        ORDER BY h.created_at ASC, h.id ASC LIMIT 1`,
      [workItemId, repoId, [...BUILD_SLOT_HOLDING_STAGES]],
    )
  ).rows[0];
  return { kind: 'build_slot_wait', reason: fact.code, holder: holder ? { issue_number: holder.gh_number === null ? null : Number(holder.gh_number), stage: holder.stage } : null, autoStart };
}

export { SPLIT_BUDGET_SHORT_CODE };

/**
 * Whether a split parent is waiting on the account's budget: its fact is there and it still has no spend limit and no planned-PR child. DERIVED from those rows, never
 * stamped: the first pass after the budget is raised makes the children and the notice goes by itself (a person's own Approve does the same).
 */
async function readSplitBudgetWait(client: PoolClient, workItemId: string, stage: string, halted: boolean): Promise<boolean> {
  if (stage !== 'spec_ready' || halted) return false;
  const found = await client.query(
    `SELECT 1 FROM work_items w
      WHERE w.id = $1::uuid AND w.envelope_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM work_items c WHERE c.parent_id = w.id AND c.planned_pr_key IS NOT NULL)
        AND EXISTS (SELECT 1 FROM work_item_driver_events e WHERE e.work_item_id = w.id AND e.kind = 'stopped' AND e.code = $2::text)`,
    [workItemId, SPLIT_BUDGET_SHORT_CODE],
  );
  return found.rowCount === 1;
}

/**
 * D#6 R4d-5b (C34 section 2): why an item at Spec ready or Needs a person cannot be built (or Re-spec'd) for want of a file list. Only while the newest unerased
 * Spec has no readable list (a Re-spec that succeeds publishes a version that has one, and the notice goes). The newest of two recorded facts since that Spec was
 * written wins: a Re-spec whose list could not be read (`respec_failed`), and a build refused for the missing list (`no_file_list`). A run that ended
 * `scope_unknown` with the detail `no_file_list` counts as the second one. Fixed codes only; nothing here is model text.
 */
async function readFileListNotice(
  client: PoolClient,
  workItemId: string,
  stage: string,
  spec: { created_at: Date; acceptance_files: unknown } | undefined,
): Promise<ActivityNotice | null> {
  if ((stage !== 'spec_ready' && stage !== 'needs_human') || !spec || parseAcceptanceScope(spec.acceptance_files).kind === 'known') return null;
  const ev = (
    await client.query<{ code: string | null }>(
      `SELECT e.code FROM work_item_driver_events e
        WHERE e.work_item_id = $1::uuid AND e.created_at > $2::timestamptz
          AND ((e.kind = 'stopped' AND e.code = 'respec_list_unreadable') OR (e.kind = 'build_refused' AND e.code = 'spec_has_no_file_list'))
        ORDER BY e.seq DESC LIMIT 1`,
      [workItemId, spec.created_at],
    )
  ).rows[0];
  if (ev?.code === 'respec_list_unreadable') return { kind: 'respec_failed', reason: FILE_LIST_NOTICE_COPY_KEY.respec_failed };
  if (ev?.code === 'spec_has_no_file_list') return { kind: 'no_file_list', reason: FILE_LIST_NOTICE_COPY_KEY.no_file_list };
  const run = await client.query(
    `SELECT 1 FROM run_events e
      WHERE e.run_id = (SELECT r.id FROM agent_runs r WHERE r.work_item_id = $1::uuid AND r.role = 'executor' ORDER BY r.created_at DESC, r.id DESC LIMIT 1)
        AND e.kind = 'run.status_changed' AND e.payload->>'to' = 'failed' AND e.payload->>'failureReason' = 'scope_unknown' AND e.payload->>'detail' = 'no_file_list'
      LIMIT 1`,
    [workItemId],
  );
  return run.rowCount === 1 ? { kind: 'no_file_list', reason: FILE_LIST_NOTICE_COPY_KEY.no_file_list } : null;
}

/**
 * D#598 P1f-5d-ui: what the branch cleanup of the item's current close left, as one fixed sentence. Keys are the outcomes `branch_cleanups.outcomes` records for a branch
 * (packages/worker/src/branchCleanup.ts: the delete outcomes, `no_installation`, `gave_up`) plus `retrying` for a row not yet final. A new outcome there needs a sentence here.
 */
export const BRANCH_CLEANUP_SENTENCE: Readonly<Record<string, string>> = Object.freeze({
  gave_up: 'Branch cleanup failed after several tries, so a branch the platform pushed may still be on GitHub.',
  head_changed: 'Branch cleanup left a branch in place because its latest commit is not the one the platform recorded.',
  protected: 'Branch cleanup left a branch in place because GitHub protects it.',
  default_branch: "Branch cleanup left a branch in place because it is the repository's default branch.",
  no_installation: 'Branch cleanup removed nothing because the GitHub App is no longer installed on the repository.',
  repo_gone: 'Branch cleanup removed nothing because the repository is no longer there.',
  // A branch that was already gone counts as removed (the sweep says the same), so both read alike.
  already_gone: 'Branch cleanup is done: the branches the platform pushed for this item were removed.',
  deleted: 'Branch cleanup is done: the branches the platform pushed for this item were removed.',
  retrying: 'Branch cleanup could not reach GitHub and will try again.',
});
/** The outcome that decides the sentence when an item had several branches: the worst one first. */
const BRANCH_CLEANUP_ORDER = ['gave_up', 'head_changed', 'protected', 'default_branch', 'no_installation', 'repo_gone', 'already_gone', 'deleted'] as const;

/** The cleanup of the item's CURRENT close (its newest move into a final stage), or null: not closed, or no cleanup row yet, or no branch outcome in it. Derived on this read, so a reopened item shows nothing. */
/** What has no working test, and what was left to another part of a split change: one line on the card. */
async function readNotShownAndLeft(client: PoolClient, accountId: string, workItemId: string): Promise<{ not_shown?: { sentence: string } }> {
  const sentence = [await readNotShownSentence(client, workItemId), await readLeftToPartsSentence(client, workItemId), await readClosingSentence(client, accountId, workItemId), await readOverlapWaitSentence(client, accountId, workItemId)].filter((s) => s !== null).join(' ');
  return sentence === '' ? {} : { not_shown: { sentence } };
}

async function readBranchCleanup(client: PoolClient, workItemId: string, stage: string): Promise<{ sentence: string } | null> {
  if (!['merged', 'closed_unmerged', 'closed'].includes(stage)) return null;
  const { rows } = await client.query<{ state: string; outcomes: Array<{ branch?: unknown; outcome?: unknown }> }>(
    `SELECT c.state, c.outcomes FROM branch_cleanups c
      WHERE c.work_item_id = $1::uuid AND c.transition_id IS NOT DISTINCT FROM
            (SELECT t.id FROM work_item_transitions t WHERE t.work_item_id = $1::uuid AND t.to_stage IN ('merged', 'closed_unmerged', 'closed') ORDER BY t.created_at DESC, t.id DESC LIMIT 1)`,
    [workItemId],
  );
  const row = rows[0];
  if (row === undefined) return null;
  if (row.state === 'retrying') return { sentence: BRANCH_CLEANUP_SENTENCE.retrying! };
  const seen = new Set(row.outcomes.filter((o) => typeof o.branch === 'string' && !o.branch.startsWith('pr:') && !o.branch.startsWith('issue:')).map((o) => o.outcome));
  const worst = BRANCH_CLEANUP_ORDER.find((k) => seen.has(k));
  return worst === undefined ? null : { sentence: BRANCH_CLEANUP_SENTENCE[worst]! };
}

/** What a person knows a recorded table's rows as. */
const CHANGED_THING: Readonly<Record<string, string>> = {
  account_notices: 'a notice', discussions: 'a discussion', discussion_revisions: 'a discussion', discussion_comments: 'a comment',
  work_items: 'an item', work_item_transitions: 'an item', work_item_corrections: 'a correction', context_rules: 'a pin or exclude rule', account_wallpapers: 'a wallpaper',
  onboarding_tracks: 'a track choice', account_interview_settings: 'the interview setting', interview_sessions: 'an interview',
};

/** What the newest check saved that was not put back: `left` given up on, `changed` left because someone else changed it meanwhile, `used` left because it has been used. */
type PutBack = { pending: boolean; left: string[]; changed?: string[]; used?: string[] };

/** D#6: what the newest check saved that is not back yet. Read from the record each time, so the card follows the sweep. Null when there is nothing. */
async function readPutBack(client: Parameters<typeof readItemVerify>[0], workItemId: string): Promise<PutBack | null> {
  const { rows } = await client.query<{ table_name: string; outcome: string | null }>(
    `SELECT DISTINCT c.table_name, c.outcome FROM verify_changes c
      WHERE c.op <> 'closed' AND (c.outcome IS NULL OR c.outcome LIKE 'left%') AND c.practice IS DISTINCT FROM 'made'
        AND c.run_id IN (SELECT x.id FROM (SELECT r.run_id, r.parts FROM verify_rows r WHERE r.work_item_id = $1::uuid ORDER BY r.attempt DESC, r.created_at DESC LIMIT 1) n
                          CROSS JOIN LATERAL (SELECT n.run_id AS id UNION ALL SELECT (p ->> 'run_id')::uuid FROM jsonb_array_elements(n.parts) p) x)`,
    [workItemId],
  );
  if (rows.length === 0) return null;
  const things = (outcome: string) => [...new Set(rows.filter((r) => r.outcome === outcome).map((r) => CHANGED_THING[r.table_name] ?? 'something it changed'))];
  const changed = things('left_changed');
  const used = things('left_in_use');
  return { pending: rows.some((r) => r.outcome === null), left: things('left_failed'), ...(changed.length > 0 ? { changed } : {}), ...(used.length > 0 ? { used } : {}) };
}

/** D#749: the item's verify section, with the newest attempt's journeys and steps beside it (read from the same rows; absent with the section). */
async function readVerifyWithDetail(client: Parameters<typeof readItemVerify>[0], workItemId: string, role: string | undefined) {
  const v = await readItemVerify(client, workItemId);
  if (v === null) return null;
  // The same people who may approve: an owner or admin. The route refuses anyone else; this only says whether the card offers the buttons.
  const person = v.person_check === undefined ? {} : { person_check: { ...v.person_check, can_answer: role === 'owner' || role === 'admin' } };
  const putBack = await readPutBack(client, workItemId);
  return { ...v, ...person, ...(putBack === null ? {} : { put_back: putBack }), attempt_detail: await readVerifyAttempt(client, workItemId) };
}

/** At Spec ready: the points of the newest Spec that a person will check. The whole body is read, so a long Spec is counted as the check will count it. */
async function readApprovalCheck(client: PoolClient, workItemId: string): Promise<Pick<WorkItemActivity, 'approval_check'>> {
  const { rows } = await client.query<{ body: string; execution_mode: string | null }>('SELECT s.body, r.execution_mode FROM spec_versions s JOIN work_items w ON w.id = s.work_item_id AND w.account_id = s.account_id LEFT JOIN repos r ON r.id = w.repo_id AND r.account_id = w.account_id WHERE s.work_item_id = $1::uuid AND s.erased_at IS NULL ORDER BY s.version DESC LIMIT 1', [workItemId]);
  const points = approvalPointsIn(rows[0]?.body ?? null, rows[0]?.execution_mode);
  // A Spec with no mark at all says nothing a person could check before the build.
  if (points.person.length === 0 && points.marked.every((p) => p.change === null)) return {};
  return {
    approval_check: {
      ...points,
      marked: points.marked.map((p) => ({ n: p.n, text: safeModelText(p.text, 300), mark: changeMarkWords(p.change), ...(p.yours === undefined ? {} : { note: YOURS_NOTES[p.yours] }) })),
      person: points.person.map((p) => ({ n: p.n, text: safeModelText(p.text, 300), why: p.why === null ? null : PERSON_WHY[p.why] })),
    },
  };
}

export async function getWorkItemActivity(ctx: ActivityCtx, workItemId: string): Promise<WorkItemActivity> {
  if (!UUID_RE.test(workItemId)) throw new NotFoundError(`work item ${workItemId} not found`);
  const { accountId, userId } = ctx.principal;
  // Read inside the transaction, used after it: the visibility read is a call out, so it never runs while the transaction is open.
  let clampRepoId: string | null = null;
  const read = await withTenant(ctx.pool, accountId, userId, async (client) => {
    const w = await client.query<{
      stage: string;
      discussion_id: string | null;
      gh_number: string | null;
      gh_owner: string | null;
      gh_name: string | null;
      auto_merge: boolean | null;
      halted: boolean;
      repo_id: string | null;
      follow_up: boolean;
    }>(
      `SELECT w.stage, w.halted_at IS NOT NULL AS halted, w.repo_id, (w.follow_up_id IS NOT NULL) AS follow_up, w.discussion_id, w.gh_number, r.gh_owner, r.gh_name,
              -- The merge gate's own rule (@fx/trust autoMergeAllowed): the JSON boolean true, and for external work also
              -- the JSON boolean false on blockExternalAutoMerge. A string "true" is not true. And the repository's merge dial
              -- (merge_after_reviews) must not say ask: both must allow, as in the gate. No row, or a "use the default" version, is act.
              ((r.settings->'autoMerge') = 'true'::jsonb
                AND (w.provenance = 'internal' OR (r.settings->'blockExternalAutoMerge') = 'false'::jsonb)
                AND NOT (COALESCE(d.disposition = 'ask' AND d.preset IS DISTINCT FROM 'default', false))) AS auto_merge
         FROM work_items w
         LEFT JOIN repos r ON r.account_id = w.account_id AND r.id = w.repo_id
         LEFT JOIN LATERAL (SELECT s.disposition, s.preset FROM decision_settings s WHERE s.repo_id = w.repo_id AND s.decision_type = 'merge_after_reviews' ORDER BY s.version DESC LIMIT 1) d ON true
        WHERE w.id = $1::uuid`,
      [workItemId],
    );
    const item = w.rows[0];
    if (!item) throw new NotFoundError(`work item ${workItemId} not found`);
    clampRepoId = item.auto_merge === true ? item.repo_id : null;

    // The newest comments, then put back in time order.
    const commentRows = item.discussion_id
      ? (
          await client.query<{ role: string | null; body: string; created_at: Date }>(
            `SELECT role, left(body, $2::int) AS body, created_at
               FROM discussion_comments
              WHERE discussion_id = $1::uuid AND system_signed = true AND deleted_at IS NULL AND erased_at IS NULL
                -- The CURRENT panel: after "Back to discussion" a new panel is asked, and the earlier one's comments (which stay in the
                -- record) would otherwise be read as its challenge round.
                AND created_at >= COALESCE((SELECT max(t.created_at) FROM work_item_transitions t WHERE t.work_item_id = $4::uuid AND t.to_stage = 'discussing' AND starts_with(t.source_ref, $5::text)), '-infinity'::timestamptz)
              ORDER BY created_at DESC, id DESC LIMIT $3::int`,
            [item.discussion_id, ACTIVITY_LIMITS.maxCommentChars + 1, ACTIVITY_LIMITS.maxComments + 1, workItemId, BACK_TO_DISCUSSION_REF_PREFIX],
          )
        ).rows
      : [];
    const commentsTruncated = commentRows.length > ACTIVITY_LIMITS.maxComments;
    const comments = commentRows.slice(0, ACTIVITY_LIMITS.maxComments).reverse();

    const specRow = (
      await client.query<{ version: number; body: string; created_at: Date; acceptance_files: unknown }>(
        `SELECT version, left(body, $2::int) AS body, created_at, frontmatter -> 'acceptance_files' AS acceptance_files FROM spec_versions
          WHERE work_item_id = $1::uuid AND erased_at IS NULL ORDER BY version DESC LIMIT 1`,
        [workItemId, ACTIVITY_LIMITS.maxSpecChars + 1],
      )
    ).rows[0];

    const runRows = (
      await client.query<{
        id: string;
        role: string;
        status: string;
        usd: string | null;
        created_at: Date;
        summary: string | null;
        pr_number: string | null;
        runtime: string;
        lease_expires_at: Date | null;
        runner_usage_json: unknown;
        refusal_reason: string | null;
      }>(
        `SELECT id, role, status, usd, created_at, left(envelope->>'summary', $2::int) AS summary, runtime, lease_expires_at, ${RUNNER_USAGE_COLUMN},
                ${REFUSAL_REASON_SQL},
                COALESCE(CASE WHEN role NOT IN ('executor', 'check-runner') THEN dispatch_pr_number::text END,
                         ${RUNNER_VERDICT_PR_SQL},
                         CASE WHEN envelope->>'pr_number' ~ '^[0-9]{1,9}$' THEN envelope->>'pr_number' END) AS pr_number
           FROM agent_runs WHERE work_item_id = $1::uuid ORDER BY created_at DESC, id DESC LIMIT $3::int`,
        [workItemId, ACTIVITY_LIMITS.maxSummaryChars + 1, ACTIVITY_LIMITS.maxRuns + 1],
      )
    ).rows;
    const runsTruncated = runRows.length > ACTIVITY_LIMITS.maxRuns;
    const shown = runRows.slice(0, ACTIVITY_LIMITS.maxRuns);

    const { linesByRun } = await readRunLines(client, shown.map((r) => r.id));

    // Run actions aimed at the item or at one of its runs.
    const stepRows = (
      await client.query<{ kind: string; state: string; error_code: string | null; outcome: unknown; created_at: Date; finished_at: Date | null }>(
        `SELECT kind, state, error_code, outcome, created_at, finished_at
           FROM run_action_requests
          WHERE target_id = $1::uuid OR target_id = ANY($2::uuid[])
          ORDER BY created_at DESC, id DESC LIMIT $3::int`,
        [workItemId, runRows.map((r) => r.id), ACTIVITY_LIMITS.maxSteps],
      )
    ).rows;

    const withPr = runRows.find((r) => r.pr_number !== null && Number(r.pr_number) > 0);
    const prNumber = withPr ? Number(withPr.pr_number) : null;

    // Why the pipeline stopped, read from what the runs stored. The newest short-Spec run that judged the request not
    // buildable counts only while no Spec was published after it (an edited issue approved again supersedes it).
    let notice: ActivityNotice | null = null;
    let resumeCode: string | null = null;
    let refusalCode: string | null = null;
    let publicPrStop: string | null = null;
    /** The fixed words of the stored refusal code behind a `republish_failed` stop; null keeps the generic sentence. */
    let republishReason: { text: string; terminal: boolean } | null = null;
    const pm = (
      await client.query<{ reason: string | null }>(
        `SELECT left(envelope->>'reason', $2::int) AS reason FROM agent_runs
          WHERE work_item_id = $1::uuid AND role = 'project-manager' AND (envelope->'feasible') = 'false'::jsonb
            AND NOT EXISTS (SELECT 1 FROM spec_versions s WHERE s.work_item_id = $1::uuid AND s.created_at > agent_runs.created_at)
          ORDER BY created_at DESC, id DESC LIMIT 1`,
        [workItemId, ACTIVITY_LIMITS.maxNoticeChars],
      )
    ).rows[0];
    const fileListNotice = await readFileListNotice(client, workItemId, item.stage, specRow);
    const waitNotice = pm || fileListNotice ? null : await readBuildWaitNotice(client, workItemId, item.stage, item.halted, item.repo_id);
    const splitBudgetWait = pm || fileListNotice || waitNotice ? false : await readSplitBudgetWait(client, workItemId, item.stage, item.halted);
    const reviewWait = pm || fileListNotice || waitNotice || splitBudgetWait ? null : await readReviewLimitWait(client, workItemId, item.stage, item.halted);
    const supersededRoot = item.stage === 'closed' ? await readSupersededRoot(client, workItemId) : null;
    const noChange = supersededRoot === null ? await readNoChangeStop(client, workItemId, item.stage) : null;
    const spendWait = await readSpendWaitNotice(client, workItemId, item.stage, item.halted);
    if (supersededRoot !== null) {
      notice = { kind: 'superseded', reason: supersededRoot };
    } else if (noChange !== null) {
      notice = { kind: 'no_change', reason: noChange };
    } else if (spendWait !== null) {
      notice = spendWait;
    } else if (pm) {
      // A follow-up child has no issue to edit, and its card shows a fixed sentence in place of the model's reason (D#483 S5-b2d-2b).
      notice = item.follow_up ? { kind: 'spec_refused', reason: 'follow_up_not_feasible' } : { kind: 'not_feasible', reason: safeModelText(pm.reason, ACTIVITY_LIMITS.maxNoticeChars) };
    } else if (fileListNotice) {
      notice = fileListNotice;
    } else if (waitNotice) {
      notice = waitNotice;
    } else if (splitBudgetWait) {
      // Not a stop: the children are made by themselves once the budget allows. The API route words it with the live numbers.
      notice = { kind: 'build_slot_wait', reason: SPLIT_BUDGET_SHORT_CODE, holder: null, autoStart: true };
    } else if (reviewWait) {
      notice = reviewWait;
    } else if (RESUME_REFUSAL_STAGES.includes(item.stage) && (resumeCode = await readResumeRefusal(client, workItemId)) !== null) {
      notice = { kind: 'resume_refused', reason: resumeCode };
    } else if (item.stage === 'triaged' && (refusalCode = await readSpecRefusal(client, workItemId)) !== null) {
      // A follow-up child has no issue to edit: every refusal but "too large" reads "approve again to retry" (D#483 S5-b2d-2b).
      notice = { kind: 'spec_refused', reason: item.follow_up && refusalCode !== 'follow_up_too_large' ? 'follow_up_spec_failed' : refusalCode };
    } else if (item.stage === 'discussing' && (refusalCode = await readSpecListStop(client, workItemId, item.stage)) !== null) {
      notice = { kind: 'spec_refused', reason: refusalCode };
    } else if ((item.stage === 'merged' || item.stage === 'closed_unmerged') && (publicPrStop = await readPublicPrStop(client, workItemId)) !== null) {
      // A fix round ended on a public pull request that was closed or merged on GitHub: the item cannot move, so the record of the stop is the notice (D#598 P1g-1).
      notice = { kind: 'public_update_stopped', reason: publicPrStop };
    } else if (item.stage === 'needs_human') {
      // Build again was pressed and the driver stopped before starting anything (an open pull request, or GitHub could not be asked):
      // the newest such stop since the item reached Needs a person, by a fixed code.
      const rebuildStop = (
        await client.query<{ code: string | null; reasons: string[] | null; run_id: string | null }>(
          `SELECT e.code, e.reasons, e.run_id FROM work_item_driver_events e
            WHERE e.work_item_id = $1::uuid AND e.kind IN ('stopped', 'escalated') AND e.code = ANY($2::text[])
              -- An escalation is written in the same transaction as the move to Needs a person, so its stamp equals the move's: it counts with >=, as the reviewer_no_verdict lookup below does. A stop is written after the move.
              AND CASE WHEN e.kind = 'escalated' THEN e.created_at >= COALESCE((SELECT max(t.created_at) FROM work_item_transitions t WHERE t.work_item_id = $1::uuid AND t.to_stage = 'needs_human'), '-infinity'::timestamptz)
                       ELSE e.created_at > COALESCE((SELECT max(t.created_at) FROM work_item_transitions t WHERE t.work_item_id = $1::uuid AND t.to_stage = 'needs_human'), '-infinity'::timestamptz) END
            ORDER BY e.seq DESC LIMIT 1`,
          [workItemId, [CHECK_NOT_RUN_SANDBOX, STACKED_MERGED_OFF_MAIN, 'rebuild_pr_open', 'rebuild_check_unavailable',CHECK_FIX_BRANCH_STOP_CODE, PUBLIC_BRANCH_MOVED, PUBLIC_HEAD_UNAVAILABLE, BASE_SYNC_CONFLICT, BASE_SYNC_UNAVAILABLE, REPUBLISH_BASE_MISSING, REPUBLISH_STACKED_UNSUPPORTED, REPUBLISH_STACK_PARENT_ENDED, REPUBLISH_STACK_PARENT_CLOSED, REPUBLISH_STACK_PARENT_OPEN, REPUBLISH_STACK_PARENT_OFF_MAIN, REPUBLISH_STACK_PARENT_NO_PULL_REQUEST, REPUBLISH_BRANCH_MOVED, REPUBLISH_FAILED, REPUBLISH_NO_CHANGE, REPUBLISH_PARTS_NOT_SHOWN, REPUBLISH_REPLACE_NO_CHANGE,REPUBLISH_REPLACE_FAILED, REPUBLISH_REPLACE_TIP_MOVED, REPUBLISH_TIP_MOVED, REPUBLISH_PAIRING_OFF, REPUBLISH_PR_CLOSED, REPUBLISH_PR_MERGED, CHECK_FAILED_OUTSIDE_CHANGE, CHECK_NOT_RUN_OUT_OF_SCOPE, SESSION_OVERWRITTEN, RUN_LIMIT_PARKED_STOP, MONTHLY_BUDGET_PARKED_STOP, FIX_CANNOT_IN_CODE, BUILD_REPORT_MISSING_STOP_CODE]],
        )
      ).rows[0];
      // The update of the public pull request was refused or failed: the newest finished attempt on the item's push record stored why, as a closed code. Only a code with fixed words is shown.
      if (rebuildStop?.code === REPUBLISH_FAILED) {
        const stored = (
          await client.query<{ outcome: string | null; refusals: PlaneRefusalEntry[] }>(
            `SELECT a.outcome, p.refusals FROM plane_push_attempts a JOIN plane_pushes p ON p.account_id = a.account_id AND p.id = a.plane_push_id
              WHERE p.work_item_id = $1::uuid AND a.finished_at IS NOT NULL ORDER BY a.created_at DESC, a.attempt_no DESC LIMIT 1`,
            [workItemId],
          )
        ).rows[0];
        republishReason = republishFailedReason(stored?.outcome);
        // A key in the update: the places are named, since a person has to take it out (no automatic round follows a refused update).
        const keys = stored?.outcome === 'scan_refused' ? stored.refusals.filter((r) => r.kind === KEY_REFUSAL_KIND) : [];
        if (republishReason !== null && keys.length > 0) {
          republishReason = { ...republishReason, text: `${republishReason.text}: ${scanRefusalPlaces(keys, false)}. ${KEY_ADVICE.replace(/\.$/, '')}` };
        }
      }
      // C88 section 3: a build parked at a run limit shows the fixed sentence of its refused_by (or "Needs your attention" for one this code does not know).
      const contStopSentence = continuationStopSentence(rebuildStop?.code, rebuildStop?.reasons);
      const rebuildSentence = rebuildStop?.code && Object.hasOwn(CHECK_FAILED_SENTENCES, rebuildStop.code) ? CHECK_FAILED_SENTENCES[rebuildStop.code] : undefined;
      const branchStop = rebuildStop?.code === CHECK_FIX_BRANCH_STOP_CODE || rebuildStop?.code === PUBLIC_BRANCH_MOVED || rebuildStop?.code === PUBLIC_HEAD_UNAVAILABLE || rebuildStop?.code === BASE_SYNC_CONFLICT || rebuildStop?.code === BASE_SYNC_UNAVAILABLE || rebuildStop?.code === REPUBLISH_BASE_MISSING || rebuildStop?.code === REPUBLISH_STACKED_UNSUPPORTED || rebuildStop?.code === REPUBLISH_STACK_PARENT_ENDED || rebuildStop?.code === REPUBLISH_STACK_PARENT_CLOSED || rebuildStop?.code === REPUBLISH_STACK_PARENT_OPEN || rebuildStop?.code === REPUBLISH_STACK_PARENT_OFF_MAIN || rebuildStop?.code === REPUBLISH_STACK_PARENT_NO_PULL_REQUEST || rebuildStop?.code === REPUBLISH_BRANCH_MOVED || rebuildStop?.code === REPUBLISH_FAILED || rebuildStop?.code === REPUBLISH_NO_CHANGE || rebuildStop?.code === REPUBLISH_PARTS_NOT_SHOWN ||rebuildStop?.code === REPUBLISH_REPLACE_NO_CHANGE || rebuildStop?.code === REPUBLISH_REPLACE_FAILED || rebuildStop?.code === REPUBLISH_REPLACE_TIP_MOVED || rebuildStop?.code === REPUBLISH_TIP_MOVED || rebuildStop?.code === REPUBLISH_PAIRING_OFF || rebuildStop?.code === REPUBLISH_PR_CLOSED || rebuildStop?.code === REPUBLISH_PR_MERGED || rebuildStop?.code === CHECK_FAILED_OUTSIDE_CHANGE || rebuildStop?.code === CHECK_NOT_RUN_OUT_OF_SCOPE || rebuildStop?.code === SESSION_OVERWRITTEN || rebuildStop?.code === FIX_CANNOT_IN_CODE || contStopSentence !== null;
      const fixCannot = rebuildStop?.code === FIX_CANNOT_IN_CODE
        ? fixCannotSentence((await client.query<{ envelope: unknown }>(`SELECT envelope FROM agent_runs WHERE id = $1::uuid AND work_item_id = $2::uuid`, [rebuildStop.run_id, workItemId])).rows[0]?.envelope, await reviewerObjections(client, workItemId, null))
        : null;
      // A reviewer that kept ending without a verdict handed the item over: the notice names it and how it ended, never the executor's summary.
      const noVerdict = rebuildSentence || branchStop
        ? undefined
        : (
            await client.query<{ reasons: string[]; run_id: string | null; install_host: string | null; server_down: boolean }>(
              `SELECT e.reasons, r.id AS run_id, ${depsHostSql('r.account_id', 'r.id')} AS install_host, ${depsServerDownSql('r.account_id', 'r.id')} AS server_down FROM work_item_driver_events e
                 LEFT JOIN agent_runs r ON r.id = e.run_id AND r.work_item_id = e.work_item_id
                WHERE e.work_item_id = $1::uuid AND e.kind = 'escalated' AND e.code = 'reviewer_no_verdict'
                  AND e.created_at >= COALESCE((SELECT max(t.created_at) FROM work_item_transitions t WHERE t.work_item_id = $1::uuid AND t.to_stage = 'needs_human'), '-infinity'::timestamptz)
                ORDER BY e.seq DESC LIMIT 1`,
              [workItemId],
            )
          ).rows[0];
      const noVerdictSentence = noVerdict ? reviewerNoVerdictSentence(noVerdict.reasons, noVerdict.run_id === null ? null : await readChainNote(client, noVerdict.run_id, true), { host: noVerdict.install_host, serverDown: noVerdict.server_down }) : null;
      // A reviewer that could not verify some criteria where it ran handed the item over: the NEWEST escalation since it reached Needs a person decides, and the
      // notice lists the criteria and why from that reviewer's own stored run, never the executor's summary.
      const newestEscalation = rebuildSentence || branchStop
        ? undefined
        : (
            await client.query<{ code: string | null; reasons: string[]; stored: unknown; head_sha: string | null }>(
              `SELECT e.code, e.reasons, e.head_sha, r.envelope->'unverifiable' AS stored
                 FROM work_item_driver_events e
                 LEFT JOIN agent_runs r ON r.id = e.run_id AND r.work_item_id = e.work_item_id
                WHERE e.work_item_id = $1::uuid AND e.kind = 'escalated'
                  AND e.created_at >= COALESCE((SELECT max(t.created_at) FROM work_item_transitions t WHERE t.work_item_id = $1::uuid AND t.to_stage = 'needs_human'), '-infinity'::timestamptz)
                ORDER BY e.seq DESC LIMIT 1`,
              [workItemId],
            )
          ).rows[0];
      const unverifiableSentence = newestEscalation?.code === UNVERIFIABLE_ESCALATION_CODE ? reviewerUnverifiableSentence(newestEscalation.reasons, newestEscalation.stored) : null;
      // Rounds used up: the card gives what the reviewers of that head objected to, never the builder's account of its last round.
      const roundsUsed = newestEscalation?.code === 'max_fix_rounds'
        ? fixRoundsUsedSentence(await reviewerObjections(client, workItemId, newestEscalation.head_sha), newestEscalation.reasons.includes('ci_red'))
        : null;
      // The newest executor run's own summary says why the build ended without a pull request.
      const ex = (
        await client.query<{ id: string; summary: string | null; status: string }>(
          `SELECT id, left(envelope->>'summary', $2::int) AS summary, status FROM agent_runs
            WHERE work_item_id = $1::uuid AND role = 'executor' ORDER BY created_at DESC, id DESC LIMIT 1`,
          [workItemId, ACTIVITY_LIMITS.maxNoticeChars],
        )
      ).rows[0];
      // D#6 CARD-OOM-CAUSE-WORDS: an executor run the runner ended at its memory limit says so, with the cap when the runner sent one; a model summary (there is none for a killed agent) never outranks it.
      const exEnd = ex
        ? (
            await client.query<{ reason: string | null; memory_limit_bytes: string | null }>(
              `SELECT left(payload->>'reason', 64) AS reason, left(payload->>'memory_limit_bytes', 14) AS memory_limit_bytes FROM run_events
                WHERE run_id = $1::uuid AND kind = $2::text AND payload->>'type' = 'run_ended' ORDER BY seq DESC LIMIT 1`,
              [ex.id, RUNNER_EVENT_KIND],
            )
          ).rows[0]
        : undefined;
      // D#6 CHECKFIX-SUCCESS-AS-FAILED: the newest executor run ended because the cloud's scope check refused its pull request: the card says how many files were outside the Spec's list, and which.
      const scopeRefusal = ex && ex.status === 'failed'
        ? parseScopeRefusal((await client.query<{ payload: unknown }>(`SELECT payload FROM run_events WHERE run_id = $1::uuid AND kind = $2::text ORDER BY seq DESC LIMIT 1`, [ex.id, SCOPE_REFUSAL_EVENT])).rows[0]?.payload)
        : null;
      // D#6 REFUSAL-BUILD-AGAIN-FRESH: the card promises a fresh Build again only when the item's public record for that exact pull request really ended (derived from the record, not from the event).
      const recordEnded = scopeRefusal?.publicPr
        ? (
            await client.query(
              `SELECT 1 FROM plane_pushes WHERE work_item_id = $1::uuid AND state = 'scope_refused' AND pr_number = $2::int AND lower(code_repo) = lower($3::text) LIMIT 1`,
              [workItemId, scopeRefusal.publicPr.number, scopeRefusal.publicPr.codeRepo],
            )
          ).rows.length > 0
        : false;
      // A build whose job the runner issuer refused ended before any runner saw it: the card says why, from the issuer's closed code recorded on the run.
      const dispatchCode = ex && ex.status === 'failed'
        ? (await client.query<{ code: string | null }>(`SELECT left(payload->>'code', 64) AS code FROM run_events WHERE run_id = $1::uuid AND kind = $2::text ORDER BY seq DESC LIMIT 1`, [ex.id, DISPATCH_REFUSED_EVENT])).rows[0]?.code ?? null
        : null;
      // A build whose sandbox another session still held never started: the card says that, from the run's own fixed failure reason.
      const sandboxBusy = ex && ex.status === 'failed'
        ? (await client.query(`SELECT 1 FROM run_events WHERE run_id = $1::uuid AND kind = 'run.status_changed' AND payload->>'to' = 'failed' AND payload->>'failureReason' = 'sandbox_busy'`, [ex.id])).rows.length > 0
        : false;
      const memoryEnd: RunEndedWhy | undefined = exEnd?.reason === 'resource_limit' ? { reason: 'resource_limit', detail: null, size_mb: null, memory_limit_bytes: memoryLimitOf(exEnd.memory_limit_bytes) } : undefined;
      const turnEnd: RunEndedWhy | undefined = exEnd?.reason === 'turn_limit' ? { reason: 'turn_limit', detail: null, size_mb: null } : undefined;
      const runnerEnd = memoryEnd ?? turnEnd;
      const summary = ex?.summary?.trim() ? safeModelText(ex.summary, ACTIVITY_LIMITS.maxNoticeChars) : null;
      // The item was halted for a public change the scan refuses: the notice names the refusal (place and rule key), never the executor's summary.
      const scanHalt = rebuildSentence || branchStop || contStopSentence !== null ? null : await readPublishScanHalt(client, accountId, workItemId);
      const lostComputer = rebuildSentence !== undefined && rebuildStop?.code === CHECK_NOT_RUN_SANDBOX && (await lostRoundsInARow(client, accountId, workItemId)) ? ` ${LOST_ROUNDS_SENTENCE}` : '';
      const stillRed = newestEscalation?.code === 'fix_no_change_repeated' ? stillRedSentence(newestEscalation.reasons) : null;
      notice = rebuildStop?.code === STACKED_MERGED_OFF_MAIN
        ? { kind: 'needs_human', reason: STACKED_MERGED_OFF_MAIN_SENTENCE }
        : rebuildStop?.code === BUILD_REPORT_MISSING_STOP_CODE
        ? { kind: 'needs_human', reason: BUILD_REPORT_MISSING_SENTENCE }
        : rebuildSentence
        ? { kind: 'check_failed', reason: `${rebuildSentence}${lostComputer}` }
        : fixCannot
          ? { kind: 'needs_human', reason: fixCannot }
        : contStopSentence !== null
          ? { kind: 'needs_human', reason: contStopSentence }
          : branchStop
          ? { kind: rebuildStop?.code && PUBLIC_UPDATE_STOP_CODES.includes(rebuildStop.code) ? 'public_update_stopped' : 'needs_human', reason: rebuildStop?.code && Object.hasOwn(FIX_ROUND_STOP_SENTENCE, rebuildStop.code) ? FIX_ROUND_STOP_SENTENCE[rebuildStop.code]! : rebuildStop?.code === CHECK_FAILED_OUTSIDE_CHANGE ? CHECK_FAILED_OUTSIDE_CHANGE_SENTENCE : rebuildStop?.code === CHECK_NOT_RUN_OUT_OF_SCOPE ? CHECK_NOT_RUN_OUT_OF_SCOPE_SENTENCE : rebuildStop?.code === PUBLIC_BRANCH_MOVED ? PUBLIC_BRANCH_MOVED_SENTENCE : rebuildStop?.code === PUBLIC_HEAD_UNAVAILABLE ? PUBLIC_HEAD_UNAVAILABLE_SENTENCE : CHECK_FIX_BRANCH_SENTENCE }
          : scanHalt
          ? { kind: 'needs_human', reason: publishScanHaltSentence(scanHalt.code, scanHalt.refusals, ctx.principal.role === 'owner' || ctx.principal.role === 'admin') }
          : unverifiableSentence
          ? { kind: 'needs_human', reason: unverifiableSentence }
          : roundsUsed
          ? { kind: 'needs_human', reason: roundsUsed }
          : stillRed
          ? { kind: 'needs_human', reason: stillRed }
          : noVerdictSentence
          ? { kind: 'needs_human', reason: noVerdictSentence }
          : scopeRefusal
          ? { kind: 'needs_human', reason: scopeRefusalSentence(scopeRefusal, { recordEnded }) }
          : dispatchCode !== null
          ? { kind: 'needs_human', reason: dispatchRefusalSentence(dispatchCode) }
          : sandboxBusy
          ? { kind: 'needs_human', reason: SANDBOX_BUSY_SENTENCE }
          : runnerEnd
          ? { kind: 'needs_human', reason: endedSentence(ex!.status, prNumber), ended: runnerEnd }
          : {
            kind: 'needs_human',
            reason: summary ?? (ex ? endedSentence(ex.status, prNumber) : 'The pipeline stopped and needs a person.'),
          };
      // D#6 CHECK-FAILURE-NAMES-ON-CARD: the outside-only stop says which test files failed (and each one's `Run:` hint), read from the newest executor run's recorded check summary,
      // so a person can tell a runner-environment flake from a base-branch break. Names and hint words only, capped; the sentence above is unchanged.
      if (branchStop && rebuildStop?.code === CHECK_FAILED_OUTSIDE_CHANGE && ex && notice !== null) {
        const failedCheck = (await client.query<{ summary: string | null }>(`SELECT left(summary, 4096) AS summary FROM run_checks WHERE run_id = $1::uuid AND exit_code IS NOT NULL AND exit_code <> 0 AND NOT timed_out`, [ex.id])).rows[0];
        const named = checkFailureFiles(failedCheck?.summary);
        if (named !== null) notice = { ...notice, failedFiles: named };
      }
      // Bug 160: the check-not-run `out_of_scope` stop names the files outside the Spec's list (the runner's `out of scope files` line in the recorded check summary), so a person can amend the Spec. The sentence is unchanged.
      if (branchStop && rebuildStop?.code === CHECK_NOT_RUN_OUT_OF_SCOPE && ex && notice !== null) {
        const skipped = (await client.query<{ summary: string | null }>(`SELECT left(summary, 4096) AS summary FROM run_checks WHERE run_id = $1::uuid AND reason = 'out_of_scope'`, [ex.id])).rows[0];
        const outside = readOutOfScopeFiles(skipped?.summary);
        if (outside !== null) {
          // The runner names up to 40; the wire and the card carry at most CHECK_FAILURE_FILES_MAX, the rest are counted.
          const shown = outside.files.slice(0, CHECK_FAILURE_FILES_MAX);
          notice = { ...notice, outOfScopeFiles: { files: shown, more: outside.more + (outside.files.length - shown.length) } };
        }
      }
    } else if (item.stage === 'in_progress' || item.stage === 'pr_opened' || item.stage === 'changes_requested' || item.stage === 'review_passed') {
      // "Check the build" could not decide: its newest recorded stop names why, by a fixed code.
      const stop = (
        await client.query<{ code: string | null; of_review: boolean }>(
          // Only a stop recorded after the item's latest move into this stage (In progress, PR opened or Changes requested) counts (an old failed check must not show
          // during a later build), and none while any run of the item is live (a build or a review is going on now). A later review start, or a later press the server
          // took, makes it old too: the new review may only be waiting, for CI say, with no run live.
          `SELECT e.code, e.dedupe_key LIKE 'stop:%:review:%' AS of_review FROM work_item_driver_events e
            WHERE e.work_item_id = $1::uuid AND e.kind = 'stopped' AND ${notJobFailedSql('e.code')}
              AND e.created_at > COALESCE((SELECT max(t.created_at) FROM work_item_transitions t WHERE t.work_item_id = $1::uuid AND t.to_stage = $2::text), '-infinity'::timestamptz)
              AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.work_item_id = $1::uuid AND r.status NOT IN ('succeeded', 'failed', 'timed_out', 'killed_spend', 'refused_spend', 'cancelled'))
              AND NOT EXISTS (SELECT 1 FROM work_item_driver_events s WHERE s.work_item_id = $1::uuid AND s.kind = 'review_started' AND s.seq > e.seq)
              AND NOT EXISTS (SELECT 1 FROM run_action_requests q WHERE q.target_id = $1::uuid AND q.kind IN ('advance_work_item', 'continue_work_item') AND q.created_at > e.created_at AND q.state NOT IN ('refused', 'failed'))
            ORDER BY e.seq DESC LIMIT 1`,
          [workItemId, item.stage],
        )
      ).rows[0];
      // At a pull-request stage only the review stops speak: a stale "Check the build" stop must not show there.
      const isReviewStop = stop?.code != null && Object.hasOwn(REVIEW_STOP_COPY_KEY, stop.code) && item.stage !== 'review_passed';
      // FIXROUND-REFRESH-HEAD: a fix round refused because the paired public branch was changed outside the cloud says so at any pull-request stage.
      const publicMoved = stop?.code === PUBLIC_BRANCH_MOVED && item.stage !== 'in_progress';
      // The same at any pull-request stage when the branch could not be read on GitHub at all: the round was not started either.
      const publicUnreadable = stop?.code === PUBLIC_HEAD_UNAVAILABLE && item.stage !== 'in_progress';
      // FIXROUND-BASE-SYNC: the same when the branch could not be brought up to date with its base (a conflict moves the item to Needs a person instead).
      const baseUnavailable = stop?.code === BASE_SYNC_UNAVAILABLE && item.stage !== 'in_progress';
      // A fix round the runner could not check: said at any pull-request stage, with the one button that has it made again.
      const noSandbox = item.stage === 'in_progress' ? undefined : stop?.code === CHECK_NOT_RUN_SANDBOX_FIX ? checkNotRunSandboxFixSentence(item.stage) : stop?.code === CHECK_NOT_RUN_SANDBOX_CHANGES ? CHECK_NOT_RUN_SANDBOX_CHANGES_SENTENCE : undefined;
      // Lost round after lost round: name the computer. A sentence only; the buttons are the same.
      const computer = noSandbox !== undefined && (await lostRoundsInARow(client, accountId, workItemId)) ? ` ${LOST_ROUNDS_SENTENCE}` : '';
      const sentence = noSandbox !== undefined
        ? `${noSandbox}${computer}`
        : baseUnavailable
        ? BASE_SYNC_UNAVAILABLE_SENTENCE
        : publicMoved
        ? PUBLIC_BRANCH_MOVED_SENTENCE
        : publicUnreadable
          ? PUBLIC_HEAD_UNAVAILABLE_SENTENCE
          : isReviewStop
          ? REVIEW_STOP_COPY_KEY[stop!.code as keyof typeof REVIEW_STOP_COPY_KEY]
          : stop?.code && item.stage === 'in_progress' && Object.hasOwn(CHECK_FAILED_SENTENCES, stop.code) ? CHECK_FAILED_SENTENCES[stop.code] : undefined;
      if (sentence) notice = { kind: 'check_failed', reason: sentence };
      else if (item.stage === 'changes_requested') {
        // A fix round that was refused before a run existed leaves the item here with no run to explain it: the newest round record says why, as long as it is a refusal (a
        // later start supersedes it) and no run of the item is live. Every refusal code shows a fixed sentence; a code without its own gets the generic one (never the code). The readers above only read `stopped` events, so none of them sees these.
        const round = (
          await client.query<{ kind: string; code: string | null }>(
            `SELECT e.kind, e.code FROM work_item_driver_events e
              WHERE e.work_item_id = $1::uuid AND e.kind IN ('fix_round_refused', 'fix_round_started', 'fix_round_failed')
                AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.work_item_id = $1::uuid AND r.status NOT IN ('succeeded', 'failed', 'timed_out', 'killed_spend', 'refused_spend', 'cancelled'))
              ORDER BY e.seq DESC LIMIT 1`,
            [workItemId],
          )
        ).rows[0];
        if (round?.kind === 'fix_round_refused' && round.code !== null) notice = { kind: 'check_failed', reason: fixRoundRefusalSentence(round.code) };
        else if (round?.kind === 'fix_round_refused') notice = { kind: 'check_failed', reason: FIX_ROUND_REFUSAL_FALLBACK_SENTENCE };
        else if (round?.kind === 'fix_round_failed' && round.code === FIX_REPORT_MISSING_STOP_CODE) notice = { kind: 'check_failed', reason: FIX_REPORT_MISSING_SENTENCE };
      }
      // No review stop is silent: one with no words of its own says that the review stopped and names the button.
      if (notice === null && !item.halted && stop?.of_review === true && (item.stage === 'pr_opened' || item.stage === 'changes_requested')) {
        const press = item.stage === 'pr_opened' ? 'Approve and review' : 'Continue the review';
        const what = stop.code?.startsWith('not_started_') ? "A reviewer couldn't start, so the review stopped before it could finish." : 'The review stopped before it could record its result.';
        notice = { kind: 'check_failed', reason: `${what} Nothing is running. Press ${press} to try again.` };
      }
    }

    // D#598 P7c: the newest review round's record says whether it was a merge-only re-check (the code is written by the platform alone).
    const lastRound = (
      await client.query<{ code: string | null }>(
        `SELECT e.code FROM work_item_driver_events e WHERE e.work_item_id = $1::uuid AND e.kind = 'review_verdicts' ORDER BY e.seq DESC LIMIT 1`,
        [workItemId],
      )
    ).rows[0];
    const reviewRecheck = lastRound?.code === 'merge_only_recheck' ? ({ kind: 'merge_only' } as const) : null;

    // What this caller may do now: the same table the action routes ask. A caller with no role gets none.
    const facts = ctx.principal.role ? await readOperatorFacts(client, workItemId, ctx.principal.role) : null;
    const changeVerdict = facts ? operatorVerdict('request_changes', facts) : null;
    const requestChangesBlocked = facts?.pr_open === true && changeVerdict !== null && !changeVerdict.ok && (changeVerdict.reason === 'live' || changeVerdict.reason === 'rounds') ? changeVerdict.reason : null;
    // The notes a person sent with Request changes: the transitions it recorded name them. The text is the person's own, shown as plain text.
    const changeRows = (
      await client.query<{ body: string; status: string; decided_by: string | null; name: string | null; created_at: Date; applied_run_id: string | null }>(
        `SELECT left(c.body, $3::int) AS body, c.status, c.decided_by, COALESCE(NULLIF(u.name, ''), NULLIF(u.github_login, '')) AS name, c.created_at, c.applied_run_id
           FROM work_item_transitions t
           JOIN work_item_corrections c ON c.work_item_id = t.work_item_id AND t.source_ref = $2::text || c.id::text AND c.kind = 'run_note'
           LEFT JOIN users u ON u.id = c.decided_by
          WHERE t.work_item_id = $1::uuid AND t.to_stage = 'changes_requested'
          ORDER BY c.created_at DESC, c.id DESC LIMIT $4::int`,
        [workItemId, REQUEST_CHANGES_REF_PREFIX, REQUEST_CHANGES_NOTE_MAX, MAX_CHANGE_REQUESTS],
      )
    ).rows;

    const approveBlocked = facts ? approveBlockedFor(facts) : null;

    // D#1013: the item's closings, one capped query joining to the transition it is about, inside this same read.
    const closingRows = (
      await client.query<{ reason: string | null; closed_by: string | null; name: string | null; at: Date }>(
        `SELECT reason, closed_by, name, at FROM (
           SELECT left(c.reason, $3::int) AS reason, c.closed_by, COALESCE(NULLIF(u.name, ''), NULLIF(u.github_login, '')) AS name, t.at, c.transition_id
             FROM work_item_closings c
             JOIN work_item_transitions t ON t.id = c.transition_id
             LEFT JOIN users u ON u.id = c.closed_by
            WHERE c.work_item_id = $1::uuid
           UNION ALL
           -- A split item the app closed because it was done: no person and no stored row; the transition's ref says why (splitComplete.ts).
           SELECT CASE WHEN starts_with(t.source_ref, $6::text) THEN $7::text ELSE $5::text END, NULL, 'the app', t.at, t.id FROM work_item_transitions t
            WHERE t.work_item_id = $1::uuid AND t.to_stage = 'closed' AND starts_with(t.source_ref, $4::text)
         ) x
         ORDER BY at DESC, transition_id DESC LIMIT $2::int`,
        [workItemId, MAX_CLOSINGS, CLOSE_REASON_MAX, SPLIT_COMPLETE_REF_PREFIX, SPLIT_COMPLETE_REASON, SPLIT_ISSUE_LEFT_REF_PREFIX, SPLIT_ISSUE_LEFT_REASON],
      )
    ).rows;

    return {
      stage: item.stage,
      halted: item.halted,
      waiting_on_answer: await isItemWaitingOnAnswer(client, workItemId),
      repo: item.gh_owner && item.gh_name ? { owner: item.gh_owner, name: item.gh_name } : null,
      issue_number: item.gh_number === null ? null : Number(item.gh_number),
      pr_number: prNumber,
      auto_merge: item.auto_merge === true,
      comments: comments.map((c) => ({ role: c.role, body: capText(c.body, ACTIVITY_LIMITS.maxCommentChars), created_at: c.created_at.toISOString() })),
      comments_truncated: commentsTruncated,
      spec: specRow ? { version: Number(specRow.version), body: capText(withoutChangeTags(specRow.body), ACTIVITY_LIMITS.maxSpecChars) } : null,
      runs: shown
        .slice()
        .reverse()
        .map((r) => ({
          id: r.id,
          role: r.role,
          status: r.status,
          usd: r.usd === null ? null : Number(r.usd),
          created_at: r.created_at.toISOString(),
          summary: r.summary ? safeModelText(r.summary, ACTIVITY_LIMITS.maxSummaryChars) : null,
          lines: linesByRun.get(r.id) ?? [],
          runtime: r.runtime,
          ...refusalField(r.refusal_reason),
          ...runnerFields(r),
        })),
      runs_truncated: runsTruncated,
      steps: stepRows
        .map((s) => ({
          kind: s.kind,
          state: s.state,
          code: codeOrNull(s.error_code),
          ...readOutcomeCodes(s.outcome),
          at: s.created_at.toISOString(),
          finished_at: s.finished_at ? s.finished_at.toISOString() : null,
        }))
        .reverse(),
      // D#6 REPUBLISH-FAILED-DEADEND: Build again stops at an open pull request, so these sentences name the step the viewer's card really lists (any kind of notice that carries one).
      notice: notice ? { ...notice, reason: notice.reason === REPUBLISH_FAILED_SENTENCE ? republishFailedSentence(changeVerdict?.ok === true, requestChangesBlocked === 'rounds', republishReason?.text ?? null, republishReason?.terminal === true) : fixCannotStep(openPrStopSentence(notice.reason, changeVerdict?.ok === true, requestChangesBlocked === 'rounds'), changeVerdict?.ok === true, requestChangesBlocked === 'rounds') } : notice,
      review_recheck: reviewRecheck,
      public_change: await readPublicChange(client, accountId, workItemId, facts),
      branch_cleanup: await readBranchCleanup(client, workItemId, item.stage),
      merge_hold: await readMergeHoldSentence(client, accountId, workItemId).then((sentence) => (sentence === null ? null : { sentence })),
      // What has no working test, and what was left to another part of a split change: one line on the card.
      ...(await readNotShownAndLeft(client, accountId, workItemId)),
      start_decision: await readStartDecision(client, workItemId),
      receipts: await readItemReceipts(client, workItemId),
      verify: await readVerifyWithDetail(client, workItemId, ctx.principal.role),
      ...(await readVerifySource(client, workItemId).then((source) => (source === null ? {} : { verify_source: source }))),
      setup_pause: await setupPauseFor(client, workItemId),
      ...(await readStartHoldSentence(client, accountId, workItemId).then((sentence) => (sentence === null ? {} : { start_hold: { sentence } }))),
      actions: facts ? operatorActionsFor(facts) : [],
      ...(approveBlocked === null ? {} : { approve_blocked: approveBlocked }),
      ...(item.stage === 'spec_ready' ? await readApprovalCheck(client, workItemId) : {}),
      close_on_github: facts ? closeOnGithub(facts) : false,
      request_changes_blocked: requestChangesBlocked,
      change_requests: changeRows.reverse().map((c) => ({
        mine: c.decided_by === userId,
        name: c.decided_by === userId ? null : c.name,
        note: safeModelText(c.body, REQUEST_CHANGES_NOTE_MAX),
        at: c.created_at.toISOString(),
        state: c.status === 'applied' ? ('sent' as const) : c.status === 'accepted' ? ('waiting' as const) : ('dropped' as const),
        run_id: c.applied_run_id,
      })),
      ...(closingRows.length === 0
        ? {}
        : {
            closings: closingRows.reverse().map((c) => ({
              mine: c.closed_by === userId,
              name: c.closed_by === userId ? null : c.name,
              reason: c.reason === null ? null : safeModelTextCodePoints(c.reason, CLOSE_REASON_MAX),
              at: c.at.toISOString(),
            })),
          }),
    };
  });
  // The merge gate's public-repo clamp (D#845 ON-10e2b): a repository that is not clearly private never auto-merges, whatever the settings say.
  if (read.auto_merge && clampRepoId !== null) {
    const visibility = await readDisplayVisibility(ctx.repoVisibility, accountId, clampRepoId);
    if (clampForVisibility('act', visibility) === 'ask') return { ...read, auto_merge: false };
  }
  return read;
}
