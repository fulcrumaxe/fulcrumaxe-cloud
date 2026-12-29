import type { PoolClient } from 'pg';
import { cleanVerifyText, JOURNEY_ID_RE } from '../verify/journeys.js';
import { resolveVerifyHome } from '../verify/siblings.js';
import { readVerifyServerPutBack } from '../verify/changes.js';
import { redactText } from '@fx/runtime/src/redact.js';
import { journeyWhy } from '../verify/why.js';
import { readPersistence } from '../verify/criteria.js';
import { answeredIds, type VerifyPart } from '../verify/parts.js';
import { leftForPerson } from './itemVerify.js';
import { BROWSER_THINGS, SERVER_THINGS } from '../verify/changeMark.js';
import { SAVED_IN, type SavedIn } from '../verify/saves.js';
import { isEvidencedPass, NOT_CHECKED_WHY, VERIFY_METHODS, VERIFY_REASON_CODES, VERIFY_ROW_STATUSES, type JourneyResult, type NotCheckedWhy,type VerifyMethod, type VerifyReasonCode, type VerifyRowStatus } from '../verify/rows.js';

/**
 * D#749 VERIFY-OBSERVABILITY: what each attempt at a merge did, journey by journey and step by step, read from the data the row already holds (no new column):
 * the row's `journeys` (written before the run), its `result` (the tester's strict-JSON answer, after the pipeline's evidence rules) and its own timestamps.
 * Read only: no rule that decides a verdict is touched here, and nothing here is read back by a prompt.
 *
 * What is NOT recorded, and so not invented: the tester's answer does not name how many steps a journey was meant to have, so there is no "of total"; and it carries no
 * per-journey or per-step clock, so the times are the attempt's own. A step is `passed` only in the sense that the tester recorded it (nothing checked the step on its
 * own): on a journey that failed, its last recorded step is the one that `failed` (`defect_found`); on a journey that was blocked, its last recorded step is `not_passed`
 * (`blocked`), the one the tester stopped on. A journey that did not pass for another reason keeps its steps `passed` and carries the journey's own reason.
 *
 * A journey is `passed` only when the pipeline's own rule (`isEvidencedPass`) holds for the stored answer. A row that ended `wrong_account` or `account_unverifiable` was
 * ended before the answer's evidence was judged (the stored answer is the tester's own, not rewritten), so its answered journeys are `not_judged` with the row's reason,
 * whatever the tester said, and carry no page note.
 *
 * Fence: the step label is the tester's words and the note is the page fact it recorded; both are untrusted text, cut and cleaned again here (control and invisible
 * characters, markdown links, a hard cap), and shown as text only. The note is kept only on the last step of a journey that did not pass. No page content or screenshot is read.
 * The journey's own text (a Spec criterion) is not sent: its closed `source` and criterion number are.
 */
export const STEP_LABEL_MAX = 120;
export const STEP_NOTE_MAX = 200;
export const MAX_ATTEMPTS_LISTED = 20;
export const JOURNEY_STATUSES = ['passed', 'failed', 'blocked', 'unproven', 'skipped', 'not_judged'] as const;
export type JourneyStatus = (typeof JOURNEY_STATUSES)[number];
export const STEP_RESULTS = ['passed', 'failed', 'not_passed', 'not_reached'] as const;
export type StepResult = (typeof STEP_RESULTS)[number];
/** The closed reasons a journey or a step did not pass. */
export const JOURNEY_REASONS = ['defect_found', 'blocked', 'no_evidence', 'not_answered', 'wrong_account', 'account_unverifiable'] as const;
export type JourneyReason = (typeof JOURNEY_REASONS)[number];
const SOURCES = ['criterion', 'recheck', 'standing', 'other'] as const;
export type JourneySource = (typeof SOURCES)[number];
/** The marks and the most own writes a stored note may carry out to the reader. */
export const NOTED_MARKS = ['none', ...Object.keys(SERVER_THINGS), ...BROWSER_THINGS] as [string, ...string[]];
export const NOTED_WROTE_MAX = 1000;

