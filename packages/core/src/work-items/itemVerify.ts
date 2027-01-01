import type { PoolClient } from 'pg';
import { dailyCheckCountSentence, testerStartsToday, verifyStageRunKey } from '../plan/proposalVerifyLimits.js';
import { cleanVerifyText, type PersonPoint } from '../verify/journeys.js';
import { CODE_POINTS_SENTENCE } from '../verify/why.js';
import { PERSON_NOTE_MAX, readPersonCheck, requiredPoints, type PersonCheck } from '../verify/personAnswers.js';
import { readWaitsFor } from '../verify/queue.js';
import { PRODUCT_MERGE_KINDS_SQL, readFamily, resolveVerifyHome, unfinishedSibling, type FamilyMember } from '../verify/siblings.js';
import { ACCOUNT_CHECKS, VERIFY_HOLD_REASONS, VERIFY_METHODS, VERIFY_REASON_CODES, VERIFY_ROW_STATUSES, isSandboxStartFailure, isVerifyDetailCode,runFailureReasonSql, verifyWaitOf, type VerifyRunWait, type AccountCheck, type JourneyResult, type VerifyDetailCode, type VerifyHoldReason, type VerifyMethod, type VerifyReasonCode, type VerifyRowStatus } from '../verify/rows.js';

/**
 * D#749 V4b: the verify section of an item's activity read. The newest verify row of the item (one row per merge), read only, from `verify_rows` and
 * `verify_settings` under the caller's tenant: the tables' own row-level security scopes the account, and a member may read both (only a write needs an
 * owner or admin). Nothing is stored for the card; every read derives the section from the rows.
 *
 * The section exists only while verification is ON for the item's repository. A repository that never turned it on, or that turned it off, has no section
 * (the undo path: switching it off takes the section away on the next read). A repository with no row for the item has none either.
 *
 * Only closed values reach the answer: the status, a reason code from the table's own list, the method, three journey counts, a three-way account word, the bug
 * item's id and the pull request number. Nothing a page, a tester or a Spec wrote leaves the row (the journey text and the steps stay on it), and neither does the
 * configured address or the test account's name.
 */
