import type { PoolClient } from 'pg';
import { recordDriverEvent, type DriverEventKind } from '../work-items/driverEvents.js';
import { specOfItemSql } from '../work-items/stages.js';
import { cancelOpenOrders } from './orders.js';
import { readPersistence } from './criteria.js';
import { isRunnerMode } from '../repos/runnerModes.js';
import { planJourneys, personPointTexts, VerifyInputError, type Journey, CRITERION_JOURNEY_RE } from './journeys.js';
import { resolveVerifyHome, siblingGateOpenSql } from './siblings.js';
import { combineParts, type VerifyPart } from './parts.js';
import { isEligible, readVerifySettings, writeVerifySettings, type VerifySettings, type VerifySettingsPatch } from './settings.js';

/**
 * D#6 V1: the verify stage's rows (migration 1003), the row state machine and the streak rule. Nothing outside tests calls the store functions yet.
 *
 * One row per attempt at a merge of an item (the first is made by the sweep; a person's "Verify again" on a finished `unverified` or `failed` row opens the next, see
 * `openVerifyAgainRow`; at most one is unfinished at a time). Its journeys are written when it opens and never change. It then moves one way (see ROW_MOVES) and ends in one of three
 * states: `verified` (every journey passed with evidence), `failed` (a journey found a defect) or `unverified` (the check could not be made; a closed reason
 * says why). The database refuses any other move (verify_rows_guard) and any finished row that is not whole (CHECK constraints), so these functions are the
 * only place the rules are written down twice, deliberately: a bug here is caught by the table.
 */
export const VERIFY_ROW_STATUSES = ['pending', 'deploying', 'running', 'verified', 'failed', 'unverified'] as const;
export type VerifyRowStatus = (typeof VERIFY_ROW_STATUSES)[number];
export const FINISHED_STATUSES: readonly VerifyRowStatus[] = ['verified', 'failed', 'unverified'];
export const VERIFY_METHODS = ['chrome_runner', 'playwright_runner', 'playwright_sandbox'] as const;
export type VerifyMethod = (typeof VERIFY_METHODS)[number];
/** The methods whose verified rows count toward the streak: the runner's own browser, by either driver. `playwright_sandbox` is not one of them. */
export const GATE_METHODS: readonly VerifyMethod[] = ['chrome_runner', 'playwright_runner'];
/** The closed reasons a row ends `unverified` (the table's check names the same list; a test holds them equal). */
export const VERIFY_REASON_CODES = [
  'no_browser', 'chrome_not_connected', 'wrong_account', 'sign_in_refused', 'deploy_failed', 'deployment_unreachable',
  'commit_not_deployed', 'envelope_rejected', 'hollow_pass', 'journey_blocked', 'journeys_missing', 'run_failed', 'verify_disabled',
  'account_unverifiable', 'no_visible_journeys', 'sign_in_expired',
  // D#6 (1248), each for a person: the parts checked different versions; all parts cost more than the day's amount; a change was not put back; how the repository is
  // checked changed between parts; the account's budget had no room for a day.
  'versions_differ', 'over_daily_amount', 'put_back_failed', 'method_changed', 'budget_wait_expired',
] as const;
export type VerifyReasonCode = (typeof VERIFY_REASON_CODES)[number];
/**
 * D#749: what an `unverified` row's reason does not say on its own, as one closed code stored on the row's `verify_unverified` fact (its `reasons`), never on the row: no migration and
 * no model text. For `envelope_rejected`, why the answer was refused (the pipeline's envelope rejection, or `unknown_journey`). For `run_failed`, the runner's named end of a browser job
 * that could not check anything (the runner protocol's `runner_setup` details of the deploy verifier), or why the job was refused before it started (the target's refusal codes). Any other value is not stored.
 */
export const VERIFY_DETAIL_CODES = [
  'too_large', 'not_json', 'bad_shape', 'extra_key', 'duplicate_journey', 'bad_value', 'unknown_journey',
  'browser_not_connected', 'verify_signin_missing', 'verify_browser_unavailable', 'verify_answer_missing',
  'public_repo', 'repo_visibility_unknown', 'verified_consent_stale',
  // D#6 P5: the sandbox check's own ends.
  'sandbox_stopped', 'sandbox_start_unconfirmed', 'sandbox_not_started','sandbox_start_timed_out', 'sandbox_start_busy', 'sandbox_start_unpaid', 'sandbox_start_not_allowed','practice_not_made', 'run_timed_out', 'test_account_missing', 'test_account_not_member', 'test_account_not_allowed', 'target_not_allowed', 'sandbox_not_set_up', 'run_cancelled',
  // D#6 P4c: with `journey_blocked`, a journey needs an action or page the checking session is refused; a person does that step.
  'person_step',
  // D#6 P4c: with `journey_blocked`, a request was stopped by the browser's own rule or got no answer.
  'request_not_completed',
  // D#6: with `hollow_pass`, what the server's own record of a check that may save says against its passes.
  'change_not_put_back', 'change_left_standing', 'nothing_saved', 'save_unclear', 'change_being_put_back',
  // D#6 P5: with `run_failed`, the check's run ended and its outcome could not be recorded.
  'result_not_saved',
  // D#6 P5: with `run_failed`, the repository or the account stopped being checkable before the row finished.
  'repo_not_reachable', 'account_inactive',
  // With `run_failed`, the run's limit on steps, model calls or money ended the check (`run_timed_out` is the one on time). With `journeys_missing`, the tester ended without its final answer.
  'run_step_limit', 'run_call_limit', 'run_money_limit', 'answer_not_final',
] as const;
export type VerifyDetailCode = (typeof VERIFY_DETAIL_CODES)[number];
export const isVerifyDetailCode = (value: unknown): value is VerifyDetailCode => typeof value === 'string' && (VERIFY_DETAIL_CODES as readonly string[]).includes(value);
/**
 * The account check stored on a finished row (migration 1009): `matched` when the repository named a test account and the trusted verify server recorded exactly
 * that account, `mismatch` for `unverified: wrong_account`, `unverifiable` for `unverified: account_unverifiable`. Null: the account was not judged.
 */
export const ACCOUNT_CHECKS = ['matched', 'mismatch', 'unverifiable'] as const;
export type AccountCheck = (typeof ACCOUNT_CHECKS)[number];
/**
 * The closed reasons a `deploying` row is held back from starting its tester job (migration 1013): the cost figures are not set (`unconfigured`), the per-run figure is above the daily one
 * (`run_over_daily`) or the repository's own daily budget is used (`daily_cap`). The first two are the plan data's refusal codes with the prefix `deploy_verify_` removed.
 * D#749 VERIFY-SIGNIN-EXPIRY (migration 1020): `needs_sign_in`, the runner's saved verify sign-in is gone. It may also sit on a `pending` row, a running check that was parked for it.
 */
export const VERIFY_HOLD_REASONS = ['unconfigured', 'run_over_daily', 'daily_cap', 'daily_count', 'needs_sign_in'] as const;
export type VerifyHoldReason = (typeof VERIFY_HOLD_REASONS)[number];
/** `agent_runs` has no column for why a run ended: it is on the run's own status event. `run` is the alias of the `agent_runs` row in the caller's query. */
export const runFailureReasonSql = (run: string): string =>
  `(SELECT e.payload->>'failureReason' FROM run_events e WHERE e.account_id = ${run}.account_id AND e.run_id = ${run}.id AND e.kind = 'run.status_changed' AND e.payload->>'to' = ${run}.status::text ORDER BY e.seq DESC LIMIT 1)`;
