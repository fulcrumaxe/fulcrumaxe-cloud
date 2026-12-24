import type { RunLimitsInput } from "@fx/runner";

/**
 * D#6: what one check of a deployed app may use, by the number of points it has to check. The one place for these figures.
 *
 * THEY ARE FIRST GUESSES: no run had handed in a point when they were written, so nothing was measured. Each run logs what it was given (`verify.run_limits`) and what it
 * used (`verify.run_used`); correct them from those. No account or role setting of run limits changes them.
 *
 * Time stays under what is around it: the browser server closes after 30 minutes (`MAX_JOB_MS`), the check's sign-in ends 45 minutes after the run row was made, the sandbox
 * lives 10 minutes past the run and the follower's watchdog 5 past that. So a check of many points does not fit one run: it keeps what it saved.
 */
const MIN = 60_000;
export const DEPLOY_VERIFY_MAX_MINUTES = 28;
export const DEPLOY_VERIFY_SILENCE_MS = 15 * MIN;

export interface DeployVerifyFigures {
  limits: RunLimitsInput;
  /** The most this run may spend on the model, before the configured ceiling. */
  moneyUsd: number;
}

export function deployVerifyFigures(points: number): DeployVerifyFigures {
  const n = Number.isInteger(points) && points > 0 ? points : 1;
  const maxTurns = Math.min(500, 60 + 30 * n);
  return {
    limits: {
      maxRunMs: Math.floor(Math.min(DEPLOY_VERIFY_MAX_MINUTES, 6 + 2.5 * n) * MIN),
      maxTurns,
      maxModelCalls: Math.max(300, maxTurns + 50),
      meteringSilenceMs: DEPLOY_VERIFY_SILENCE_MS,
    },
    moneyUsd: 2 + 2 * n,
  };
}

/** What the run may spend: its points' figure, never above `ceilingUsd` (the configured per-run figure). */
export const deployVerifyCapUsd = (ceilingUsd: number, points: number): number => Math.min(ceilingUsd, deployVerifyFigures(points).moneyUsd);