export interface ItemVerify {
  status: VerifyRowStatus;
  /** The closed reason of an `unverified` row; null for every other status (a row that has not started has none). */
  reason: VerifyReasonCode | null;
  /**
   * D#749: what the reason does not say on its own, read from the row's `verify_unverified` fact (core's VERIFY_DETAIL_CODES): why the answer was refused for `envelope_rejected`, or the
   * runner's named end of the job for `run_failed` (no browser, no saved sign-in, no answer). Null for every other row and for a fact that names none.
   */
  detail: VerifyDetailCode | null;
  method: VerifyMethod | null;
  /** The journeys' outcomes for a finished `verified` or `failed` row; null otherwise (an unverified row's results are not trusted: the check could not be made). */
  journeys: { total: number; passed: number; failed: number; other: number; standing?: number } | null;
  /**
   * What the account check found when the row settled, as the stage stored it (migration 1009): `matched` (the trusted verify server recorded exactly the test account the
   * repository named), `mismatch` or `unverifiable`. Null when the account was not judged: no test account was set for that run, the row ended before the check, or it
   * finished before the word was stored. The repository's current settings play no part: a label set afterwards changes nothing.
   */
  account: AccountCheck | null;
  /**
   * Which Spec criteria the check put in front of the browser and which it left to the other checks (the check, the reviewers, the acceptance tester), as the criteria's
   * 1-based numbers in the Spec: closed values, no Spec text. `browser` are the criteria that became journeys; `checks` are the ones classed as code-level (core's
   * verify/criteria.ts) when the row opened. A row opened before migration 1010 left none to the checks. `person` are the ones left for a person (migration 1241); absent on a row opened
   * before they were recorded.
   */
  criteria: { browser: number[]; checks: number[]; person?: number[] };
  /** D#6: why `criteria.checks` were left to the code checks. Present only when some were. */
  checks_why?: string;
  /** How many criteria were past the ones the check reads; counted in `left_for_person`. Absent when none. */
  criteria_unread?: number;
  /** How many criteria are left for a person: above 0, `verified` covers only part of the checklist. Absent with `criteria.person`. */
  left_for_person?: number;
  /**
   * Why a row that has not started is waiting, and since when (migration 1013): one of the stage's three limits (`unconfigured`: the cost figures are not set; `run_over_daily`: the
   * per-run figure is above the daily one; `daily_cap`: the repository's daily budget is used; D#6 `daily_count`: the repository has started as many checks as a day allows, with `sentence` saying how many). Present only on a `pending` or `deploying` row that is held for one of them; absent
   * otherwise, so the card then says only that the row is waiting. `since` is when this wait began.
   */
  hold?: { reason: VerifyHoldReason | VerifyRunWait; since: string; sentence?: string };
  /** D#6 P5: present only when the app refused a sandbox check's session something: the app's own route names (`POST workItemApprove`), never a request's path or query. */
  refused?: string[];
  /**
   * Present only on a `pending` or `deploying` row that is not the one the repository is working on: it waits for another row's deploy or check to finish (the stage never runs two at once). Names
   * that row's pull request and its item's issue number (null when the item has none). Derived on each read from the unfinished rows (core's verify/queue.ts), never stored; a row parked for a
   * sign-in shows its `hold` instead, since it gave up its turn.
   */
  waits_for?: { pr_number: number; issue_number: number | null };
  /**
   * Bug 174: present only on a merged child of a split parent that merged BEFORE its last sibling. It has no check of its own: the family is checked once, on the row of the child that
   * merged last, and this card mirrors that row (the status, reason, journeys and the rest above are the shared row's, never a status of its own). Names that child by its pull request
   * and its plan key (a planned child never has an issue number). Derived on each read.
   */
  with_sibling?: { pr_number: number | null; key: string };
  /**
   * Bug 174: present only on a merged child of a split parent while a sibling is still unfinished (not merged, closed or closed unmerged): no check opens until it is, and the status
   * above is then `pending` without a row. Names the sibling the child waits for: its pull request number (null while it has none) and its plan key.
   */
  waits_for_sibling?: { pr_number: number | null; key: string };
  /**
   * Present only on a merged item that has no check although one is due: the merge could not be tied to its own pull request (`merge_not_matched`), or none has opened
   * after VERIFY_NOT_OPENED_MINUTES. The status is `pending` without a row; `sentence` says what a person reads. Derived on each read.
   */
  not_opened?: { sentence: string };
  /**
   * D#6: present on a row the browser passed that left points to a person: each point with a person's last answer. When an answer is "doesn't work" the section's
   * `status` reads `failed` (the stored row stays `verified`). Absent on every other row.
   */
  person_check?: PersonCheck;
  /**
   * D#6: present only on a second try that started on what the app already ran, so nothing was deployed for it: the first 7 characters of the commit it checks.
   * Settings changed on the host are invisible to the stage, so the card says this and a person can deploy by hand.
   */
  live_version?: string;
  /** The bug item a failed row filed, or null. */
  bug_item_id: string | null;
  pr_number: number;
  /** When the row finished, else when it was opened. */
  at: string;
}

/**
 * D#6: for a bug item a person's "doesn't work" filed: the check it came from and the points that do not work, so whoever picks it up sees what failed. The item's title
 * holds ids only; the criterion's text and the note are read from the check here, for the card, and are not part of any prompt.
 */
export interface VerifySource {
  item_id: string;
  issue_number: number | null;
  pr_number: number;
  points: { point: number; count: number; text: string | null; note: string | null }[];
}

