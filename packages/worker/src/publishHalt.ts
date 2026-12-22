import type { Pool } from "pg";
import { isDeterministicScanRefusal, readPlanePush } from "@fx/core/src/repos/planePushRecord.js";
import { WorkItemHaltedError } from "@fx/core/src/work-items/stages.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { markBuildNeedsHuman } from "@fx/pipeline";

/**
 * A public change the push scan refuses, and that nothing left to run will clear, cannot publish however often it is reviewed: the item goes to Needs a person with the refusal's
 * code, which stops the review and fix cycle (reviewers are refused `publish_halted`, and a fix round needs a pull-request stage). An item a person halted, or one already
 * past review, is left as it is.
 */
export async function haltOnScanRefusal(pool: Pool, input: { accountId: string; workItemId: string; runId: string; code: string }): Promise<boolean> {
  try {
    const out = await markBuildNeedsHuman(pool, input.accountId, input.workItemId, input.runId, input.code);
    if (out.status === "recorded") console.info(JSON.stringify({ event: "plane.publish_halted", work_item_id: input.workItemId, code: input.code }));
    return out.status === "recorded";
  } catch (err) {
    if (!(err instanceof WorkItemHaltedError)) throw err;
    return false;
  }
}

/**
 * The merge gate found no open public pull request. When that is because the scan refused the change (nothing was ever published), reviews passing cannot publish it:
 * the item goes to Needs a person here, whether or not a fix round ran. True when this call moved it.
 */
export async function haltUnpublishedScanRefusal(pool: Pool, input: { accountId: string; workItemId: string }): Promise<boolean> {
  const found = await withTenant(pool, input.accountId, async (client) => {
    const row = await readPlanePush(client, input.accountId, input.workItemId);
    if (row === null || row.state !== "refused" || row.prNumber !== null || row.managedByPersonAt || !isDeterministicScanRefusal(row.code)) return null;
    const { rows } = await client.query<{ run_id: string }>(
      "SELECT run_id FROM plane_push_attempts WHERE account_id = $1 AND plane_push_id = $2 AND run_id IS NOT NULL ORDER BY created_at DESC, attempt_no DESC LIMIT 1",
      [input.accountId, row.id],
    );
    return rows[0] ? { code: row.code!, runId: rows[0].run_id } : null;
  });
  return found !== null && (await haltOnScanRefusal(pool, { ...input, ...found }));
}
