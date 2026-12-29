import { cleanVerifyText, JOURNEY_ID_RE, MAX_JOURNEYS } from '@fx/core/src/verify/journeys.js';
import { redactText } from '@fx/runtime/src/redact.js';
import { maskSplitKeys } from './splitKeys.js';
import { FOR_PERSON, SAVED_IN } from '@fx/core/src/verify/saves.js';
import { JOURNEY_RESULTS, type JourneyResult, type JourneyResultWord } from '@fx/core/src/verify/rows.js';

/**
 * D#6 V1: the tester's answer, parsed. The pipeline decides; the model's output is only read (R-597-1). The envelope is strict JSON:
 *
 *   { "journeys": [ { "id": "c1", "result": "pass" | "fail" | "blocked", "steps": [ { "did": "...", "dom_fact": "...", "number": 3 } ],
 *                    "console_errors": 0, "undo_checked": true, "reloaded": true } ] }
 *
 * Every key is required except a step's `number`, the top-level `writes_seen` (an object of journey id to the whole number of state-changing requests the verify server's browser saw, written only by it) and the top-level `signed_in_as` (a string of 1 to 100 characters with no control character, written only by the trusted verify server) and `signed_in_as_unavailable` (the one word `sign_in_expired`, the same writer, never beside `signed_in_as`) and `browser_not_started` (`true`, the same writer, never beside either); any other key, at any depth, rejects the whole envelope. An answer over one megabyte is rejected unread.
 * What a page showed (`did`, `dom_fact`) is data: it is cut, stripped of control and invisible characters and markdown links, has anything shaped like a credential masked, and is kept as text. It never
 * decides anything and nothing here forwards it to a prompt.
 */
/** The words a `for_person` may hold; the verify server's copy of them is pinned to these by a test. */
export { FOR_PERSON };
export const MAX_ENVELOPE_BYTES = 1_048_576;
export const MAX_STEPS = 20;
export const MAX_STEP_TEXT = 300;
export const MAX_CONSOLE_ERRORS = 100_000;

export type EnvelopeRejection = 'too_large' | 'not_json' | 'bad_shape' | 'extra_key' | 'duplicate_journey' | 'bad_value';
/** Which rule a `bad_value` is about: a closed word for the log, never the value. */
export type EnvelopeRule =
  | 'signed_in_as' | 'signed_in_as_unavailable' | 'browser_not_started' | 'journey_id' | 'result' | 'flags' | 'kept' | 'console_errors' | 'step_text' | 'step_number'
  | 'put_back_by_server' | 'seen_fail_unsure' | 'unseen_text' | 'judged_without_acting' | 'writes_seen' | 'reloads_seen';
const wrong = (rule: EnvelopeRule): { ok: false; rejection: 'bad_value'; rule: EnvelopeRule } => ({ ok: false, rejection: 'bad_value', rule });

/** `signedInAs` is present only when the envelope carried the optional top-level `signed_in_as`. `wroteUnder`: every id the server counted a write under, in the answer's entries or not. */
export type ParsedEnvelope = { ok: true; journeys: JourneyResult[]; wroteUnder?: string[]; signedInAs?: string; /** D#749 VERIFY-SIGNIN-EXPIRY: the verify server's own word that the app gave the saved sign-in no account. Never beside `signedInAs`. */ signInUnavailable?: true; /** The verify server's own word that it never started a browser, so there was no sign-in to read. Never beside the two above. */ browserNotStarted?: true } | { ok: false; rejection: EnvelopeRejection; rule?: EnvelopeRule };
const TOP_REQUIRED = ['journeys'];
/** `signed_in_as` is optional and written only by the trusted verify server (the account it read from the signed-in browser), never by the model. */
const TOP_KEYS = ['journeys', 'signed_in_as', 'signed_in_as_unavailable', 'browser_not_started', 'writes_seen', 'reloads_seen'];
/** Bug 175: `writes_seen` is optional and written only by the trusted verify server: for each journey it names, the count of state-changing requests its browser sent to the app (a whole number, at most this). */
export const MAX_WRITES_SEEN = 1_000_000_000;
/** The only value `signed_in_as_unavailable` may hold (D#749 VERIFY-SIGNIN-EXPIRY): written only by the trusted verify server when the app's identity route gave the saved sign-in no account. */
export const SIGNED_IN_AS_UNAVAILABLE = 'sign_in_expired';
export const MAX_SIGNED_IN_AS = 100;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const JOURNEY_KEYS = ['id', 'result', 'steps', 'console_errors', 'undo_checked', 'reloaded'];
/** Asked of a sandbox check that may save: where its change is kept, that the server puts it back, and which step it left to a person. */
const JOURNEY_ALLOWED = [...JOURNEY_KEYS, 'kept', 'put_back_by_server', 'for_person', 'seen_fail_unsure', 'unseen_text', 'judged_without_acting'];
/** Written only by the verify server, on a `blocked` it made of the tester's `fail` (an older runner's answer has none). `unseen_text` it writes on a tester's own `blocked`. */
const UNSURE: readonly string[] = ['page_too_large', 'text_hidden', 'text_unseen'];
const STEP_REQUIRED = ['did', 'dom_fact'];
const STEP_KEYS = ['did', 'dom_fact', 'number'];
/** What the tester may answer. `unverified` is the pipeline's own word for a pass it refused, never the model's. */
const MODEL_RESULTS: readonly JourneyResultWord[] = JOURNEY_RESULTS.filter((r) => r !== 'unverified');

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function keysIn(o: Record<string, unknown>, allowed: readonly string[], required: readonly string[]): 'ok' | 'extra_key' | 'bad_shape' {
  const keys = Object.keys(o);
  if (keys.some((k) => !allowed.includes(k))) return 'extra_key';
  return required.every((k) => Object.hasOwn(o, k)) ? 'ok' : 'bad_shape';
}

