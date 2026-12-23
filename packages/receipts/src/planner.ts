import { ReversalRequestError } from "@fx/core/src/decisions/reversalRequest.js";
import { BuildStateUnreadableError, createBuildStatePort } from "./adapters/buildState.js";
import { createLedgerPort } from "./adapters/ledger.js";
import { loadReversalPricePort, type PricedReceipt } from "./price.js";
import { planReversal, planWithoutBuild } from "./reverse.js";
import { startingRowFor, type StartingRow } from "./rowFor.js";

type BuildPool = Parameters<typeof createBuildStatePort>[0];
type LedgerPool = Parameters<typeof createLedgerPort>[0];

/**
 * D#7 DP7-2e: the one planner every entry to a reversal uses (the answer to the over-cap question, and the reverse and confirm routes). It reads where the
 * item's build stands NOW and the live price, plans, and returns the compensation row's first state through `startingRowFor`. @fx/core may not import this
 * package, so it takes the planner as a plain function whose shape (`AllowedReversalPlanner` there) this one satisfies.
 */
export interface ReversalFacts {
  accountId: string;
  workItemId: string;
  original: PricedReceipt;
}

export function createReversalPlanner(pool: BuildPool & LedgerPool, now: () => Date = () => new Date()): (facts: ReversalFacts) => Promise<StartingRow> {
  return async ({ accountId, workItemId, original }) => {
    // The build state is read only when it decides. With no pull request of its own to act on, nothing new is recorded and the person is told why.
    let plan = planWithoutBuild(original, now);
    if (plan === null) {
      const state = await createBuildStatePort(pool).stateOf(accountId, workItemId).catch((err: unknown) => {
        if (err instanceof BuildStateUnreadableError) throw new ReversalRequestError(409, err.neverReviewed ? "pull_request_not_reviewed" : "no_own_pull_request");
        throw err;
      });
      plan = planReversal(original, state, now);
      // Refused here, before anything is recorded: the worker could close the private pull request and file a build whose change could never be published.
      if (state.publishBlocked === true && "pr" in plan) throw new ReversalRequestError(409, "paired_reversal_unavailable");
      // A pull request is closed only after its commits have been read, which is not done for code that stays local.
      if (state.localOnly === true && plan.kind === "rerun" && plan.pr !== null) throw new ReversalRequestError(409, "local_only_reversal_unavailable");
    }
    const price = (await loadReversalPricePort(createLedgerPort(pool), accountId, workItemId, now)).priceFor(original);
    return startingRowFor(plan, price);
  };
}
