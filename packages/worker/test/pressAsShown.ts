import type { Pool } from "pg";
import { readRetryCommit } from "@fx/core/src/repos/planePushRecord.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import type { PlanePublish } from "../src/planePublish.js";

type Press = { accountId: string; workItemId: string; commit?: string | null };

/**
 * The publish step as a person drives it: a press of Try the push again with no `commit` given carries the one the card names at that moment. A test of an older
 * card, or of a press that arrives late, gives `commit` itself.
 */
export function pressAsShown(publish: PlanePublish, pool: Pool): Omit<PlanePublish, "retryPublish"> & { retryPublish(input: Press): ReturnType<PlanePublish["retryPublish"]> } {
  return {
    ...publish,
    retryPublish: async (i) => publish.retryPublish({ ...i, commit: i.commit !== undefined ? i.commit : await withTenant(pool, i.accountId, (c) => readRetryCommit(c, i.accountId, i.workItemId)) }),
  };
}