/** How a run whose sandbox or tester never started is stored as failed (a start past its bound is `timed_out` with `agent_start_timeout`). */
const START_FAILURES: readonly string[] = ['agent_start_timeout', 'sandbox_error', 'sandbox_busy', 'sandbox_rate_limited', 'internal_error'];
/** D#6: whether a run is a sandbox start that failed. The caller knows the run never began: no status `running` and no model call. */
export const isSandboxStartFailure = (status: string, failureReason: string | null): boolean =>
  (status === 'failed' && START_FAILURES.includes(failureReason ?? '')) || (status === 'timed_out' && failureReason === 'agent_start_timeout');
/** D#6: how many times a check's sandbox is started before the check ends for it: one start and two repeats. */
export const MAX_SANDBOX_STARTS = 3;
/** D#6 P5: the waits of a sandbox check that are not stored: derived from the row's last run, so they need no hold column value. */
export const VERIFY_RUN_WAITS = ['account_budget', 'sandbox_capacity', 'sandbox_restart'] as const;
export type VerifyRunWait = (typeof VERIFY_RUN_WAITS)[number];
export function verifyWaitOf(status: string, failureReason: string | null): VerifyRunWait | null {
  if (status === 'refused_spend' && (failureReason === 'model_budget_exceeded' || failureReason === 'compute_cap_exceeded')) return 'account_budget';
  return status === 'cancelled' && failureReason === 'provider_capacity' ? 'sandbox_capacity' : null;
}
export const JOURNEY_RESULTS = ['pass', 'fail', 'blocked', 'unverified'] as const;
export type JourneyResultWord = (typeof JOURNEY_RESULTS)[number];

/**
 * Why a journey of the row has no answer: the run's own limit (time, steps, model calls, money), a run that stopped for another reason, or a tester that ended without its final answer.
 */
export const NOT_CHECKED_WHY = ['time', 'steps', 'calls', 'money', 'stopped', 'not_final'] as const;
export type NotCheckedWhy = (typeof NOT_CHECKED_WHY)[number];

/**
 * Why a journey that did not pass is held where it is. `tester`: it answered `blocked` itself, and only then is its page fact quoted as the reason. Every other code
 * is a rule of ours, each with its own sentence (why.ts). Absent on a sandbox row: nothing says why, and that is what the card says.
 */
export const HELD_BY = [
  'tester', 'person_step', 'app_refused', 'rule_stopped', 'no_response', 'stray_request', 'too_many_refusals', 'follows_refusal', 'no_refusal_record', 'no_mark',
  'no_record_kind', 'put_back_unsaved', 'other_thing_saved', 'save_mismatch', 'no_write_seen', 'unexpected_write', 'not_seen_after_reload', 'not_in_record',
  'nothing_sent', 'point_not_begun', 'fact_removed', 'nothing_done', 'mark_unfit', 'words_ask_change', 'said_saved', 'write_seen', 'mark_needs_change',
  'not_read_after_last', 'kept_not_said', 'not_acted', 'reload_not_read', 'visit_not_proven', 'words_say_kept',
] as const;
export type HeldBy = (typeof HELD_BY)[number];

/** One journey's stored outcome. `steps` are what the tester did and the page fact that showed it; text from a page is data and was cut and cleaned before it got here. */
export interface JourneyResult {
  id: string;
  result: JourneyResultWord;
  steps: { did: string; dom_fact: string; number?: number }[];
  console_errors: number;
  undo_checked: boolean;
  /** D#6: the tester undid nothing because the app cannot; the platform puts the change back after the check. Only a sandbox check that may save keeps it. */
  put_back_by_server?: boolean;
  /** D#6: a sandbox pass on a point where nothing was clicked, typed or chosen, which the tester says it judged by looking. Shown to whoever approves. */
  judged_without_acting?: boolean;
  reloaded: boolean;
  /**
   * Bug 175 (D#587): how many state-changing requests (POST, PUT, PATCH, DELETE) the app saw from the verify browser while this journey was checked, counted by the runner's own browser driver and
   * written into the answer by its server, never by the model. Absent means not observed (an older runner, another browser method, no browser): the text classification decides then, as before.
   */
  writes_seen?: number;
  /**
   * Bug 177 (D#587): how many times the runner's browser driver reloaded the page or opened the address it was already on while this journey was checked, written into the answer by the runner's server,
   * never by the model. Present on every journey once the runner sent the map; absent means not observed (an older runner, another browser method): the model's own `reloaded` then stands, as before.
   */
  reloads_seen?: number;
  /** D#6 P4c and P5: what the app refused while this journey was checked, as `METHOD /route` (our side's own record, or the browser server's), never the model's words. A person has to do these. */
  refused?: string[];
  /** D#6: set only by the cloud, never read from an answer. */
  held_by?: HeldBy;
  /** D#6: set only by the cloud: what else would still hold the point once `held_by` is put right. */
  held_also?: HeldBy[];
  /** D#6: for reading a row later, on a check that may save: the point's mark, the tester's word for where it saved, and how many own writes the app accepted. */
  noted?: { mark?: string; kept?: string; wrote: number };
  /**
   * Item 427, in shadow: on a point marked as changing nothing that the tester passed, why the record of acts would hold it (empty: it would pass it). Set only
   * by the cloud. Compared with `result` to count false stops; decides nothing and is not sent by the activity API.
   */
  shadow?: { v: 1; why: ShadowWhy[]; noted?: ShadowNoted[] };
  /** D#6: set only by the cloud, from the browser server's record: the id of the point under which this point's listed writes were reversed. Words the card; judges nothing. */
  undone_under?: string;
  /** D#6: the first console error of the point as the browser server kept it, masked and cut. Never shown on the card. */
  console_first?: string;
  /** D#6: the kinds of failed load and page error behind the count, a few, made of our own words (the page chooses which). Sent by the activity API, not shown; decides nothing. */
  console_kinds?: string[];
  /** D#6: the step this journey left to a person, as screen and action in our own words. Nothing was refused. */
  for_person?: string;
  /** Some of those names are left out, to keep the stored row within its size limit. */
  refused_more?: true;
  /** D#6 P5: the tester reported this journey failed, but part of the check was refused, so it is held as blocked for a person to judge. Set only by the cloud. */
  reported_fail?: boolean;
  /** D#6: the browser server's own reason why what the tester saw cannot be relied on (with `reported_fail` where the tester reported a fault). */
  seen_unsure?: 'page_too_large' | 'text_hidden' | 'text_unseen';
  /** Set only by the cloud, on a check made in parts: the version that failure was seen on, when the app has changed since. */
  seen_commit?: string;
  /** Set only by the cloud: the check ended with no answer for this journey, so it was not checked (`result` is `unverified`, no steps). */
  not_checked?: NotCheckedWhy;
}

