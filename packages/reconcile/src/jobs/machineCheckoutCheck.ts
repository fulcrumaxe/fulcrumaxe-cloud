import type { ReconcileJob } from '../runner.js';

export const MACHINE_CHECKOUT_CHECK_JOB = 'machine_checkout_check';

/**
 * D#6 (M4): every 15 minutes, asks the payment provider about licence checkouts that have not ended and tells the operator of payments that made no licence. The work itself is @fx/billing's; `check`
 * answers true when it looked at everything. With no payment provider set up (`check` is null) the job says so.
 */
export function createMachineCheckoutCheck(check: ((msLeft: () => number) => Promise<boolean>) | null): ReconcileJob {
  return {
    name: MACHINE_CHECKOUT_CHECK_JOB,
    maxCalls: 0,
    async run(ctx) {
      if (check === null) return { cursor: null, wrapped: false, code: 'not_configured' };
      return { cursor: null, wrapped: await check(ctx.msLeft) };
    },
  };
}
