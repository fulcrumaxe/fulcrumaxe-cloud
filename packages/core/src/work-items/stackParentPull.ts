import type { PoolClient } from 'pg';
import { RUNNER_VERDICT_PR_SQL } from './activity.js';
import { resolveBuildIdentity } from './buildIdentity.js';

/** The `run_events` kind an executor run of a paired sandbox build carries once the PLATFORM has opened its private pull request (`{ outcome, pr }`; packages/worker planePublish.ts writes it). */
export const PRIVATE_PR_MARKER = 'plane.private_pr';

/**
 * The number in that record. A paired sandbox run opens no pull request and its agent reports none, so this record is the only place the number is until a
 * reviewer is dispatched. Written by the platform, so it outranks the agent's envelope. Read from the run's own rows (`agent_runs`).
 */
const PRIVATE_PR_SQL = `(SELECT CASE WHEN m.payload->>'pr' ~ '^[0-9]{1,9}$' THEN m.payload->>'pr' END
    FROM run_events m WHERE agent_runs.role = 'executor' AND m.account_id = agent_runs.account_id AND m.run_id = agent_runs.id AND m.kind = '${PRIVATE_PR_MARKER}'
    ORDER BY m.seq DESC LIMIT 1)`;

/** One field of the newest event of these kinds on an executor run. Every kind named here is written by the platform, never by an agent. */
const executorEventSql = (field: string, where: string): string =>
  `(SELECT m.payload->>'${field}' FROM run_events m WHERE agent_runs.role = 'executor' AND m.account_id = agent_runs.account_id AND m.run_id = agent_runs.id AND ${where}
    ORDER BY m.seq DESC LIMIT 1)`;
/** The same conditions as `RUNNER_VERDICT_PR_SQL`, so the branch read is the one recorded next to that number. */
const DONE_EVENT = `agent_runs.runtime = 'runner' AND m.kind = 'run.status_changed' AND m.payload->>'viaRunnerDone' = 'true' AND m.payload ? 'prNumber'`;
/** The private pull request a planned PR child's run bound (the public one is `plane: 'code'`). */
const CHILD_PR_EVENT = `m.kind = 'child.binding_pr' AND COALESCE(m.payload->>'plane', 'private') <> 'code'`;
/** A fix round bound to a pull request the platform checked first (packages/runner runStatusWriter.ts). */
const CONTINUES_EVENT = `m.kind = 'runner.continues_bound'`;
const BUILD_EVENT = `m.kind IN ('build.branch', 'child.binding')`;

/** The roles the platform dispatches AT a pull request. Any other role's dispatch number can be an issue number, so it is not a record of a pull request. */
const DISPATCHED_AT_PULL = `('code-reviewer', 'security-reviewer', 'acceptance-tester', 'debater', 'accessibility-reviewer')`;
/** A run that ended badly: its branch starts a new attempt only when a platform record names a pull request of it. */
const ENDED_EMPTY: ReadonlySet<string> = new Set(['failed', 'cancelled', 'timed_out', 'refused_spend', 'killed_spend']);

/**
 * D#598 P3b: what a stacked item's parent has, read from our own rows: the parent's id (the item's `stack_parent_id`), the number of its pull
 * request (null when nothing names one) and the branch our records say is its own. The number is a pointer, never a fact about the pull request:
 * whether it is open, merged, at which commit and ON WHICH BRANCH is asked of GitHub when it matters, and a reader that builds on it must require
 * the head branch to be `branch`.
 *
 * Run it on a tenant-scoped client (`withTenant`).
 */
export interface StackParentPull {
  parentId: string;
  /** The parent's repository, as the parent's own row says. */
  parentRepoId: string | null;
  prNumber: number | null;
  /** True when `prNumber` is only what an agent reported: no record the platform wrote names it. */
  claimOnly: boolean;
  /** The branch of the parent's current attempt: the one the platform recorded, else the name our code derives. Null when neither exists. */
  branch: string | null;
}

