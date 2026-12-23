import type { PoolClient } from "pg";
import { resolveRunLimits } from "@fx/core/src/run-limits/resolve.js";
import { estimateRunModelUsd } from "@fx/core/src/role-settings/runPrice.js";
import { effectiveExecutionMode, isRunnerMode, roleRunComputeUpperBoundUsd, runnerLimitsFrom, runsInOurSandbox } from "@fx/runner";
import { childEnvelopeRoom, envelopeRunUsd, modelPaidFor, type EnvelopeWaitingItem } from "@fx/spend";
import { childFirstRunUsd } from "./estimateItem.js";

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

/**
 * The room an item's limit must have left for the first run of a waiting child to start. `role` is that run's role (the executor build for a planned PR
 * child, the project manager's short Spec for a follow-up child). `placement` is the child's own and `repoMode` its repository's; where the runs go follows from the two.
 *
 * The larger of two figures, because a start has to pass both. What `reserve()` counts against the limit when the run starts in our sandbox: the per-run
 * model cap (an operator account: the estimated model price) plus the compute upper bound, summed by `envelopeRunUsd` as admission sums it; a run on the
 * person's own machine calls no `reserve()`. And the price the launch check asks for (`childFirstRunUsd`).
 *
 * Null when it cannot be priced. Must run inside a `withTenant` transaction for `accountId`.
 */
export async function childFirstRunNeedUsd(client: PoolClient, input: { accountId: string; repoId: string; role: string; placement: string | null; repoMode: string | null; operator: boolean }): Promise<number | null> {
  const { accountId, repoId, role, operator } = input;
  const launchPrice = await childFirstRunUsd(client, { accountId, repoId });
  if (!(launchPrice > 0)) return null;
  if (!runsInOurSandbox(effectiveExecutionMode(input.placement, input.repoMode), role)) return launchPrice;
  const reserved = envelopeRunUsd({
    estimateModelUsd: operator ? 0 : runnerLimitsFrom(await resolveRunLimits(client, { accountId, role })).perRunUsd,
    estimateComputeUsd: await roleRunComputeUpperBoundUsd(client, { accountId, role }),
    ...(operator && { envelopeFloorUsd: await estimateRunModelUsd(client, { accountId, repoId, role }) }),
  });
  return reserved === null ? null : Math.max(reserved, launchPrice);
}

/** The role of a waiting item's first run: the executor build for a planned PR child, the project manager's short Spec for anything else. */
export const firstRunRoleOf = (plannedPr: boolean): string => (plannedPr ? "executor" : FIRST_RUN_ROLE);

/**
 * The launch check of a planned PR or follow-up child: does the parent's envelope have room for what the child's first run will reserve, on top of what
 * every other launched and unstarted item will reserve? Both are `childFirstRunNeedUsd`, the figure the item read names as `needed_usd`, so a child this
 * accepts is not refused by `reserve()` for the limit unless something else is spent in between.
 *
 * `priceUsd` is that figure, or null when it cannot be priced (then `fits` is false). `waitingUsd` is what was set aside for the other items. Takes the
 * envelope's lock unless `lock` is false. Must run inside a `withTenant` transaction for `accountId`.
 */
export async function childLaunchRoom(
  client: PoolClient,
  input: { accountId: string; repoId: string; envelopeId: string; childId: string; operator: boolean; lock?: boolean },
): Promise<{ fits: boolean; remainingUsd: number; priceUsd: number | null; waitingUsd: number }> {
  const { accountId, repoId, envelopeId, childId, operator } = input;
  const child = (
    await client.query<{ placement: string | null; executionMode: string | null; plannedPr: boolean }>(
      `SELECT w.placement, r.execution_mode AS "executionMode", (w.planned_pr_key IS NOT NULL AND w.follow_up_id IS NULL) AS "plannedPr"
         FROM work_items w LEFT JOIN repos r ON r.id = w.repo_id AND r.account_id = w.account_id WHERE w.id = $1 AND w.account_id = $2`,
      [childId, accountId],
    )
  ).rows[0];
  if (child === undefined) return { fits: false, remainingUsd: 0, priceUsd: null, waitingUsd: 0 };
  const needOf = (item: { repoId: string; placement: string | null; executionMode: string | null; plannedPr: boolean }) =>
    childFirstRunNeedUsd(client, { accountId, repoId: item.repoId, role: firstRunRoleOf(item.plannedPr), placement: item.placement, repoMode: item.executionMode, operator });
  const priceUsd = await needOf({ ...child, repoId });
  let waitingUsd = 0;
  const room = await childEnvelopeRoom(client, {
    accountId,
    envelopeId,
    childId,
    firstRunUsd: priceUsd ?? 0,
    ...(input.lock !== undefined && { lock: input.lock }),
    waitingNeedUsd: async (items: EnvelopeWaitingItem[]) => {
      let sum = 0;
      // An item that cannot be priced is counted as this child, so it never counts as free.
      for (const item of items) sum += Math.round(((await needOf({ ...item, repoId: item.repoId ?? repoId })) ?? priceUsd!) * 10_000);
      return (waitingUsd = sum / 10_000);
    },
  });
  return { fits: room.fits, remainingUsd: room.remainingUsd, priceUsd, waitingUsd };
}
