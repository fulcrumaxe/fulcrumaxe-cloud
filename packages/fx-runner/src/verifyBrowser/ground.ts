import type { Trace } from "./trace.js";

/**
 * D#749 V2c-2a: the tester's answer, checked before it is written. Two checks, in order: the strict V1 envelope shape (a copy of the rules in the pipeline's
 * `parseEnvelope`, pinned to it by a test, because this public package ships on its own), then grounding: every step's `dom_fact` has to be text the server
 * handed the model, and every `number` a number that text held. The accepted JSON is what the runner reports; the model's final text is not.
 */
const MAX_ENVELOPE_BYTES = 1_048_576;
const MAX_JOURNEYS = 60;
const MAX_STEPS = 20;
const MAX_STEP_TEXT = 300;
export const MAX_CONSOLE_ERRORS = 100_000;
const JOURNEY_ID = /^[a-z][a-z0-9_]{0,39}$/;
const RESULTS = ["pass", "fail", "blocked"];
/** The most writes one journey may report (the cloud's parse holds the same bound). */
const MAX_WRITES_SEEN = 1_000_000_000;
const JOURNEY_KEYS = ["id", "result", "steps", "console_errors", "undo_checked", "reloaded"];
/** Asked of a sandbox check that may save: where what it changed is kept. */
const KEPT = ["server", "browser", "nothing"];
/** The other two answers only a sandbox check that may save is asked for. */
const SAVE_KEYS = ["kept", "put_back_by_server", "for_person", "judged_without_acting"];
/** The words `for_person` may hold: the keys of the cloud's `FOR_PERSON`, pinned to it by a test. */
export const FOR_PERSON_WORDS = ["approve", "merge", "build", "close_reopen", "spend", "repo_settings", "context_rules", "wallpaper_delete", "roles", "runners", "memory", "account", "connections", "other"];
/** What the server writes in `seen_fail_unsure`. */
const UNSURE = ["page_too_large", "text_hidden", "text_unseen"];

/** The signed-in account's GitHub login, as the server recorded it: 1 to 100 characters, no control character. */
export const SIGNED_IN_AS = /^[^\u0000-\u001f\u007f-\u009f]{1,100}$/;

/**
 * D#749 VERIFY-SIGNIN-EXPIRY: the one word the server writes at the top level, as `signed_in_as_unavailable`, when the app's identity route gave no account to the saved session (the app ended
 * that session on its own side). Like `signed_in_as` it is the server's and never the model's: a model's answer holding it is refused, and the runner's reader of the finished file takes it only
 * as exactly this word and never beside a `signed_in_as`.
 */
export const SIGNED_IN_AS_UNAVAILABLE = "sign_in_expired";

export type Verdict = { ok: true; json: string } | { ok: false; reason: string };

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const onlyKeys = (o: Record<string, unknown>, allowed: readonly string[], required: readonly string[]): boolean =>
  Object.keys(o).every((k) => allowed.includes(k)) && required.every((k) => Object.hasOwn(o, k));

/** Why a step is refused, or undefined when it is well formed and grounded. Names the journey and step, never repeats the quoted text. */
function stepProblem(journey: string, step: unknown, trace: Pick<Trace, "sawFact" | "sawNumber">): string | undefined {
  if (!isObject(step) || !onlyKeys(step, ["did", "dom_fact", "number"], ["did", "dom_fact"])) return "bad_shape";
  const { did, dom_fact: fact, number } = step;
  if (typeof did !== "string" || typeof fact !== "string" || did.length > MAX_STEP_TEXT || fact.length > MAX_STEP_TEXT) return "bad_value";
  if (!trace.sawFact(journey, fact)) return "dom_fact_not_seen";
  if (Object.hasOwn(step, "number")) {
    if (typeof number !== "number" || !Number.isFinite(number) || Math.abs(number) > 1e12) return "bad_value";
    if (!trace.sawNumber(journey, number)) return "number_not_seen";
  }
  return undefined;
}

/**
 * Checks an answer (an object, or JSON text) against the V1 shape and the trace. `signedInAs`: whether the optional top-level `signed_in_as` (or the server's `signed_in_as_unavailable`) is accepted. The server never accepts it
 * from the model (it records the account itself, after this check); the runner's reader of the finished file does.
 */
