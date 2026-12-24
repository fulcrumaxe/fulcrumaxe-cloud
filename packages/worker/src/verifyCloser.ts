import type { Pool } from "pg";
import { withTenant } from "@fx/db/src/withTenant.js";
import { fileBugItem } from "@fx/core/src/verify/bugItem.js";
import { cancelOpenOrders } from "@fx/core/src/verify/orders.js";
import { finishVerifyRow, type FinishInput } from "@fx/core/src/verify/rows.js";
import { reportError } from "@fx/telemetry";
import { UNSTARTED_RUN_BOUND_SECONDS } from "./verifyRun.js";

/** Rows, and runs, taken by one tick. The lists answer in random order, so one that cannot be ended never holds the others back. */
export const VERIFY_CLOSE_BATCH = 20;

/** Why no pass of the stage will look at a row again (verify_row_list_unlisted, migration 1238), and how it ends. */
const ENDS: Record<string, FinishInput> = {
  switched_off: { status: "unverified", reason: "verify_disabled" },
  repo_not_reachable: { status: "unverified", reason: "run_failed", detail: "repo_not_reachable" },
  account_inactive: { status: "unverified", reason: "run_failed", detail: "account_inactive" },
};

/**
 * D#6 P5: the stage works through the repositories that are switched on, so what it leaves behind when one stops being listed is closed here, on the compute settle
 * sweep's tick. First the rows nobody will look at again, ended as not verified with the true reason. Then the sandbox verifier runs nobody is going to end: not started
 * past the bound, or their row finished. A runner's runs are left to the runner's own queue rules. Each failure is reported and the next tick finds it again.
 */
export function createVerifyCloser(pool: Pool, end: (accountId: string, runId: string, rowFinished: boolean) => Promise<boolean>): () => Promise<{ rows: number; runs: number }> {
  return async () => {
    const done = { rows: 0, runs: 0 };
    const each = async <T>(stage: string, list: () => Promise<{ rows: T[] }>, one: (item: T) => Promise<void>): Promise<void> => {
      try {
        for (const item of (await list()).rows) await one(item).catch((err: unknown) => reportError(err, { stage }));
      } catch (err) {
        reportError(err, { stage: `${stage}_list` });
      }
    };
    await each(
      "verify_closer.row",
      () => pool.query<{ account_id: string; row_id: string; why: string }>("SELECT account_id, row_id, why FROM verify_row_list_unlisted($1)", [VERIFY_CLOSE_BATCH]),
      async (r) => {
        await withTenant(pool, r.account_id, async (client) => {
          const ended = await finishVerifyRow(client, r.account_id, r.row_id, ENDS[r.why]!);
          if (!ended.moved) return;
          // D#6: a check made in parts may end `failed` here, on what an earlier part found. Its bug is filed as at any other end; a refused item keeps the result.
          if (ended.row.status === "failed") {
            await client.query("SAVEPOINT verify_bug_item");
            try {
              await fileBugItem(client, r.account_id, r.row_id, (ended.row.result ?? []).filter((j) => j.result === "fail").map((j) => j.id));
            } catch (err) {
              await client.query("ROLLBACK TO SAVEPOINT verify_bug_item");
              reportError(err, { stage: "verify_closer.bug_item" });
            }
          }
          await cancelOpenOrders(client, r.account_id, [r.row_id]);
          done.rows += 1;
        });
      },
    );
    await each(
      "verify_closer.run",
      () => pool.query<{ account_id: string; run_id: string; row_finished: boolean }>("SELECT account_id, run_id, row_finished FROM verify_run_list_dead($1, $2)", [VERIFY_CLOSE_BATCH, UNSTARTED_RUN_BOUND_SECONDS]),
      async (r) => {
        if (await end(r.account_id, r.run_id, r.row_finished)) done.runs += 1;
      },
    );
    return done;
  };
}
