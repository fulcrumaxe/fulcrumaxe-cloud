import { shadowOf } from './actsJudge.js';
import { SANDBOX_ANSWER_KEY, SANDBOX_ANSWER_SCHEMA, SANDBOX_ANSWER_VERSION, type VerifyAnswerProblem } from '@fx/runner';
import { cleanVerifyText, type Journey } from '@fx/core/src/verify/journeys.js';
import { undoneUnder } from './undone.js';
import { isBrowserThing, isServerThing, SERVER_THINGS, hasDeleteRoute, writeCreates, writeMakes,type ServerThing } from '@fx/core/src/verify/changeMark.js';
import { FOR_PERSON, judgeSaved, NO_MARK_SENTENCE, NO_RECORD_SENTENCE, noneReasons, personStepWords, SAVED_IN, unfitBy, type ForPerson, type SavedIn } from '@fx/core/src/verify/saves.js';
import { fitVerifyResult, isVerifyDetailCode, type JourneyResult, type HeldBy, type NotCheckedWhy, type VerifyDetailCode, type VerifyReasonCode } from '@fx/core/src/verify/rows.js';
import { outcomeFromAnswer, WRITES_RECORDING_METHOD, type RowOutcome } from './rules.js';

/**
 * D#6 P4b: the verdict on a sandbox verification. Its only input from the run is the record the sandbox target stored (`@fx/runner` sandboxAnswer.ts): the browser
 * server's answer file, named for the run and the app it was pinned to. Anything else, the model's own envelope included, is rejected. The answer then goes through
 * the same rules as a runner's (`outcomeFromAnswer`; the same server wrote it), after three things are taken from a pass that cannot be evidence:
 *   - a step whose page fact is our own removal marker, or a piece of it;
 *   - a journey the server has no record of having begun in its browser;
 *   - everything, when the answer holds no readable record of which requests were refused (a missing one, a key we do not know, a value of the wrong type). The
 *     browser server writes that record (`refusals`), never the model. A reported fail is then `blocked` too.
 * A journey with a refused write or document, a refused read that is not excused, an unknown result or an overflowing record is `blocked`, passed or failed: a
 * refused click shows only that our limit works. The row then names what was refused, for a person to do. Nothing says that a journey is about being refused,
 * so one that is stays blocked too.
 */
export interface SandboxVerdictContext {
  /** The run the row started. */
  runId: string;
  /** The app under test, as the row's run was given it. */
  origin: string;
  /** The account the check signs in as. A sandbox check is never judged without one. */
  testAccountLabel: string;
  /** A check that may save: each passed point's statement of where its change is kept is held against the writes seen, and refused steps are named in plain words. */
  saves?: boolean;
  /** The run ended before the tester could finish (a limit, money, a failure): why. What it had saved is judged; nothing of it can be `verified`. */
  cut?: NotCheckedWhy;
}

const CUT_DETAIL: Readonly<Partial<Record<NotCheckedWhy, VerifyDetailCode>>> = { time: 'run_timed_out', steps: 'run_step_limit', calls: 'run_call_limit', money: 'run_money_limit', not_final: 'answer_not_final' };

/**
 * An answer that is not a finished one. The points it holds are judged by the usual rules; every other point of the row is stored as not checked, with why. A
 * reported fail still fails the row, but no other verdict stands: it is `unverified`, even when every point has an answer and only the final call is missing.
 */