export async function readStackParentPull(client: PoolClient, workItemId: string): Promise<StackParentPull | null> {
  const parent = await client.query<{ id: string; repo_id: string | null }>(
    `SELECT p.id, p.repo_id FROM work_items w JOIN work_items p ON p.id = w.stack_parent_id AND p.account_id = w.account_id WHERE w.id = $1`,
    [workItemId],
  );
  if (parent.rows.length === 0) return null;
  const p = parent.rows[0]!;
  const { prNumber, claimOnly, branch } = await readItemPull(client, p.id);
  return { parentId: p.id, parentRepoId: p.repo_id, prNumber, claimOnly, branch };
}

/**
 * The runs the rules below can tell apart, so a long review history never pushes the build that made the branch out of the read: every executor run, and of the other runs that carry
 * a number (a dispatch at a pull request, or an envelope's `pr_number`) only the oldest and the newest of each number. The runs between those two change nothing.
 */
const RUNS_THAT_MATTER = `SELECT n.id FROM (
    SELECT c.id, c.role,
           row_number() OVER (PARTITION BY c.role = 'executor', c.reviewed, c.claimed ORDER BY c.created_at, c.id) AS oldest,
           row_number() OVER (PARTITION BY c.role = 'executor', c.reviewed, c.claimed ORDER BY c.created_at DESC, c.id DESC) AS newest
      FROM (SELECT id, role, created_at,
                   CASE WHEN role IN ${DISPATCHED_AT_PULL} THEN dispatch_pr_number END AS reviewed,
                   CASE WHEN envelope->>'pr_number' ~ '^[0-9]{1,9}$' THEN envelope->>'pr_number' END AS claimed
              FROM agent_runs WHERE account_id = $2::uuid AND work_item_id = $1::uuid) c
     WHERE c.role = 'executor' OR c.reviewed IS NOT NULL OR c.claimed IS NOT NULL) n
  WHERE n.role = 'executor' OR n.oldest = 1 OR n.newest = 1`;
/** The newest of those that are read. An item's executor runs are tens at most. */
const RUNS_READ = 200;

interface RunPull {
  id: string;
  role: string;
  status: string;
  runtime: string;
  reviewed: string | null;
  done_pr: string | null;
  private_pr: string | null;
  child_pr: string | null;
  bound_pr: string | null;
  done_branch: string | null;
  bound_branch: string | null;
  child_branch: string | null;
  built_branch: string | null;
  claimed: string | null;
}

const positive = (v: string | null): number | null => (v !== null && /^[0-9]{1,9}$/.test(v) && Number(v) > 0 ? Number(v) : null);
// A runner's `done` that did not succeed names a pull request the cloud refused or closed: never a review target, so never a record of one.
const donePr = (r: RunPull): number | null => (r.status === 'succeeded' ? positive(r.done_pr) : null);
const platformNumber = (r: RunPull): number | null => positive(r.reviewed) ?? donePr(r) ?? positive(r.private_pr) ?? positive(r.child_pr) ?? positive(r.bound_pr);
/** The branch the platform recorded on this run itself. */
const ownBranch = (r: RunPull): string | null => r.done_branch ?? r.bound_branch ?? r.child_branch ?? r.built_branch;

/**
 * The item's pull request and its branch, always of ONE attempt. An attempt is a branch. It is read from the item's own runs only, never from a receipt or a comment. Everything that
 * acts on an item's pull request reads it here, and has to find `branch` as the head branch on GitHub before it writes: a stacked start, the receipt block and a reversal.
 *
 *   - A number the platform recorded belongs to the branch recorded on its run; a number with none there (a reviewer's dispatch) belongs to the
 *     branch that was current when it was first recorded. A pull request has one head branch, so a later record of the same number does not move it.
 *   - The CURRENT attempt is the newest branch that has a live or succeeded run, or a number the platform recorded. A run that ended badly (failed,
 *     cancelled, timed out, killed) therefore starts a new attempt exactly when a record shows its pull request.
 *   - Within the current attempt a number the platform recorded wins over an agent's envelope, whatever the runs' order; among platform records
 *     the newest run's is the current one. An envelope's number is read only when the attempt has no platform record.
 *
 * With no branch recorded anywhere (a build from before those records) the branch is the item's fixed name, from the one module that makes it.
 */