/** The closed reasons of the shadow judge (item 427). */
export type ShadowWhy =
  | 'no_record'
  | 'writes_unknown'
  | 'wrote'
  | 'uncounted_write'
  | 'storage_changed'
  | 'act_failed'
  | 'act_unseen'
  | 'confirmed'
  | 'delete_outside_question'
  | 'unknown_button'
  | 'save_unsent'
  | 'fact_unread';

/** Cases that are only counted, to decide from the runs which rule must change: they neither hold a point nor release one. */
export type ShadowNoted = 'pressed_other' | 'pressed_back' | 'opened_by_page' | 'fact_between' | 'retried_click' | 'menu_or_close' | 'download_only' | 'moved_by_key';

/** The table's limit on a stored result, in bytes of the database's own text of it (1003's check). */
export const RESULT_MAX_BYTES = 262_144;
const CUT_MARK = '… [cut]';
const SHORT_TEXT = 40;
/** Never less than the database's text: it has a space where this has a line break. It writes a tiny number out in full (a number, not a text that reads like one), which is allowed for. */
const storedBytes = (value: unknown): number => {
  const text = JSON.stringify(value, null, 1);
  const outsideTexts = text.replace(/"(?:[^"\\]|\\.)*"/g, '');
  return new TextEncoder().encode(text).length + 330 * (outsideTexts.match(/\de-\d/g)?.length ?? 0);
};

/**
 * The result as it can be stored: unchanged when it fits. Otherwise the steps' texts are cut, the longest first, each cut marked. A journey, its verdict and its
 * marks are never left out. When even short texts do not fit, each journey's middle steps go; refused names go only after that (`refused_more` says so), and a
 * journey that had any keeps at least one.
 */
export function fitVerifyResult(result: readonly JourneyResult[]): readonly JourneyResult[] {
  if (storedBytes(result) <= RESULT_MAX_BYTES) return result;
  const cut = (text: string, keep: number): string => {
    const chars = [...text];
    return chars.length > keep + CUT_MARK.length ? chars.slice(0, keep).join('') + CUT_MARK : text;
  };
  const cutTo = (from: readonly JourneyResult[], keep: number): JourneyResult[] => from.map((r) => ({ ...r, steps: r.steps.map((s) => ({ ...s, did: cut(s.did, keep), dom_fact: cut(s.dom_fact, keep) })) }));
  const fits = (from: readonly JourneyResult[], keep: number): boolean => storedBytes(cutTo(from, keep)) <= RESULT_MAX_BYTES;
  // The shadow entry is read by nothing: it goes before any real text of a step is cut.
  let base: JourneyResult[] = result.map(({ shadow: _shadow, ...r }) => r);
  if (!fits(base, SHORT_TEXT)) base = base.map(({ console_kinds: _kinds, ...r }) => r);
  if (!fits(base, SHORT_TEXT)) base = base.map((r) => (r.steps.length > 2 ? { ...r, steps: [r.steps[0]!, r.steps.at(-1)!] } : r));
  while (!fits(base, SHORT_TEXT)) {
    const most = Math.max(0, ...base.map((r) => r.refused?.length ?? 0));
    if (most <= 1) break;
    base = base.map((r) => ((r.refused?.length ?? 0) === most ? { ...r, refused: r.refused!.slice(0, -1), refused_more: true as const } : r));
  }
  // The longest texts kept that fit: everything longer than `low` characters is cut to it.
  let low = 0;
  let high = Math.max(0, ...base.flatMap((r) => r.steps.flatMap((s) => [s.did.length, s.dom_fact.length])));
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(base, mid)) low = mid;
    else high = mid - 1;
  }
  return cutTo(base, low);
}

/** The moves a row may make: the same graph the table's trigger holds. A finished row has none. */
export const ROW_MOVES: Readonly<Record<VerifyRowStatus, readonly VerifyRowStatus[]>> = {
  pending: ['deploying', 'unverified'],
  deploying: ['running', 'unverified'],
  // Not listed: running -> pending, the park for a new sign-in (migration 1020's guard allows it for hold_reason `needs_sign_in` only). `parkVerifyRow` is its one writer; this table is the moves that finish or start a row.
  running: ['verified', 'failed', 'unverified'],
  verified: [],
  failed: [],
  unverified: [],
};
export function canMove(from: VerifyRowStatus, to: VerifyRowStatus): boolean {
  return ROW_MOVES[from].includes(to);
}

const FACT_KIND: Partial<Record<VerifyRowStatus, DriverEventKind>> = { running: 'verify_started', verified: 'verify_passed', failed: 'verify_failed', unverified: 'verify_unverified' };

export interface VerifyRow {
  id: string;
  repo_id: string;
  batch_id: string;
  work_item_id: string;
  pr_number: number;
  merge_sha: string;
  status: VerifyRowStatus;
  method: VerifyMethod | null;
  deployed_commit: string | null;
  journeys: Journey[];
  /** The 1-based Spec numbers of the criteria left to the checks rather than the browser (migration 1010). */
  checks_only: number[];
  /** The criteria left for a person (migration 1241). Null on a row opened before it: not recorded. */
  person_criteria: number[] | null;
  /** How many criteria were past the ones read (migration 1241). Null on a row opened before it. */
  unread_criteria: number | null;
  result: JourneyResult[] | null;
  reason_code: VerifyReasonCode | null;
  bug_item_id: string | null;
  account_check: AccountCheck | null;
  run_id: string | null;
  deploy_by_order: boolean;
  person_step: boolean;
  /** Which try of this merge the row is: 1 for the first, 2 and up for a person's "Verify again" (migration 1011). */
  attempt: number;
  /** Why a `deploying` row cannot start its tester job right now, and since when (migration 1013). Null on every row that is not held for one of the closed reasons. */
  hold_reason: VerifyHoldReason | null;
  hold_since: Date | null;
  /** How many times a running check of this row was parked for a new sign-in (migration 1020). */
  sign_in_parks: number;
  /** D#6: the finished parts of a check made in parts (migration 1248), oldest first; empty on a check made in one run. */
  parts: VerifyPart[];
  /** The point ids of the run in flight when the row is checked in parts, else null. */
  part_points: string[] | null;
  started_at: Date | null;
  finished_at: Date | null;
  created_at: Date;
}
const ROW_COLUMNS = `id, repo_id, batch_id, work_item_id, pr_number, merge_sha, status, method, deployed_commit, journeys, checks_only, person_criteria, unread_criteria, result, reason_code, bug_item_id, account_check, run_id,
  deploy_by_order, person_step, attempt, hold_reason, hold_since, sign_in_parks, parts, part_points, started_at, finished_at, created_at`;

function bad(message: string): VerifyInputError {
  return new VerifyInputError('verify_row_invalid', message);
}

// --- the streak -----------------------------------------------------------------------------------------------------------------------------

