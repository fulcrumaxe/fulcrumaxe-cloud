import { isBrowserThing, isServerThing, SERVER_THINGS, type ServerThing } from './changeMark.js';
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

/** What a part saw while signed in as somebody else says nothing: its failures are not counted against the app. */
const trusted = (p: Pick<VerifyPart, 'reason'>): boolean => p.reason !== 'wrong_account' && p.reason !== 'account_unverifiable';
/** How often the version changes along these commits, in their order. */
const versionChanges = (commits: readonly string[]): number => commits.filter((c, i) => i > 0 && c !== commits[i - 1]).length;

/**
 * The finished parts whose answers still stand when the app is at `current`. All of them while the version holds. After one change the older version's parts are
 * superseded: their points are asked again, except one the tester saw fail (`reported_fail`): that observation stands, for a person, and is never asked away.
 * After a second change null: no further part can make a pass. Once a part saw a failure all stand and nothing is asked
 * again: the check can no longer pass, the points not yet asked are still worth their faults.
 */
export function countedParts(parts: readonly VerifyPart[], current: string): VerifyPart[] | null {
  if (parts.some((p) => trusted(p) && p.result.some((r) => r.result === 'fail'))) return [...parts];
  const changes = versionChanges([...parts.map((p) => p.commit), current]);
  if (changes === 0) return [...parts];
  if (changes !== 1) return null;
  return parts.flatMap((p) => {
    if (p.commit === current) return [p];
    const seen = trusted(p) ? p.result.filter((r) => r.reported_fail === true) : [];
    return seen.length === 0 ? [] : [{ ...p, result: seen }];
  });
}

/** Reasons that say the whole check cannot go on: no further part is run. */
const ENDS_THE_CHECK: ReadonlySet<VerifyReasonCode> = new Set(['wrong_account', 'account_unverifiable', 'commit_not_deployed', 'deployment_unreachable', 'envelope_rejected', 'sign_in_refused', 'verify_disabled']);

/** Whether the row goes on to another part after `last`: the row is a split one, this part answered something, points are left and the table has room. */
export function goesOn(journeys: readonly Journey[], parts: readonly VerifyPart[], last: VerifyPart): boolean {
  if (journeys.length <= PART_SIZE || (last.reason !== null && ENDS_THE_CHECK.has(last.reason)) || answeredIds([last]).size === 0) return false;
  const standing = countedParts([...parts, last], last.commit);
  return standing !== null && parts.length + 1 < MAX_PARTS && nextPartPoints(journeys, standing).length > 0;
}

/** The tables a change to a thing may touch: what the server records it in, and what it also moves (a comment its discussion, a correction its item). */
const touched = (thing: ServerThing): readonly string[] => [...SERVER_THINGS[thing], ...(thing === 'comment' ? ['discussions'] : thing === 'correction' || thing === 'exclude-rule' ? ['work_items'] : [])];

/** How a point that only reads may name what it reads. */
const READS: readonly (readonly [ServerThing, RegExp])[] = (
  [['comment', 'comments?|repl(?:y|ies)'], ['discussion', 'discussions?'], ['item', 'items?'], ['correction', 'corrections?'], ['notice', 'notices?'], ['picture', 'pictures?|wallpapers?'], ['exclude-rule', 'rules?|exclud\\w*|exclusions?|pins?'], ['track', 'tracks?'], ['interview-setting', 'interview settings?'], ['interview', 'interviews?']] as const
).map(([thing, words]) => [thing, new RegExp(`\\b(?:${words})\\b`, 'i')]);

/**
 * Whether a failure of `later` may come from the change `earlier` made and that is now put back. With both marks known this is one question: do they touch a table in
 * common. A point that only reads carries no mark of what it reads, so its words say it; one that names nothing known cannot be ruled out. An earlier change whose
 * tables are unknown (no mark, or `other`) keeps the word check used after a refused save.
 */
function linked(earlier: Pick<Journey, 'text' | 'change'>, later: Pick<Journey, 'text' | 'change'>): boolean {
  const words = (): boolean => mayFollow(earlier.text, later.text);
  const named = thingsIn(later.text).filter((t) => !LOOSE.has(t));
  if (isBrowserThing(earlier.change)) {
    if (later.change !== 'none') return later.change === undefined ? words() : later.change === earlier.change;
    // `windows` and `filters` are named in the singular by the word check.
    const seen = thingsIn(later.text).filter((t) => t !== 'app');
    return seen.length === 0 || seen.includes(earlier.change!.replace(/s$/, ''));
  }
  if (!isServerThing(earlier.change) || earlier.change === 'other') return words();
  const changedTables = touched(earlier.change);
  const shares = (things: readonly ServerThing[]) => things.some((t) => touched(t).some((table) => changedTables.includes(table)));
  if (isServerThing(later.change) && later.change !== 'other') return shares([later.change]);
  if (later.change === 'none') {
    const read = READS.filter(([, re]) => re.test(later.text)).map(([thing]) => thing);
    return read.length > 0 ? shares(read) : named.length === 0;
  }
  return isBrowserThing(later.change) ? false : words();
}

