/**
 * Artifact model call (D#934 AR-04): the interim, fixed limits on `model.call`. AR-05 makes these the owner-configurable defaults; until then they are constants,
 * enforced BEFORE any model call is made, per install (one app in one account).
 */
export const MODEL_CALL_OP = "model.call";
/** Calls per install in the last 24 hours (calls that were made: `ok` or `error` final rows; see migration 1182). */
export const MODEL_CALLS_PER_DAY = 20;
/** Calls per install in a one-minute window (the session rate bucket; a refused call counts too). */
export const MODEL_CALLS_PER_MINUTE = 10;
/** The hard ceiling on output tokens; a larger `max_tokens` is lowered to it. */
export const MODEL_MAX_OUTPUT_TOKENS = 2048;
/** Prompt plus system text, in UTF-8 bytes; more is refused and nothing is sent. */
export const MODEL_MAX_INPUT_BYTES = 32 * 1024;
/** The wait for the gateway, well inside the model-call hard timeout. */
export const MODEL_CALL_TIMEOUT_MS = 60_000;
