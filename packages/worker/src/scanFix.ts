import type { PoolClient } from "pg";
import { PUBLISH_ATTEMPT_LIMIT, readPlanePush, type PlaneRefusalEntry } from "@fx/core/src/repos/planePushRecord.js";
import { sanitize } from "@fx/trust";

/**
 * The one automatic fix round for a first publish the scan refused. Nothing is stamped: whether it is due is read from the rows as they are, and the round ran
 * once an executor run exists that is newer than the refused push.
 */

/** The refusals a change to the files can clear. `scan_identity_mismatch` is not one: no edit changes it. */
const FIXABLE: readonly string[] = ["scan_refused", "private_path_change"];

/**
 * The refusals to fix, or null when no automatic round is due: the item is in review, its public change was never published and was refused by the scan, one push
 * since the latest build start was refused and another is left to try, and no executor run has run since. A run the spending limit denied, or one cancelled
 * before it could run (no capacity, placement changed), is not a round.
 */
export async function readScanFixDue(client: PoolClient, accountId: string, workItemId: string): Promise<PlaneRefusalEntry[] | null> {
  const item = await client.query(
    "SELECT 1 FROM work_items WHERE account_id = $1 AND id = $2 AND halted_at IS NULL AND stage IN ('pr_opened', 'changes_requested', 'review_passed')",
    [accountId, workItemId],
  );
  if (item.rows.length === 0) return null;
  const row = await readPlanePush(client, accountId, workItemId);
  if (row === null || row.state !== "refused" || row.prNumber !== null || row.managedByPersonAt !== null || !FIXABLE.includes(row.code ?? "") || row.refusals.length === 0) return null;
  const { rows } = await client.query<{ total: number; since_build: number; ran_since: boolean }>(
    `WITH push AS (SELECT created_at FROM plane_push_attempts WHERE account_id = $1 AND plane_push_id = $3 AND kind = 'push'),
          built AS (SELECT COALESCE(max(created_at), '-infinity') AS at FROM work_item_transitions WHERE account_id = $1 AND work_item_id = $2 AND to_stage = 'in_progress' AND source_ref LIKE 'build:%')
     SELECT (SELECT count(*) FROM push)::int AS total,
            (SELECT count(*) FROM push, built WHERE push.created_at > built.at)::int AS since_build,
            EXISTS (SELECT 1 FROM agent_runs r WHERE r.account_id = $1 AND r.work_item_id = $2 AND r.role = 'executor' AND r.status <> 'refused_spend'
                       AND r.created_at > (SELECT max(created_at) FROM push)
                       AND NOT (r.status = 'cancelled' AND EXISTS (SELECT 1 FROM run_events e WHERE e.account_id = r.account_id AND e.run_id = r.id AND e.kind = 'run.status_changed'
                                  AND e.payload->>'to' = 'cancelled' AND e.payload->>'failureReason' IN ('provider_capacity', 'placement_changed')))) AS ran_since`,
    [accountId, workItemId, row.id],
  );
  const seen = rows[0]!;
  return seen.since_build === 1 && seen.total < PUBLISH_ATTEMPT_LIMIT && !seen.ran_since ? row.refusals : null;
}

/** The most characters of location lines one prompt carries (before the fence). */
export const SCAN_NOTE_LIST_MAX = 16_000;

/**
 * One line, safe to join with the others: the fence's sanitiser drops everything after an unclosed comment opener, so no entry may hold a bracket. Normalised first, because a
 * fullwidth bracket becomes a plain one.
 */
const line = (r: PlaneRefusalEntry): string => `${r.place}: ${r.rule_key}`.normalize("NFKC").replace(/[<>]/g, "_");

/** What the fix round is told: fixed words, then one `place: rule key` line per refusal, fenced as data. No other field of an entry, and never matched text. */
export function scanRefusalNote(refusals: readonly PlaneRefusalEntry[]): string {
  const listed: string[] = [];
  let size = 0;
  for (const text of refusals.map(line)) {
    if (size + text.length + 1 > SCAN_NOTE_LIST_MAX) break;
    listed.push(text);
    size += text.length + 1;
  }
  const omitted = refusals.length - listed.length;
  return [
    "PUBLISH REFUSAL LIST:",
    "The public publish was refused by the platform's scan. Each line below is a location, then the name of the rule that matched there. Remove or replace what matched at every location and keep only a neutral placeholder. A rule name that is a key path of the private plan data means a private plan figure was written there: take it out, and do not write it anywhere else.",
    sanitize(listed.join("\n")),
    ...(omitted > 0 ? [`(${omitted} more refused locations are not listed here.)`] : []),
  ].join("\n");
}