export async function readItemPull(
  client: PoolClient,
  workItemId: string,
): Promise<{ prNumber: number | null; claimOnly: boolean; branch: string | null; attemptRuns: string[] }> {
  const accountId = (await client.query<{ account_id: string }>('SELECT account_id FROM work_items WHERE id = $1', [workItemId])).rows[0]?.account_id;
  if (accountId === undefined) return { prNumber: null, claimOnly: false, branch: null, attemptRuns: [] };
  const name: { fixed?: string } = {};
  await resolveBuildIdentity(client, accountId, workItemId, 'observe', name);
  const fixed = name.fixed ?? null;
  const { rows } = await client.query<RunPull>(
    `SELECT id, role, status, runtime,
            CASE WHEN role IN ${DISPATCHED_AT_PULL} THEN dispatch_pr_number::text END AS reviewed,
            ${RUNNER_VERDICT_PR_SQL} AS done_pr,
            ${PRIVATE_PR_SQL} AS private_pr,
            ${executorEventSql('prNumber', CHILD_PR_EVENT)} AS child_pr,
            ${executorEventSql('pr_number', CONTINUES_EVENT)} AS bound_pr,
            ${executorEventSql('branch', DONE_EVENT)} AS done_branch,
            ${executorEventSql('branch', CONTINUES_EVENT)} AS bound_branch,
            ${executorEventSql('branch', CHILD_PR_EVENT)} AS child_branch,
            ${executorEventSql('branch', BUILD_EVENT)} AS built_branch,
            CASE WHEN envelope->>'pr_number' ~ '^[0-9]{1,9}$' THEN envelope->>'pr_number' END AS claimed
       FROM agent_runs
      WHERE account_id = $2::uuid AND work_item_id = $1::uuid AND id IN (${RUNS_THAT_MATTER})
      ORDER BY created_at DESC, id DESC LIMIT ${RUNS_READ}`,
    [workItemId, accountId],
  );
  const runs = rows.reverse(); // oldest first

  // The branch each run belongs to: its own, else the one current when it started. A runner run that did not succeed pushed nothing anyone reads.
  let latest = fixed;
  const attemptOfRun = runs.map((r) => {
    const own = ownBranch(r);
    const at = own ?? latest;
    if (own !== null && (r.runtime !== 'runner' || r.status === 'succeeded')) latest = own;
    return at;
  });
  // The branch each platform-recorded number belongs to.
  const exact = new Map<number, string>();
  const first = new Map<number, string | null>();
  runs.forEach((r, i) => {
    const n = platformNumber(r);
    if (n === null) return;
    const own = ownBranch(r);
    if (own !== null) exact.set(n, own);
    else if (!first.has(n)) first.set(n, attemptOfRun[i]!);
  });
  const attemptOfNumber = (n: number): string | null => exact.get(n) ?? first.get(n) ?? null;

  const born = new Map<string | null, number>();
  const counted = new Set<string | null>();
  runs.forEach((r, i) => {
    const own = ownBranch(r);
    const n = platformNumber(r);
    for (const b of [own, ...(n === null ? [] : [attemptOfNumber(n)])]) if (b !== null && !born.has(b)) born.set(b, i);
    if (own !== null && !ENDED_EMPTY.has(r.status)) counted.add(own);
    if (n !== null) counted.add(attemptOfNumber(n));
  });
  let branch = fixed;
  let newest = -1;
  for (const b of counted) {
    const at = born.get(b) ?? -1;
    if (at > newest) [branch, newest] = [b, at];
  }

  // The executor runs of the current attempt: whatever else is read about that attempt (its head) is read from these.
  const attemptRuns = runs.filter((r, i) => r.role === 'executor' && attemptOfRun[i] === branch).map((r) => r.id);
  for (let i = runs.length - 1; i >= 0; i--) {
    const n = platformNumber(runs[i]!);
    if (n !== null && attemptOfNumber(n) === branch) return { prNumber: n, claimOnly: false, branch, attemptRuns };
  }
  for (let i = runs.length - 1; i >= 0; i--) {
    const n = positive(runs[i]!.claimed);
    if (n !== null && attemptOfRun[i] === branch) return { prNumber: n, claimOnly: true, branch, attemptRuns };
  }
  return { prNumber: null, claimOnly: false, branch, attemptRuns };
}