/** What the streak rule reads from a finished row. */
export interface StreakInput {
  status: VerifyRowStatus;
  method: VerifyMethod | null;
  /** The product itself merged this row's pull request (a `merged_by_gate` or `merged_via_queue` fact for the row's own pull request number or merge commit). */
  mergedByProduct: boolean;
  /** The deploy was done by the stage's own deploy order. */
  deployByOrder: boolean;
  /**
   * A person acted during deploy or verify (drove the profile, hand-retried the tester, overrode a verdict) or asked for the check again ("Verify again": a row
   * whose `attempt` is above 1). `readStreak` derives the second from the attempt number; nothing is stamped for it.
   */
  personStep: boolean;
  /** A Spec-criterion journey (`c<n>`: from a criterion or a recheck, not a standing journey) passed in this row. Only read for a `verified` row. */
  criterionPassed: boolean;
  /** The closed reason of an `unverified` row (absent or null for any other). */
  reason?: VerifyReasonCode | null;
  /** The row left points for a person, or has criteria past the ones it read, and a person has not answered "works" for all of them. */
  waitsForPerson?: boolean;
  /** A person answered "doesn't work" for a point of this row. */
  personBroken?: boolean;
}

/**
 * The count of consecutive clean, self-verified merges after one more finished row.
 *   - A merge the product did not make is not part of the streak: no count, no reset.
 *   - A person step resets to 0. A `failed` row resets (a regression shipped to staging is not a success). An `unverified` row resets (it stops for a person).
 *   - A `verified` row counts +1 only when the stage's own order deployed it and a gate method drove it (the runner's own browser, by either driver: see GATE_METHODS).
 *     Two readings the plan leaves to its reader, chosen here and named in the tests: a verified row deployed by someone else resets (that deploy was a person step);
 *     a verified row driven by another method (the sandbox browser) or with no method neither counts nor resets.
 *   - A `verified` row that passed on standing journeys alone (no Spec-criterion journey `c<n>` passed) is neutral too: it proves nothing about the merged change.
 *   - A `verified` row with points left for a person, or criteria the check did not read, is neutral too while any of them is unanswered: part of the change has not been
 *     checked by anyone. When a person answered "works" for every one (personAnswers.ts), the row counts as any other. Answering
 *     is not a person step: the item was merged and deployed before anyone judged it. One "doesn't work" counts the row as failed: a reset to 0.
 *   - A row that has not finished changes nothing.
 *   - A merge a person had to run the check on again is not a hands-free pass: the first row ended `failed` or `unverified` (a reset to 0), and the row a person's
 *     "Verify again" opens is a person step whatever it finds, so its `verified` does not count and the streak stays 0. Its outcome is still stored and shown. The next
 *     merge starts counting from 0 as usual.
 *   - `unverified: no_visible_journeys` (the Spec had no criterion a browser can check and the repository keeps no standing journey) is NEUTRAL: it is not a pass, so it
 *     never counts, but nothing failed and nothing stopped for a person, so it never resets. A person step on it still resets, like on any row.
 */
export function nextStreak(streak: number, row: StreakInput): number {
  if (!FINISHED_STATUSES.includes(row.status)) return streak;
  if (!row.mergedByProduct) return streak;
  if (row.personStep) return 0;
  if (row.status === 'unverified' && row.reason === 'no_visible_journeys') return streak;
  if (row.status === 'failed' || row.status === 'unverified' || row.personBroken === true) return 0;
  if (!row.deployByOrder) return 0;
  if (row.method === null || !GATE_METHODS.includes(row.method)) return streak;
  if (!row.criterionPassed || row.waitsForPerson === true) return streak;
  return streak + 1;
}

/** The streak after a list of finished rows, oldest first. */
export function streakOf(rows: readonly StreakInput[]): number {
  return rows.reduce((streak, row) => nextStreak(streak, row), 0);
}

// --- the store ------------------------------------------------------------------------------------------------------------------------------

export type OpenRowResult =
  | { opened: true; rowId: string; batchId: string; journeys: Journey[] }
  | { opened: false; reason: 'no_item' | 'no_repo' | 'not_merged' | 'verify_off' | 'not_eligible' | 'already_open' | 'sibling_wait'; rowId?: string };

export interface OpenRowInput {
  workItemId: string;
  prNumber: number;
  mergeSha: string;
  /** The paths the merge changed, when known; null when the caller did not read them (then an `ui_paths` repository still verifies: a skipped check is the worse mistake). */
  changedPaths?: readonly string[] | null;
}

/**
 * Opens the row for a merged item, once. Refuses (with a reason, not an error) an item that is not in `merged`, a repository with verification off or
 * not eligible for this merge, or a child of a split parent that is not the last of its finished family (`sibling_wait`). A replay of the same merge finds the row it made. Two creators at once make one row: the second waits on the first's lock.
 * The batch is opened and closed by this row (size one): the only closure built.
 */
export async function openVerifyRow(client: PoolClient, accountId: string, input: OpenRowInput): Promise<OpenRowResult> {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(input.mergeSha)) throw bad('merge sha is not a commit id');
  if (!Number.isSafeInteger(input.prNumber) || input.prNumber < 1 || input.prNumber > 2_000_000_000) throw bad('bad pull request number');
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`verify_row:${input.workItemId}:${input.mergeSha}`]);
  const item = await client.query<{ repo_id: string | null; stage: string | null }>(`SELECT repo_id, stage FROM work_items WHERE id = $1 AND account_id = $2`, [input.workItemId, accountId]);
  if (item.rows[0] === undefined) return { opened: false, reason: 'no_item' };
  const repoId = item.rows[0].repo_id;
  if (repoId === null) return { opened: false, reason: 'no_repo' };
  if (item.rows[0].stage !== 'merged') return { opened: false, reason: 'not_merged' };
  const existing = await client.query<{ id: string }>(`SELECT id FROM verify_rows WHERE account_id = $1 AND work_item_id = $2 AND merge_sha = $3`, [accountId, input.workItemId, input.mergeSha]);
  if (existing.rows[0] !== undefined) return { opened: false, reason: 'already_open', rowId: existing.rows[0].id };
  const settings = await readVerifySettings(client, repoId);
  if (!settings.enabled) return { opened: false, reason: 'verify_off' };
  if (!isEligible(settings, input.changedPaths ?? null)) return { opened: false, reason: 'not_eligible' };
  // Bug 174: a child of a split parent is checked once, on the last-merged child's row, when every sibling is finished (siblings.ts).
  const gate = await client.query<{ open: boolean }>(`SELECT ${siblingGateOpenSql('w')} AS open FROM work_items w WHERE w.id = $1 AND w.account_id = $2`, [input.workItemId, accountId]);
  if (gate.rows[0]?.open !== true) return { opened: false, reason: 'sibling_wait' };

  return insertRow(client, accountId, { workItemId: input.workItemId, repoId, prNumber: input.prNumber, mergeSha: input.mergeSha, settings, attempt: 1 });
}

/**
 * Plans the row's journeys from the item's Spec, the repository's standing journeys and the failures to carry, then writes the batch (size one) and the row, with the
 * criteria left to the checks (`checks_only`) and to a person (`person_criteria`). A row with nothing a browser can check ends at once (`no_visible_journeys`), before any deploy or tester run is paid for.
 */
