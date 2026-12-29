import type { Pool } from "pg";
import { withTenant } from "@fx/db/src/withTenant.js";
import { GATE_ASK_HELD, STATUS_ASK_KEY, SIBLING_ASK_HELD, readHeldStarts, type HeldStart } from "@fx/core/src/work-items/heldStarts.js";
import { readRestackHold } from "@fx/core/src/work-items/restackHold.js";
import { releaseHeldRestart } from "@fx/core/src/setup-requests/store.js";
import { announceRunActionPending } from "@fx/core/src/setup-requests/checkSweep.js";
import { reaskMergeGate, type GateReaskDeps } from "./gateReask.js";
import { requestSiblingAdvance } from "./siblingConflictWake.js";

/**
 * The starts held by heldStarts.ts in core, made once when nothing holds them any more; runs on the parked-stage sweep beside the held restacks. `waiting`: how
 * many this pass should be made again for (a hold that only a person's own start lifts is not one). One item or account that fails is one line, and the rest go on.
 */
export async function releaseHeldStarts(deps: { runnerPool: Pool; platformOpsPool: Pool; reask: GateReaskDeps; announce?: (actionId: string, accountId: string) => void }): Promise<{ waiting: number }> {
  let waiting = 0;
  const failed = (ids: Record<string, string>): void => {
    waiting++;
    console.warn(JSON.stringify({ event: "held_start.sweep_failed", ...ids }));
  };
  for (let after = "00000000-0000-0000-0000-000000000000"; ; ) {
    // fx-swallow-ok: the stage sweep's own answer stands; this pass is made again on the next tick
    const page = await deps.platformOpsPool.query<{ id: string }>("SELECT id FROM accounts WHERE id > $1 ORDER BY id LIMIT 500", [after]).then((r) => r.rows, () => null);
    if (page === null) {
      failed({});
      return { waiting };
    }
    if (page.length === 0) return { waiting };
    after = page[page.length - 1]!.id;
    for (const { id: accountId } of page) {
      try {
        for (const held of await withTenant(deps.runnerPool, accountId, (c) => readHeldStarts(c, accountId, null))) {
          try {
            if (await releaseOne(deps, accountId, held)) waiting++;
          } catch {
            // fx-swallow-ok: a fixed-code line; the fact stays, so the next pass tries again
            failed({ account_id: accountId, work_item_id: held.workItemId });
          }
        }
      } catch {
        // fx-swallow-ok: a fixed-code line; the account is read again on the next pass
        failed({ account_id: accountId });
      }
    }
  }
}

/** True when this one should be looked at again. */
async function releaseOne(deps: Parameters<typeof releaseHeldStarts>[0], accountId: string, held: HeldStart): Promise<boolean> {
  const { workItemId } = held;
  const hold = await withTenant(deps.runnerPool, accountId, (c) => readRestackHold(c, accountId, workItemId));
  if (hold !== null) return hold === "spend_question_open" || hold === "start_needs_person";
  if (held.code === GATE_ASK_HELD) {
    const out = await reaskMergeGate(deps.runnerPool, deps.reask, { accountId, workItemId, ...(held.dedupeKey.startsWith("held:dq:") ? { dequeued: true } : {}), ...(held.dedupeKey.startsWith("held:label:") ? { labelLook: true } : {}),...(held.dedupeKey.startsWith(STATUS_ASK_KEY) ? { status: held.dedupeKey } : {}), ...(held.dedupeKey.startsWith("held:check:") ? { checkRunId: held.dedupeKey.slice("held:check:".length) } : {}) });
    return !out.started && (out.reason === "run_live" || out.reason === "approval_in_flight" || out.reason === "advance_unavailable");
  }
  if (held.code === SIBLING_ASK_HELD) {
    const [, prNumber, mergedPr, ...repo] = held.dedupeKey.split(":");
    const out = await requestSiblingAdvance(deps.runnerPool, deps.reask, { accountId, workItemId, prNumber: Number(prNumber), merged: { prNumber: Number(mergedPr), repoFullName: repo.join(":") } });
    return !out.started && (out.reason === "run_live" || out.reason === "approval_in_flight" || out.reason === "advance_unavailable");
  }
  const actionId = await releaseHeldRestart(deps.runnerPool, accountId, held.dedupeKey.slice("setup:".length));
  if (actionId !== null) (deps.announce ?? announceRunActionPending)(actionId, accountId);
  return false;
}
