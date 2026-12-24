/**
 * The mark of a person's press on a run-action request: its `request_hash` begins with it. The hash is made by the server, so neither a client's Idempotency-Key nor
 * anything else a caller sends can carry it. Only the code that answers a person's press writes it; every other writer files without it and is read as nobody's
 * press (the holds in work-items/restackHold.ts). packages/db/test/run-action-writers.test.ts names the files that may write it.
 */
export const PRESS_MARK = 'press:';

export const pressedHash = (hash: string): string => `${PRESS_MARK}${hash}`;

/** For a writer that both a person and an automatic pass reach: the mark only when the caller says a person pressed. */
export const markedIf = (pressed: boolean, hash: string): string => (pressed ? pressedHash(hash) : hash);