async function insertRow(
  client: PoolClient,
  accountId: string,
  row: { workItemId: string; repoId: string; prNumber: number; mergeSha: string; settings: VerifySettings; attempt: number },
): Promise<{ opened: true; rowId: string; batchId: string; journeys: Journey[] }> {
  const spec = await client.query<{ body: string }>(
    `SELECT s.body FROM work_items w, spec_versions s
      WHERE w.id = $1 AND w.account_id = $2 AND s.account_id = w.account_id AND s.erased_at IS NULL AND ${specOfItemSql('s', 'w')}
      ORDER BY s.version DESC LIMIT 1`,
    [row.workItemId, accountId],
  );
  // A repository with no runner is checked in our sandbox or not at all, and the sandbox's sign-in cannot open billing. A runner checks with the owner's own, which can.
  const repo = await client.query<{ execution_mode: string }>(`SELECT execution_mode FROM repos WHERE id = $1 AND account_id = $2`, [row.repoId, accountId]);
  const billingClosed = !isRunnerMode(repo.rows[0]?.execution_mode);
  const { journeys, checksOnly, personCriteria, unreadCriteria } = planJourneys({ specBody: spec.rows[0]?.body ?? null, standing: row.settings.standingJourneys, carried: await readCarriedFailures(client, accountId, row.workItemId), billingClosed });

  const personPoints = personPointTexts(spec.rows[0]?.body ?? null, personCriteria, billingClosed);
  const batch = await client.query<{ id: string }>(`INSERT INTO verify_batches (account_id, repo_id) VALUES ($1, $2) RETURNING id`, [accountId, row.repoId]);
  const batchId = batch.rows[0]!.id;
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO verify_rows (account_id, repo_id, batch_id, work_item_id, pr_number, merge_sha, journeys, checks_only, person_criteria, unread_criteria, attempt, person_points) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11, $12::jsonb) RETURNING id`,
    [accountId, row.repoId, batchId, row.workItemId, row.prNumber, row.mergeSha, JSON.stringify(journeys), JSON.stringify(checksOnly), JSON.stringify(personCriteria), unreadCriteria, row.attempt, JSON.stringify(personPoints)],
  );
  await client.query(`UPDATE verify_batches SET status = 'closed', closed_by = 'size', closed_at = now() WHERE id = $1 AND account_id = $2`, [batchId, accountId]);
  // Nothing a browser can check (no visible criterion, no standing journey): the row ends at once with its own closed reason, before any deploy or tester run is paid for.
  if (journeys.length === 0) await finishVerifyRow(client, accountId, inserted.rows[0]!.id, { status: 'unverified', reason: 'no_visible_journeys' });
  return { opened: true, rowId: inserted.rows[0]!.id, batchId, journeys };
}

/**
 * What a person's "Verify again" needs to be allowed, read from the rows: the item is `merged`, verification is ON for its repository, and its NEWEST verify row is
 * finished `unverified` or `failed`, or `verified` with a person's "doesn't work" or with points that cannot be answered (any other `verified` row has nothing to redo; one still pending, deploying or running is in flight, and the newest row is always the
 * unfinished one if there is one). Derived on every read, nothing stamped. Without a tenant context the table's row security shows nothing, and the answer is `null`.
 */
export interface VerifyAgainTarget {
  repoId: string;
  prNumber: number;
  mergeSha: string;
  /** The attempt number the new row would take. */
  nextAttempt: number;
}
export async function readVerifyAgain(client: Pick<PoolClient, 'query'>, itemId: string): Promise<VerifyAgainTarget | null> {
  // Bug 174: a child of a split family that was checked together with its sibling has no row of its own; its "Verify again" is the shared row's, on the item that holds it.
  const workItemId = (await resolveVerifyHome(client, itemId)).homeId;
  const { rows } = await client.query<{ repo_id: string; pr_number: number; merge_sha: string; status: VerifyRowStatus; next_attempt: number; redo_verified: boolean }>(
    `SELECT r.repo_id, r.pr_number, r.merge_sha, r.status,
            -- A verified row has something to redo when a person answered "doesn't work", or its points cannot be answered (opened before their texts were kept).
            (EXISTS (SELECT 1 FROM verify_person_answers a WHERE a.account_id = r.account_id AND a.verify_row_id = r.id AND a.answer = 'broken')
              OR (r.person_points IS NULL AND COALESCE(jsonb_array_length(r.person_criteria), 0) + COALESCE(r.unread_criteria, 0) > 0)) AS redo_verified,
            (SELECT max(o.attempt) + 1 FROM verify_rows o WHERE o.account_id = r.account_id AND o.work_item_id = r.work_item_id AND o.merge_sha = r.merge_sha)::int AS next_attempt
       FROM work_items w
       JOIN verify_rows r ON r.account_id = w.account_id AND r.work_item_id = w.id
       JOIN verify_settings s ON s.account_id = r.account_id AND s.repo_id = r.repo_id AND s.enabled
      WHERE w.id = $1::uuid AND w.stage = 'merged'
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT 1`,
    [workItemId],
  );
  const r = rows[0];
  if (r === undefined || (r.status !== 'unverified' && r.status !== 'failed' && !(r.status === 'verified' && r.redo_verified))) return null;
  return { repoId: r.repo_id, prNumber: r.pr_number, mergeSha: r.merge_sha, nextAttempt: r.next_attempt };
}

export type VerifyAgainResult = { opened: true; rowId: string; batchId: string; attempt: number } | { opened: false; reason: 'not_available' };

/**
 * A person's "Verify again": opens a NEW row for the same merge commit and leaves the finished one as history (a finished row never changes: the table refuses it).
 * Allowed only when `readVerifyAgain` says so, read again here under the lock `openVerifyRow` takes for the merge, so two presses at once open one row (the second finds the first in flight; the
 * table's partial unique index is the backstop). The journeys are planned afresh, carrying the failures of the newest failed row, and the row keeps the criteria left to the checks. The new row is `pending` and the sweep
 * takes it from there exactly as a first row; it is a person step for the streak (see `readStreak`). The caller writes the audit row and marks the sweep's hint.
 */
export async function openVerifyAgainRow(client: PoolClient, accountId: string, itemId: string): Promise<VerifyAgainResult> {
  // Bug 174: on a child that mirrors a shared row, the new attempt belongs to the item that holds that row (never a lone row for the mirror).
  const workItemId = (await resolveVerifyHome(client, itemId)).homeId;
  const first = await readVerifyAgain(client, workItemId);
  if (first === null) return { opened: false, reason: 'not_available' };
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`verify_row:${workItemId}:${first.mergeSha}`]);
  const target = await readVerifyAgain(client, workItemId);
  if (target === null || target.mergeSha !== first.mergeSha) return { opened: false, reason: 'not_available' };
  const settings = await readVerifySettings(client, target.repoId);
  const out = await insertRow(client, accountId, { workItemId, repoId: target.repoId, prNumber: target.prNumber, mergeSha: target.mergeSha, settings, attempt: target.nextAttempt });
  return { opened: true, rowId: out.rowId, batchId: out.batchId, attempt: target.nextAttempt };
}

/** The journeys the newest failed row of this item, or of the item whose failure filed this one as its bug item, found failing: checked again by the new row. */
async function readCarriedFailures(client: PoolClient, accountId: string, workItemId: string): Promise<{ id: string; text: string; start?: string; change?: Journey['change']; foreign?: boolean }[]> {
  const { rows } = await client.query<{ journeys: Journey[]; result: JourneyResult[]; own: boolean }>(
    `SELECT journeys, result, work_item_id = $2 AS own FROM verify_rows
      WHERE account_id = $1 AND status = 'failed' AND (work_item_id = $2 OR bug_item_id = $2)
      ORDER BY finished_at DESC, id DESC LIMIT 1`,
    [accountId, workItemId],
  );
  const prior = rows[0];
  if (prior === undefined) return [];
  const failed = new Set(prior.result.filter((r) => r.result === 'fail').map((r) => r.id));
  return prior.journeys.filter((j) => failed.has(j.id)).map((j) => ({ id: j.id, text: j.text, ...(j.start === undefined ? {} : { start: j.start }), ...(j.change === undefined ? {} : { change: j.change }), ...(prior.own ? {} : { foreign: true }) }));
}

async function writeFact(client: PoolClient, accountId: string, row: VerifyRow, to: VerifyRowStatus, detail: VerifyDetailCode | null = null): Promise<void> {
  const kind = FACT_KIND[to];
  if (kind === undefined) return;
  const failedIds = row.result === null ? [] : row.result.filter((r) => r.result === 'fail').map((r) => r.id).slice(0, 20);
  await recordDriverEvent(client, accountId, {
    workItemId: row.work_item_id,
    kind,
    dedupeKey: `verify:${row.id}:${to}`,
    code: row.reason_code,
    reasons: to === 'failed' ? failedIds : to === 'unverified' && detail !== null ? [detail] : [],
    headSha: row.merge_sha,
    prNumber: row.pr_number,
    runId: row.run_id,
  });
}

export type MoveResult = { moved: true; row: VerifyRow } | { moved: false; status: VerifyRowStatus | null };

async function readRow(client: PoolClient, accountId: string, rowId: string): Promise<VerifyRow | null> {
  const { rows } = await client.query<VerifyRow>(`SELECT ${ROW_COLUMNS} FROM verify_rows WHERE id = $1 AND account_id = $2`, [rowId, accountId]);
  return rows[0] ?? null;
}
export const readVerifyRow = readRow;

/** The newest rows of a repository, newest first. */
export async function listVerifyRows(client: PoolClient, accountId: string, repoId: string, limit = 50): Promise<VerifyRow[]> {
  const { rows } = await client.query<VerifyRow>(`SELECT ${ROW_COLUMNS} FROM verify_rows WHERE account_id = $1 AND repo_id = $2 ORDER BY created_at DESC, id DESC LIMIT $3::int`, [accountId, repoId, Math.min(Math.max(limit, 1), 200)]);
  return rows;
}

/** pending -> deploying. `byOrder`: the stage's own deploy order did it (not a person). A row that is not pending is left as it is. */
export async function startDeploying(client: PoolClient, accountId: string, rowId: string, byOrder: boolean): Promise<MoveResult> {
  const r = await client.query<VerifyRow>(`UPDATE verify_rows SET status = 'deploying', deploy_by_order = $3, hold_reason = NULL, hold_since = NULL WHERE id = $1 AND account_id = $2 AND status = 'pending' RETURNING ${ROW_COLUMNS}`, [rowId, accountId, byOrder]);
  if (r.rows[0] === undefined) return { moved: false, status: (await readRow(client, accountId, rowId))?.status ?? null };
  return { moved: true, row: r.rows[0] };
}

/**
 * Writes (or, with null, clears) why a `deploying` row cannot start its tester job (migration 1013). `hold_since` moves only when the reason changes, so a row held tick after tick keeps the
 * time its wait began and the repeated call writes nothing. A row that is not `deploying` is left as it is (the moves to running and to a finished state clear the reason themselves).
 * Returns true when it wrote.
 */
export async function setVerifyHold(client: Pick<PoolClient, 'query'>, accountId: string, rowId: string, reason: VerifyHoldReason | null, since?: Date): Promise<boolean> {
  if (reason !== null && !VERIFY_HOLD_REASONS.includes(reason)) throw bad('unknown hold reason');
  // `since`: the wait began earlier than this write (a row held for the sign-in another row of the repository is already parked for starts its wait at that park, so one report ends both).
  const r = await client.query(
    `UPDATE verify_rows SET hold_reason = $3::text, hold_since = CASE WHEN $3::text IS NULL THEN NULL WHEN hold_reason = $3::text THEN hold_since ELSE COALESCE($4::timestamptz, now()) END
      WHERE id = $1 AND account_id = $2 AND status = 'deploying' AND hold_reason IS DISTINCT FROM $3::text`,
    [rowId, accountId, reason, since ?? null],
  );
  return (r.rowCount ?? 0) > 0;
}

/** A daily limit holds a row that has not been deployed for: the same note `setVerifyHold` writes, dated today. A repeat on the same UTC day writes nothing. */
export async function noteDailyWait(client: Pick<PoolClient, 'query'>, accountId: string, rowId: string, reason: 'daily_cap' | 'daily_count'): Promise<boolean> {
  const r = await client.query(
    `UPDATE verify_rows SET hold_reason = $3::text, hold_since = now()
      WHERE id = $1 AND account_id = $2 AND status = 'pending' AND (hold_reason IS DISTINCT FROM $3::text OR (hold_since AT TIME ZONE 'UTC')::date < (now() AT TIME ZONE 'UTC')::date)`,
    [rowId, accountId, reason],
  );
  return (r.rowCount ?? 0) > 0;
}

/** The most times one row is parked for a new sign-in; the next park ends it `unverified: sign_in_expired` (a re-run that is parked again and again must not loop). */
export const MAX_SIGN_IN_PARKS = 3;
/** How long a row waits for a new sign-in before it ends `unverified: sign_in_expired`. */
export const SIGN_IN_WAIT_HOURS = 24;

/** D#6: the app qualified, so a later read that does not starts the wait anew. */
export async function clearAppWait(client: Pick<PoolClient, 'query'>, accountId: string, rowId: string): Promise<void> {
  await client.query(`UPDATE verify_rows SET app_wait_since = NULL WHERE id = $1 AND account_id = $2 AND status IN ('pending', 'deploying') AND app_wait_since IS NOT NULL`, [rowId, accountId]);
}

/** D#6: between parts the wait for the app counts from the first read that did not qualify. Records it, and says whether that is longer ago than `capMinutes`. */
export async function appWaitOver(client: Pick<PoolClient, 'query'>, accountId: string, rowId: string, capMinutes: number): Promise<boolean> {
  const { rows } = await client.query<{ over: boolean }>(
    `UPDATE verify_rows SET app_wait_since = COALESCE(app_wait_since, now()) WHERE id = $1 AND account_id = $2 AND status IN ('pending', 'deploying')
     RETURNING now() - app_wait_since > make_interval(mins => $3::int) AS over`,
    [rowId, accountId, capMinutes],
  );
  return rows[0]?.over === true;
}

/**
 * D#749 VERIFY-SIGNIN-EXPIRY: running -> pending, waiting for a good sign-in on the runner. `hold_reason = needs_sign_in` and `hold_since = now()` are written in the same statement (migration 1020's
 * guard allows this move for that reason only), the finished job's run id is cleared and `sign_in_parks` counts the park. The row keeps its method, deployed commit and start. A row that is not
 * running is left as it is.
 */
export async function parkVerifyRow(client: PoolClient, accountId: string, rowId: string): Promise<MoveResult> {
  const r = await client.query<VerifyRow>(
    `UPDATE verify_rows SET status = 'pending', hold_reason = 'needs_sign_in', hold_since = now(), run_id = NULL, sign_in_parks = sign_in_parks + 1 WHERE id = $1 AND account_id = $2 AND status = 'running' RETURNING ${ROW_COLUMNS}`,
    [rowId, accountId],
  );
  if (r.rows[0] === undefined) return { moved: false, status: (await readRow(client, accountId, rowId))?.status ?? null };
  return { moved: true, row: r.rows[0] };
}

/** deploying -> running with the method that drives the browser (never defaulted: the row says what was used) and the commit the app reported. Writes the `verify_started` fact. */
export async function startRunning(client: PoolClient, accountId: string, rowId: string, input: { method: VerifyMethod; deployedCommit: string; runId?: string | null; partPoints?: readonly string[] | null }): Promise<MoveResult> {
  if (!VERIFY_METHODS.includes(input.method)) throw bad('unknown method');
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(input.deployedCommit)) throw bad('deployed commit is not a commit id');
  const r = await client.query<VerifyRow>(
    `UPDATE verify_rows SET status = 'running', method = $3, deployed_commit = $4, run_id = $5, part_points = $6::jsonb, app_wait_since = NULL, started_at = CASE WHEN jsonb_array_length(parts) = 0 THEN now() ELSE started_at END, hold_reason = NULL, hold_since = NULL WHERE id = $1 AND account_id = $2 AND status = 'deploying' RETURNING ${ROW_COLUMNS}`,
    [rowId, accountId, input.method, input.deployedCommit, input.runId ?? null, input.partPoints == null ? null : JSON.stringify(input.partPoints)],
  );
  if (r.rows[0] === undefined) return { moved: false, status: (await readRow(client, accountId, rowId))?.status ?? null };
  await writeFact(client, accountId, r.rows[0], 'running');
  return { moved: true, row: r.rows[0] };
}

/**
 * running -> pending with one more finished part (migration 1248): the row goes back to the repository's line. Only the run that was in flight may add its part, so a
 * pass that repeats after a crash adds nothing twice.
 */
export async function endPart(client: PoolClient, accountId: string, rowId: string, part: VerifyPart): Promise<boolean> {
  const stored = { ...part, result: fitVerifyResult(part.result) };
  const r = await client.query(
    `UPDATE verify_rows SET status = 'pending', run_id = NULL, part_points = NULL, app_wait_since = NULL, parts = parts || $4::jsonb WHERE id = $1 AND account_id = $2 AND status = 'running' AND run_id = $3::uuid`,
    [rowId, accountId, part.run_id, JSON.stringify([stored])],
  );
  return r.rowCount === 1;
}

export type FinishInput =
  | { status: 'verified' | 'failed'; result: JourneyResult[]; accountCheck?: AccountCheck | null }
  | { status: 'unverified'; reason: VerifyReasonCode; result?: JourneyResult[] | null; accountCheck?: AccountCheck | null; /** D#749: see VERIFY_DETAIL_CODES. */ detail?: VerifyDetailCode | null };

/**
 * running -> verified | failed | unverified, and pending / deploying -> unverified. Writes the matching fact in the same transaction. The result must name
 * every journey of the row once; `verified` needs every journey to have passed with evidence, an undo check and a reload; `failed` needs at least one `fail`.
 * A row already finished is left as it is and the call answers `moved: false` with its status, so a replay writes nothing twice.
 */
export async function finishVerifyRow(client: PoolClient, accountId: string, rowId: string, input: FinishInput): Promise<MoveResult> {
  const row = await readRow(client, accountId, rowId);
  if (row === null) return { moved: false, status: null };
  // A row ended from outside a run keeps what its finished parts found, a failure included. Switching verification off is the exception: nothing is kept.
  if (row.parts.length > 0 && input.status === 'unverified' && input.result == null && input.reason !== 'verify_disabled') input = combineParts(row.journeys, row.parts, input);
  // Only a row with a finished part may end `failed` while it waits for the next one (migration 1248's guard).
  const waitsBetweenParts = row.parts.length > 0 && input.status === 'failed' && (row.status === 'pending' || row.status === 'deploying');
  if (!canMove(row.status, input.status) && !waitsBetweenParts) return { moved: false, status: row.status };
  if (input.status === 'unverified') {
    if (!VERIFY_REASON_CODES.includes(input.reason)) throw bad('unknown reason');
    if (input.detail != null && !isVerifyDetailCode(input.detail)) throw bad('unknown detail');
  } else {
    assertResultMatches(row.journeys, input.result);
    if (input.status === 'verified' && row.journeys.length === 0) throw bad('a row with no journeys cannot be verified');
    if (input.status === 'verified' && !input.result.every((r) => isEvidencedPass(r, row.journeys.find((j) => j.id === r.id)?.persistence))) throw bad('a verified row needs every journey passed with evidence, an undo check and, for a persisted one, a reload');
    if (input.status === 'failed' && !input.result.some((r) => r.result === 'fail')) throw bad('a failed row needs a failed journey');
  }
  if (input.status === 'unverified' && input.result != null) assertResultMatches(row.journeys, input.result);
  // Standing journeys say nothing about the merged change: with no criterion of it checked in the browser, their passing is not a verification. A failure still stands.
  if (input.status === 'verified' && !row.journeys.some((j) => CRITERION_JOURNEY_RE.test(j.id))) {
    input = { status: 'unverified', reason: 'no_visible_journeys', result: input.result, ...(input.accountCheck === undefined ? {} : { accountCheck: input.accountCheck }) };
  }
  const result = input.result == null ? null : JSON.stringify(fitVerifyResult(input.result));
  const reason = input.status === 'unverified' ? input.reason : null;
  const accountCheck = input.accountCheck ?? null;
  if (accountCheck !== null && !ACCOUNT_CHECKS.includes(accountCheck)) throw bad('unknown account check');
  if ((accountCheck === 'mismatch') !== (reason === 'wrong_account') || (accountCheck === 'unverifiable') !== (reason === 'account_unverifiable')) throw bad('the account check must agree with the reason');
  const r = await client.query<VerifyRow>(
    `UPDATE verify_rows SET status = $3, result = $4::jsonb, reason_code = $5, account_check = $7, finished_at = now(), hold_reason = NULL, hold_since = NULL WHERE id = $1 AND account_id = $2 AND status = $6 RETURNING ${ROW_COLUMNS}`,
    [rowId, accountId, input.status, result, reason, row.status, accountCheck],
  );
  if (r.rows[0] === undefined) return { moved: false, status: (await readRow(client, accountId, rowId))?.status ?? null };
  await writeFact(client, accountId, r.rows[0], input.status, input.status === 'unverified' ? input.detail ?? null : null);
  return { moved: true, row: r.rows[0] };
}

/**
 * A pass that shows its work: some step states what the tester did and either the page fact that showed it or a number, with an undo check and, unless nothing could have been saved, a reload.
 * A number or a page fact without a stated action is not evidence. The one definition; the answer rules and the store both use it.
 *
 * A journey needs a reload unless it is `view_only` (D#749), and a view-only one needs it too when the runner saw it write (bug 175). Any other classification, or none, is persisted.
 * `writes_seen` is the count of state-changing requests the browser sent to the app, and it may only tighten: 0 proves nothing, because a save the page starts later, from a timer, can be
 * (A check that may save tightens once more, in the sandbox verdict: a point said to be saved on the server with 0 writes does not pass.)
 * counted for the next journey or not at all, so a journey that did persist something can read 0.
 */
export function isEvidencedPass(r: JourneyResult, persistence?: unknown): boolean {
  const observed = typeof r.writes_seen === 'number' && Number.isInteger(r.writes_seen) && r.writes_seen >= 0;
  const needsReload = readPersistence(persistence) !== 'view_only' || (observed && r.writes_seen! > 0);
  // Bug 177: a claimed reload counts only when the runner's driver recorded one for this journey. With no record at all (an older runner) the claim stands as before.
  const reloadSeen = typeof r.reloads_seen === 'number' && Number.isInteger(r.reloads_seen) && r.reloads_seen >= 0;
  const reloaded = r.reloaded === true && (!reloadSeen || r.reloads_seen! > 0);
  return r.result === 'pass' && (r.undo_checked === true || r.put_back_by_server === true) && (!needsReload || reloaded)
    && r.steps.some((s) => s.did.trim() !== '' && (s.dom_fact.trim() !== '' || typeof s.number === 'number'));
}

function assertResultMatches(journeys: readonly Journey[], result: readonly JourneyResult[]): void {
  const want = journeys.map((j) => j.id).sort();
  const have = result.map((r) => r.id).sort();
  if (want.length !== have.length || want.some((id, i) => id !== have[i])) throw bad('the result must name every journey of the row exactly once');
}

/** Records that a person acted on a finished or running row (an override, a hand retry). Only ever sets the flag. */
export async function markPersonStep(client: PoolClient, accountId: string, rowId: string): Promise<boolean> {
  const r = await client.query(`UPDATE verify_rows SET person_step = true WHERE id = $1 AND account_id = $2 AND NOT person_step`, [rowId, accountId]);
  return r.rowCount === 1;
}

/** Sets the bug item a failed row filed, once. A second call, or a row that did not fail, changes nothing (the table refuses the same, and never clears it). */
export async function attachBugItem(client: PoolClient, accountId: string, rowId: string, bugItemId: string): Promise<boolean> {
  const r = await client.query(`UPDATE verify_rows r SET bug_item_id = $3 WHERE r.id = $1 AND r.account_id = $2 AND r.bug_item_id IS NULL
      AND (r.status = 'failed' OR (r.status = 'verified' AND EXISTS (SELECT 1 FROM verify_person_answers a WHERE a.account_id = r.account_id AND a.verify_row_id = r.id AND a.answer = 'broken')))`, [rowId, accountId, bugItemId]);
  return r.rowCount === 1;
}

/** The undo of turning verification on: rows that have not started running end `unverified: verify_disabled`. A row already running is left to the closing sweep (verifyCloser.ts in the worker), which ends it the same way. Returns the ids ended. */
export async function endUnstartedRows(client: PoolClient, accountId: string, repoId: string): Promise<string[]> {
  const { rows } = await client.query<{ id: string }>(`SELECT id FROM verify_rows WHERE account_id = $1 AND repo_id = $2 AND status IN ('pending', 'deploying') ORDER BY created_at, id FOR UPDATE`, [accountId, repoId]);
  const ended: string[] = [];
  for (const { id } of rows) {
    const r = await finishVerifyRow(client, accountId, id, { status: 'unverified', reason: 'verify_disabled' });
    if (r.moved) ended.push(id);
  }
  // The deploy order of a row that will not run is called off with it, or a runner would still deploy for a repository that was switched off.
  await cancelOpenOrders(client, accountId, ended);
  return ended;
}

/**
 * The streak of a repository, derived from its finished rows (oldest first) and the facts that say the product merged each one. Never stored. A row a person's
 * "Verify again" opened (`attempt` above 1) is a person step, so a merge that needed one never counts as a hands-free verified pass (see `nextStreak`).
 */
export async function readStreak(client: PoolClient, accountId: string, repoId: string): Promise<number> {
  const { rows } = await client.query<{ status: VerifyRowStatus; reason_code: VerifyReasonCode | null; criterion_passed: boolean; method: VerifyMethod | null; deploy_by_order: boolean; person_step: boolean; attempt: number; merged_by_product: boolean; left_for_person: number; person_works: number; person_broken: boolean }>(
    `SELECT r.status, r.reason_code, r.method, EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(r.result, '[]'::jsonb)) j WHERE j->>'result' = 'pass' AND j->>'id' ~ '^c[0-9]+$') AS criterion_passed, r.deploy_by_order, r.person_step, r.attempt,
            COALESCE(jsonb_array_length(r.person_criteria), 0) + COALESCE(r.unread_criteria, 0) AS left_for_person,
            (SELECT COALESCE(sum(CASE WHEN a.point = 0 THEN r.unread_criteria ELSE 1 END), 0)::int FROM verify_person_answers a WHERE a.account_id = r.account_id AND a.verify_row_id = r.id AND a.answer = 'works') AS person_works,
            EXISTS (SELECT 1 FROM verify_person_answers a WHERE a.account_id = r.account_id AND a.verify_row_id = r.id AND a.answer = 'broken') AS person_broken,
            EXISTS (SELECT 1 FROM work_item_driver_events e WHERE e.account_id = r.account_id AND e.work_item_id = r.work_item_id AND e.kind IN ('merged_by_gate', 'merged_via_queue')
                       AND (e.pr_number = r.pr_number OR e.head_sha = r.merge_sha)) AS merged_by_product
       FROM verify_rows r
      WHERE r.account_id = $1 AND r.repo_id = $2 AND r.status IN ('verified', 'failed', 'unverified')
      ORDER BY r.finished_at, r.id`,
    [accountId, repoId],
  );
  return streakOf(rows.map((r) => ({ status: r.status, reason: r.reason_code, criterionPassed: r.criterion_passed, method: r.method, mergedByProduct: r.merged_by_product, deployByOrder: r.deploy_by_order, personStep: r.person_step || r.attempt > 1, waitsForPerson: r.left_for_person > r.person_works, personBroken: r.person_broken })));
}

/**
 * Saves settings and, when this save turns an enabled repository off, ends the rows that never started (`unverified: verify_disabled`) in the same transaction:
 * the undo path of the whole stage. A row already running is ended the same way by the closing sweep within 10 minutes; nothing it found is kept. Turning it back on starts clean: new merges open new rows.
 */
export async function saveVerifySettings(client: PoolClient, accountId: string, repoId: string, userId: string, patch: VerifySettingsPatch): Promise<{ settings: VerifySettings; endedRows: string[] }> {
  const { settings, turnedOff } = await writeVerifySettings(client, accountId, repoId, userId, patch);
  return { settings, endedRows: turnedOff ? await endUnstartedRows(client, accountId, repoId) : [] };
}