export function groundAnswer(raw: unknown, trace: Pick<Trace, "sawFact" | "sawNumber">, opts: { signedInAs?: boolean } = {}): Verdict {
  let value = raw;
  if (typeof raw === "object" && raw !== null && Buffer.byteLength(JSON.stringify(raw), "utf8") > MAX_ENVELOPE_BYTES) return { ok: false, reason: "too_large" };
  if (typeof raw === "string") {
    if (Buffer.byteLength(raw, "utf8") > MAX_ENVELOPE_BYTES) return { ok: false, reason: "too_large" };
    try {
      value = JSON.parse(raw);
    } catch {
      // fx-swallow-ok: unreadable model output is refused with a closed word; its text is not echoed
      return { ok: false, reason: "not_json" };
    }
  }
  if (isObject(value) && Object.hasOwn(value, "signed_in_as")) {
    if (opts.signedInAs !== true) return { ok: false, reason: "signed_in_as_not_allowed" };
    if (typeof value.signed_in_as !== "string" || !SIGNED_IN_AS.test(value.signed_in_as)) return { ok: false, reason: "bad_value" };
  }
  if (isObject(value) && Object.hasOwn(value, "signed_in_as_unavailable")) {
    if (opts.signedInAs !== true) return { ok: false, reason: "signed_in_as_unavailable_not_allowed" };
    if (value.signed_in_as_unavailable !== SIGNED_IN_AS_UNAVAILABLE || Object.hasOwn(value, "signed_in_as")) return { ok: false, reason: "bad_value" };
  }
  // The server's word that no browser was started: the model's own answer never says it.
  if (isObject(value) && Object.hasOwn(value, "browser_not_started")) {
    if (opts.signedInAs !== true) return { ok: false, reason: "browser_not_started_not_allowed" };
    if (value.browser_not_started !== true || Object.hasOwn(value, "signed_in_as") || Object.hasOwn(value, "signed_in_as_unavailable")) return { ok: false, reason: "bad_value" };
  }
  // Bug 175: the count of writes per journey is the server's, like the account: the model's own answer never carries one, the runner's reader of the finished file accepts it.
  if (isObject(value) && Object.hasOwn(value, "writes_seen")) {
    if (opts.signedInAs !== true) return { ok: false, reason: "writes_seen_not_allowed" };
    const w = value.writes_seen;
    if (!isObject(w) || Object.entries(w).some(([id, n]) => !JOURNEY_ID.test(id) || typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > MAX_WRITES_SEEN)) return { ok: false, reason: "bad_value" };
  }
  // Bug 177: the count of reloads per journey is the server's too, written only by it.
  if (isObject(value) && Object.hasOwn(value, "reloads_seen")) {
    if (opts.signedInAs !== true) return { ok: false, reason: "reloads_seen_not_allowed" };
    const w = value.reloads_seen;
    if (!isObject(w) || Object.entries(w).some(([id, n]) => !JOURNEY_ID.test(id) || typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > MAX_WRITES_SEEN)) return { ok: false, reason: "bad_value" };
  }
  if (!isObject(value) || !onlyKeys(value, ["journeys", "signed_in_as", "signed_in_as_unavailable", "browser_not_started", "writes_seen", "reloads_seen"], ["journeys"]) || !Array.isArray(value.journeys) || value.journeys.length > MAX_JOURNEYS) return { ok: false, reason: "bad_shape" };
  const seen = new Set<string>();
  for (const [j, entry] of value.journeys.entries()) {
    if (!isObject(entry) || !onlyKeys(entry, [...JOURNEY_KEYS, ...SAVE_KEYS, ...(opts.signedInAs === true ? ["seen_fail_unsure", "unseen_text"] : ["visible_fault"])], JOURNEY_KEYS) || (Object.hasOwn(entry, "visible_fault") && (typeof entry.visible_fault !== "string" || entry.visible_fault.length > MAX_STEP_TEXT)) ||(Object.hasOwn(entry, "kept") && !KEPT.includes(entry.kept as string)) || (Object.hasOwn(entry, "put_back_by_server") && typeof entry.put_back_by_server !== "boolean") || (Object.hasOwn(entry, "judged_without_acting") && typeof entry.judged_without_acting !== "boolean")) return { ok: false, reason: `journey ${j}: bad_shape` };
    // The cloud takes only these words; the tester is told them so it can say it again.
    if (Object.hasOwn(entry, "for_person") && !(typeof entry.for_person === "string" && FOR_PERSON_WORDS.includes(entry.for_person))) {
      return { ok: false, reason: `journey ${j}: bad_value:for_person, use one of: ${FOR_PERSON_WORDS.join(", ")}` };
    }
    // The server's own two marks, read back from its file.
    if ((Object.hasOwn(entry, "seen_fail_unsure") && !UNSURE.includes(entry.seen_fail_unsure as string)) || (Object.hasOwn(entry, "unseen_text") && entry.unseen_text !== true)) return { ok: false, reason: `journey ${j}: bad_value` };
    const { id, result, steps, console_errors: errors } = entry;
    if (typeof id !== "string" || !JOURNEY_ID.test(id) || seen.has(id)) return { ok: false, reason: `journey ${j}: bad_id` };
    seen.add(id);
    if (typeof result !== "string" || !RESULTS.includes(result) || typeof entry.undo_checked !== "boolean" || typeof entry.reloaded !== "boolean") return { ok: false, reason: `journey ${id}: bad_value` };
    if (!Number.isInteger(errors) || (errors as number) < 0 || (errors as number) > MAX_CONSOLE_ERRORS) return { ok: false, reason: `journey ${id}: bad_value` };
    if (!Array.isArray(steps) || steps.length > MAX_STEPS) return { ok: false, reason: `journey ${id}: bad_shape` };
    for (const [s, step] of steps.entries()) {
      const problem = stepProblem(id, step, trace);
      if (problem !== undefined) return { ok: false, reason: `journey ${id} step ${s}: ${problem}` };
    }
  }
  return { ok: true, json: JSON.stringify(value) };
}