/** What a held point was judged on, from the row: words of our own lists and one bounded number, nothing else that was stored. */
function notedOf(noted: unknown): { mark?: string; kept?: SavedIn; wrote: number } | undefined {
  if (typeof noted !== 'object' || noted === null) return undefined;
  const { mark, kept, wrote } = noted as { mark?: unknown; kept?: unknown; wrote?: unknown };
  if (typeof wrote !== 'number' || !Number.isInteger(wrote) || wrote < 0) return undefined;
  const word = SAVED_IN.find((w) => w === kept);
  return { ...(typeof mark === 'string' && NOTED_MARKS.includes(mark) ? { mark } : {}), ...(word === undefined ? {} : { kept: word }), wrote: Math.min(wrote, NOTED_WROTE_MAX) };
}

export interface VerifyStepView {
  index: number;
  label: string;
  result: StepResult;
  reason: JourneyReason | null;
  note: string | null;
}
export interface VerifyJourneyView {
  id: string;
  source: JourneySource;
  /** The Spec criterion's 1-based number for a journey made from one; null otherwise. */
  criterion: number | null;
  status: JourneyStatus;
  reason: JourneyReason | null;
  steps_done: number;
  /** The three facts the pass rule reads. `page_fact`: at least one step states what the tester did together with a page fact or a number (the pass rule's own definition). */
  evidence: { page_fact: boolean; undo_checked: boolean; reloaded: boolean; /** The point is marked as changing nothing and no write of it was seen. */ nothing_changed?: true; put_back_by_server?: true; /** How the record says that put-back stands; absent where there is no record. */ put_back?: 'done' | 'pending' | 'failed'; /** Under which point the record shows this point's writes reversed, in our words (`this point`, `criterion 3`, `another check`). */ undone_under?: string };
  console_errors: number;
  console_kinds?: string[];
  steps: VerifyStepView[];
  /** D#6 P5: what the check was refused on this journey, by the app's own names; absent when nothing was. */
  refused?: string[];
  /** D#6: the step left to a person on this journey, in our words. */
  for_person?: string;
  /** Present when not every refused name was kept. */
  refused_more?: boolean;
  /** D#6 P5: present when the tester saw this journey fail while part of the check was refused; its status is then `blocked`, its last step `failed`. */
  reported_fail?: boolean;
  /** D#6: passed by looking alone, on the tester's word: nothing was clicked or typed on this point. */
  judged_without_acting?: true;
  seen_unsure?: 'page_too_large' | 'text_hidden' | 'text_unseen';
  /** The version (short) that failure was seen on, when the app changed after it. */
  seen_on?: string;
  /** Present when the check ended before this journey was answered: why. Its status is then `skipped`. */
  not_checked?: NotCheckedWhy;
  /** D#6: one sentence saying why the point came out as it did (verify/why.ts). Absent while the check has not finished. */
  why?: string;
  /** D#6: on a held point, its mark, the tester's word for where it saved and the number of its accepted writes. */
  noted?: { mark?: string; kept?: SavedIn; wrote: number };
}
export interface VerifyAttemptSummary {
  attempt: number;
  status: VerifyRowStatus;
  reason: VerifyReasonCode | null;
  at: string;
  /** How many criteria that attempt left for a person; above 0, its `verified` covers only part of the checklist. Absent on a row opened before it was recorded. */
  left_for_person?: number;
  /** A person's verdict on those points: `works` when every one is answered so, `broken` when any one does not work (the attempt then counts as failed). Absent otherwise. */
  person_judged?: 'works' | 'broken';
}
export interface VerifyAttemptDetail {
  attempt: number;
  status: VerifyRowStatus;
  reason: VerifyReasonCode | null;
  method: VerifyMethod | null;
  started_at: string | null;
  finished_at: string | null;
  journeys: VerifyJourneyView[];
  /** D#6: present on a check made in parts. `parts` counts the parts that have run to their end, `checked` the points any of them answered; `commits_differ`: the parts did not all check the same version; `problem_part`: on a row not finished, the first part that saw a failure. */
  progress?: { parts: number; checked: number; total: number; commits_differ: boolean; problem_part?: number; asked_again?: boolean };
  /** Every attempt at this merge, oldest first (at most 20, the newest kept). */
  attempts: VerifyAttemptSummary[];
}