export async function readVerifySource(client: Pick<PoolClient, 'query'>, bugItemId: string): Promise<VerifySource | null> {
  const { rows } = await client.query<{ work_item_id: string; gh_number: number | null; pr_number: number; person_criteria: number[] | null; unread_criteria: number | null; person_points: PersonPoint[] | null; point: number; note: string | null }>(
    `SELECT r.work_item_id, w.gh_number, r.pr_number, r.person_criteria, r.unread_criteria, r.person_points, a.point, a.note
       FROM verify_rows r
       JOIN work_items w ON w.account_id = r.account_id AND w.id = r.work_item_id
       JOIN verify_person_answers a ON a.account_id = r.account_id AND a.verify_row_id = r.id AND a.answer = 'broken'
      WHERE r.bug_item_id = $1::uuid
      ORDER BY a.answered_at, r.id`,
    [bugItemId],
  );
  const latest = rows.at(-1);
  if (latest === undefined) return null;
  const points = new Map<number, VerifySource['points'][number]>();
  for (const r of rows) {
    const known = requiredPoints(r).find((p) => p.point === r.point);
    if (known === undefined) continue;
    const note = r.note === null ? '' : cleanVerifyText(r.note, PERSON_NOTE_MAX);
    points.set(r.point, { ...known, note: note === '' ? null : note });
  }
  return { item_id: latest.work_item_id, issue_number: latest.gh_number, pr_number: latest.pr_number, points: [...points.values()].sort((a, b) => a.point - b.point) };
}

interface Row {
  id: string;
  account_id: string;
  repo_id: string;
  status: VerifyRowStatus;
  detail: string | null;
  method: VerifyMethod | null;
  reason_code: VerifyReasonCode | null;
  result: JourneyResult[] | null;
  bug_item_id: string | null;
  pr_number: number;
  finished_at: Date | null;
  created_at: Date;
  run_id: string | null;
  account_check: AccountCheck | null;
  journeys: { id: string; source: string }[];
  checks_only: number[];
  person_criteria: number[] | null;
  unread_criteria: number | null;
  person_points: PersonPoint[] | null;
  merge_sha: string;
  /** Null unless this is a second try that runs on the live app with no deploy order of its own. */
  live_commit: string | null;
  hold_reason: VerifyHoldReason | null;
  hold_since: Date | null;
}

const asNumbers = (v: unknown): number[] => (Array.isArray(v) ? v.filter((n): n is number => Number.isInteger(n) && n >= 1 && n <= 30).slice(0, 30) : []);
function criteriaOf(r: Row): ItemVerify['criteria'] {
  const browser: number[] = [];
  for (const j of Array.isArray(r.journeys) ? r.journeys : []) {
    const m = j !== null && typeof j === 'object' && (j.source === 'criterion' || j.source === 'recheck') && typeof j.id === 'string' ? /^c(\d{1,2})$/.exec(j.id) : null;
    if (m !== null) browser.push(Number(m[1]));
  }
  return { browser: [...new Set(browser)].sort((a, b) => a - b), checks: asNumbers(r.checks_only), ...(r.person_criteria === null ? {} : { person: asNumbers(r.person_criteria) }) };
}

/** The points nothing checked: the ones classed for a person, and the ones past the list the check reads. */
export function leftForPerson(r: { person_criteria: number[] | null; unread_criteria: number | null }): number {
  return asNumbers(r.person_criteria ?? []).length + (r.unread_criteria ?? 0);
}

function countJourneys(result: JourneyResult[] | null): ItemVerify['journeys'] {
  if (result === null || !Array.isArray(result)) return null;
  const passed = result.filter((r) => r.result === 'pass').length;
  const failed = result.filter((r) => r.result === 'fail').length;
  // A journey of a Spec point is named by its number. What else passed (the repository's standing journeys) is counted apart, so that points add up to the Spec.
  const standing = result.filter((r) => r.result === 'pass' && !/^c\d{1,3}$/.test(r.id)).length;
  return { total: result.length, passed, failed, other: result.length - passed - failed, ...(standing === 0 ? {} : { standing }) };
}

/**
 * The item's newest verify row, or null when verification is off for its repository or the item has no row (the answer then carries no `verify`). Bug 174: a merged child of a
 * split parent with no row of its own shows the family's shared row (`with_sibling`), or, while a sibling is unfinished, a `pending` section naming it (`waits_for_sibling`).
 */
