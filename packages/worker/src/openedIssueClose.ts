/**
 * The issue the platform opened for a work item with none (migration 1276) is closed once the item's work is in: it merged, or the split it stands for is
 * complete. Only that issue, by the number stored when it was opened: never one a person opened.
 *
 * Nothing is booked: what is left to close is read from the items themselves, so a close GitHub did not take is asked again at the repository's next merge.
 */
import type { Pool } from "pg";
import { withTenant } from "@fx/db/src/withTenant.js";
import { SPLIT_COMPLETE_REF_PREFIX } from "@fx/core/src/work-items/splitComplete.js";
import { closePrivateIssue, issueCloseIsFinal, type IssueCloseOpen } from "./privateIssueClose.js";

/** The most issues one merge closes; the rest go with the next. */
const LIMIT = 10;

export async function closeOpenedIssues(pool: Pool, open: IssueCloseOpen, t: { accountId: string; repoId: string }, warn: (line: string) => void = (line) => console.warn(line)): Promise<number> {
  const due = await withTenant(pool, t.accountId, async (client) => {
    const { rows } = await client.query<{ id: string; number: number; owner: string; name: string }>(
      `SELECT w.id, w.opened_issue_number AS number, r.gh_owner AS owner, r.gh_name AS name
         FROM work_items w JOIN repos r ON r.account_id = w.account_id AND r.id = w.repo_id
        WHERE w.account_id = $1 AND w.repo_id = $2 AND w.opened_issue_state = 'open'
          AND (w.stage = 'merged' OR (w.stage = 'closed' AND EXISTS (SELECT 1 FROM work_item_transitions x WHERE x.account_id = w.account_id AND x.work_item_id = w.id AND x.to_stage = 'closed' AND starts_with(x.source_ref, $3))))
        ORDER BY w.updated_at DESC LIMIT $4`,
      [t.accountId, t.repoId, SPLIT_COMPLETE_REF_PREFIX, LIMIT],
    );
    return rows;
  });
  let closed = 0;
  for (const item of due) {
    try {
      await closePrivateIssue(open, { repo: { id: t.repoId, owner: item.owner, name: item.name }, number: item.number });
    } catch (error) {
      // fx-swallow-ok: logged by item id and a fixed word. A refusal that will not pass is recorded as closed below, so it is not asked for ever.
      warn(JSON.stringify({ event: "opened_issue.close_failed", work_item_id: item.id }));
      if (!issueCloseIsFinal(error)) continue;
    }
    await withTenant(pool, t.accountId, (client) => client.query("UPDATE work_items SET opened_issue_state = 'closed' WHERE account_id = $1 AND id = $2 AND opened_issue_state = 'open'", [t.accountId, item.id]));
    closed += 1;
  }
  return closed;
}
