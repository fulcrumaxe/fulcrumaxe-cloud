/**
 * A build that changed no file (@fx/core noChange.ts). Two steps of the driver: `buildChangedNothing` only reads (before any pull request is opened), `recordNoChange` ends the item.
 *
 * Only the cloud's own read of the branch decides. For a runner run it was made at `done` and is on the run's own record; for a sandbox run it is made here. A read that cannot
 * be made, or keeps failing, decides nothing, and the build is handled as it always was. What the agent said (`verdict`, its reason) only narrows: a run that did not say it
 * finished is never read as "nothing needed changing", and with nothing pushed at all the agent must have said so itself.
 */
import type { Pool, PoolClient } from "pg";
import { withTenant } from "@fx/db/src/withTenant.js";
import { resolveBuildIdentity } from "@fx/core/src/work-items/buildIdentity.js";
import { NO_CHANGE_CLOSE_REF_PREFIX, WAITS_CLOSE_REF_PREFIX, type NotFeasibleKind } from "@fx/core/src/work-items/noChange.js";
import { recordStage } from "@fx/core/src/work-items/recordStage.js";
import { readStackParentForRead } from "@fx/core/src/work-items/stackParentPublish.js";
import { IllegalStageTransitionError, WorkItemHaltedError } from "@fx/core/src/work-items/stages.js";
import { decideStackStart, parentReadInput, type StackBasePort } from "@fx/pipeline";
import type { PullRequestRepo, RunPullRequestPort } from "@fx/runner-cloud";

export interface NoChangeReads {
  port?: RunPullRequestPort;
  stackBase?: StackBasePort;
  sleep?: (ms: number) => Promise<void>;
}

/** Waits before the 2nd and the 3rd try of a branch read that failed in a way that may pass. */
const RETRY_DELAYS_MS = [300, 900] as const;

async function read<T>(deps: NoChangeReads, call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      const delay = RETRY_DELAYS_MS[attempt];
      if (delay === undefined || (error as { retryable?: unknown } | null)?.retryable !== true) throw error;
      await (deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms))))(delay);
    }
  }
}

interface Row {
  status: string;
  runtime: string;
  verdict: string | null;
  said_no_change: boolean;
  cannot_fix: boolean;
  work_item_id: string;
  repo_id: string | null;
  gh_owner: string | null;
  gh_name: string | null;
  runner_end: { failureReason?: unknown; detail?: unknown } | null;
}

async function readRun(client: PoolClient, accountId: string, runId: string): Promise<Row | null> {
  const { rows } = await client.query<Row>(
    `SELECT r.status, r.runtime, r.envelope->>'verdict' AS verdict, btrim(COALESCE(r.envelope->>'no_change', '')) <> '' AS said_no_change, COALESCE(r.envelope->>'cannot_fix', '') <> '' AS cannot_fix,
            w.id AS work_item_id, rp.id AS repo_id, rp.gh_owner, rp.gh_name,
            (SELECT e.payload FROM run_events e WHERE e.account_id = r.account_id AND e.run_id = r.id AND e.kind = 'run.status_changed' AND e.payload->>'to' = 'failed' ORDER BY e.seq DESC LIMIT 1) AS runner_end
       FROM agent_runs r
       JOIN work_items w ON w.account_id = r.account_id AND w.id = r.work_item_id AND w.stage = 'in_progress'
       LEFT JOIN repos rp ON rp.account_id = r.account_id AND rp.id = r.dispatch_repo_id
      WHERE r.account_id = $1 AND r.id = $2 AND r.role = 'executor'`,
    [accountId, runId],
  );
  return rows[0] ?? null;
}

