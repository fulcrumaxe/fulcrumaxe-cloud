import type { ServerThing } from '@fx/core/src/verify/changeMark.js';
import type { Journey } from '@fx/core/src/verify/journeys.js';
import { isEvidencedPass, type AccountCheck, type FinishInput, type JourneyResult, type VerifyMethod } from '@fx/core/src/verify/rows.js';
import { parseEnvelope, type EnvelopeRejection } from './envelope.js';

/**
 * D#6 V1: the deterministic rules that turn a tester's answer into a row's outcome. No model output decides anything here: the answer is parsed
 * (envelope.ts), checked against the journeys the row held before the run, and rewritten where it claims more than it shows.
 *
 *   1. The answer must be well formed (else `unverified: envelope_rejected`) and name only journeys the row holds (an unknown id is the same rejection).
 *   1b. The signed-in account (D#749 V3c). When the repository names its test account, the account comes from the envelope's top-level `signed_in_as`, which only the trusted verify server writes (it
 *      reads the account from the signed-in browser itself and refuses a value the model supplied). Nothing the model wrote counts. The row's method must be `playwright_runner` (a runner whose server
 *      records the account); on any other method there is no trusted source and the row ends `unverified: account_unverifiable`. Otherwise `signed_in_as` must equal the label after trimming and
 *      ignoring case, else `unverified: wrong_account` (an absent value included). Both end the row before any fail, blocked or missing-journey rule, so nothing a tester did as the wrong person
 *      files a bug.
 *   1c. D#749 VERIFY-SIGNIN-EXPIRY: when the account is judged and the answer carries the verify server's `signed_in_as_unavailable` marker (the app gave the saved sign-in no account, so it was ended on the
 *      app's side) INSTEAD of a `signed_in_as`, and the answer is otherwise valid (well formed, only journeys the row holds, every one answered), the row is parked (`park: 'needs_sign_in'`) instead of
 *      ending `wrong_account`. A `signed_in_as` that differs is still `wrong_account`, and so is an absent one with no marker (the model can never write either).
 *   1d. When the answer carries the verify server's `browser_not_started` and EVERY journey of the row is answered `blocked`, the account is not judged and the row ends `unverified: journey_blocked`. Any
 *      pass, fail or missing journey without a recorded account is still refused as in 1b.
 *   2. Every journey of the row must be answered; a missing one ends the row `unverified: journeys_missing`. A row with no journeys can never be verified.
 *   3. The hollow-pass guard: a `pass` without a page fact or a number, or without an undo check, or (unless the journey is `view_only`) without a reload, is not a pass. It is rewritten to `unverified`
 *      and the row cannot be `verified` (`unverified: hollow_pass`).
 *   4. Any `fail` makes the row `failed` and names the failing journeys, each of which files one bug item, keyed so a replay files once.
 *      Otherwise any `blocked` journey makes the row `unverified: journey_blocked`; otherwise any rewritten pass makes it `unverified: hollow_pass`; otherwise it is `verified`.
 */
export interface RowOutcome {
  input: FinishInput;
  /** The journeys that failed (empty unless the row failed), in the row's order. */
  failedJourneyIds: string[];
  /** Set when the answer was rejected as a whole. */
  rejection?: EnvelopeRejection | 'unknown_journey';
  /** Which rule refused, beside a `bad_value`: a closed word for the log. */
  rule?: string;
  /**
   * D#749 VERIFY-SIGNIN-EXPIRY: the row is not to be finished but parked, waiting for a good sign-in on the runner (`hold_reason = needs_sign_in`). Set only from the verify server's own marker
   * (`signed_in_as_unavailable`), on an envelope that is otherwise valid. `input` is what the row ends with if it is never parked (unverified: sign_in_expired).
   */
  park?: 'needs_sign_in';
  /** D#6: how many passed points said their change is saved on the server, for the check against the run's recorded changes. */
  savedOnServer?: number;
  /** D#6: passed points marked as changing something the server keeps: the run's record must hold a row of each thing named. */
  needsRecord?: { id: string; thing: ServerThing }[];
  /** D#6: how many passed points left their change for the server to put back. */
  serverUndo?: number;
  /** D#6: a point was taken to a person because what was said and what was recorded do not fit. */
  unclear?: boolean;
  /** D#6: the browser server's record holds what the app refused, point by point. */
  refusalsPlaced?: boolean;
}

export interface OutcomeContext {
  /** The repository's configured test account. Null: none is configured and the account is not judged. */
  testAccountLabel: string | null;
  /** The row's method, set by the cloud. Only the two Playwright methods have a trusted account source: the browser server writes the answer. */
  method?: VerifyMethod | null;
  /** D#6: the check may save, so a pass may say the server puts its change back. */
  serverUndo?: boolean;
}

/** The methods whose browser server records the signed-in account in the envelope (`signed_in_as`): the runner's and, D#6 P5, the sandbox's. */
const RECORDING_METHODS: readonly (VerifyMethod | null | undefined)[] = ['playwright_runner', 'playwright_sandbox'];
export const ACCOUNT_RECORDING_METHOD: VerifyMethod = 'playwright_runner';
/** Bug 175: the one method whose runner counts the writes of a journey (`writes_seen`). On any other method the envelope is the model's own text, so a count in it is not read: the journey is judged as if none was given. */
export const WRITES_RECORDING_METHOD: VerifyMethod = 'playwright_runner';

