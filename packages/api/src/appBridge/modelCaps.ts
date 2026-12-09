/**
 * Artifact model call (D#934 AR-04, AR-05): the limits on `model.call`, enforced BEFORE any model call is made, per app (one app in one account, so a reinstall keeps them
 * and keeps the count). The figures below are the built-in defaults, used when the account owner has set nothing for the app (migration 1191). The owner can change them
 * for one app, never past the hard ceilings, which the database also enforces.
 */
export const MODEL_CALL_OP = "model.call";
/** Calls per app in the last 24 hours (calls that were made: `ok` or `error` final rows; see migration 1182). */
export const MODEL_CALLS_PER_DAY = 20;
/** Calls per app in a one-minute window (the session rate bucket; a refused call counts too). */
export const MODEL_CALLS_PER_MINUTE = 10;
/** The hard ceiling on output tokens; a larger `max_tokens` is lowered to it. */
export const MODEL_MAX_OUTPUT_TOKENS = 2048;
/** Prompt plus system text, in UTF-8 bytes; more is refused and nothing is sent. */
export const MODEL_MAX_INPUT_BYTES = 32 * 1024;
/** The wait for the gateway, well inside the model-call hard timeout. */
export const MODEL_CALL_TIMEOUT_MS = 60_000;

/** The figures one app runs under. */
export interface ModelLimits {
  dailyCalls: number;
  perMinute: number;
  maxOutputTokens: number;
  maxInputBytes: number;
}
/** What an app gets when its owner has set nothing. */
export const DEFAULT_MODEL_LIMITS: Readonly<ModelLimits> = {
  dailyCalls: MODEL_CALLS_PER_DAY,
  perMinute: MODEL_CALLS_PER_MINUTE,
  maxOutputTokens: MODEL_MAX_OUTPUT_TOKENS,
  maxInputBytes: MODEL_MAX_INPUT_BYTES,
};
/** The highest figure an owner can set (the same bounds as the CHECKs in migration 1191). */
export const MAX_MODEL_LIMITS: Readonly<ModelLimits> = { dailyCalls: 500, perMinute: 60, maxOutputTokens: 8192, maxInputBytes: 128 * 1024 };