async function branchChangedNothing(pool: Pool, deps: NoChangeReads, accountId: string, row: Row): Promise<boolean> {
  const port = deps.port;
  if (!port || row.repo_id === null || row.gh_owner === null || row.gh_name === null) return false;
  const repo: PullRequestRepo = { id: row.repo_id, owner: row.gh_owner, name: row.gh_name };
  const identity = await withTenant(pool, accountId, (c) => resolveBuildIdentity(c, accountId, row.work_item_id, "observe"));
  if (!identity.ok) return false;
  const parent = await withTenant(pool, accountId, (c) => readStackParentForRead(c, accountId, row.work_item_id));
  let base = await read(deps, () => port.defaultBranch(repo));
  if (parent !== null) {
    if (!deps.stackBase || (parent.prNumber === null && parent.publicPr === null)) return false;
    const decided = decideStackStart(await read(deps, () => deps.stackBase!.readParent(parentReadInput(accountId, repo, parent))));
    if (!decided.ok) return false;
    if (decided.base !== null) base = decided.base.branch;
  }
  const branch = identity.identity.branch;
  const state = await read(deps, () => port.branchState({ repo, branch, base }));
  if (!state.exists) return row.said_no_change;
  // With nothing pushed the agent must have said nothing needed changing: a commit that failed looks the same.
  if (state.aheadBy === 0) return row.said_no_change;
  if (state.aheadBy === null || !port.onlyEmptyCommits) return false;
  return read(deps, () => port.onlyEmptyCommits!({ repo, branch, base }));
}

/** True only when this run was a build that finished and changed no file. False for everything else, and for everything that cannot be told. */
export async function buildChangedNothing(pool: Pool, deps: NoChangeReads, accountId: string, runId: string): Promise<boolean> {
  try {
    const row = await withTenant(pool, accountId, (c) => readRun(c, accountId, runId));
    if (!row || row.verdict !== "done" || row.cannot_fix) return false;
    if (row.runtime === "runner") {
      if (row.status !== "failed" || row.runner_end?.failureReason !== "no_commit") return false;
      return row.runner_end.detail === "no_file_change" || (row.runner_end.detail === "no_branch" && row.said_no_change);
    }
    return row.status === "succeeded" && (await branchChangedNothing(pool, deps, accountId, row));
  } catch (error) {
    // fx-swallow-ok: nothing is decided, so the build is handled as it always was; the fixed line is the trace
    console.warn(JSON.stringify({ event: "advance.no_change_unread", run_id: runId, error: error instanceof Error ? error.name : "unknown" }));
    return false;
  }
}

/**
 * Whether the product may close this item on the agent's word. Only a follow-up the product made and started itself, with no person since: one a person made
 * ("Make it an item"), started, sent on, answered a question about or reopened is that person's to close. What the agent says depends on text in the repository, so it must not undo a
 * person's decision. Anything that cannot be shown to be untouched counts as a person's.
 */
async function mayCloseByItself(client: PoolClient, accountId: string, itemId: string): Promise<boolean> {
  // `work_item_machine_launch` answers only for an item the product started and no person has since started or approved. An item made with "Make it an item" is never
  // started by the dial (follow_up_child_blocker), so it has no such record.
  const { rows } = await client.query<{ may: boolean }>(
    `SELECT w.follow_up_id IS NOT NULL
            AND work_item_machine_launch(w.id) IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM work_item_transitions t WHERE t.account_id = w.account_id AND t.work_item_id = w.id AND t.source_ref LIKE 'reopen:%')
            AND NOT EXISTS (SELECT 1 FROM work_item_approvals p WHERE p.account_id = w.account_id AND p.work_item_id = w.id)
            -- Only an owner or admin moves a running run to another machine.
            AND NOT EXISTS (SELECT 1 FROM run_handoffs h WHERE h.account_id = w.account_id AND h.item_id = w.id)
            AND NOT EXISTS (
              SELECT 1 FROM run_action_requests q WHERE q.account_id = w.account_id AND q.kind IN ('retry_run', 'continue_work_item', 'amend_spec_work_item') AND q.requested_by <> 'policy'
                 AND (q.target_id = w.id OR q.target_id IN (SELECT r.id FROM agent_runs r WHERE r.account_id = w.account_id AND r.work_item_id = w.id))
            )
            -- Only a person answers a question (the table holds that an answered one names who). The press that carries it on may be filed by the system.
            AND NOT EXISTS (SELECT 1 FROM decision_asks d WHERE d.account_id = w.account_id AND d.work_item_id = w.id AND d.state = 'answered') AS may
       FROM work_items w WHERE w.account_id = $1 AND w.id = $2`,
    [accountId, itemId],
  );
  return rows[0]?.may === true;
}

