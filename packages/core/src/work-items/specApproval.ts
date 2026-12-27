/** The fact the merge gate writes beside an arm: the Spec version it judged (`reasons: ["spec_v<n>"]`). */
export const SPEC_JUDGED_CODE = 'spec_judged';

/**
 * The fact the approve route writes, in the transaction of the press, when the press named the Spec version the person was shown (dedupe key
 * `specNamedKey`). A press that names none starts the work all the same, but it does not say which text the person saw. The first such press is
 * the one kept: it is written on a repeat too, which writes no new approval row.
 */
export const SPEC_NAMED_CODE = 'spec_named';
export const specNamedKey = (version: number): string => `specnamed:v${version}`;

/**
 * Whether a person approved one Spec version at the step where the Spec is what is being approved: before the build of the work that is to merge. It is what
 * lets the merge gate merge a protected file by itself, so it is read narrowly; where a row cannot be told apart, it does not count and a person merges.
 *
 * An approval row alone does not say that. The same row is written by every press that advances an item ("Approve and review", "Continue the review",
 * "Check the merge"), by a press that names no version (the Needs you list, an API client), and by the build dial when it makes the planned PRs of a split
 * item. So a row counts only if it is older than the item's first build run, only if a press before that run named this version (`SPEC_NAMED_CODE`), and only
 * if the dial did not make the children from that version (its own fact names the version; a person's later press for it writes no second row).
 *
 * `sv` is the Spec version's alias (for a planned PR, its parent's pinned one) and `item` the SQL for the id of the item whose work merges.
 */
export const specApprovedSql = (sv: string, item: string): string => `EXISTS (
  SELECT 1 FROM work_item_approvals a
   WHERE a.account_id = ${sv}.account_id AND a.spec_version_id = ${sv}.id
     AND a.created_at < (SELECT min(b.created_at) FROM agent_runs b WHERE b.account_id = a.account_id AND b.work_item_id = ${item} AND b.role = 'executor')
     AND EXISTS (SELECT 1 FROM work_item_driver_events n
                  WHERE n.account_id = a.account_id AND n.work_item_id = ${sv}.work_item_id AND n.kind = 'platform_check' AND n.code = '${SPEC_NAMED_CODE}' AND n.dedupe_key = 'specnamed:v' || ${sv}.version
                    AND n.created_at < (SELECT min(b.created_at) FROM agent_runs b WHERE b.account_id = n.account_id AND b.work_item_id = ${item} AND b.role = 'executor'))
     AND NOT EXISTS (SELECT 1 FROM work_item_driver_events d
                      WHERE d.account_id = a.account_id AND d.work_item_id = ${sv}.work_item_id AND d.kind = 'spec_build_by_dial' AND d.dedupe_key = 'specsplit:v' || ${sv}.version))`;
