import type { PoolClient } from "pg";
import { DETERMINISTIC_SCAN_REFUSALS } from "@fx/core/src/repos/planePushRecord.js";
import type { ContextSection } from "@fx/runner";

/**
 * D#600 CX-7: the note a fix round's fresh session is given. It is the closing text of the executor run the round follows (the build, or the previous round): the
 * checkpoint summary when the run wrote one, else the `summary` of its parsed AGENT_OUTPUT envelope. It is the agent's own text, so it is returned raw and the caller sends
 * it through the one assembler (`assembleFixNotePrompt`), which sanitises, caps it at 4 KiB and fences it. A run with no text gives `undefined` and the round has no note.
 * The run is read through the tenant's own login: a run of another account or item is simply not found.
 */
export async function readExecutorNote(client: PoolClient, accountId: string, runId: string, workItemId: string): Promise<string | undefined> {
  const { rows } = await client.query<{ summary: string | null }>(
    `SELECT COALESCE(
              (SELECT e.payload->>'summary' FROM run_events e WHERE e.account_id = ar.account_id AND e.run_id = ar.id AND e.kind = 'checkpoint' ORDER BY e.seq LIMIT 1),
              CASE WHEN jsonb_typeof(ar.envelope) = 'object' AND jsonb_typeof(ar.envelope->'summary') = 'string' THEN ar.envelope->>'summary' END
            ) AS summary
       FROM agent_runs ar
      WHERE ar.account_id = $1 AND ar.id = $2 AND ar.work_item_id = $3 AND ar.role = 'executor'`,
    [accountId, runId, workItemId],
  );
  const text = rows[0]?.summary;
  return typeof text === "string" && text.trim() !== "" ? text : undefined;
}

/** Whether the scan refused a push of this run's work: its own attempt (a runner pushes under the run itself) or a publish run started for it. */
async function pushWasScanRefused(client: PoolClient, accountId: string, runId: string): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM plane_push_attempts a JOIN agent_runs p ON p.account_id = a.account_id AND p.id = a.run_id
      WHERE a.account_id = $1 AND a.outcome = ANY($3::text[]) AND (p.id = $2 OR (p.role <> 'executor' AND p.parent_run_id = $2))
      LIMIT 1`,
    [accountId, runId, DETERMINISTIC_SCAN_REFUSALS],
  );
  return rows.length > 0;
}

/** How many runs up the chain `nearestExecutorNote` looks. */
const NOTE_ANCESTOR_HOPS_MAX = 50;
/**
 * The closing note of the run, else of the nearest ancestor (of this item) that has one: a failed round that left no session is the parent of the next round and has no note of its
 * own, but the build above it does. The walk ends at a run whose push the scan refused: that run, and the runs it continued, wrote the refused content and their notes may quote it.
 */
export async function nearestExecutorNote(client: PoolClient, accountId: string, workItemId: string, runId: string): Promise<string | undefined> {
  let id: string | null = runId;
  for (let hops = 0; id !== null && hops < NOTE_ANCESTOR_HOPS_MAX; hops++) {
    if (await pushWasScanRefused(client, accountId, id)) return undefined;
    const note = await readExecutorNote(client, accountId, id, workItemId);
    if (note !== undefined) return note;
    const up: { rows: Array<{ parent_run_id: string | null }> } = await client.query("SELECT parent_run_id FROM agent_runs WHERE account_id = $1 AND work_item_id = $2 AND id = $3", [accountId, workItemId, id]);
    id = up.rows[0]?.parent_run_id ?? null;
  }
  return undefined;
}

/**
 * The prompt's section list with the note's entry in, in the place the note holds in the prompt: before the closing output section. `noteSections` is the assembler's list for
 * the noted prompt; only its `note` entries are taken (the rest are the same prompt, already counted by the caller's own list). Absent sections stay absent.
 */
export function withNoteSection<T extends readonly ContextSection[] | undefined>(sections: T, noteSections: readonly ContextSection[]): T {
  const notes = noteSections.filter((s) => s.code === "note");
  if (sections === undefined || notes.length === 0) return sections;
  const at = sections.findIndex((s) => s.code === "output");
  const list = [...sections];
  list.splice(at < 0 ? list.length : at, 0, ...notes);
  return list as unknown as T;
}