export async function readItemVerify(client: Pick<PoolClient, 'query'>, workItemId: string): Promise<ItemVerify | null> {
  const home = await resolveVerifyHome(client, workItemId);
  if (!home.mirrored) {
    const own = await readRowVerify(client, workItemId);
    return own ?? (await readSiblingWait(client, workItemId)) ?? (await readNotOpened(client, workItemId));
  }
  const shared = await readRowVerify(client, home.homeId);
  if (shared === null) return readNotOpened(client, workItemId);
  const family = await readFamily(client, workItemId);
  const holder = family?.find((m) => m.id === home.homeId);
  return { ...shared, with_sibling: { pr_number: shared.pr_number, key: holder?.key ?? '' } };
}

/** How long a merge may go without its check before the card says so: two of the stage's 15-minute passes. */
export const VERIFY_NOT_OPENED_MINUTES = 30;
export const VERIFY_NOT_MATCHED_SENTENCE = 'Not checked: the merged pull request could not be matched to this request, so nothing was verified. Check the app yourself.';
export const VERIFY_NOT_OPENED_SENTENCE = 'Not checked yet: the check on the deployed app has not opened for this merge. If this stays, check the app yourself.';
/** How far back the stage still takes a merge into a check (the worker's intake). Past it, no check opens for the merge. */
export const VERIFY_INTAKE_LOOKBACK_HOURS = 72;
export const VERIFY_MISSED_SENTENCE = 'Not checked: this change was merged, but the check on the deployed app did not open in time and will not open now. Check the app yourself.';

/** A merge the product made, with verification on since before it, that has no check. Null while it is still within its fair time. */
async function readNotOpened(client: Pick<PoolClient, 'query'>, workItemId: string): Promise<ItemVerify | null> {
  const { rows } = await client.query<{ merged_at: Date; pr_number: number; unmatched: boolean; late: boolean; missed: boolean }>(
    `SELECT m.created_at AS merged_at, e.pr_number,
            EXISTS (SELECT 1 FROM work_item_driver_events u WHERE u.account_id = w.account_id AND u.work_item_id = w.id AND u.kind = 'verify_unverified' AND u.code = 'merge_not_matched') AS unmatched,
            m.created_at < now() - make_interval(mins => $2::int) AS late,
            m.created_at < now() - make_interval(hours => $3::int) AS missed
       FROM work_items w
       JOIN verify_settings s ON s.account_id = w.account_id AND s.repo_id = w.repo_id AND s.enabled
       JOIN LATERAL (SELECT t.created_at FROM work_item_transitions t WHERE t.account_id = w.account_id AND t.work_item_id = w.id AND t.to_stage = 'merged' ORDER BY t.created_at DESC LIMIT 1) m ON m.created_at >= s.enabled_since
       JOIN LATERAL (SELECT d.pr_number FROM work_item_driver_events d WHERE d.account_id = w.account_id AND d.work_item_id = w.id AND d.kind IN (${PRODUCT_MERGE_KINDS_SQL}) AND d.pr_number IS NOT NULL ORDER BY d.created_at DESC, d.seq DESC LIMIT 1) e ON true
      WHERE w.id = $1::uuid AND w.stage = 'merged'`,
    [workItemId, VERIFY_NOT_OPENED_MINUTES, VERIFY_INTAKE_LOOKBACK_HOURS],
  );
  const me = rows[0];
  if (me === undefined || !(me.unmatched || me.late)) return null;
  return {
    status: 'pending',
    reason: null,
    detail: null,
    method: null,
    journeys: null,
    account: null,
    criteria: { browser: [], checks: [] },
    not_opened: { sentence: me.unmatched ? VERIFY_NOT_MATCHED_SENTENCE : me.missed ? VERIFY_MISSED_SENTENCE : VERIFY_NOT_OPENED_SENTENCE },
    bug_item_id: null,
    pr_number: me.pr_number,
    at: me.merged_at.toISOString(),
  };
}

