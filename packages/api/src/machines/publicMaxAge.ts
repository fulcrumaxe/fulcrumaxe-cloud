/**
 * No server with a public address is followed longer than this, however recently it reported: the three days' wait for its certificate and two hours for what comes after. The row's own rule and the
 * status worker's loop both go by it. Kept alone in this file, so the worker's workflow bundle can take it without the rest of the machine code.
 */
export const PUBLIC_MAX_AGE_SECONDS = 74 * 60 * 60;