function unfinishedOutcome(journeys: readonly Journey[], judged: unknown, context: SandboxVerdictContext, why: NotCheckedWhy): RowOutcome {
  const said = isObject(judged) && Array.isArray(judged.journeys) ? judged.journeys : [];
  const answered = new Set(said.map((j: unknown) => (isObject(j) ? j.id : undefined)));
  const notChecked = (j: Journey): JourneyResult => ({ id: j.id, result: 'unverified', steps: [], console_errors: 0, undo_checked: false, reloaded: false, not_checked: why });
  const detail = CUT_DETAIL[why];
  const reason = why === 'not_final' ? ('journeys_missing' as const) : ('run_failed' as const);
  // Nothing was saved: there is nothing to judge.
  if (said.length === 0) return { input: { status: 'unverified', reason, result: journeys.map(notChecked), ...(detail === undefined ? {} : { detail }) }, failedJourneyIds: [] };
  const outcome = outcomeFromAnswer(journeys.filter((j) => answered.has(j.id)), judged, { testAccountLabel: context.testAccountLabel, method: WRITES_RECORDING_METHOD, serverUndo: context.saves === true });
  const { input } = outcome;
  if (input.status === 'unverified' && (input.reason === 'envelope_rejected' || outcome.park !== undefined)) return outcome;
  const stored = new Map((input.result ?? []).map((r) => [r.id, r]));
  const result: JourneyResult[] = journeys.map((j) => stored.get(j.id) ?? notChecked(j));
  if (input.status === 'failed') return { ...outcome, input: { ...input, result } };
  // Why the account was not trusted stays the reason; anything else is the unfinished run's.
  if (input.status === 'unverified' && (input.reason === 'wrong_account' || input.reason === 'account_unverifiable')) return { ...outcome, input: { ...input, result } };
  return {
    input: { status: 'unverified', reason, result, ...(detail === undefined ? {} : { detail }), ...(input.accountCheck === undefined ? {} : { accountCheck: input.accountCheck }) },
    failedJourneyIds: [],
  };
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

const MARKER_WORDS = ['redacted', 'removed'];
const letters = (text: string) => text.replace(/[^\p{L}]/gu, '');

/** The letters between each bracket and the next: all of them, and the word nearest the bracket (four letters or more on the closing side, so that "(approved)" still counts). */
function bracketedMarker(f: string): boolean {
  const parts = f.split(/([[\](){}])/);
  return parts.some((part, i) => {
    if (i % 2 === 0) return false;
    const opens = '[({'.includes(part);
    const text = parts[opens ? i + 1 : i - 1]!;
    const all = letters(text);
    const words = text.match(/\p{L}+/gu) ?? [];
    const near = opens ? words[0] : words.at(-1);
    // A marker broken into short pieces, with the fact's own words before it in the same bracket.
    if (!opens && /(dacted|emoved)$/.test(all)) return true;
    return MARKER_WORDS.some((word) => {
      const cut = (piece: string) => (opens ? word.startsWith(piece) : word.endsWith(piece));
      return (all !== '' && cut(all)) || (near !== undefined && (opens || near.length >= 4) && cut(near));
    });
  });
}

/**
 * The browser server's removal markers (fx-runner verifyBrowser). A fact shows nothing the page said when it is any piece of one (a lone "act", "red", "move", "moved",
 * "remove" or "removed" among them), holds a whole one, or ends or begins with one cut in two. Nor does a fact with "redac" anywhere, or with what a bracket opens or
 * closes reading as a marker or a cut one, by its letters alone.
 */
const MARKERS = ['[redacted]', '[removed]'];
function isMarker(fact: string): boolean {
  const f = fact.normalize('NFKC').replace(/[\p{Cf}\p{Cc}]/gu, '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (f === '' || f.includes('redac') || f.includes('/redacted-address') || bracketedMarker(f)) return true;
  return MARKERS.some((marker) => {
    if (marker.includes(f) || f.includes(marker)) return true;
    for (let cut = 1; cut < marker.length; cut += 1) if (f.endsWith(marker.slice(0, cut)) || f.startsWith(marker.slice(cut))) return true;
    return false;
  });
}

/**
 * Billing and money reads that are closed to a verification session and that the shell or a window makes on its own, so their refusal is noted and not held
 * against the journey: the account (the shell's deletion banner), the plan list (the subscription gate, onboarding), the pipeline window's auto-start limit
 * and proposal estimates, the team window's cost panel, and the plan card the site review window loads. Reads that only a billing or limits page makes are not here: a journey about such a page is blocked.
 * A test in @fx/api holds every name to a read the verify classes refuse.
 */
export const SANDBOX_EXCUSED_READS: ReadonlyArray<{ method: 'GET'; path: string }> = [
  '/api/plans',
  '/api/v1/account',
  '/api/v1/account/autostart-envelope',
  '/api/v1/repos/{id}/proposals/estimate',
  '/api/v1/engine/repos/{id}/usage',
  '/api/v1/sites/{id}/billing',
].map((path) => ({ method: 'GET', path }));

const isPath = (template: string, path: string): boolean => new RegExp(`^${template.replace(/\{\w+\}/g, '[^/]+')}$`).test(path);

interface Refusal {
  method: string;
  path: string;
  kind: string;
  why: string;
}
interface RefusalList {
  entries: Refusal[];
  more: boolean;
  /** A write of this journey's own was answered 2xx. */
  saved?: boolean;
  /** Those writes, as `METHOD /path`. */
  wrote?: string[];
}

const KINDS = ['document', 'write', 'read'];
const WHYS = ['401', '403', 'rule', 'no_response'];
const excused = (e: Refusal): boolean => e.kind === 'read' && (e.why === '401' || e.why === '403') && SANDBOX_EXCUSED_READS.some((r) => r.method === e.method && isPath(r.path, e.path));

/** What the app's shell writes by itself (reports, its session, the workspace preferences): a refused or dropped one is nothing the tester did in a point. */
const SHELL_OWN_WRITES: ReadonlySet<string> = new Set(['POST /api/rum', 'POST /api/csp-report', 'POST /api/shell/session', 'POST /api/preferences']);

/** Only these keys: a key we do not know may hold something we would be ignoring, so it makes the record unreadable. */
const only = (o: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(o).every((k) => keys.includes(k));

function refusalList(value: unknown): RefusalList | undefined {
  if (!isObject(value) || !only(value, ['entries', 'more', 'saved', 'wrote']) || !Array.isArray(value.entries) || typeof value.more !== 'boolean' || (value.saved !== undefined && typeof value.saved !== 'boolean')) return undefined;
  if (value.wrote !== undefined && !(Array.isArray(value.wrote) && value.wrote.every((w) => typeof w === 'string'))) return undefined;
  const fits = (e: unknown): boolean =>
    isObject(e) && only(e, ['method', 'path', 'kind', 'why', 'count']) && (e.count === undefined || typeof e.count === 'number') && typeof e.method === 'string' && typeof e.path === 'string' && KINDS.includes(e.kind as string) && WHYS.includes(e.why as string);
  return value.entries.every(fits) ? { entries: value.entries as Refusal[], more: value.more, ...(value.saved === true ? { saved: true, wrote: (value.wrote as string[] | undefined) ?? [] } : {}) } : undefined;
}

/**
 * The record by journey, and what falls to no journey of the row (`outside`, and every list under an id the row does not have). Null when there is none or any part
 * of it is not in the expected shape: nothing is then known to have been allowed.
 */
function refusalsByJourney(value: unknown, row: ReadonlySet<string>): { lists: Map<string, RefusalList>; stray: RefusalList } | null {
  if (!isObject(value) || !only(value, ['journeys', 'outside']) || !isObject(value.journeys)) return null;
  const outside = refusalList(value.outside);
  if (outside === undefined) return null;
  const stray: RefusalList = { entries: [...outside.entries], more: outside.more };
  const lists = new Map<string, RefusalList>();
  for (const [id, raw] of Object.entries(value.journeys)) {
    const list = refusalList(raw);
    if (list === undefined) return null;
    if (row.has(id)) lists.set(id, list);
    else {
      stray.entries.push(...list.entries);
      stray.more ||= list.more;
    }
  }
  return { lists, stray };
}

/** An app's own refusal, which a person can do the step for. A stop by our browser rule or a request with no answer is not one. */
const byApp = (e: Refusal): boolean => e.why === '401' || e.why === '403';

const NAMES_MAX = 20;

/** The result with each journey's refused names, at most `NAMES_MAX` (`refused_more` says there were more), and cut to what the row can hold. */
function withNames(result: readonly JourneyResult[], named: ReadonlyMap<string, readonly string[]>, forPerson: ReadonlyMap<string, string>): JourneyResult[] {
  const full = result.map((plain) => {
    const step = forPerson.get(plain.id);
    const r = step === undefined ? plain : { ...plain, for_person: step };
    const names = named.get(r.id);
    if (names === undefined) return r;
    return { ...r, refused: names.slice(0, NAMES_MAX), ...(names.length > NAMES_MAX ? { refused_more: true as const } : {}) };
  });
  return [...fitVerifyResult(full)];
}

const PROBLEM_REASON: Record<VerifyAnswerProblem, { reason: VerifyReasonCode; detail?: VerifyDetailCode }> = {
  missing: { reason: 'run_failed', detail: 'verify_answer_missing' },
  sandbox_stopped: { reason: 'run_failed' },
  unavailable: { reason: 'run_failed' },
  unreadable: { reason: 'run_failed' },
  too_large: { reason: 'envelope_rejected', detail: 'too_large' },
  malformed: { reason: 'envelope_rejected', detail: 'not_json' },
  link: { reason: 'envelope_rejected' },
  not_file: { reason: 'envelope_rejected' },
};

const unverified = (reason: VerifyReasonCode, detail?: VerifyDetailCode): RowOutcome => ({
  input: { status: 'unverified', reason, ...(detail === undefined ? {} : { detail }) },
  failedJourneyIds: [],
});

const originOf = (address: string): string | undefined => {
  try {
    return new URL(address).origin;
  } catch {
    // fx-swallow-ok: an address that does not parse matches no record
    return undefined;
  }
};

/**
 * The verdict, with what the server's record still has to show: each passed point marked as changing something the server keeps (`needsRecord`, for the caller to hold
 * against the run's record), and on each point with no mark, or a thing no record shows, why a person has to look.
 */
export function sandboxVerdict(journeys: readonly Journey[], envelope: unknown, context: SandboxVerdictContext): RowOutcome {
  const needsRecord: { id: string; thing: ServerThing }[] = [];
  const reasons = new Map<string, string>();
  const held = new Map<string, HeldBy>();
  const heldAlso = new Map<string, HeldBy[]>();
  const outcome = judgeAnswer(journeys, envelope, context, needsRecord, reasons, held, heldAlso);
  const result = outcome.input.result;
  const said = testerSaid(envelope);
  const note = noteOf(journeys, envelope, context);
  const shadow = shadowed(journeys, envelope, context);
  const input = result == null ? outcome.input : { ...outcome.input, result: [...fitVerifyResult(result.map(note).map(shadow).map((plain) => {
    const r = reasons.has(plain.id) && plain.result === 'blocked' && plain.for_person === undefined ? { ...plain, for_person: reasons.get(plain.id)! } : plain;
    if (r.not_checked !== undefined || (r.result !== 'blocked' && r.result !== 'unverified')) return r;
    // The tester's own word is kept only where no rule of ours changed it. A rule that names no code here leaves none, and the card then quotes nothing.
    const by = held.get(r.id) ?? (r.result === 'blocked' && said.get(r.id) === 'blocked' ? 'tester' : undefined);
    return by === undefined ? r : { ...r, held_by: by, ...(heldAlso.has(r.id) ? { held_also: heldAlso.get(r.id)! } : {}) };
  }))] };
  return { ...outcome, input: input as RowOutcome['input'], ...(needsRecord.length === 0 ? {} : { needsRecord }) };
}

/**
 * The shape of a kind as the browser server writes one (fx-runner acts.ts); anything else is dropped. This checks the shape only: that the path holds nothing but
 * our route words is the browser server's doing (`named` there), and is not checked again here.
 */
const FAULT_KIND = /^(?:request failed: [A-Z]{3,7} \/[\w.:/-]{0,120} \d{1,3}|page error: [A-Za-z]{1,40})$/;
const FAULTS_STORED = 5;

/**
 * For whoever reads a row later: on each judged point of a check that may save, its mark, where the tester said the change is kept and how many of its own writes the
 * app accepted; and the first console error the browser server kept. Stored only, never judged. Also the point under which the record shows its change undone
 * (undone.ts), which the card words and nothing judges.
 */
function noteOf(journeys: readonly Journey[], envelope: unknown, context: SandboxVerdictContext): (r: JourneyResult) => JourneyResult {
  const record = isObject(envelope) ? envelope[SANDBOX_ANSWER_KEY] : undefined;
  const answer = isObject(record) && isObject(record.answer) ? record.answer : {};
  const said = new Map((Array.isArray(answer.journeys) ? answer.journeys : []).filter(isObject).map((j) => [j.id, j.kept]));
  const errors = isObject(answer.console_first) ? answer.console_first : {};
  const lists = isObject(answer.refusals) && isObject(answer.refusals.journeys) ? answer.refusals.journeys : {};
  const kinds = isObject(answer.console_kinds) ? answer.console_kinds : {};
  const undone = undoneUnder(answer.acts, answer.writes_seen);
  return (plain) => {
    const listed = Object.hasOwn(kinds, plain.id) ? kinds[plain.id] : undefined;
    const found = Array.isArray(listed) ? listed.filter((k): k is string => typeof k === 'string' && FAULT_KIND.test(k)).slice(0, FAULTS_STORED).map((k) => cleanVerifyText(k, 160)) : [];
    const r = found.length === 0 || plain.not_checked !== undefined ? plain : { ...plain, console_kinds: found };
    if (context.saves !== true || r.not_checked !== undefined) return r;
    const mark = journeys.find((j) => j.id === r.id)?.change;
    const kept = SAVED_IN.find((word) => word === said.get(r.id));
    const list = Object.hasOwn(lists, r.id) ? lists[r.id] : undefined;
    const wrote = isObject(list) && Array.isArray(list.wrote) ? list.wrote.length : 0;
    const error = Object.hasOwn(errors, r.id) && typeof errors[r.id] === 'string' ? cleanVerifyText(errors[r.id] as string, 160) : '';
    const under = undone.get(r.id);
    return { ...r, noted: { ...(mark === undefined ? {} : { mark }), ...(kept === undefined ? {} : { kept }), wrote }, ...(under === undefined ? {} : { undone_under: under }), ...(error === '' ? {} : { console_first: error }) };
  };
}

/**
 * Item 427, in shadow (actsJudge.ts): beside each point marked as changing nothing that the tester passed, what the record of acts would say. It is added to
 * the stored result after the point is judged and touches nothing of it.
 */
function shadowed(journeys: readonly Journey[], envelope: unknown, context: SandboxVerdictContext): (r: JourneyResult) => JourneyResult {
  const record = isObject(envelope) ? envelope[SANDBOX_ANSWER_KEY] : undefined;
  const answer = isObject(record) && isObject(record.answer) ? record.answer : {};
  const said = testerSaid(envelope);
  return (r) => {
    if (context.saves !== true || r.not_checked !== undefined || said.get(r.id) !== 'pass' || journeys.find((j) => j.id === r.id)?.change !== 'none') return r;
    const shadow = shadowOf(answer, r.id);
    return shadow === undefined ? r : { ...r, shadow };
  };
}

/** What the answer file itself calls each journey, before any rule of ours. */
function testerSaid(envelope: unknown): Map<unknown, unknown> {
  const record = isObject(envelope) ? envelope[SANDBOX_ANSWER_KEY] : undefined;
  const answer = isObject(record) ? record.answer : undefined;
  const list = isObject(answer) && Array.isArray(answer.journeys) ? answer.journeys : [];
  return new Map(list.filter(isObject).map((j) => [j.id, j.result]));
}

/** Which rule a refused, stopped or unanswered request puts on a point. `own`: the ones the record ties to this point. */
/**
 * Whether a point's words tell the tester to do something: a verb of action with what it is done to. Words in quotes are what the page says, not what to do, so a
 * quoted part only counts as what is acted on ('Press "Save"'); a noun ("a click count", "the file type of each item") is no action. Where it reads an action that
 * is not one, the point goes to a person.
 */
const ACTION = /\b(?:click|press|tap|drag|choos|select|enter|typ)(?:e|es|s|ed|ping|ging)?\s+(?:a|an|the|on|it|its|one|any|each|this|that|your|in|into|all|another|enter|escape|tab)\b|\b(?:clicking|pressing|tapping|typing|dragging|choosing|selecting)\b|\bopen(?:s|ed|ing)?\s+(?:(?:[\w-]+\s+){1,3}by\b|by\s+(?:the|a|an|its|pressing|clicking)\b)/i;
const ACTION_ON_A_NAME = /\b(?:[Cc]lick|[Pp]ress|[Tt]ap)(?:s|es|ing)?\s+[A-Z]/;
/** A quoted part, which stands as one word (`qq`), so that what is pressed or typed is still there to be acted on. */
const QUOTED = /["“][^"“”]*["”]|(?<![A-Za-z0-9])['‘][^'‘’]{1,80}['’](?![A-Za-z0-9])/g;
const ACTION_ON_QUOTED = /(?<!\b(?:a|an|the|its|their|this|that|each|file)\s)\b(?:click(?:s|ing)?|press(?:es|ing)?|tap(?:s|ping)?|choos(?:e|es|ing)|select(?:s|ing)?|typ(?:e|es|ing))\s+qq\b/i;
/** Where an order begins: the start of the point or of a clause, after "and" or "then", or said to "you". */
const ORDER = String.raw`(?:^|[.;:,]\s*|\b(?:and|then|you)\s+)`;
/** An order with a name or a number as what it is done to ("Choose Dark", "Select two files"), and the verbs that are only read as an order. */
const ORDER_ON_A_NAME = new RegExp(`${ORDER}(?:[Cc]hoose|[Ss]elect|[Ee]nter|[Tt]ype|[Dd]rag)\\s+(?:[A-Z]|(?:two|three|both|several)\\b)`);
const ORDER_OF_ANOTHER_KIND = new RegExp(
  `${ORDER}(?:(?:toggl(?:e|ing)|submit(?:ting)?)\\s+(?:a|an|the|it|its|this|that|your|qq|[A-Z])|(?:switch(?:ing)?\\s+to|search(?:ing)?\\s+for|sort(?:ing)?\\s+by)\\b|open(?:ing)?\\s+the\\s+(?:[\\w-]+\\s+){0,2}menu\\b)`,
  'i',
);
const ORDER_IN_CAPITALS = /\b(?:CLICK|PRESS|TAP|DRAG|CHOOSE|SELECT|ENTER|TYPE|TOGGLE|SUBMIT)\s+\S/;
function namesAction(text: string): boolean {
  const said = text.replace(QUOTED, ' qq ').replace(/\s+/g, ' ').trim();
  return [ACTION, ACTION_ON_A_NAME, ACTION_ON_QUOTED, ORDER_ON_A_NAME, ORDER_OF_ANOTHER_KIND, ORDER_IN_CAPITALS].some((form) => form.test(said));
}

function refusalHold(own: readonly Refusal[], ownMore: boolean, stray: number): HeldBy {
  if (own.length === 0 && !ownMore && stray > 0) return 'stray_request';
  if (own.some(byApp)) return 'app_refused';
  if (own.some((e) => e.why === 'rule')) return 'rule_stopped';
  return own.length > 0 ? 'no_response' : 'too_many_refusals';
}

function judgeAnswer(journeys: readonly Journey[], envelope: unknown, context: SandboxVerdictContext, needsRecord: { id: string; thing: ServerThing }[], reasons: Map<string, string>, held: Map<string, HeldBy>, heldAlso: Map<string, HeldBy[]>): RowOutcome {
  const record = isObject(envelope) && Object.keys(envelope).length === 1 ? envelope[SANDBOX_ANSWER_KEY] : undefined;
  if (!isObject(record) || record.v !== SANDBOX_ANSWER_VERSION || record.run_id !== context.runId) return unverified('envelope_rejected');
  if (typeof record.problem === 'string' && Object.hasOwn(PROBLEM_REASON, record.problem)) {
    const { reason, detail } = PROBLEM_REASON[record.problem as VerifyAnswerProblem];
    return unverified(reason, detail);
  }
  const { answer, origin } = record;
  if (typeof origin !== 'string' || origin !== originOf(context.origin) || !isObject(answer)) return unverified('envelope_rejected');

  if (answer.schema !== SANDBOX_ANSWER_SCHEMA) return unverified('envelope_rejected');

  // Our server's two keys are read here and taken off: what is left is judged by the same rules as a runner's answer.
  const said: Record<string, unknown> = { ...answer };
  const rawRefusals = said.refusals;
  delete said.schema;
  delete said.refusals;
  const afterReload = new Set<unknown>(Array.isArray(said.seen_after_reload) ? said.seen_after_reload : []);
  delete said.seen_after_reload;
  const onReload = new Set<unknown>(Array.isArray(said.seen_on_reload) ? said.seen_on_reload : []);
  delete said.seen_on_reload;
  // For a point that changes nothing only: a tester that only reloaded and read has no last change for the read to come after.
  const readAfterReload = (id: string): boolean => afterReload.has(id) || (pointOf.get(id)?.change === 'none' && onReload.has(id) && actedIn?.has(id) === false);
  // Which journeys the tester acted in. A server that does not say leaves it unknown, which counts as acted.
  const actedIn = Array.isArray(said.acted) ? new Set<unknown>(said.acted) : undefined;
  delete said.acted;
  delete said.console_first;
  // The record of what each act did (item 427) and the kinds of console error: kept with the run's answer and on the row, never judged.
  delete said.acts;
  delete said.acts_v;
  delete said.console_kinds;
  // What each tool call took, and which waited-for texts could not be seen (item 444): kept with the run's answer, never judged.
  delete said.tool_calls;
  delete said.covered;
  // The server's mark on a file that is not the final answer (points saved one by one, or an answer handed back to the tester).
  const partial = said.partial === true;
  if (partial) delete said.partial;
  const refusals = refusalsByJourney(rawRefusals, new Set(journeys.map((j) => j.id)));
  // What no journey of the row can be shown to have caused counts against all of them.
  const stray = refusals?.stray.entries.filter((e) => !excused(e)) ?? [];
  const strayMore = refusals?.stray.more ?? false;
  const begun = isObject(said.reloads_seen) ? said.reloads_seen : {};
  const wrote = isObject(said.writes_seen) ? said.writes_seen : {};
  const pointOf = new Map(journeys.map((j) => [j.id, j]));
  /** A passed point's mark and statement against the writes the browser saw while it was checked. */
  const saved = (id: string, kept: unknown) =>
    context.saves !== true ? ('ok' as const) : judgeSaved(pointOf.get(id)?.change, kept as SavedIn | undefined, typeof wrote[id] === 'number' ? (wrote[id] as number) : undefined, pointOf.get(id)?.text ?? '', actedIn?.has(id), readAfterReload(id));
  /** A person has to look at these: what was said and what was recorded do not fit. */
  let unclear = false;
  const savedOnServer: string[] = [];
  let serverUndo = 0;
  /** By journey, what the app refused that blocked it, as method and route. */
  const named = new Map<string, string[]>();
  /** By journey, the step left to a person, in our words. Not a refusal: nothing was tried. */
  const forPerson = new Map<string, string>();
  let appRefused = false;
  /** The browser server's record holds a request the app refused, so it says which points the refusals belong to. A step left to a person is no refused request. */
  let refusalsPlaced = false;
  let notCompleted = false;
  /** The points in the order they were begun, and whether one of each point's writes was refused or stopped. */
  const begunOrder = [...(refusals?.lists.keys() ?? [])];
  const lostAWrite = (id: string) => refusals!.lists.get(id)!.entries.some((e) => e.kind === 'write' && !excused(e) && !SHELL_OWN_WRITES.has(`${e.method} ${e.path}`));
  /**
   * With saving on: a failure after a point the tester's own write was refused in may be what that write left behind. Words do not tell which points depend on each
   * other, so none is taken to be free of it. With saving off no point is meant to write, and only the point's own refusals hold it.
   */
  const followsARefusal = (id: string) => context.saves === true && begunOrder.indexOf(id) > 0 && begunOrder.slice(0, begunOrder.indexOf(id)).some(lostAWrite);
  const judged = !Array.isArray(said.journeys)
    ? said
    : {
        ...said,
        journeys: said.journeys.map((journey: unknown) => {
          /** The one place a rule of ours turns a point into `blocked`, so each says which rule it was. */
          const hold = (by: HeldBy, also: readonly HeldBy[] = []) => {
            const point = journey as Record<string, unknown> & { id: string };
            held.set(point.id, by);
            if (also.length > 0) heldAlso.set(point.id, [...also]);
            return { ...point, result: 'blocked' };
          };
          if (!isObject(journey) || typeof journey.id !== 'string' || !Array.isArray(journey.steps)) return journey;
          const list = refusals?.lists.get(journey.id);
          const blocking = [...(list?.entries.filter((e) => !excused(e)) ?? []), ...stray];
          if (strayMore || (list?.more ?? false) || blocking.length > 0) {
            const names = blocking.filter(byApp).map((e) => cleanVerifyText(context.saves === true && e.kind === 'write' ? personStepWords(e.method, e.path) : `${e.method} ${e.path}`, 220));
            if (names.length > 0) named.set(journey.id, [...new Set(names)]);
            appRefused ||= names.length > 0;
            refusalsPlaced ||= names.length > 0;
            notCompleted ||= blocking.some((e) => !byApp(e));
            return hold(refusalHold(list?.entries.filter((e) => !excused(e)) ?? [], (list?.more ?? false) || strayMore, stray.length));
          }
          // The failure may be only what the refused step did not do.
          if (journey.result === 'fail' && followsARefusal(journey.id)) return hold('follows_refusal');
          // With no readable record nothing shows that a failure was the app's doing: it is held as blocked, never a defect.
          if (refusals === null && journey.result === 'fail') return hold('no_refusal_record');
          // A step the card says is a person's: named for them with screen and action. Whatever the tester called the point, it never passes.
          if (journey.result !== 'fail' && context.saves === true && Object.hasOwn(journey, 'for_person')) {
            forPerson.set(journey.id, FOR_PERSON[typeof journey.for_person === 'string' && Object.hasOwn(FOR_PERSON, journey.for_person) ? (journey.for_person as ForPerson) : 'other']);
            return hold('person_step');
          }
          if (journey.result !== 'pass') return journey;
          const change = pointOf.get(journey.id)?.change;
          // No mark, or a thing no record of ours can show: a person looks, and the card says why.
          if (context.saves === true && pointOf.has(journey.id) && (change === undefined || change === 'other')) {
            reasons.set(journey.id, change === undefined ? NO_MARK_SENTENCE : NO_RECORD_SENTENCE);
            if (change === 'other') {
              unclear = true;
              return hold('no_record_kind');
            }
          }
          // A write of this point's own that the app answered 2xx, of the thing its mark names, is our own record that the server saved it. The tester's word for where
          // the change is kept is then not asked for. The database's record of the run is still read after the put-back.
          const ownWrite = list?.saved === true;
          // Where the words speak of taking the thing away, a write that only makes or changes one is no proof of it. A kind the app has a delete route for asks for that
          // route (saving a new exclude rule is a PUT, and removes none); the others (a notice is dismissed, an item closed) refuse only a write that makes a new thing.
          const words = pointOf.get(journey.id)?.text ?? '';
          // "Excluding a file removes it from the list" saves a new rule: what goes there is not the rule, unless the words say the rule itself does. Only where excluding,
          // hiding or ignoring is said before any word of taking away: "Remove the pattern that excludes logs" removes the rule. And never where the words undo or end
          // that: "Undo excluding a file" and "Ignoring stops once the path is removed" take the rule away.
          const firstOf = /\b(?:(excluding|excludes?(?!\s+(?:rules?|list)\b)|hid(?:e|es|ing)|ignor(?:e|es|ing))\b|(?:delet|remov|eras|discard|dismiss|clear))/i.exec(words);
          const addsExclusion = change === 'exclude-rule' && firstOf?.[1] !== undefined && !/\bundo(?:es|ing)?\b|\b(?:excluding|hiding|ignoring)\s+(?:stops|ends)\b|\bstop(?:s|ped|ping)?\s+(?:excluding|hiding|ignoring)\b/i.test(words)
            && !/\b(?:delet|remov|eras|discard)\w*\s+(?:(?:the|a|an|this|that|its|your)\s+)?(?:[\w-]+\s+)?(?:exclude|exclusion|rule)s?\b|\b(?:exclude rule|exclusion|rule)s?\s+(?:(?:is|are|gets?)\s+)?(?:removed|deleted)\b/i.test(words);
          const takesAway = !addsExclusion && /\b(?:delet|remov|eras|discard|dismiss)|\bclear(?:s|ed|ing)? away\b|\b(?:comment|reply|picture|wallpaper|image|rule|exclusion|notice|item|discussion|it|they)s?\s+(?:is|are|was|stays?|remains?)\s+gone\b/i.test(words);
          const proves = (w: string): boolean => !takesAway || (hasDeleteRoute(change) ? w.startsWith('DELETE ') : !writeCreates(w));
          const recordedSave = context.saves === true && ownWrite && isServerThing(change) && (list?.wrote ?? []).some((w) => writeMakes(change, w) && proves(w));
          const kept = recordedSave ? 'server' : journey.kept;
          // The mark says the browser keeps it, and our record says the app saved a thing of its own: the mark is wrong, and that is said as such.
          if (context.saves === true && ownWrite && isBrowserThing(change) && (list?.wrote ?? []).some((w) => Object.keys(SERVER_THINGS).some((t) => writeMakes(t as ServerThing, w)))) {
            unclear = true;
            return hold('mark_unfit');
          }
          // "The server puts it back" is only ever said of something the server saved.
          if (context.saves === true && journey.put_back_by_server === true && kept !== 'server') {
            unclear = true;
            return hold(reasons.has(journey.id) ? 'no_mark' : 'put_back_unsaved');
          }
          const fit = saved(journey.id, kept);
          // "Saved on the server" needs a write of this point's own that the app answered 2xx: the database's record counts for the whole run.
          // And a write of its own that the app answered 2xx contradicts "nothing" and "browser", whatever the count and the point's words say.
          // And it has to be a write of the thing the point's mark names: the run's record would hold that table for any other point's change just as well.
          if (context.saves === true && kept === 'server' && fit === 'ok' && ownWrite && isServerThing(change) && !recordedSave) {
            unclear = true;
            return hold('other_thing_saved');
          }
          if (fit === 'person' || (context.saves === true && (kept === 'server' ? fit === 'ok' && !ownWrite : ownWrite && (kept === undefined || kept === 'nothing' || kept === 'browser')))) {
            unclear = true;
            if (reasons.has(journey.id)) return hold('no_mark');
            if (fit !== 'person') return hold(kept === 'server' ? 'no_write_seen' : 'unexpected_write');
            const count = typeof wrote[journey.id] === 'number' ? (wrote[journey.id] as number) : undefined;
            const seen = { text: pointOf.get(journey.id)?.text ?? '', acted: actedIn?.has(journey.id), readAfterReload: readAfterReload(journey.id) };
            const also = change === 'none' && count !== undefined ? noneReasons(kept as SavedIn | undefined, count, seen).slice(1) : [];
            return hold(unfitBy(change, kept as SavedIn | undefined, count, seen), also);
          }
          // A change passes only if the browser server itself read it on a page loaded after the last change: its word, not the tester's.
          if (context.saves === true && fit === 'ok' && change !== undefined && change !== 'none' && !afterReload.has(journey.id)) {
            unclear = true;
            return hold('not_seen_after_reload');
          }
          // Nothing was clicked, typed or chosen here: the pass stands only where the tester says it judged by looking. Its word, so the card says so to whoever approves.
          // A point that names an action was not judged by looking, whatever the tester says.
          const didNothing = context.saves === true && actedIn !== undefined && !actedIn.has(journey.id);
          if (didNothing && (journey.judged_without_acting !== true || namesAction(pointOf.get(journey.id)?.text ?? ''))) {
            unclear = true;
            return hold('nothing_done');
          }
          const { judged_without_acting: looked, ...passed } = journey;
          if (kept === 'server') savedOnServer.push(journey.id);
          if (context.saves === true && isServerThing(change)) needsRecord.push({ id: journey.id, thing: change });
          if (context.saves === true && journey.put_back_by_server === true) serverUndo += 1;
          const recorded = list !== undefined && Object.hasOwn(begun, journey.id) && fit === 'ok';
          let removed = false;
          let left = false;
          const steps = journey.steps.map((step: unknown) => {
            if (!isObject(step) || typeof step.dom_fact !== 'string' || (recorded && !isMarker(step.dom_fact))) {
              left ||= isObject(step) && ((typeof step.dom_fact === 'string' && step.dom_fact.trim() !== '') || typeof step.number === 'number');
              return step;
            }
            // What the tester says it did is kept; nothing is left that counts as evidence.
            removed ||= step.dom_fact !== '';
            return { did: step.did, dom_fact: '' };
          });
          // The pass is about to count for nothing because of us: say which of our rules took its evidence.
          if (removed && !left) held.set(journey.id, refusals === null ? 'no_refusal_record' : list === undefined || !Object.hasOwn(begun, journey.id) ? 'point_not_begun' : fit !== 'ok' ? 'nothing_sent' : 'fact_removed');
          return { ...passed, ...(didNothing && looked === true ? { judged_without_acting: true } : {}), steps };
        }),
      };

  const why = context.cut ?? (partial ? 'not_final' : undefined);
  const outcome = why === undefined ? outcomeFromAnswer(journeys, judged, { testAccountLabel: context.testAccountLabel, method: WRITES_RECORDING_METHOD, serverUndo: context.saves === true }) : unfinishedOutcome(journeys, judged, context, why);
  if (outcome.input.status === 'unverified' && outcome.input.reason === 'envelope_rejected' && isVerifyDetailCode(outcome.rejection)) {
    return { ...outcome, input: { ...outcome.input, detail: outcome.rejection } };
  }
  if ((appRefused || notCompleted || forPerson.size > 0) && outcome.input.result != null) {
    const held = outcome.input.status === 'unverified' && outcome.input.reason === 'journey_blocked';
    const detail = appRefused || forPerson.size > 0 ? ('person_step' as const) : ('request_not_completed' as const);
    return { ...outcome, input: { ...outcome.input, result: withNames(outcome.input.result, named, forPerson), ...(held ? { detail } : {}) }, ...(unclear ? { unclear } : {}), ...(refusalsPlaced ? { refusalsPlaced } : {}) };
  }
  if (unclear && outcome.input.status === 'unverified' && outcome.input.reason === 'journey_blocked') return { ...outcome, unclear, input: { ...outcome.input, detail: 'save_unclear' } };
  if (context.saves === true && outcome.input.status === 'verified' && savedOnServer.length > 0) return { ...outcome, savedOnServer: savedOnServer.length, serverUndo };
  // A runner parks such a row until a person signs in again. Here no person signs in: the app refused the session this run was given, so the park mark is dropped.
  if (outcome.park === 'needs_sign_in') return unverified('sign_in_refused');
  return outcome;
}