/** A merged child whose sibling has not finished: no row yet, and none until it does. Needs verification ON for the repository, like every section; null otherwise. */
async function readSiblingWait(client: Pick<PoolClient, 'query'>, workItemId: string): Promise<ItemVerify | null> {
  const item = await client.query<{ merged_at: Date | null; pr_number: number | null }>(
    `SELECT (SELECT max(t.created_at) FROM work_item_transitions t WHERE t.account_id = w.account_id AND t.work_item_id = w.id AND t.to_stage = 'merged') AS merged_at,
            (SELECT d.pr_number FROM work_item_driver_events d WHERE d.account_id = w.account_id AND d.work_item_id = w.id AND d.pr_number IS NOT NULL ORDER BY (d.kind IN ('merged_by_gate', 'merged_via_queue')) DESC, d.created_at DESC, d.seq DESC LIMIT 1) AS pr_number
       FROM work_items w
       JOIN verify_settings s ON s.account_id = w.account_id AND s.repo_id = w.repo_id AND s.enabled
      WHERE w.id = $1::uuid AND w.stage = 'merged'`,
    [workItemId],
  );
  const me = item.rows[0];
  if (me === undefined || me.merged_at === null || me.pr_number === null) return null;
  const family = await readFamily(client, workItemId);
  const other: FamilyMember | null = family === null ? null : unfinishedSibling(family, workItemId);
  if (other === null) return null;
  return {
    status: 'pending',
    reason: null,
    detail: null,
    method: null,
    journeys: null,
    account: null,
    criteria: { browser: [], checks: [] },
    waits_for_sibling: { pr_number: other.pr_number, key: other.key },
    bug_item_id: null,
    pr_number: me.pr_number,
    at: me.merged_at.toISOString(),
  };
}

async function readRowVerify(client: Pick<PoolClient, 'query'>, workItemId: string): Promise<ItemVerify | null> {
  const { rows } = await client.query<Row>(
    `SELECT r.id, r.account_id, r.repo_id, r.status, r.method, r.reason_code, r.result, r.bug_item_id, r.pr_number, r.finished_at, r.created_at, r.account_check, r.journeys, r.checks_only, r.person_criteria, r.unread_criteria, r.person_points, r.merge_sha,
            CASE WHEN r.attempt > 1 AND NOT r.deploy_by_order AND NOT EXISTS (SELECT 1 FROM verify_deploy_orders o WHERE o.account_id = r.account_id AND o.verify_row_id = r.id) THEN r.deployed_commit END AS live_commit,
            r.hold_reason, r.hold_since, r.run_id,
            (SELECT e.reasons[1] FROM work_item_driver_events e
              WHERE e.account_id = r.account_id AND e.work_item_id = r.work_item_id AND e.kind = 'verify_unverified' AND e.dedupe_key = 'verify:' || r.id::text || ':unverified') AS detail
       FROM verify_rows r
       JOIN verify_settings s ON s.repo_id = r.repo_id AND s.account_id = r.account_id AND s.enabled
      WHERE r.work_item_id = $1::uuid
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT 1`,
    [workItemId],
  );
  const r = rows[0];
  if (r === undefined || !VERIFY_ROW_STATUSES.includes(r.status)) return null;
  const finishedWithResult = r.status === 'verified' || r.status === 'failed';
  const reason = r.status === 'unverified' && r.reason_code !== null && VERIFY_REASON_CODES.includes(r.reason_code) ? r.reason_code : null;
  const waitsFor = r.status === 'pending' || r.status === 'deploying' ? await readWaitsFor(client, r.account_id, r.repo_id, r.id) : null;
  const wait = (r.status === 'pending' || r.status === 'deploying') && r.hold_reason === null ? await readRunWait(client, r.account_id, r.id) : undefined;
  const refused = r.run_id === null ? [] : await readVerifyRefusedNames(client, r.account_id, r.run_id);
  const person = r.status === 'verified' ? await readPersonCheck(client, r) : null;
  // Counted now: after midnight, before the sweep has looked again, there is no count to say and the card's own words stand.
  const startedToday = r.hold_reason === 'daily_count' ? await testerStartsToday(client, r.account_id, r.repo_id) : 0;
  return {
    status: person?.verdict === 'broken' ? 'failed' : r.status,
    ...(person === null ? {} : { person_check: person }),
    reason,
    detail: reason !== null && isVerifyDetailCode(r.detail) ? r.detail : null,
    method: r.method !== null && VERIFY_METHODS.includes(r.method) ? r.method : null,
    journeys: finishedWithResult ? countJourneys(r.result) : null,
    account: r.account_check !== null && ACCOUNT_CHECKS.includes(r.account_check) ? r.account_check : null,
    criteria: criteriaOf(r),
    ...(criteriaOf(r).checks.length > 0 ? { checks_why: CODE_POINTS_SENTENCE } : {}),
    ...(r.person_criteria === null ? {} : { left_for_person: leftForPerson(r) }),
    ...((r.unread_criteria ?? 0) > 0 ? { criteria_unread: r.unread_criteria! } : {}),
    ...((r.status === 'pending' || r.status === 'deploying') && r.hold_reason !== null && r.hold_since !== null && VERIFY_HOLD_REASONS.includes(r.hold_reason) ? { hold: { reason: r.hold_reason, since: r.hold_since.toISOString(), ...(startedToday > 0 ? { sentence: dailyCheckCountSentence(startedToday) } : {}) } } : {}),
    ...(wait === undefined ? {} : { hold: wait }),
    ...(refused.length === 0 ? {} : { refused: refused.slice(0, 50) }),
    ...(waitsFor === null ? {} : { waits_for: waitsFor }),
    ...(!r.live_commit ? {} : { live_version: r.live_commit.slice(0, 7) }),
    bug_item_id: r.bug_item_id,
    pr_number: r.pr_number,
    at: (r.finished_at ?? r.created_at).toISOString(),
  };
}

