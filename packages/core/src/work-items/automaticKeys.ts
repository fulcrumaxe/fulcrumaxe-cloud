/**
 * The idempotency-key prefixes of the run action requests the product files by itself, though they stand in a person's name. Such a request is no person's
 * press (jobFailed.ts). It imports nothing, so whatever files a request can take its prefix from here.
 *
 * A client may send a key of its own with one of these prefixes. All that does is leave that person's own request out of the count of presses.
 */
/** The dial's own starts (written by the database's definers; advance.ts reads it as "the dial started this"). */
export const DIAL_KEY_PREFIX = 'dial:';
/** A planned part's start by a pass: the released pass, and the dial's one retry of a refused start. */
export const RELEASED_KEY_PREFIX = 'released:';
/** The rebuild a reversal files (worker/reversalCompensate.ts, which also looks it up by the whole key). */
export const REVERSAL_KEY_PREFIX = 'reversal:';

export const AUTOMATIC_KEY_PREFIXES: readonly string[] = [DIAL_KEY_PREFIX, RELEASED_KEY_PREFIX, REVERSAL_KEY_PREFIX];
