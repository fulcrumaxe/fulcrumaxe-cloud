/**
 * Forge FA-12b1: when a persistent app backend that exited may be started again. A service is meant to run until it is stopped, so EVERY exit counts (code 0 too). The wait before the
 * k-th restart in a row is 1, 2, 4, 8, 16 seconds, then 32, never more than 60; it starts over after the service has run 10 minutes without exiting. The 6th exit inside any 10-minute window
 * ends the restarting: nothing starts the service again until a new start job arrives at a higher generation.
 */
export const RESTART_WINDOW_MS = 10 * 60 * 1000;
export const RESTART_CAP = 6;
export const BACKOFF_MAX_MS = 60_000;

export type RestartDecision = { restart: true; delayMs: number } | { restart: false };

export interface RestartPolicy {
  /** Called once per exit with the moment of the exit and how long the process had run. */
  exited(nowMs: number, ranMs: number): RestartDecision;
}

export function createRestartPolicy(): RestartPolicy {
  const exits: number[] = [];
  let streak = 0;
  return {
    exited(nowMs, ranMs) {
      if (ranMs >= RESTART_WINDOW_MS) streak = 0;
      exits.push(nowMs);
      while (exits.length > 0 && nowMs - (exits[0] as number) >= RESTART_WINDOW_MS) exits.shift();
      if (exits.length >= RESTART_CAP) return { restart: false };
      const delayMs = Math.min(1000 * 2 ** streak, BACKOFF_MAX_MS);
      streak += 1;
      return { restart: true, delayMs };
    },
  };
}