const sameAccount = (recorded: string | undefined, label: string): boolean => {
  if (recorded === undefined) return false;
  const want = label.trim().toLowerCase();
  return want !== '' && recorded.trim().toLowerCase() === want;
};

export function outcomeFromAnswer(journeys: readonly Journey[], raw: unknown, context: OutcomeContext = { testAccountLabel: null, method: null }): RowOutcome {
  const parsed = parseEnvelope(raw);
  if (!parsed.ok) return { input: { status: 'unverified', reason: 'envelope_rejected' }, failedJourneyIds: [], rejection: parsed.rejection, ...(parsed.rule === undefined ? {} : { rule: parsed.rule }) };
  // Bug 175: a count of writes is the verify server's own (playwright method only). On any other method it can only be the model's text, so it is dropped before anything reads or stores it.
  if (!RECORDING_METHODS.includes(context.method)) for (const j of parsed.journeys) {
    delete j.writes_seen;
    delete j.reloads_seen;
  }
  const held = new Set(journeys.map((j) => j.id));
  // An entry for a point this check does not have counts for nothing; the check's own points are judged on their own entries, and one without an entry stays not checked.
  // A fault reported in one is still a fault seen in the app, so such a check never ends as verified (below).
  const strangerFail = parsed.journeys.some((r) => !held.has(r.id) && (r.result === 'fail' || r.reported_fail === true));
  parsed.journeys = parsed.journeys.filter((r) => held.has(r.id));
  const answered = new Map(parsed.journeys.map((r) => [r.id, r]));
  // What the account check found, stored on the row with the verdict: absent when no test account is set (nothing was judged); `matched` only after the recorded account equalled the label.
  let accountCheck: AccountCheck | undefined;
  if (context.testAccountLabel !== null) {
    if (!RECORDING_METHODS.includes(context.method)) return { input: { status: 'unverified', reason: 'account_unverifiable', result: parsed.journeys, accountCheck: 'unverifiable' }, failedJourneyIds: [] };
    if (parsed.signedInAs === undefined && parsed.signInUnavailable === true && journeys.length > 0 && journeys.every((j) => answered.has(j.id))) {
      return { input: { status: 'unverified', reason: 'sign_in_expired' }, failedJourneyIds: [], park: 'needs_sign_in' };
    }
    // No browser was started (the server's own word) and nothing was claimed: nobody was signed in as anyone, so the account is not judged.
    const lookedAtNothing = parsed.browserNotStarted === true && journeys.length > 0 && journeys.every((j) => answered.get(j.id)?.result === 'blocked');
    if (!lookedAtNothing) {
      if (!sameAccount(parsed.signedInAs, context.testAccountLabel)) return { input: { status: 'unverified', reason: 'wrong_account', result: parsed.journeys, accountCheck: 'mismatch' }, failedJourneyIds: [] };
      accountCheck = 'matched';
    }
  }
  const checked = accountCheck === undefined ? {} : { accountCheck };
  if (journeys.length === 0 || journeys.some((j) => !answered.has(j.id))) return { input: { status: 'unverified', reason: 'journeys_missing', ...checked }, failedJourneyIds: [] };

  // Only a sandbox check that may save is told of this answer; from anyone else it is the model's own text.
  if (context.serverUndo !== true) for (const j of parsed.journeys) { delete j.put_back_by_server; delete j.judged_without_acting; }
  // In the row's own order, with a pass that shows nothing rewritten.
  const result: JourneyResult[] = journeys.map((j) => {
    const r = answered.get(j.id)!;
    return r.result === 'pass' && !isEvidencedPass(r, j.persistence) ? { ...r, result: 'unverified' } : r;
  });
  const failed = result.filter((r) => r.result === 'fail').map((r) => r.id);
  if (failed.length > 0) return { input: { status: 'failed', result, ...checked }, failedJourneyIds: failed };
  if (result.some((r) => r.result === 'blocked')) return { input: { status: 'unverified', reason: 'journey_blocked', result, ...checked }, failedJourneyIds: [] };
  if (result.some((r) => r.result === 'unverified')) return { input: { status: 'unverified', reason: 'hollow_pass', result, ...checked }, failedJourneyIds: [] };
  // The server counted a write under a point this check does not have: the app was written to and nobody can say by which point. A person looks.
  if (RECORDING_METHODS.includes(context.method) && (parsed.wroteUnder ?? []).some((id) => !held.has(id))) {
    return { input: { status: 'unverified', reason: 'hollow_pass', detail: 'save_unclear', result, ...checked }, failedJourneyIds: [] };
  }
  if (strangerFail) return { input: { status: 'unverified', reason: 'hollow_pass', detail: 'unknown_journey', result, ...checked }, failedJourneyIds: [] };
  return { input: { status: 'verified', result, ...checked }, failedJourneyIds: [] };
}

/** The key a failing journey's bug item is filed under: one item per row and journey, so a replay files once. */
export function bugItemKey(rowId: string, journeyId: string): string {
  return `verify:${rowId}:${journeyId}`;
}
