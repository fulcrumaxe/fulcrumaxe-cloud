/**
 * D#2 H09 (C10, "the queue TTL"): how long a sandbox start can take. A run whose dispatch has not returned by then is timed out. It is also how long a `pending`
 * run that has reserved nothing can still be a start in flight (D#6): past it, nothing is starting it.
 */
export const QUEUE_TTL_MS = 15 * 60 * 1000;