/**
 * A later part runs after an earlier part's changes were put back, so a failure of a point that may need one of them says nothing about the app: it goes to a person,
 * marked as one the tester saw fail. Only a failure with no link to any earlier change is a failure of the app.
 */
export function holdFailuresAfterPutBack(journeys: readonly Journey[], earlier: readonly Pick<VerifyPart, 'result'>[], result: readonly JourneyResult[]): { result: JourneyResult[]; held: number } {
  const byId = new Map(journeys.map((j) => [j.id, j]));
  const answered = answeredIds(earlier);
  const changed = journeys.filter((j) => answered.has(j.id) && changing(j));
  let held = 0;
  const out = result.map((r) => {
    const point = byId.get(r.id) ?? { text: '' };
    if (r.result !== 'fail' || !changed.some((before) => linked(before, point))) return r;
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

/** Each point's latest answer, except that a failure seen once stays; a point no part answered is named as not checked. */
function combinedResult(journeys: readonly Journey[], parts: readonly VerifyPart[]): JourneyResult[] {
  const latest = new Map<string, JourneyResult>();
  const answers = parts.map((p) => (trusted(p) ? p.result : p.result.map((r) => (r.result === 'fail' ? { ...r, result: 'blocked' as const, reported_fail: true } : r))));
  const last = parts.at(-1)?.commit;
  answers.forEach((result, i) => {
    const commit = parts[i]!.commit;
    for (const r of result) {
      const held = latest.get(r.id);
      // A failure stays, and so does one the tester saw, unless a later answer is a failure itself.
      if (held?.result === 'fail' || (held?.reported_fail === true && r.result !== 'fail')) continue;
      if (r.not_checked !== undefined && held !== undefined && held.not_checked === undefined) continue;
      latest.set(r.id, r.reported_fail === true && commit !== last ? { ...r, seen_commit: commit } : r);
    }
  });
  return journeys.map((j) => latest.get(j.id) ?? { id: j.id, result: 'unverified', steps: [], console_errors: 0, undo_checked: false, reloaded: false, not_checked: 'stopped' });
}

/**
 * What the parts add up to. A failure found by any part fails the row, however the later ones ended, unless the account was not the test account. Otherwise `ending`
 * (why the row cannot go on), else `verified` only when the parts that still stand at the last one's version (`countedParts`) all passed and between them answered
 * every point, else the first of them that did not pass says why.
 */
export function combineParts(journeys: readonly Journey[], parts: readonly VerifyPart[], ending?: Ending): FinishInput {
  const result = combinedResult(journeys, parts);
  const matched = parts.map((p) => p.account_check).find((c) => c !== null) ?? null;
  const badAccount = ending?.reason === 'wrong_account' || ending?.reason === 'account_unverifiable';
  if (!badAccount && result.some((r) => r.result === 'fail')) return { status: 'failed', result, ...(matched === 'matched' ? { accountCheck: matched } : {}) };
  // A standing-only part reads `no_visible_journeys`; whether the row has a criterion at all is decided on the whole row when it finishes.
  const standing = parts.length === 0 ? [] : countedParts(parts, parts.at(-1)!.commit);
  const poor = (standing ?? []).find((p) => p.status !== 'verified' && p.reason !== 'no_visible_journeys');
  const why: Ending | undefined = ending ?? (poor !== undefined ? { reason: poor.reason ?? 'journeys_missing', detail: poor.detail, accountCheck: poor.account_check } : result.some((r) => r.not_checked !== undefined) ? { reason: 'journeys_missing' } : undefined);
  // A pass is of one version: every point answered on the last one. Anything else, with no other reason, is a person's to take.
  const answeredThere = answeredIds(standing ?? []);
  if (why === undefined && (standing === null || journeys.some((j) => !answeredThere.has(j.id)))) return { status: 'unverified', reason: 'versions_differ', result, ...(matched === null ? {} : { accountCheck: matched }) };
  if (why === undefined) return { status: 'verified', result, ...(matched === null ? {} : { accountCheck: matched }) };
  const accountCheck = why.accountCheck ?? (why.reason === 'wrong_account' ? 'mismatch' : why.reason === 'account_unverifiable' ? 'unverifiable' : matched === 'matched' ? matched : null);
  return { status: 'unverified', reason: why.reason, result, ...(why.detail == null ? {} : { detail: why.detail }), ...(accountCheck === null ? {} : { accountCheck }) };
}
