import { isRunnerMode } from '../repos/runnerModes.js';
import { needsBillingPage } from './billing.js';
import { extractChange, extractPerson, isChangeMark, personReason, type ChangeMark, type PersonWhy } from './changeMark.js';
import { plannedWords, wordsAgainstMark } from './saves.js';
import { classifyCriteria, classifyPersistence, type PersistenceKind } from './criteria.js';
import { extractStart, isStartApp } from './startApps.js';

/**
 * D#6 V1: the journeys a verification row will check, derived before the run and without a model.
 *
 * A journey is {id, source, text}: one per numbered acceptance criterion of the item's Spec, one per standing journey the repository keeps in its verify
 * settings, and, when an earlier row failed a journey, that journey again with source `recheck`. Everything here is plain text that is cut to a length and
 * stripped of control characters, links and invisible characters before it is stored, because it is shown on a card and later handed to a tester.
 */
export const JOURNEY_SOURCES = ['criterion', 'standing', 'recheck'] as const;
export type JourneySource = (typeof JOURNEY_SOURCES)[number];
export interface Journey {
  id: string;
  source: JourneySource;
  text: string;
  /** D#749: the app the tester opens first (an id from `VERIFY_START_APPS`); absent when the Spec named none. */
  start?: string;
  /**
   * D#749 VERIFY-RELOAD-ONLY-FOR-PERSISTED: `view_only` when the criterion is a filter, sort, expand or reading of the page (a reload cannot prove it); absent or any other value reads as
   * `persisted`, which needs a reload to pass. Set only where the journeys are derived, never by the tester.
   */
  persistence?: PersistenceKind;
  /** D#6: whether checking it needs a change, and on what (changeMark.ts). Absent: the Spec did not say, and a check that may save leaves it to a person. */
  change?: ChangeMark;
}
/** A point that needs a change is never read as view-only: what it saves has to be there after a reload. */
const viewOnly = (text: string, change: ChangeMark | undefined): boolean => (change === undefined || change === 'none') && classifyPersistence(text) === 'view_only';
export interface StandingJourney {
  id: string;
  text: string;
}

export const MAX_JOURNEYS = 60;
export const MAX_CRITERIA = 30;
/** How far past `MAX_CRITERIA` the list is still counted, so a row can say how many were not read. */
export const MAX_COUNTED_CRITERIA = 999;
export const MAX_STANDING = 20;
export const MAX_JOURNEY_TEXT = 400;
/** The id prefix of a criterion journey carried from another item. */
export const FOREIGN_PREFIX = 'f_';
/** A journey that checks an acceptance criterion, this item's or the one it was filed from. */
export const CRITERION_JOURNEY_RE = /^(?:f_)?c\d+$/;
export const JOURNEY_ID_RE = /^[a-z][a-z0-9_]{0,39}$/;
const STANDING_ID_RE = /^[a-z][a-z0-9_]{0,31}$/;

// Control characters, line and paragraph separators, the byte-order mark, zero-width and bidi controls.
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;

/**
 * Text from a Spec, a page or a model, made safe to store and show as text: always whole characters (the database refuses half of one, which would fail the write
 * that holds it), no control or invisible characters, no markdown link or image (its label stays), one line, cut to `max`. */
export function cleanVerifyText(raw: unknown, max: number = MAX_JOURNEY_TEXT): string {
  if (typeof raw !== 'string') return '';
  const noLinks = raw.replace(/\p{Surrogate}/gu, '\ufffd').replace(/!?\[([^\]\n]{0,400})\]\([^)\n]{0,2000}\)/g, '$1');
  const cut = noLinks.replace(INVISIBLE, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  // The cut counts UTF-16 units: a first half left at the end goes with its second.
  return cut.replace(/[\ud800-\udbff]$/, '').trim();
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/;
const PM_SPEC_LABEL = /^Project-manager Spec \(model text, quoted as data\):\s*$/;
const CRITERION_LINE = /^ {0,3}\d{1,3}[.)]\s+(\S.*)$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const ACCEPTANCE_HEADING = /^acceptance criteria\b/i;