interface Row {
  id: string;
  account_id: string;
  person_criteria: number[] | null;
  unread_criteria: number | null;
  person_broken: boolean;
  person_works: number;
  attempt: number;
  status: VerifyRowStatus;
  reason_code: VerifyReasonCode | null;
  method: VerifyMethod | null;
  started_at: Date | null;
  finished_at: Date | null;
  created_at: Date;
  result: JourneyResult[] | null;
  journeys: { id?: unknown; source?: unknown; persistence?: unknown }[];
  parts: VerifyPart[];
  part_points: string[] | null;
  deployed_commit: string | null;
  run_id: string | null;
}

/** The progress of a check made in parts. A finished row's last part is the row's own (`run_id`, `deployed_commit`), not one of the stored ones. */
function progressOf(row: Row, journeys: readonly VerifyJourneyView[], finished: boolean): VerifyAttemptDetail['progress'] {
  if (!Array.isArray(row.parts) || row.parts.length === 0) return undefined;
  const answered = answeredIds(finished && row.result !== null ? [...row.parts, { result: row.result }] : row.parts);
  const commits = new Set([...row.parts.map((p) => p.commit), ...(row.status === 'pending' || row.deployed_commit === null ? [] : [row.deployed_commit])]);
  // What an earlier part found is said at once; its bug is filed when the row ends. A part signed in as somebody else found nothing.
  const problem = row.parts.findIndex((p) => p.reason !== 'wrong_account' && p.reason !== 'account_unverifiable' && p.result.some((r) => r.result === 'fail'));
  const last = finished && row.run_id !== null && !row.parts.some((p) => p.run_id === row.run_id) ? 1 : 0;
  // A point asked on one version and again on another (the part in flight counts with the points it was given).
  const runs = [
    ...row.parts.map((p) => ({ commit: p.commit, ids: [...answeredIds([p])] })),
    ...(last === 1 && row.deployed_commit !== null ? [{ commit: row.deployed_commit, ids: [...answeredIds([{ result: row.result ?? [] }])] }] : []),
    ...(row.status === 'running' && row.deployed_commit !== null ? [{ commit: row.deployed_commit, ids: row.part_points ?? [] }] : []),
  ];
  const askedAgain = runs.some((later, n) => runs.slice(0, n).some((earlier) => earlier.commit !== later.commit && later.ids.some((id) => earlier.ids.includes(id))));
  return { parts: row.parts.length + last, checked: journeys.filter((j) => answered.has(j.id)).length, total: journeys.length, commits_differ: commits.size > 1, ...(askedAgain ? { asked_again: true } : {}), ...(problem < 0 || finished ? {} : { problem_part: problem + 1 }) };
}

const FINISHED = ['verified', 'failed', 'unverified'];

/** Row reasons that end a row before the answer's evidence is judged: the stored answer is the tester's own. */
const UNJUDGED_ROW_REASONS: readonly VerifyReasonCode[] = ['wrong_account', 'account_unverifiable'];

/**
 * The tester's words as they are shown: zero-width and direction characters are taken OUT first (cleaning would make each a space, and a key split by one would no
 * longer look like a key), then anything shaped like a credential is masked, then the cut.
 */
const shown = (raw: unknown, max: number): string => cleanVerifyText(redactText(cleanVerifyText(typeof raw === 'string' ? raw.replace(/\p{Cf}/gu, '') : '', 4_000), []), max);

/** The pass rule's step test, on stored data that may be malformed: a step counts when it states an action and a page fact or a number. */
function stepProves(s: unknown): boolean {
  const o = (s ?? {}) as { did?: unknown; dom_fact?: unknown; number?: unknown };
  return typeof o.did === 'string' && o.did.trim() !== '' && ((typeof o.dom_fact === 'string' && o.dom_fact.trim() !== '') || typeof o.number === 'number');
}

function evidenced(answered: JourneyResult, persistence?: unknown): boolean {
  try {
    return isEvidencedPass(answered, persistence);
  } catch {
    // fx-swallow-ok: stored answer data may be malformed; a throw from the pass rule means "not evidenced", which the view shows as such
    return false;
  }
}

