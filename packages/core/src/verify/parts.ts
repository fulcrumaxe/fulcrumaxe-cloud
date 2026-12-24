import type { Journey } from './journeys.js';
import { makesAChange, mayFollow, thingsIn } from './saves.js';
import type { AccountCheck, FinishInput, JourneyResult, VerifyDetailCode, VerifyReasonCode } from './rows.js';

/**
 * D#6: a check with more points than one run can hold is made in parts. Each part is a run of its own, with its own sign-in and put-back, one after the other; the
 * row waits between them. Everything here is pure: which points go together, what is left, and what the parts add up to.
 */
export const PART_SIZE = 6;
/** The table allows no more. A row has at most 60 points, and a part that answered none ends the row. */
export const MAX_PARTS = 12;

export interface VerifyPart {
  /** When the part ended (ISO 8601): the row's place in the repository's line. */
  at: string;
  /** The commit the app reported when the part's run started. */
  commit: string;
  run_id: string;
  status: 'verified' | 'failed' | 'unverified';
  reason: VerifyReasonCode | null;
  detail: VerifyDetailCode | null;
  account_check: AccountCheck | null;
  result: JourneyResult[];
}

/** Words that tie nothing together: nearly every point of a screen has them. */
const LOOSE = new Set(['window', 'app']);

/** Whether one point may use what the other saved: they name a thing in common and one of them changes something. */
const changing = (j: Pick<Journey, 'text' | 'change'>): boolean => (j.change !== undefined && j.change !== 'none') || makesAChange(j.text);

const belongTogether = (a: Journey, b: Journey): boolean => {
  if (!changing(a) && !changing(b)) return false;
  const things = thingsIn(a.text).filter((t) => !LOOSE.has(t));
  return thingsIn(b.text).some((t) => things.includes(t));
};

/**
 * The points in parts of at most `PART_SIZE`. Points that belong together go into the same part (a smaller part is better than splitting them), and points of the
 * same screen next to each other. A group larger than a part is cut in its own order. Inside a part the points keep the row's order.
 */
export function groupPoints(points: readonly Journey[]): Journey[][] {
  if (points.length <= PART_SIZE) return points.length === 0 ? [] : [[...points]];
  const group = points.map((_, i) => i);
  const root = (i: number): number => (group[i] === i ? i : (group[i] = root(group[i]!)));
  for (let i = 0; i < points.length; i++) for (let j = i + 1; j < points.length; j++) if (belongTogether(points[i]!, points[j]!)) group[root(j)] = root(i);
  const together = new Map<number, number[]>();
  points.forEach((_, i) => together.set(root(i), [...(together.get(root(i)) ?? []), i]));
  const chunks = [...together.values()].flatMap((members) => Array.from({ length: Math.ceil(members.length / PART_SIZE) }, (_, n) => members.slice(n * PART_SIZE, (n + 1) * PART_SIZE)));
  const screen = (chunk: readonly number[]) => points[chunk[0]!]!.start ?? '';
  const firstOfScreen = new Map<string, number>();
  for (const c of chunks) firstOfScreen.set(screen(c), Math.min(firstOfScreen.get(screen(c)) ?? c[0]!, c[0]!));
  chunks.sort((a, b) => firstOfScreen.get(screen(a))! - firstOfScreen.get(screen(b))! || a[0]! - b[0]!);
  const parts: number[][] = [];
  for (const chunk of chunks) {
    const room = parts.find((p) => p.length + chunk.length <= PART_SIZE);
    if (room === undefined) parts.push([...chunk]);
    else room.push(...chunk);
  }
  return parts.map((p) => [...p].sort((a, b) => a - b).map((i) => points[i]!));
}

/** The ids some finished part gave an answer for. A point a run ended without reaching is not answered. */
export const answeredIds = (parts: readonly Pick<VerifyPart, 'result'>[]): Set<string> => new Set(parts.flatMap((p) => p.result.filter((r) => r.not_checked === undefined).map((r) => r.id)));

/** The points the next run of a row checks: all of them on a row of one part, else the group that holds the first point nobody answered yet. */
export function nextPartPoints(journeys: readonly Journey[], parts: readonly Pick<VerifyPart, 'result'>[]): Journey[] {
  const done = answeredIds(parts);
  return groupPoints(journeys.filter((j) => !done.has(j.id)))[0] ?? [];
}

/** Reasons that say the whole check cannot go on: no further part is run. */
const ENDS_THE_CHECK: ReadonlySet<VerifyReasonCode> = new Set(['wrong_account', 'account_unverifiable', 'commit_not_deployed', 'deployment_unreachable', 'envelope_rejected', 'sign_in_refused', 'verify_disabled']);