interface OpenFence {
  ch: string;
  len: number;
}

/** The fence a line opens, or null. A backtick fence's info string cannot hold a backtick (that is inline code). */
function opensFence(line: string): OpenFence | null {
  const f = FENCE_OPEN.exec(line);
  if (f === null || (f[1]![0] === '`' && f[2]!.includes('`'))) return null;
  return { ch: f[1]![0]!, len: f[1]!.length };
}

/** CommonMark: a fence closes only on the same character, at least as many of it as opened the fence, and nothing else on the line. */
function closesFence(line: string, open: OpenFence): boolean {
  const m = FENCE_CLOSE.exec(line);
  return m !== null && m[1]![0] === open.ch && m[1]!.length >= open.len;
}

/** Whether an "Acceptance criteria" heading stands on `lines` outside code fences (the same fence tracking as the reading loop). */
function hasAcceptanceHeading(lines: readonly string[]): boolean {
  let open: OpenFence | null = null;
  for (const line of lines) {
    if (open !== null) {
      if (closesFence(line, open)) open = null;
      continue;
    }
    open = opensFence(line);
    if (open !== null) continue;
    const h = HEADING.exec(line);
    if (h !== null && ACCEPTANCE_HEADING.test(h[2]!)) return true;
  }
  return false;
}

/** The criteria on `lines` outside code fences; with `byHeading`, only those under an "Acceptance criteria" heading when the text has one. */
function criteriaOutsideFences(lines: readonly string[], byHeading: boolean): string[] {
  const out: string[] = [];
  const scoped = byHeading && hasAcceptanceHeading(lines);
  let level = 0; // level of the Acceptance criteria heading being read; 0 = outside it
  let open: OpenFence | null = null;
  for (const line of lines) {
    if (open !== null) {
      if (closesFence(line, open)) open = null;
      continue;
    }
    open = opensFence(line);
    if (open !== null) continue;
    const h = HEADING.exec(line);
    if (h !== null && scoped) {
      const l = h[1]!.length;
      if (ACCEPTANCE_HEADING.test(h[2]!)) level = l;
      else if (level !== 0 && l <= level) level = 0;
      continue;
    }
    if (scoped && level === 0) continue;
    const m = CRITERION_LINE.exec(line);
    if (m === null) continue;
    const text = cleanVerifyText(m[1]);
    if (text !== '') out.push(text);
    if (out.length >= MAX_COUNTED_CRITERIA) break;
  }
  return out;
}