export type NoChangeRecorded = "closed" | "needs_person" | "unchanged";

/**
 * Ends an item whose build changed nothing: a follow-up no person has touched closes by itself (a person can reopen it); anything a person approved as work of its
 * own, a planned part included, goes to a person through `toPerson`. A replay answers the same.
 */
export async function recordNoChange(pool: Pool, accountId: string, input: { workItemId: string; runId: string }, toPerson: () => Promise<{ status: string; stage?: string | null }>): Promise<NoChangeRecorded> {
  const ref = `${NO_CHANGE_CLOSE_REF_PREFIX}${input.runId}`;
  const followUp = await withTenant(pool, accountId, async (client): Promise<NoChangeRecorded | "person"> => {
    const { rows } = await client.query<{ stage: string; closed_here: boolean }>(
      `SELECT w.stage,
              EXISTS (SELECT 1 FROM work_item_transitions t WHERE t.work_item_id = w.id AND t.to_stage = 'closed' AND t.source_ref = $3) AS closed_here
         FROM work_items w WHERE w.account_id = $1 AND w.id = $2 FOR UPDATE`,
      [accountId, input.workItemId, ref],
    );
    const item = rows[0];
    if (!item) return "unchanged";
    if (item.stage === "closed" && item.closed_here) return "closed";
    if (!(await mayCloseByItself(client, accountId, input.workItemId))) return "person";
    if (item.stage !== "in_progress") return "unchanged";
    try {
      await recordStage(client, { workItemId: input.workItemId, toStage: "closed", at: new Date(), source: "control_plane", sourceRef: ref, runId: input.runId });
    } catch (err) {
      if (err instanceof WorkItemHaltedError || err instanceof IllegalStageTransitionError) return "unchanged";
      throw err;
    }
    return "closed";
  });
  if (followUp !== "person") return followUp;
  const out = await toPerson();
  return out.status === "recorded" || out.stage === "needs_human" ? "needs_person" : "unchanged";
}

/**
 * The same rule one step earlier: the short Spec run said nothing is to be changed, or not until something else exists. A follow-up at Triaged that no person has
 * touched closes by itself; true when it is closed for this run, now or by an earlier go of the step. Anything else stays where it is, for a person.
 */
export async function closeNotFeasibleFollowUp(pool: Pool, accountId: string, input: { workItemId: string; runId: string; kind: NotFeasibleKind }): Promise<boolean> {
  const ref = `${input.kind === "waits_for" ? WAITS_CLOSE_REF_PREFIX : NO_CHANGE_CLOSE_REF_PREFIX}${input.runId}`;
  return withTenant(pool, accountId, async (client) => {
    const { rows } = await client.query<{ stage: string; closed_here: boolean }>(
      `SELECT w.stage,
              EXISTS (SELECT 1 FROM work_item_transitions t WHERE t.work_item_id = w.id AND t.to_stage = 'closed' AND t.source_ref = $3) AS closed_here
         FROM work_items w WHERE w.account_id = $1 AND w.id = $2 FOR UPDATE`,
      [accountId, input.workItemId, ref],
    );
    const item = rows[0];
    if (!item) return false;
    if (item.stage === "closed") return item.closed_here;
    if (item.stage !== "triaged" || !(await mayCloseByItself(client, accountId, input.workItemId))) return false;
    try {
      await recordStage(client, { workItemId: input.workItemId, toStage: "closed", at: new Date(), source: "control_plane", sourceRef: ref, runId: input.runId });
    } catch (err) {
      if (err instanceof WorkItemHaltedError || err instanceof IllegalStageTransitionError) return false;
      throw err;
    }
    return true;
  });
}
