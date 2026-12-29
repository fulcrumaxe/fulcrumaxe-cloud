import type { PoolClient } from 'pg';
import { ACTIVITY_LIMITS, safeModelText } from './activity.js';
import { NO_CHANGE_CLOSE_REF_PREFIX, WAITS_CLOSE_REF_PREFIX } from './noChange.js';

/**
 * What the parent's card says about a follow-up item that was not built: closed because nothing needed changing, closed to wait for something that does not exist
 * yet, or waiting for a person. Read from the child's own rows each time, never stored. Keyed by child id; a child with nothing to say is absent.
 * Must run in a tenant transaction.
 */
export async function readFollowUpNotes(client: PoolClient, childIds: readonly string[]): Promise<Map<string, string>> {
  const notes = new Map<string, string>();
  if (childIds.length === 0) return notes;
  const { rows } = await client.query<{ id: string; stage: string; closed_ref: string | null; refused: boolean | null; reason: string | null }>(
    `SELECT w.id, w.stage, c.source_ref AS closed_ref,
            -- Only the newest attempt speaks: while a later one runs, or once a Spec was written after it, an earlier refusal is over.
            (n.envelope->'feasible') = 'false'::jsonb AND NOT EXISTS (SELECT 1 FROM spec_versions s WHERE s.work_item_id = w.id AND s.created_at > n.created_at) AS refused,
            -- A closed item's reason is the one of the run its closing names. Read whole: the masking below runs before the cut, or a secret lying across the cut would not be known for one.
            (SELECT r.envelope->>'reason' FROM agent_runs r WHERE r.work_item_id = w.id AND r.id::text = split_part(c.source_ref, ':', 2)) AS reason
       FROM work_items w
       LEFT JOIN LATERAL (SELECT t.source_ref FROM work_item_transitions t WHERE t.work_item_id = w.id AND t.to_stage = 'closed' ORDER BY t.created_at DESC, t.id DESC LIMIT 1) c ON true
       LEFT JOIN LATERAL (SELECT r.envelope, r.created_at FROM agent_runs r WHERE r.work_item_id = w.id AND r.role = 'project-manager' ORDER BY r.created_at DESC, r.id DESC LIMIT 1) n ON true
      WHERE w.id = ANY($1::uuid[])`,
    [childIds],
  );
  for (const row of rows) {
    if (row.stage === 'closed' && row.closed_ref?.startsWith(NO_CHANGE_CLOSE_REF_PREFIX)) notes.set(row.id, 'Nothing needed changing, so it was closed.');
    else if (row.stage === 'closed' && row.closed_ref?.startsWith(WAITS_CLOSE_REF_PREFIX)) {
      const said = row.reason === null ? '' : safeModelText(row.reason, ACTIVITY_LIMITS.maxNoticeChars);
      notes.set(row.id, `Not possible yet: it was closed until something the project does not have exists.${said === '' ? '' : ` The agent's reason: ${said}`}`);
    } else if (row.stage === 'triaged' && row.refused) notes.set(row.id, 'Waiting for a person: it could not be built as written. Open it to decide.');
  }
  return notes;
}
