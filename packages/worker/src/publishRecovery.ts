import type { Pool } from "pg";
import { withTenant } from "@fx/db/src/withTenant.js";
import { BASE_SYNC_CONFLICT } from "@fx/core/src/work-items/baseSync.js";
import { readStackParentForRead } from "@fx/core/src/work-items/stackParentPublish.js";
import { retryTransientRead } from "@fx/core/src/github/transientRead.js";
import { PRIVATE_PR_MARKER } from "@fx/core/src/work-items/stackParentPull.js";
import { checkoutBranchCommand, decideStackStart, parentReadInput } from "@fx/pipeline";
import { insertRunEvent } from "@fx/runner";
import { syncRunBranch } from "./fixRoundBase.js";
import type { FixRoundHeadPorts } from "./fixRoundHeads.js";
import { BASE_FIX_OWED, readBaseFixDue } from "@fx/core/src/repos/planePushRecord.js";

/**
 * PUBLISH-BASE-RECOVERY: what the publish step does when the public main moved in a file the item changes (`base_diverged`). The publish step itself is unchanged: it
 * still refuses, and every new attempt reads, checks and scans from the start. Recovery only brings the PRIVATE branch up to date with its base (the same merge a fix
 * round starts with) and asks for a new attempt. Where the merge conflicts, one fix round is owed and the driver starts it.
 */

/** Automatic updates of an open public pull request per executor run, so a main that moves twice is covered and one that never stops moving ends at a person. */
export const MAX_UPDATE_RECOVERIES = 2;

/** On the executor run whose publish was refused: a fix round that merges the base is owed. It is spent by the next executor run of the item. */
export { BASE_FIX_OWED, readBaseFixDue };
/** On that fix round's own run: it never owes another. */
export const BASE_FIX_ROUND = "plane.base_fix_round";

type Repo = { id: string; owner: string; name: string };

export async function hasRunEvent(pool: Pool, accountId: string, runId: string, kind: string): Promise<boolean> {
  return withTenant(pool, accountId, async (c) => (await c.query("SELECT 1 FROM run_events WHERE account_id = $1 AND run_id = $2 AND kind = $3 LIMIT 1", [accountId, runId, kind])).rows.length > 0);
}

/** Records the owed round once; a round that was itself started to merge the base never owes another. */
export async function oweBaseFix(pool: Pool, accountId: string, runId: string): Promise<void> {
  if ((await hasRunEvent(pool, accountId, runId, BASE_FIX_ROUND)) || (await hasRunEvent(pool, accountId, runId, BASE_FIX_OWED))) return;
  await withTenant(pool, accountId, (c) => insertRunEvent(c, accountId, runId, BASE_FIX_OWED, {}));
}

export type BroughtUp =
  /** The private branch contains its base's tip `baseSha` and is at `head`. */
  | { kind: "ok"; baseSha: string; head: string }
  /** The base and the branch conflict; nothing was written. `stacked`: the base is a parent's branch, which a fix round is not asked to merge. */
  | { kind: "conflict"; stacked: boolean }
  /** The stack parent has merged: nothing is merged into the branch, and the publish step compares it with the parent's last commit instead. */
  | { kind: "parent_merged" }
  /** Nothing can be done from here: no private pull request, a stack parent that is closed, or GitHub could not be asked. */
  | { kind: "no" };

/**
 * Merges the private pull request's base into the item's branch (the default branch, or for a stacked piece its open parent's branch). A piece whose parent is no
 * longer open has nothing merged into it.
 */
export async function bringUpToDate(pool: Pool, ports: FixRoundHeadPorts | null | undefined, who: { accountId: string; workItemId: string }, repo: Repo, branch: string, attempt: string): Promise<BroughtUp> {
  try {
    const { pr, parent } = await withTenant(pool, who.accountId, async (c) => ({
      pr: (
        await c.query<{ pr: number | null }>(
          `SELECT (e.payload->>'pr')::int AS pr FROM run_events e JOIN agent_runs r ON r.account_id = e.account_id AND r.id = e.run_id
            WHERE e.account_id = $1 AND r.work_item_id = $2 AND e.kind = $3 ORDER BY r.created_at DESC, e.seq DESC LIMIT 1`,
          [who.accountId, who.workItemId, PRIVATE_PR_MARKER],
        )
      ).rows[0]?.pr,
      parent: await readStackParentForRead(c, who.accountId, who.workItemId),
    }));
    if (!pr || !ports?.privateHead) return { kind: "no" };
    if (parent !== null) {
      const stackBase = ports.stackBase;
      if (!stackBase || (parent.prNumber === null && parent.publicPr === null)) return { kind: "no" };
      const decided = decideStackStart(await retryTransientRead(() => stackBase.readParent(parentReadInput(who.accountId, repo, parent))));
      if (decided.ok && decided.base === null) return { kind: "parent_merged" };
      if (!decided.ok) return { kind: "no" };
    }
    const sync = await syncRunBranch(pool, ports, who, { repo, pr: { number: pr, branch }, liveHead: null, moveToNeedsPerson: false, attempt, publicCopy: true, stackedOk: true, quiet: true });
    if (!sync.ok) return sync.reason === BASE_SYNC_CONFLICT ? { kind: "conflict", stacked: parent !== null } : { kind: "no" };
    const head = await ports.privateHead({ repo, branch });
    return head === null ? { kind: "no" } : { kind: "ok", baseSha: sync.baseSha, head };
  } catch {
    // fx-swallow-ok: the cause can carry a repository name or a token; the publish's own refusal stays as the reason
    console.warn(JSON.stringify({ event: "plane.base_recovery_unavailable", work_item_id: who.workItemId }));
    return { kind: "no" };
  }
}

/** What the merge round is told: fixed text, the branch names and the head. */
export function baseMovedNote(branch: string, baseRef: string, baseSha: string, headSha: string): string {
  return [
    `Note: while this change was being built, ${baseRef} moved in the same places, so the change could not be published. Bring the branch up to date in this round, before anything else.`,
    `Bring your checkout to the branch at commit ${headSha} with the full history of both branches: ${checkoutBranchCommand(branch, baseRef, headSha, true)}`,
    // The signed commit, not the branch's newest: what lands on it after the round started is not part of what the publish compares against.
    `Then run git merge ${baseSha} (that exact commit of ${baseRef}, not a newer one) and resolve every conflict, keeping BOTH sides: never drop or undo a change that is already on ${baseRef}. Regenerate generated files with the repository's own generator instead of editing them by hand, and run the checks.`,
    `Commit the merge and push the branch as a plain fast-forward. Never rebase, squash or force-push.`,
  ].join("\n");
}