/** D#6 P5: the wait a sandbox check's newest run left (account budget or sandbox capacity), read from the run: nothing is stamped on the row. */
async function readRunWait(client: Pick<PoolClient, 'query'>, accountId: string, rowId: string): Promise<ItemVerify['hold']> {
  const { rows } = await client.query<{ status: string; failure_reason: string | null; created_at: Date }>(
    `SELECT r.status, ${runFailureReasonSql('r')} AS failure_reason, r.created_at FROM agent_run_idempotency_keys k JOIN agent_runs r ON r.account_id = k.account_id AND r.id = k.run_id
      WHERE k.account_id = $1 AND (k.idempotency_key = $2::text OR k.idempotency_key LIKE $2::text || ':%') ORDER BY r.created_at DESC, r.id DESC LIMIT 1`,
    [accountId, verifyStageRunKey(rowId)],
  );
  const run = rows[0];
  // A row still waiting whose newest run is a failed start is one that is started again (the last try ends the row instead).
  const reason = run === undefined ? null : (verifyWaitOf(run.status, run.failure_reason) ?? (isSandboxStartFailure(run.status, run.failure_reason) ? 'sandbox_restart' : null));
  return reason === null ? undefined : { reason, since: run!.created_at.toISOString() };
}

/** What the run's verification session was refused (`verify.refused` events, written by our own app). All of them (one per method and route), each a method and a route name: the verdict reads the whole list. */
export async function readVerifyRefusedNames(client: Pick<PoolClient, 'query'>, accountId: string, runId: string): Promise<string[]> {
  const { rows } = await client.query<{ name: string | null }>(
    `SELECT concat_ws(' ', payload->>'method', payload->>'route') AS name FROM run_events WHERE account_id = $1 AND run_id = $2::uuid AND kind = 'verify.refused' ORDER BY seq`,
    [accountId, runId],
  );
  return [...new Set(rows.flatMap((r) => (r.name ? [r.name.slice(0, 120)] : [])))];
}
