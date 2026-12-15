import type { PoolClient } from "pg";
import { resolveRunLimits } from "@fx/core/src/run-limits/resolve.js";
import { isRunnerMode, roleRunComputeUpperBoundUsd, runnerLimitsFrom } from "@fx/runner";
import { modelPaidFor } from "@fx/spend";

/**
 * D#483 S5-e1: what the first run of an item reserves, the smallest spend envelope that could ever admit the item's first run (a limit below it is
 * refused `envelope_below_first_run` when it is written). It lives beside the estimate because it is a price, and nothing else may compute one.
 *
 * The first run is triage's classify, a project-manager run. `reserve()` admits a run by its model cap plus its compute upper bound, both from the
 * role's own resolved limits, so that is the figure here: the per-run model cap, plus for a hosted repo the compute upper bound `seat.ts` prices
 * the reservation from. A runner repo has no compute of ours. Rounded UP to the unit the money columns hold, so a limit equal to the figure admits.
 *
 * Must run inside a `withTenant` transaction for `accountId`.
 */
export const FIRST_RUN_ROLE = "project-manager";

export interface FirstRunTerms {
  /** What the envelope counts for the first run (the figure a limit must reach). */
  reservationUsd: number;
  /** False when the account's own money pays no model part of the run: an operator account (our subscription) or a runner repo (a member's own plan). */
  modelPaidByAccount: boolean;
  /** What admit would draw from the ACCOUNT's money for the first run: the whole reservation when it pays the model, else only its compute (0 on a runner repo). */
  accountPaidUsd: number;
}

const ceil4 = (n: number): number => Math.ceil(n * 1e4 - 1e-9) / 1e4;

/**
 * Who pays for the model on this repo's run path, the way admit decides it: an operator account's runs reserve no model money (`estimateModelUsd: 0`,
 * sandboxTarget.ts), a runner repo's runs call no `reserve()` at all (runnerTarget.ts), and only the compute is ever the account's. `operator` is the caller's
 * own answer to "is this an operator account" (the deploy's operator setting), which this package cannot read.
 */
export async function firstRunTerms(client: PoolClient, input: { accountId: string; repoId: string; operator?: boolean }): Promise<FirstRunTerms> {
  const { accountId, repoId } = input;
  const repo = (await client.query<{ execution_mode: string | null }>("SELECT execution_mode FROM repos WHERE id = $1 AND account_id = $2", [repoId, accountId])).rows[0];
  if (repo === undefined) throw new Error("estimate: repo not found");
  const { perRunUsd } = runnerLimitsFrom(await resolveRunLimits(client, { accountId, role: FIRST_RUN_ROLE }));
  const runner = isRunnerMode(repo.execution_mode ?? "sandbox");
  const modelPaidByAccount = modelPaidFor(repo.execution_mode, input.operator === true);
  const compute = runner ? 0 : await roleRunComputeUpperBoundUsd(client, { accountId, role: FIRST_RUN_ROLE });
  return { reservationUsd: ceil4(perRunUsd + compute), modelPaidByAccount, accountPaidUsd: modelPaidByAccount ? ceil4(perRunUsd + compute) : ceil4(compute) };
}

export async function firstRunReservationUsd(client: PoolClient, input: { accountId: string; repoId: string }): Promise<number> {
  return (await firstRunTerms(client, input)).reservationUsd;
}