/** The lines of the quoted block that follows the "Project-manager Spec" label, or null when the body has no such block. */
function quotedSpecLines(lines: readonly string[]): string[] | null {
  // The label counts only at the top level, outside every fence (a forged one inside the summary's quoted block does not).
  let label = -1;
  let fence: OpenFence | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence !== null) {
      if (closesFence(line, fence)) fence = null;
      continue;
    }
    fence = opensFence(line);
    if (fence === null && PM_SPEC_LABEL.test(line)) {
      label = i;
      break;
    }
  }
  if (label < 0) return null;
  let at = label + 1;
  while (at < lines.length && lines[at]!.trim() === '') at++;
  const first = at < lines.length ? lines[at]! : '';
  const open = opensFence(first);
  // The pipeline's own container: seven or more backticks and the label `untrusted-<hex nonce>`.
  if (open === null || open.ch !== '`' || open.len < 7 || !/^ {0,3}`+untrusted-[0-9a-f]+\s*$/.test(first)) return null;
  const inner: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (closesFence(line, open)) break;
    inner.push(line);
  }
  return inner;
}

/**
 * The numbered list items of a Spec body, in order: `1. text` or `1) text`, at most three spaces of indent. At most MAX_CRITERIA.
 *
 * The stored Spec quotes the project-manager's text inside an untrusted fence after a "Project-manager Spec" line (pipeline plan/spec.ts). When that block is
 * there, only it is read (under its "Acceptance criteria" heading when it has one): the Consensus Summary block, the allowed-files block and any code sample
 * inside the Spec are ignored. A body without that block (an older or hand-written Spec) is read outside code fences.
 */
export function parseSpecCriteria(body: string | null | undefined): string[] {
  return numberedCriteria(body).slice(0, MAX_CRITERIA);
}

/** The numbers of the browser criteria of a Spec text that say nothing usable about needing a change: what the Spec writer is asked for once more. */
export function unmarkedCriteria(specText: string): number[] {
  const plan = planJourneys({ specBody: specText, standing: [] });
  const untagged = plan.journeys.filter((j) => j.change === undefined).map((j) => Number(j.id.slice(1)));
  const atOdds = personPointTexts(specText, plan.personCriteria).filter((p) => p.why === 'disagrees').map((p) => p.n);
  // And a browser point the check will likely hand back for its words; it stays a browser point whatever the writer answers. A guess (`may`) asks nothing.
  const likely = approvalPoints(specText).marked.filter((p) => p.yours === 'probably').map((p) => p.n);
  return [...untagged, ...atOdds, ...likely].sort((a, b) => a - b);
}

/** The words of a point that tell it apart from another. */
const wordsOf = (text: string): Set<string> => new Set((text.toLowerCase().match(/[a-z]{3,}/g) ?? []).filter((w) => !['the', 'and', 'then', 'that', 'with', 'its'].includes(w)));
/** Half the words of the two together are in both: the same point, reworded. */
const samePoint = (a: Set<string>, b: Set<string>): number => {
  const both = [...a].filter((w) => b.has(w)).length;
  return both === 0 ? 0 : both / (a.size + b.size - both);
};

/**
 * How many of the points the check would likely have handed back in the first text the second one has not answered: gone, replaced by another, or only called a
 * change nobody can name (`other`). A point is found by its words, so a renumbered answer is judged the same; by its number only where the second answer says
 * it saves a named thing, since a point rewritten to say what is saved may share few words with the first.
 */
function unanswered(first: string, second: string): number {
  const after = approvalPoints(second);
  const points: { n: number; text: string; change?: ChangeMark | null }[] = [...after.marked, ...after.person];
  return approvalPoints(first).marked.filter((p) => p.yours === 'probably').filter((p) => {
    const words = wordsOf(p.text);
    const best = points.map((q) => ({ q, like: samePoint(words, wordsOf(q.text)) })).filter((m) => m.like >= 0.5).sort((a, b) => b.like - a.like)[0]?.q;
    const found = best ?? points.find((q) => q.n === p.n && q.change != null && q.change !== 'none');
    return found === undefined || found.change === 'other';
  }).length;
}

/**
 * Whether a second answer is better than the first: something for the browser where there was nothing, then fewer points to ask about. One with fewer criteria
 * than the first never is, and neither a new `other` tag nor a point swapped for one that reads well answers a point.
 */
export function betterAnswer(first: string, second: string): boolean {
  const criteria = parseSpecCriteria(second).length;
  if (criteria === 0 || criteria < parseSpecCriteria(first).length) return false;
  const owed = (spec: string): number => (approvalPoints(spec).nothing_by_browser ? 1000 : 0) + unmarkedCriteria(spec).length;
  return owed(second) + unanswered(first, second) < owed(first);
}

/** What the person approving a Spec is told before anything is spent: who checks its points after the merge. */
export interface ApprovalPoints {
  total: number;
  browser: number;
  checks: number;
  /** The points the browser will check, each with what the Spec writer marked it as, so that a person can see a wrong mark before anything is built. */
  marked: { n: number; text: string; change: ChangeMark | null; yours?: Exclude<ReturnType<typeof plannedWords>, 'ok'> }[];
  /** The points a person will check, with the reason when there is one. */
  person: { n: number; text: string; why: PersonWhy | null }[];
  /** How many more are a person's past the ones listed (a Spec with very many criteria). In `total`. */
  person_unlisted?: number;
  /** The Spec writer marked points for a person and left none for the browser. Such a Spec is never approved by itself. */
  nothing_by_browser: boolean;
}

export function approvalPoints(specBody: string | null | undefined, billingClosed = false): ApprovalPoints {
  // `billingClosed`: as the check will plan it (rows.ts), so that the person approves what is then checked.
  const plan = planJourneys({ specBody: specBody ?? null, standing: [], billingClosed });
  const person = personPointTexts(specBody, plan.personCriteria, billingClosed).map((p) => ({ n: p.n, text: p.text, why: p.why ?? null }));
  // Past the list the check reads, a very long Spec's criteria are too many to show one by one: they are counted, never left out.
  const unlisted = plan.unreadCriteria > MAX_UNREAD_LISTED ? plan.unreadCriteria : 0;
  return {
    ...(unlisted === 0 ? {} : { person_unlisted: unlisted }),
    total: plan.journeys.length + plan.checksOnly.length + person.length + unlisted,
    browser: plan.journeys.length,
    checks: plan.checksOnly.length,
    marked: plan.journeys.map((j) => {
      const said = j.change === 'none' ? plannedWords(j.text) : 'ok';
      return { n: Number(j.id.slice(1)), text: j.text, change: j.change ?? null, ...(said === 'ok' ? {} : { yours: said }) };
    }),
    person,
    nothing_by_browser: plan.journeys.length === 0 && person.some((p) => p.why !== null),
  };
}

/**
 * `approvalPoints` for a repository in `executionMode`: with no runner it is checked in our sandbox, which cannot open billing. The panel, the automatic build and the
 * advance step all ask this, so that what a person approves and what goes on by itself are what the check will do (rows.ts).
 */
export function approvalPointsIn(specBody: string | null | undefined, executionMode: string | null | undefined): ApprovalPoints {
  return approvalPoints(specBody, !isRunnerMode(executionMode));
}

/** How many numbered criteria lie past the ones that are read. */
export function countUnreadCriteria(body: string | null | undefined): number {
  return Math.max(0, numberedCriteria(body).length - MAX_CRITERIA);
}

/** Up to this many criteria past `MAX_CRITERIA` are listed one by one for a person; more are judged with one answer that says how many. */
export const MAX_UNREAD_LISTED = 60;

/** A point a person judges: the criterion's number in the Spec and its text, safe to store and show as text. */
export interface PersonPoint {
  n: number;
  text: string;
  /** Why no check can do it: the Spec writer's `[person: ...]`, or words at odds with the mark. Absent on a point left to a person for any other reason. */
  why?: PersonWhy;
}

/** One criterion with its markers taken off: the app it starts in, whether it needs a change, and why only a person can check it. */
function readCriterion(raw: string): { start?: ReturnType<typeof extractStart>['start']; text: string; change?: ChangeMark; why?: PersonWhy } {
  const started = extractStart(raw);
  const changed = extractChange(started.text);
  const marked = extractPerson(changed.text);
  // A point whose words say the opposite of its mark cannot pass in the browser, so it is a person's before anything is spent on it.
  const why = personReason(marked.person, changed.change) ?? (wordsAgainstMark(changed.change, marked.text) ? 'disagrees' : undefined);
  return { start: started.start, text: marked.text, change: changed.change, why };
}

/**
 * The text of each point a new row leaves to a person: the criteria classed for a person, then the unread ones when there are few enough to list (all or none, so a
 * row's unread criteria are answered either one by one or with one answer). The text is kept with the row, so an answer is about what the row was opened with.
 */
export function personPointTexts(body: string | null | undefined, personCriteria: readonly number[], billingClosed = false): PersonPoint[] {
  const all = numberedCriteria(body);
  const listed = all.length - MAX_CRITERIA <= MAX_UNREAD_LISTED ? all.slice(MAX_CRITERIA).map((_, i) => MAX_CRITERIA + 1 + i) : [];
  // The same stripping as a journey's text (the markers, then the class tag).
  const read = all.map(readCriterion);
  const texts = classifyCriteria(read.map((r) => r.text));
  return [...personCriteria, ...listed].map((n) => {
    const billing = billingClosed && needsBillingPage(texts[n - 1]?.text ?? '', read[n - 1]?.start) ? ('billing' as const) : undefined;
    const why = texts[n - 1]?.kind === 'code' ? undefined : (read[n - 1]?.why ?? billing);
    return { n, text: cleanVerifyText(texts[n - 1]?.text) || '(This criterion has no readable text.)', ...(why === undefined ? {} : { why }) };
  });
}

function numberedCriteria(body: string | null | undefined): string[] {
  if (typeof body !== 'string') return [];
  const lines = body.slice(0, 400_000).replace(/\r/g, '').split('\n');
  const quoted = quotedSpecLines(lines);
  return quoted !== null ? criteriaOutsideFences(quoted, true) : criteriaOutsideFences(lines, false);
}

/** A refusal of a verify input, carrying one of the closed codes in `OWN_ERROR_CODES`. */
export class VerifyInputError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'VerifyInputError';
    this.code = code;
  }
}

/** The standing journeys of a settings row, checked. Refuses (not trims) a bad id, a repeated id, an empty or long text, or more than MAX_STANDING. */
export function parseStandingJourneys(raw: unknown): StandingJourney[] {
  if (!Array.isArray(raw)) throw new VerifyInputError('verify_setting_invalid', 'standing journeys must be a list');
  if (raw.length > MAX_STANDING) throw new VerifyInputError('verify_setting_invalid', 'too many standing journeys');
  const seen = new Set<string>();
  return raw.map((entry) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new VerifyInputError('verify_setting_invalid', 'a standing journey is {id, text}');
    const e = entry as Record<string, unknown>;
    const keys = Object.keys(e);
    if (keys.length !== 2 || !keys.includes('id') || !keys.includes('text')) throw new VerifyInputError('verify_setting_invalid', 'a standing journey is {id, text}');
    const id = e.id;
    if (typeof id !== 'string' || !STANDING_ID_RE.test(id) || seen.has(id)) throw new VerifyInputError('verify_setting_invalid', 'a standing journey needs its own plain id');
    seen.add(id);
    const text = cleanVerifyText(e.text);
    if (text === '' || typeof e.text !== 'string' || e.text.trim().length > MAX_JOURNEY_TEXT) throw new VerifyInputError('verify_setting_invalid', 'a standing journey needs a text of at most 400 characters');
    return { id, text };
  });
}

export interface DeriveJourneysInput {
  /** The body of the item's Spec version, or null when it has none. */
  specBody: string | null;
  standing: readonly StandingJourney[];
  /** Journeys an earlier row failed, to check again. A carried journey replaces the journey with the same id, or is added after the others. */
  carried?: readonly { id: string; text: string; start?: string; change?: ChangeMark; foreign?: boolean }[];
  /** The check's sign-in cannot open the billing page (a check in our sandbox): a point that has to be looked at there is a person's from the start. */
  billingClosed?: boolean;
}

/** The journeys of a new row and the criteria it leaves to the checks. */
export interface JourneyPlan {
  journeys: Journey[];
  /** The 1-based numbers of the Spec criteria classified `code` (criteria.ts): not journeys; the check, the reviewers and the acceptance tester cover them. */
  checksOnly: number[];
  /** The numbers of the criteria neither the browser nor the checks cover: a person judges them (criteria.ts). */
  personCriteria: number[];
  /** How many criteria past the first `MAX_CRITERIA` were not read: nothing checks them, so they are left to a person too. */
  unreadCriteria: number;
}

/** The journeys alone (see `planJourneys`). */
export function deriveJourneys(input: DeriveJourneysInput): Journey[] {
  return planJourneys(input).journeys;
}

/**
 * The journeys of a new row, in order: the visible criteria `c<n>` (n is the criterion's number in the Spec, so a left-out criterion leaves a gap in the ids and the
 * numbers stay stable), then standing `s_<id>`, then the carried ones. Deterministic. A Spec with no visible criterion gives only the standing and carried ones.
 */
export function planJourneys(input: DeriveJourneysInput): JourneyPlan {
  const out: Journey[] = [];
  const checksOnly: number[] = [];
  const personCriteria: number[] = [];
  const markedForPerson = new Map<string, string>();
  const extracted = parseSpecCriteria(input.specBody).map(readCriterion);
  for (const c of classifyCriteria(extracted.map((e) => e.text))) {
    const { start, change, why } = extracted[c.n - 1]!;
    if (c.kind === 'code') checksOnly.push(c.n);
    // A point the Spec writer marked for a person is no journey: it takes no part, no share of the money and no place among the row's points.
    else if (c.kind === 'person' || why !== undefined || (input.billingClosed === true && needsBillingPage(c.text, start))) {
      personCriteria.push(c.n);
      if (why !== undefined || c.kind !== 'person') markedForPerson.set(`c${c.n}`, c.text);
    } else if (c.text !== '') {
      const j: Journey = { id: `c${c.n}`, source: 'criterion', text: c.text };
      if (start !== undefined) j.start = start;
      if (change !== undefined) j.change = change;
      if (viewOnly(c.text, change)) j.persistence = 'view_only';
      out.push(j);
    }
  }
  for (const s of input.standing.slice(0, MAX_STANDING)) {
    if (!STANDING_ID_RE.test(s.id)) continue;
    // A standing journey is the repository's own: a person mark on it means nothing and is only taken off.
    const { text, change } = extractChange(extractPerson(cleanVerifyText(s.text)).text);
    out.push({ id: `s_${s.id}`, source: 'standing', text, ...(change === undefined ? {} : { change }) });
  }
  for (const carried of input.carried ?? []) {
    // A failure carried from ANOTHER item (a bug item's original) has that item's numbering, not this Spec's: it gets an id of its own, so it neither replaces nor stands for this item's point of the same number.
    const c = carried.foreign === true && /^c\d+$/.test(carried.id) ? { ...carried, id: `${FOREIGN_PREFIX}${carried.id}` } : carried;
    if (!JOURNEY_ID_RE.test(c.id)) continue;
    const text = cleanVerifyText(c.text);
    // A point the Spec now marks for a person goes to the person, also when the browser failed it before: looking again would spend money on what it cannot do.
    const marked = /^c\d+$/.test(c.id) ? markedForPerson.get(c.id) : undefined;
    // A carried failure that itself has to be looked at on the closed billing page stays with them too, in whatever words it was carried.
    if (marked !== undefined && (text === '' || text === marked || (input.billingClosed === true && needsBillingPage(text, c.start)))) continue;
    const at = out.findIndex((j) => j.id === c.id);
    // The current Spec wins either way: a journey it has (same id) keeps ITS start or none (a dropped marker drops the carried start); only a journey the Spec no longer has keeps the carried one.
    const start = at >= 0 ? out[at]!.start : isStartApp(c.start) ? c.start : undefined;
    // The Spec's mark is for the Spec's words: it stands for a carried failure only when the text is the same, else the carried one keeps its own.
    const change = at >= 0 && (text === '' || text === out[at]!.text) ? out[at]!.change : isChangeMark(c.change) ? c.change : undefined;
    const withStart = (j: Journey): Journey => {
      const s = { ...j, ...(start === undefined ? {} : { start }), ...(change === undefined ? {} : { change }) };
      return viewOnly(s.text, change) && CRITERION_JOURNEY_RE.test(c.id) ? { ...s, persistence: 'view_only' } : s;
    };
    if (at >= 0) out[at] = withStart({ id: c.id, source: 'recheck', text: text === '' ? out[at]!.text : text });
    else if (text !== '') out.push(withStart({ id: c.id, source: 'recheck', text }));
  }
  const journeys = out.filter((j) => j.text !== '').slice(0, MAX_JOURNEYS);
  // A failure carried from an earlier row is checked in the browser again, whatever its line reads as now, unless its own words are now marked for a person.
  return { journeys, checksOnly, personCriteria: personCriteria.filter((n) => !journeys.some((j) => j.id === `c${n}`)), unreadCriteria: countUnreadCriteria(input.specBody) };
}
