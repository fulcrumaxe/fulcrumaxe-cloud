import type { Pool } from "pg";
import { withTenant } from "@fx/db/src/withTenant.js";
import { markWorkPending } from "@fx/core/src/pendingWork.js";
import { HELD_PAGE, RESTACK_HELD_EVENT, claimHeldRestack, isRestackHeld, readHeldRestacks, readRestackHold, readRestackWait } from "@fx/core/src/work-items/restackHold.js";
import { insertRunEvent } from "@fx/runner";
import type { FixRoundHeadPorts } from "./fixRoundHeads.js";
import { wakeRestack, type RestackWakeDeps, type RestackWakeTold } from "./restack.js";

/**
 * A restack that nobody pressed for, and that may not start now (restackHold.ts). Its round is already owed, so a person's own start takes it in; what a setting or
 * an answer lets go of again is started by the pass below, which runs on the parked-stage sweep.
 */
type Who = { accountId: string; workItemId: string };

/** True when the start is held; says so once on the item's newest executor run and keeps the sweep looking. */
export async function holdRestack(pool: Pool, who: Who): Promise<boolean> {
  const held = await withTenant(pool, who.accountId, async (c) => {
    if ((await readRestackHold(c, who.accountId, who.workItemId)) === null) return false;
    const run = (await c.query<{ id: string }>("SELECT id FROM agent_runs WHERE account_id = $1 AND work_item_id = $2 AND role = 'executor' AND status NOT IN ('refused_spend', 'cancelled') ORDER BY created_at DESC, id LIMIT 1 FOR UPDATE", [who.accountId, who.workItemId])).rows[0];
    if (run !== undefined && !(await isRestackHeld(c, who.accountId, who.workItemId))) await insertRunEvent(c, who.accountId, run.id, RESTACK_HELD_EVENT, {});
    return true;
  });
  if (held) {
    console.info(JSON.stringify({ event: "plane.restack_held", work_item_id: who.workItemId }));
    await markWorkPending("stage-resume-sweep");
  }
  return held;
}

/** The deps of the starts nobody presses for: a held one is not started. The pressed one (retryPublish) takes the plain deps. */
export function gateRestackStart(pool: Pool, deps: RestackWakeDeps): RestackWakeDeps {
  const start = deps.startAdvance;
  if (start === null) return deps;
  return { ...deps, startAdvance: async (input) => ((await holdRestack(pool, input)) ? undefined : start(input)) };
}

/**
 * Starts each held restack that nothing holds any more, once (the wake claims it). One that can never start leaves the pass, and its card says why. `waiting`: how many
 * this pass should be made again for.
 */
export async function restartHeldRestacks(deps: { runnerPool: Pool; platformOpsPool: Pool; ports: FixRoundHeadPorts | null | undefined; wake: RestackWakeDeps }): Promise<{ started: number; waiting: number }> {
  const out = { started: 0, waiting: 0 };
  const failed = (ids: Record<string, string>): void => console.warn(JSON.stringify({ event: "plane.restack_held_sweep_failed", ...ids }));
  for (let after = "00000000-0000-0000-0000-000000000000"; ; ) {
    // fx-swallow-ok: the stage sweep's own answer stands; this pass is made again on the next tick
    const page = await deps.platformOpsPool.query<{ id: string }>("SELECT id FROM accounts WHERE id > $1 ORDER BY id LIMIT 500", [after]).then((r) => r.rows, () => null);
    if (page === null) {
      failed({});
      return { ...out, waiting: out.waiting + 1 };
    }
    if (page.length === 0) return out;
    after = page[page.length - 1]!.id;
    for (const { id: accountId } of page) {
      try {
        for (let last = "00000000-0000-0000-0000-000000000000"; ; ) {
          const items = await withTenant(deps.runnerPool, accountId, (c) => readHeldRestacks(c, accountId, last));
          for (const workItemId of items) {
            try {
              await restartOne(deps, { accountId, workItemId }, out);
            } catch {
              // fx-swallow-ok: a fixed-code line; this item keeps its hold for the next pass, and the others go on
              out.waiting++;
              failed({ account_id: accountId, work_item_id: workItemId });
            }
          }
          if (items.length < HELD_PAGE) break;
          last = items[items.length - 1]!;
        }
      } catch {
        // fx-swallow-ok: a fixed-code line; the account is read again on the next pass, and the others are not held up by it
        out.waiting++;
        failed({ account_id: accountId });
      }
    }
  }
}

async function restartOne(deps: Parameters<typeof restartHeldRestacks>[0], who: Who, out: { started: number; waiting: number }): Promise<void> {
  if ((await withTenant(deps.runnerPool, who.accountId, (c) => readRestackHold(c, who.accountId, who.workItemId))) !== null) {
    out.waiting++;
    return;
  }
  const wait = await withTenant(deps.runnerPool, who.accountId, (c) => readRestackWait(c, who.accountId, who.workItemId));
  if (wait.claimRecent) {
    out.waiting++;
    return;
  }
  const told: RestackWakeTold = { step: "" };
  if (await wakeRestack(deps.runnerPool, deps.ports, deps.wake, who, true, told, true)) out.started++;
  else if (told.ended === undefined) out.waiting += wait.undecidedLong ? 0 : 1;
  else await withTenant(deps.runnerPool, who.accountId, (c) => claimHeldRestack(c, who.accountId, who.workItemId, insertRunEvent, told.ended));
}