/** Characters that show as nothing. They are taken out, not made spaces, so that a key split by one still looks like a key to the mask. */
const UNSEEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/**
 * A form's own message about a field, "Password: must be at least 8 characters", which the "name: value" rule would take for a value. Kept only when the whole rest of
 * the line is ordinary words of up to 15 letters and numbers of up to 3 figures after one of these openings, so nothing that could be a key fits. The sandbox's
 * browser keeps the same messages (fx-runner verifyBrowser/sandbox.ts).
 */
const FORM_MESSAGE = /((?:password|passcode|passphrase|token|secret|key)s?[ \t]*):(?=[ \t]*(?:must|should|cannot|can not|may not|needs?|has to|is required|is too|is not|required)(?:[ \t]+(?:[A-Za-z'’]{1,15}|[0-9]{1,3})[,;]?)*[.!]?[ \t]*(?:$|\n))/gi;
const HELD_COLON = '\uE002';
/** A step's words as they are stored: unseen characters out, keys that stand in pieces masked, then anything shaped like a credential, then the cut. */
const storedText = (raw: string): string => {
  const shown = raw.replace(UNSEEN, '').replaceAll(HELD_COLON, ' ').replace(FORM_MESSAGE, `$1${HELD_COLON}`);
  // The pieces are looked for in the cleaned text: a control character has become a space there, and padding is gone, so neither hides a key from the look.
  return cleanVerifyText(redactText(maskSplitKeys(cleanVerifyText(shown, MAX_ENVELOPE_BYTES)), []).replaceAll(HELD_COLON, ':'), MAX_STEP_TEXT);
};

/** The raw answer: JSON text, or an already parsed value. */
export function parseEnvelope(raw: unknown): ParsedEnvelope {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    if (Buffer.byteLength(raw, 'utf8') > MAX_ENVELOPE_BYTES) return { ok: false, rejection: 'too_large' };
    try {
      value = JSON.parse(raw);
    } catch {
      // fx-swallow-ok: unreadable model output is rejected with a closed word; its text is never stored
      return { ok: false, rejection: 'not_json' };
    }
  } else {
    let size: number;
    try {
      size = Buffer.byteLength(JSON.stringify(raw) ?? '', 'utf8');
    } catch {
      // fx-swallow-ok: unreadable model output is rejected with a closed word; its text is never stored
      return { ok: false, rejection: 'not_json' };
    }
    if (size > MAX_ENVELOPE_BYTES) return { ok: false, rejection: 'too_large' };
  }
  if (!isObject(value)) return { ok: false, rejection: 'bad_shape' };
  const top = keysIn(value, TOP_KEYS, TOP_REQUIRED);
  if (top !== 'ok') return { ok: false, rejection: top };
  let signedInAs: string | undefined;
  if (Object.hasOwn(value, 'signed_in_as')) {
    const s = value.signed_in_as;
    if (typeof s !== 'string' || s.length < 1 || s.length > MAX_SIGNED_IN_AS || CONTROL_CHARS.test(s)) return wrong('signed_in_as');
    signedInAs = s;
  }
  let signInUnavailable = false;
  if (Object.hasOwn(value, 'signed_in_as_unavailable')) {
    if (value.signed_in_as_unavailable !== SIGNED_IN_AS_UNAVAILABLE || signedInAs !== undefined) return wrong('signed_in_as_unavailable');
    signInUnavailable = true;
  }
  let browserNotStarted = false;
  if (Object.hasOwn(value, 'browser_not_started')) {
    if (value.browser_not_started !== true || signedInAs !== undefined || signInUnavailable) return wrong('browser_not_started');
    browserNotStarted = true;
  }
  const list = value.journeys;
  if (!Array.isArray(list) || list.length > MAX_JOURNEYS) return { ok: false, rejection: 'bad_shape' };

  const seen = new Set<string>();
  const journeys: JourneyResult[] = [];
  for (const entry of list) {
    if (!isObject(entry)) return { ok: false, rejection: 'bad_shape' };
    const k = keysIn(entry, JOURNEY_ALLOWED, JOURNEY_KEYS);
    if (k !== 'ok') return { ok: false, rejection: k };
    const { id, result, steps, console_errors: consoleErrors, undo_checked: undoChecked, reloaded } = entry;
    if (typeof id !== 'string' || !JOURNEY_ID_RE.test(id)) return wrong('journey_id');
    if (seen.has(id)) return { ok: false, rejection: 'duplicate_journey' };
    seen.add(id);
    if (typeof result !== 'string' || !MODEL_RESULTS.includes(result as JourneyResultWord)) return wrong('result');
    if (typeof undoChecked !== 'boolean' || typeof reloaded !== 'boolean') return wrong('flags');
    if (Object.hasOwn(entry, 'kept') && !(SAVED_IN as readonly unknown[]).includes(entry.kept)) return wrong('kept');
    if (!Number.isInteger(consoleErrors) || (consoleErrors as number) < 0 || (consoleErrors as number) > MAX_CONSOLE_ERRORS) return wrong('console_errors');
    if (!Array.isArray(steps) || steps.length > MAX_STEPS) return { ok: false, rejection: 'bad_shape' };
    const cleanSteps: JourneyResult['steps'] = [];
    for (const step of steps) {
      if (!isObject(step)) return { ok: false, rejection: 'bad_shape' };
      const sk = keysIn(step, STEP_KEYS, STEP_REQUIRED);
      if (sk !== 'ok') return { ok: false, rejection: sk };
      if (typeof step.did !== 'string' || typeof step.dom_fact !== 'string') return wrong('step_text');
      const out: JourneyResult['steps'][number] = { did: storedText(step.did), dom_fact: storedText(step.dom_fact) };
      if (Object.hasOwn(step, 'number')) {
        if (typeof step.number !== 'number' || !Number.isFinite(step.number) || Math.abs(step.number) > 1e12) return wrong('step_number');
        out.number = step.number;
      }
      cleanSteps.push(out);
    }
    if (Object.hasOwn(entry, 'put_back_by_server') && typeof entry.put_back_by_server !== 'boolean') return wrong('put_back_by_server');
    if (Object.hasOwn(entry, 'seen_fail_unsure') && !UNSURE.includes(entry.seen_fail_unsure as string)) return wrong('seen_fail_unsure');
    if (Object.hasOwn(entry, 'unseen_text') && entry.unseen_text !== true) return wrong('unseen_text');
    if (Object.hasOwn(entry, 'judged_without_acting') && typeof entry.judged_without_acting !== 'boolean') return wrong('judged_without_acting');
    // A step left to a person in a word that is not on the list: this point is blocked for a person, never a pass, and the rest of the answer stands.
    const unnamed = Object.hasOwn(entry, 'for_person') && !(typeof entry.for_person === 'string' && Object.hasOwn(FOR_PERSON, entry.for_person));
    const stored: JourneyResultWord = unnamed && result === 'pass' ? 'blocked' : (result as JourneyResultWord);
    const unsure = result === 'blocked' && typeof entry.seen_fail_unsure === 'string' ? (entry.seen_fail_unsure as 'page_too_large' | 'text_hidden' | 'text_unseen') : undefined;
    const unseen = result === 'blocked' && unsure === undefined && entry.unseen_text === true;
    journeys.push({ ...(unsure === undefined ? {} : { reported_fail: true, seen_unsure: unsure }), ...(unseen ? { seen_unsure: 'text_unseen' as const } : {}), id, result: stored, steps: cleanSteps, console_errors: consoleErrors as number, undo_checked: undoChecked, reloaded, ...(entry.put_back_by_server === true ? { put_back_by_server: true } : {}), ...(stored === 'pass' && entry.judged_without_acting === true ? { judged_without_acting: true as const } : {}) });
  }
  let wroteUnder: string[] = [];
  if (Object.hasOwn(value, 'writes_seen')) {
    const w = value.writes_seen;
    if (!isObject(w)) return wrong('writes_seen');
    // A count for a journey the answer does not hold is not used; its shape is still the server's.
    for (const [id, n] of Object.entries(w)) {
      if (!JOURNEY_ID_RE.test(id) || typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > MAX_WRITES_SEEN) return wrong('writes_seen');
    }
    for (const j of journeys) if (Object.hasOwn(w, j.id)) j.writes_seen = w[j.id] as number;
    wroteUnder = Object.keys(w).filter((id) => (w[id] as number) > 0);
  }
  // Bug 177: the reloads the verify server's driver performed, per begun journey. When the map is there a journey it does not name was never begun, so it had no reload: 0.
  if (Object.hasOwn(value, 'reloads_seen')) {
    const w = value.reloads_seen;
    if (!isObject(w)) return wrong('reloads_seen');
    for (const [id, n] of Object.entries(w)) {
      if (!JOURNEY_ID_RE.test(id) || typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > MAX_WRITES_SEEN) return wrong('reloads_seen');
    }
    for (const j of journeys) j.reloads_seen = Object.hasOwn(w, j.id) ? (w[j.id] as number) : 0;
  }
  return { ok: true, journeys, ...(wroteUnder.length === 0 ? {} : { wroteUnder }), ...(signedInAs === undefined ? {} : { signedInAs }), ...(signInUnavailable ? { signInUnavailable: true as const } : {}), ...(browserNotStarted ? { browserNotStarted: true as const } : {}) };
}
