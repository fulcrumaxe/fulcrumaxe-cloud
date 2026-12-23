import { SANDBOX_ANSWER_KEY, SANDBOX_ANSWER_VERSION, type VerifyAnswerProblem } from '@fx/runner';
import type { Journey } from '@fx/core/src/verify/journeys.js';
import { isVerifyDetailCode, type VerifyDetailCode, type VerifyReasonCode } from '@fx/core/src/verify/rows.js';
import { outcomeFromAnswer, WRITES_RECORDING_METHOD, type RowOutcome } from './rules.js';

/**
 * D#6 P4b: the verdict on a sandbox verification. Its only input from the run is the record the sandbox target stored (`@fx/runner` sandboxAnswer.ts): the browser
 * server's answer file, named for the run and the app it was pinned to. Anything else, the model's own envelope included, is rejected. The answer then goes through
 * the same rules as a runner's (`outcomeFromAnswer`; the same server wrote it), after three things are taken from a pass that cannot be evidence:
 *   - a step whose page fact is our own removal marker, or a piece of it;
 *   - a journey the server has no record of having begun in its browser;
 *   - everything, when nothing recorded which requests were refused (`refusals: null`). A journey with a refused request is `blocked`, passed or failed.
 */
export interface SandboxVerdictContext {
  /** The run the row started. */
  runId: string;
  /** The app under test, as the row's run was given it. */
  origin: string;
  /** The account the check signs in as. A sandbox check is never judged without one. */
  testAccountLabel: string;
  /**
   * For each journey, how many requests the app or the sandbox firewall refused while it was checked, as recorded by OUR side (a journey not named: none). Null when
   * no such record exists, and then no journey passes: a refused click or a withheld figure could not be told from a working one.
   */
  refusals: Readonly<Record<string, number>> | null;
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

export function sandboxVerdict(journeys: readonly Journey[], envelope: unknown, context: SandboxVerdictContext): RowOutcome {
  const record = isObject(envelope) && Object.keys(envelope).length === 1 ? envelope[SANDBOX_ANSWER_KEY] : undefined;
  if (!isObject(record) || record.v !== SANDBOX_ANSWER_VERSION || record.run_id !== context.runId) return unverified('envelope_rejected');
  if (typeof record.problem === 'string' && Object.hasOwn(PROBLEM_REASON, record.problem)) {
    const { reason, detail } = PROBLEM_REASON[record.problem as VerifyAnswerProblem];
    return unverified(reason, detail);
  }
  const { answer, origin } = record;
  if (typeof origin !== 'string' || origin !== originOf(context.origin) || !isObject(answer)) return unverified('envelope_rejected');

  const begun = isObject(answer.reloads_seen) ? answer.reloads_seen : {};
  const judged = !Array.isArray(answer.journeys)
    ? answer
    : {
        ...answer,
        journeys: answer.journeys.map((journey: unknown) => {
          if (!isObject(journey) || typeof journey.id !== 'string' || !Array.isArray(journey.steps)) return journey;
          const refused = context.refusals !== null && Object.hasOwn(context.refusals, journey.id) ? context.refusals[journey.id] : 0;
          if (refused !== 0 && (journey.result === 'pass' || journey.result === 'fail')) return { ...journey, result: 'blocked' };
          if (journey.result !== 'pass') return journey;
          const recorded = context.refusals !== null && Object.hasOwn(begun, journey.id);
          return {
            ...journey,
            steps: journey.steps.map((step: unknown) => {
              if (!isObject(step) || typeof step.dom_fact !== 'string' || (recorded && !isMarker(step.dom_fact))) return step;
              // What the tester says it did is kept; nothing is left that counts as evidence.
              return { did: step.did, dom_fact: '' };
            }),
          };
        }),
      };

  const outcome = outcomeFromAnswer(journeys, judged, { testAccountLabel: context.testAccountLabel, method: WRITES_RECORDING_METHOD });
  if (outcome.input.status === 'unverified' && outcome.input.reason === 'envelope_rejected' && isVerifyDetailCode(outcome.rejection)) {
    return { ...outcome, input: { ...outcome.input, detail: outcome.rejection } };
  }
  // A runner parks such a row until a person signs in again. Here no person signs in: the app refused the session this run was given, so the park mark is dropped.
  if (outcome.park === 'needs_sign_in') return unverified('sign_in_refused');
  return outcome;
}