export function viewJourney(held: { id?: unknown; source?: unknown; persistence?: unknown; text?: unknown }, answered: JourneyResult | undefined, finished: boolean, unjudged: VerifyReasonCode | null, method: VerifyMethod | null, record?: 'done' | 'pending' | 'failed', pointIds: ReadonlySet<string> = new Set()): VerifyJourneyView | null {
  if (typeof held.id !== 'string' || !JOURNEY_ID_RE.test(held.id)) return null;
  const source: JourneySource = (SOURCES as readonly unknown[]).includes(held.source) ? (held.source as JourneySource) : 'other';
  const m = source === 'criterion' || source === 'recheck' ? /^c(\d{1,2})$/.exec(held.id) : null;
  const base = { id: held.id, source, criterion: m === null ? null : Number(m[1]) };
  const notChecked = answered !== undefined && (NOT_CHECKED_WHY as readonly unknown[]).includes(answered.not_checked) ? answered.not_checked : undefined;
  if (answered === undefined || notChecked !== undefined || !Array.isArray(answered.steps)) {
    const why = journeyWhy({ status: 'skipped', reason: null, finished, note: null, ownWord: false, ...(notChecked === undefined ? {} : { notChecked }), reportedFail: false, forPerson: false, refused: false, reloaded: false, undoChecked: false, missing: [] });
    return { ...base, ...(why === null ? {} : { why }), ...(notChecked === undefined ? {} : { not_checked: notChecked }), status: 'skipped', reason: finished ? 'not_answered' : null, steps_done: 0, evidence: { page_fact: false, undo_checked: false, reloaded: false }, console_errors: 0, steps: [] };
  }
  const status: JourneyStatus = unjudged !== null ? 'not_judged' : answered.result === 'pass' ? (evidenced(answered, held.persistence) ? 'passed' : 'unproven') : answered.result === 'fail' ? 'failed' : answered.result === 'blocked' ? 'blocked' : 'unproven';
  const reportedFail = status === 'blocked' && answered.reported_fail === true;
  const reason: JourneyReason | null = status === 'passed' || reportedFail ? null : status === 'not_judged' ? (unjudged as JourneyReason) : status === 'failed' ? 'defect_found' : status === 'blocked' ? 'blocked' : 'no_evidence';
  const raw = answered.steps.slice(0, 20);
  const steps: VerifyStepView[] = raw.map((s, i) => {
    const last = i === raw.length - 1;
    const failedHere = last && (status === 'failed' || reportedFail);
    const blockedHere = last && status === 'blocked' && !reportedFail;
    const note = last && status !== 'passed' && status !== 'not_judged' ? shown(s?.dom_fact, STEP_NOTE_MAX) : '';
    return { index: i + 1, label: shown(s?.did, STEP_LABEL_MAX), result: failedHere ? 'failed' : blockedHere ? 'not_passed' : 'passed', reason: failedHere && !reportedFail ? 'defect_found' : blockedHere ? 'blocked' : null, note: note === '' ? null : note };
  });
  const pageFact = raw.some(stepProves);
  const consoleErrors = Number.isInteger(answered.console_errors) && answered.console_errors >= 0 ? Math.min(answered.console_errors, 100_000) : 0;
  const consoleKinds = (Array.isArray(answered.console_kinds) ? answered.console_kinds : []).slice(0, 5).map((k) => cleanVerifyText(k, 160)).filter((k) => k !== '');
  const refused = (Array.isArray(answered.refused) ? answered.refused : []).slice(0, 20).map((n) => cleanVerifyText(n, STEP_LABEL_MAX)).filter((n) => n !== '');
  const refusedMore = answered.refused_more === true;
  const forPerson = typeof answered.for_person === 'string' ? cleanVerifyText(answered.for_person, STEP_LABEL_MAX) : '';
  const unsure = status === 'blocked' && (answered.seen_unsure === 'page_too_large' || answered.seen_unsure === 'text_hidden' || answered.seen_unsure === 'text_unseen') ? answered.seen_unsure : undefined;
  const seenOn = reportedFail && typeof answered.seen_commit === 'string' && /^[0-9a-f]{40}$/.test(answered.seen_commit) ? answered.seen_commit.slice(0, 7) : undefined;
  const putBack = answered.put_back_by_server === true ? record : undefined;
  const stored = notedOf(answered.noted);
  const by = answered.undone_under;
  // Named only when it is a point of this row, and only in our words.
  const undoneUnder = typeof by !== 'string' || !pointIds.has(by) ? undefined : by === held.id ? 'this point' : /^c[1-9][0-9]?$/.test(by) ? `criterion ${by.slice(1)}` : 'another check';
  // `writes_seen` too: a write answered with a redirect, or refused, is not in `wrote`.
  const nothingChanged = stored?.mark === 'none' && stored.wrote === 0 && answered.writes_seen === 0;
  // What the pass rule (isEvidencedPass) asks and this answer does not show.
  const needsReload = readPersistence(held.persistence) !== 'view_only' || (Number.isInteger(answered.writes_seen) && answered.writes_seen! > 0);
  const missing = [
    ...(pageFact ? [] : ['a page fact' as const]),
    ...(answered.undo_checked === true || answered.put_back_by_server === true ? [] : ['an undo' as const]),
    ...(needsReload && (answered.reloaded !== true || answered.reloads_seen === 0) ? ['a reload' as const] : []),
  ];
  const why = journeyWhy({ status, reason, finished, note: steps.at(-1)?.note ?? null, ...(unsure === undefined ? {} : { unsure }), reportedFail, ...(seenOn === undefined ? {} : { seenOn }), forPerson: forPerson !== '', forPersonText: forPerson, refused: refused.length > 0 || refusedMore, ...(typeof answered.held_by === 'string' ? { heldBy: answered.held_by } : {}), ...(Array.isArray(answered.held_also) ? { heldAlso: answered.held_also.filter((code) => typeof code === 'string') } : {}),...(typeof held.text === 'string' ? { point: shown(held.text, 500) } : {}), ownWord: method !== null && method !== 'playwright_sandbox', reloaded: answered.reloaded === true && answered.reloads_seen !== 0, ...(nothingChanged ? { nothingChanged } : {}), ...(undoneUnder === undefined ? {} : { undoneUnder }), undoChecked: answered.undo_checked === true, ...(putBack === undefined ? {} : { putBack }), missing });
  const noted = status === 'blocked' && typeof answered.held_by === 'string' && answered.held_by !== 'tester' ? notedOf(answered.noted) : undefined;
  return { ...base, ...(status === 'passed' && answered.judged_without_acting === true ? { judged_without_acting: true as const } : {}), ...(why === null ? {} : { why }), ...(noted === undefined ? {} : { noted }), ...(consoleKinds.length === 0 ? {} : { console_kinds: consoleKinds }), ...(refused.length === 0 ? {} : { refused }), ...(refusedMore ? { refused_more: true } : {}), ...(forPerson === '' ? {} : { for_person: forPerson }), ...(reportedFail ? { reported_fail: true } : {}), ...(status === 'blocked' && (answered.seen_unsure === 'page_too_large' || answered.seen_unsure === 'text_hidden' || answered.seen_unsure === 'text_unseen') ? { seen_unsure: answered.seen_unsure } : {}),...(reportedFail && typeof answered.seen_commit === 'string' && /^[0-9a-f]{40}$/.test(answered.seen_commit) ? { seen_on: answered.seen_commit.slice(0, 7) } : {}), status, reason, steps_done: steps.length, evidence: { page_fact: pageFact, undo_checked: answered.undo_checked === true, reloaded: answered.reloaded === true, ...(nothingChanged ? { nothing_changed: true as const } : {}), ...(undoneUnder === undefined ? {} : { undone_under: undoneUnder }), ...(answered.put_back_by_server === true ? { put_back_by_server: true as const } : {}), ...(putBack === undefined ? {} : { put_back: putBack }) }, console_errors: consoleErrors, steps };
}

