import type { Pool } from "pg";
import { cleanText } from "@fx/core/src/plan/roadmapFile.js";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { TERMINAL_WORK_ITEM_STAGES, type WorkItemStage } from "@fx/core/src/work-items/stages.js";
import { MAX_FOLLOW_UP_TITLE, MAX_FOLLOW_UP_WHY } from "./followUps.js";
import { readVerdict, type GatheredVerdict } from "./verdicts.js";

/**
 * A person may merge or close while a review round is still being recorded. The verdicts and follow-ups are kept all the
 * same; what a reviewer asked to have changed is then nobody's next fix round, so it is left on the item as a note.
 */
export async function endedStage(pool: Pool, accountId: string, workItemId: string): Promise<WorkItemStage | null> {
  const { rows } = await withTenant(pool, accountId, (client) => client.query<{ stage: WorkItemStage }>("SELECT stage FROM work_items WHERE id = $1 AND account_id = $2", [workItemId, accountId]));
  const stage = rows[0]?.stage;
  return stage !== undefined && TERMINAL_WORK_ITEM_STAGES.includes(stage) ? stage : null;
}

const cut = (text: string, max: number): string => Array.from(cleanText(text, 2 * max)).slice(0, max).join("");

/**
 * One note per reviewer that did not pass: never an item of its own (`confirm_only`), so it starts nothing. The database
 * keeps at most 3 follow-ups per run, so a note its own run has no room for goes under another run of the round.
 * Unlike a reviewer's follow-ups this throws on a database error: the step is run again rather than the note lost.
 */
export async function recordEndedNotes(
  pool: Pool,
  input: { accountId: string; workItemId: string; headSha: string; prNumber: number; verdicts: readonly GatheredVerdict[] },
  stage: WorkItemStage,
  runId: string,
): Promise<void> {
  const carriers = input.verdicts.filter((v) => v.role !== "debater").map((v) => v.runId);
  // The debater raises no follow-ups of its own, so its note rides on the first reviewer's run.
  const own = input.verdicts.filter((v) => (v.role === "debater" ? carriers[0] === runId : v.runId === runId));
  for (const v of own) {
    await withTenant(pool, input.accountId, async (client) => {
      const run = (await client.query<{ status: string; envelope: Record<string, unknown> | null }>("SELECT status, envelope FROM agent_runs WHERE id = $1 AND account_id = $2", [v.runId, input.accountId])).rows[0];
      const said = run ? readVerdict(run.status, run.envelope) : null;
      if (!said || !said.hasVerdict || said.unverifiable === true || said.verdict === "pass") return;
      const title = cut(`Not fixed before ${stage === "merged" ? "the merge" : "closing"}: ${v.role}, PR #${input.prNumber} at ${input.headSha.slice(0, 7)}`, MAX_FOLLOW_UP_TITLE);
      const why = cut(said.findings.join(" | ") || said.summary || "The review asked for changes without naming them.", MAX_FOLLOW_UP_WHY);
      const note = JSON.stringify([{ title, why, confirm_only: true }]);
      for (const carrier of [runId, ...carriers.filter((id) => id !== runId)]) {
        const answer = (await client.query<{ r: { recorded?: number; duplicates?: number } | null }>("SELECT follow_ups_record($1, $2::jsonb) AS r", [carrier, note])).rows[0]?.r;
        if ((answer?.recorded ?? 0) + (answer?.duplicates ?? 0) > 0) return;
      }
      console.warn(JSON.stringify({ event: "review.ended_note_not_kept", work_item_id: input.workItemId, run_id: v.runId }));
    });
  }
}