/** Whether the row goes on to another part after `last`: the row is a split one, this part answered something, points are left and the table has room. */
export function goesOn(journeys: readonly Journey[], parts: readonly VerifyPart[], last: VerifyPart): boolean {
  if (journeys.length <= PART_SIZE || (last.reason !== null && ENDS_THE_CHECK.has(last.reason)) || answeredIds([last]).size === 0) return false;
  return parts.length + 1 < MAX_PARTS && nextPartPoints(journeys, [...parts, last]).length > 0;
}

/**
 * A later part runs after an earlier part's changes were put back, so a failure of a point that may need one of them says nothing about the app: it goes to a person,
 * marked as one the tester saw fail. The same word check as after a refused save.
 */
export function holdFailuresAfterPutBack(journeys: readonly Journey[], earlier: readonly Pick<VerifyPart, 'result'>[], result: readonly JourneyResult[]): { result: JourneyResult[]; held: number } {
  const text = new Map(journeys.map((j) => [j.id, j.text]));
  const answered = answeredIds(earlier);
  const changed = journeys.filter((j) => answered.has(j.id) && changing(j)).map((j) => j.text);
  let held = 0;
  const out = result.map((r) => {
    if (r.result !== 'fail' || !changed.some((before) => mayFollow(before, text.get(r.id) ?? ''))) return r;
    held += 1;
    return { ...r, result: 'blocked' as const, reported_fail: true };
  });
  return { result: out, held };
}

export interface Ending {
  reason: VerifyReasonCode;
  detail?: VerifyDetailCode | null;
  accountCheck?: AccountCheck | null;
}

/** What the runs of a whole check are planned to cost: each part's own cap, added up. */
export const plannedUsd = (journeys: readonly Journey[], partUsd: (points: number) => number): number => groupPoints(journeys).reduce((sum, part) => sum + partUsd(part.length), 0);

/** Each point's latest answer; a point no part answered is named as not checked. */
function combinedResult(journeys: readonly Journey[], parts: readonly VerifyPart[]): JourneyResult[] {
  const latest = new Map<string, JourneyResult>();
  // What a part saw while signed in as somebody else says nothing: its failures are not counted against the app.
  const trusted = (p: VerifyPart) => p.reason !== 'wrong_account' && p.reason !== 'account_unverifiable';
  const answers = parts.map((p) => (trusted(p) ? p.result : p.result.map((r) => (r.result === 'fail' ? { ...r, result: 'blocked' as const, reported_fail: true } : r))));
  for (const result of answers) for (const r of result) if (r.not_checked === undefined || !latest.has(r.id) || latest.get(r.id)!.not_checked !== undefined) latest.set(r.id, r);
  return journeys.map((j) => latest.get(j.id) ?? { id: j.id, result: 'unverified', steps: [], console_errors: 0, undo_checked: false, reloaded: false, not_checked: 'stopped' });
}

/**
 * What the parts add up to. A failure found by any part fails the row, however the later ones ended, unless the account was not the test account. Otherwise `ending`
 * (why the row cannot go on), else `verified` only when every part passed, every point was answered and all checked one version, else the first part that did not pass
 * says why.
 */
export function combineParts(journeys: readonly Journey[], parts: readonly VerifyPart[], ending?: Ending): FinishInput {
  const result = combinedResult(journeys, parts);
  const matched = parts.map((p) => p.account_check).find((c) => c !== null) ?? null;
  const badAccount = ending?.reason === 'wrong_account' || ending?.reason === 'account_unverifiable';
  if (!badAccount && result.some((r) => r.result === 'fail')) return { status: 'failed', result, ...(matched === 'matched' ? { accountCheck: matched } : {}) };
  // A standing-only part reads `no_visible_journeys`; whether the row has a criterion at all is decided on the whole row when it finishes.
  const poor = parts.find((p) => p.status !== 'verified' && p.reason !== 'no_visible_journeys');
  const why: Ending | undefined = ending ?? (poor !== undefined ? { reason: poor.reason ?? 'journeys_missing', detail: poor.detail, accountCheck: poor.account_check } : result.some((r) => r.not_checked !== undefined) ? { reason: 'journeys_missing' } : undefined);
  // A pass is of one version. Parts that checked different ones, each holding the change, are a person's to take.
  if (why === undefined && new Set(parts.map((p) => p.commit)).size > 1) return { status: 'unverified', reason: 'versions_differ', result, ...(matched === null ? {} : { accountCheck: matched }) };
  if (why === undefined) return { status: 'verified', result, ...(matched === null ? {} : { accountCheck: matched }) };
  const accountCheck = why.accountCheck ?? (why.reason === 'wrong_account' ? 'mismatch' : why.reason === 'account_unverifiable' ? 'unverifiable' : matched === 'matched' ? matched : null);
  return { status: 'unverified', reason: why.reason, result, ...(why.detail == null ? {} : { detail: why.detail }), ...(accountCheck === null ? {} : { accountCheck }) };
}