/**
 * The item's newest merge's attempt `attempt` (default: the newest attempt), or null when verification is off for the repository, the item has no row, or no such attempt exists.
 * The tenant's row-level security scopes the account; a member may read.
 */
export async function readVerifyAttempt(client: Pick<PoolClient, 'query'>, itemId: string, attempt?: number): Promise<VerifyAttemptDetail | null> {
  // Bug 174: a child checked together with its sibling shows the shared row's attempts.
  const workItemId = (await resolveVerifyHome(client, itemId)).homeId;
  const { rows } = await client.query<Row>(
    `SELECT r.id, r.account_id, r.attempt, r.status, r.reason_code, r.method, r.started_at, r.finished_at, r.created_at, r.result, r.journeys, r.parts, r.part_points, r.deployed_commit, r.run_id, r.person_criteria, r.unread_criteria,
            EXISTS (SELECT 1 FROM verify_person_answers a WHERE a.account_id = r.account_id AND a.verify_row_id = r.id AND a.answer = 'broken') AS person_broken,
            (SELECT COALESCE(sum(CASE WHEN a.point = 0 THEN r.unread_criteria ELSE 1 END), 0)::int FROM verify_person_answers a WHERE a.account_id = r.account_id AND a.verify_row_id = r.id AND a.answer = 'works') AS person_works
       FROM verify_rows r
       JOIN verify_settings s ON s.repo_id = r.repo_id AND s.account_id = r.account_id AND s.enabled
      WHERE r.work_item_id = $1::uuid
        AND r.merge_sha = (SELECT n.merge_sha FROM verify_rows n WHERE n.work_item_id = $1::uuid ORDER BY n.created_at DESC, n.id DESC LIMIT 1)
      ORDER BY r.attempt DESC
      LIMIT ${MAX_ATTEMPTS_LISTED}`,
    [workItemId],
  );
  const known = rows.filter((r) => VERIFY_ROW_STATUSES.includes(r.status));
  const pick = attempt === undefined ? known[0] : known.find((r) => r.attempt === attempt);
  if (pick === undefined) return null;
  const finished = FINISHED.includes(pick.status);
  const answers = new Map((Array.isArray(pick.result) ? pick.result : []).map((j) => [j.id, j]));
  // The put-back runs after the verdict, so what a point says of it is read now, not stored.
  const record = [...answers.values()].some((j) => j.put_back_by_server === true) ? await readVerifyServerPutBack(client, pick.account_id, pick.id) : undefined;
  const pointIds = new Set((Array.isArray(pick.journeys) ? pick.journeys : []).map((j) => String(j.id)));
  const journeys = (Array.isArray(pick.journeys) ? pick.journeys : []).slice(0, 60).map((j) => viewJourney(j, answers.get(j.id as string), finished, pick.status === 'unverified' && pick.reason_code !== null && UNJUDGED_ROW_REASONS.includes(pick.reason_code) ? pick.reason_code : null, pick.method, record, pointIds)).filter((j): j is VerifyJourneyView => j !== null);
  const progress = progressOf(pick, journeys, finished);
  return {
    ...(progress === undefined ? {} : { progress }),
    attempt: pick.attempt,
    status: pick.status,
    reason: pick.status === 'unverified' && pick.reason_code !== null && VERIFY_REASON_CODES.includes(pick.reason_code) ? pick.reason_code : null,
    method: pick.method !== null && VERIFY_METHODS.includes(pick.method) ? pick.method : null,
    started_at: pick.started_at === null ? null : pick.started_at.toISOString(),
    finished_at: pick.finished_at === null ? null : pick.finished_at.toISOString(),
    // A row that has not finished shows outcomes only for the points a finished part answered; a point being asked again now shows none.
    journeys: finished ? journeys : journeys.map((j) => {
      const part = (pick.part_points ?? []).includes(j.id) ? undefined : (Array.isArray(pick.parts) ? [...pick.parts] : []).reverse().find((p) => p.commit === pick.deployed_commit && answeredIds([p]).has(j.id));
      if (part === undefined) {
        const { why: _why, ...held } = j;
        return { ...held, status: 'skipped' as const, reason: null };
      }
      const unjudged = part.reason !== null && UNJUDGED_ROW_REASONS.includes(part.reason) ? part.reason : null;
      return viewJourney((pick.journeys ?? []).find((h) => h.id === j.id)!, part.result.find((r) => r.id === j.id), true, unjudged, pick.method) ?? j;
    }),
    attempts: known
      .map((r) => ({ attempt: r.attempt, status: r.status, reason: r.status === 'unverified' && r.reason_code !== null && VERIFY_REASON_CODES.includes(r.reason_code) ? r.reason_code : null, at: (r.finished_at ?? r.created_at).toISOString(), ...(r.person_criteria === null ? {} : { left_for_person: leftForPerson(r) }), ...(r.person_broken ? { person_judged: 'broken' as const } : r.person_works > 0 && r.person_works >= leftForPerson(r) ? { person_judged: 'works' as const } : {}) }))
      .reverse(),
  };
}
