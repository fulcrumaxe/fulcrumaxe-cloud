/**
 * The hold on a commit that a runner's check has not passed: the app does not merge an item whose check failed, was not run or never reported until the repository's
 * check command, as it is now, has passed on the commit being merged. Only the item's own runs count. Rows only; nothing here asks GitHub. The one exception (the
 * repository's own required check, for a check that was not run or is missing, never for one that failed) is the gate's, which has the CI read.
 */
import type { PoolClient } from "pg";
import { CHECK_COMMIT_PROTOCOL, checkCommandDigest } from "@fulcrumaxe/runner-protocol";
import { MAX_REFRESHES } from "../mergeQueue/policy.js";
import { MERGE_ONLY_CODE } from "./mergeOnly.js";

/** `failed_old_runner`: the failure that holds came from a runner too old to say which commit it checked, so the runner has to be updated first. */
export type CheckHold = "failed" | "failed_old_runner" | "not_run" | null;

/** One executor run's check, as recorded. `reported` false: the run's job carried a check and no result came back. */
export interface CheckResultRow {
  reported: boolean;
  exitCode: number | null;
  timedOut: boolean;
  reason: string | null;
  /** The commit the runner published and the cloud confirmed (migration 1252); null when there is none. */
  headSha: string | null;
  commandSha256: string | null;
  runnerProtocol: number | null;
  /** The run was on a runner that is not revoked and was registered by a current owner or admin: only such a pass counts. */
  trusted: boolean;
}

const isPass = (r: CheckResultRow): boolean => r.reported && r.exitCode === 0 && !r.timedOut && r.reason === null;
const isFailed = (r: CheckResultRow): boolean => r.reported && (r.timedOut || (r.exitCode !== null && r.exitCode !== 0));
/** A pass with no commit from a runner too old to send one says nothing. Once MIN_SUPPORTED_PROTOCOL_VERSION reaches CHECK_COMMIT_PROTOCOL, this exception goes. */
const saysNothing = (r: CheckResultRow): boolean => isPass(r) && r.headSha === null && (r.runnerProtocol ?? 0) < CHECK_COMMIT_PROTOCOL;

/**
 * What the item's rows (oldest first) hold for the merging head. `heads` is that head followed by the older heads whose pass carries to it, newest first.
 * `command` is the digest of the check command as it is now; null when it cannot be named, and then no pass counts.
 */
export function judgeCheckHold(rows: readonly CheckResultRow[], heads: readonly string[], command: string | null): CheckHold {
  const failure = (): CheckHold => (([...rows].reverse().find(isFailed)?.runnerProtocol ?? 0) < CHECK_COMMIT_PROTOCOL ? "failed_old_runner" : "failed");
  // The newest head with something to say decides: a trusted pass of the current command, or a failure of any command.
  for (const head of heads) {
    for (let at = rows.length - 1; at >= 0; at--) {
      const r = rows[at]!;
      if (r.headSha !== head) continue;
      if (isFailed(r)) return failure();
      if (!isPass(r) || !r.trusted || command === null || r.commandSha256 !== command) continue;
      // A failure reported later without a commit may be about newer work than this pass.
      return rows.slice(at + 1).some((later) => later.headSha === null && isFailed(later)) ? failure() : null;
    }
  }
  if (rows.some(isFailed)) return failure();
  // Nothing came back, the runner said it did not run it, or a runner that sends the commit sent none. Passes on other commits hold nothing.
  return rows.some((r) => !isPass(r) || (r.headSha === null && !saysNothing(r))) ? "not_run" : null;
}

/**
 * The older heads whose check pass carries to `head`: the queue's own verified branch refreshes and the recorded merge-only re-checks, the same two records the
 * reviews carry along. A refresh whose files overlapped the change (and whose extra review was not skipped) carries nothing, as for the code reviewer.
 */
async function carriedHeads(client: Pick<PoolClient, "query">, q: { accountId: string; workItemId: string; head: string }): Promise<string[]> {
  const heads = [q.head];
  while (heads.length <= MAX_REFRESHES) {
    const cur = heads[heads.length - 1]!;
    const hops = (await client.query<{ from_sha: string; overlap: boolean }>(
      `SELECT from_sha, (files_overlap AND delta_review_skipped IS NULL) AS overlap FROM head_refreshes WHERE account_id = $1 AND work_item_id = $2 AND to_sha = $3`,
      [q.accountId, q.workItemId, cur],
    )).rows;
    let from: string | undefined;
    if (hops.length > 0) from = hops.some((h) => h.overlap) ? undefined : hops[0]!.from_sha;
    else {
      const { rows } = await client.query<{ reasons: string[] }>(
        `SELECT reasons FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'review_verdicts' AND code = $3 AND head_sha = $4 ORDER BY seq DESC LIMIT 1`,
        [q.accountId, q.workItemId, MERGE_ONLY_CODE, cur],
      );
      from = /^from_([0-9a-f]{40})$/.exec(rows[0]?.reasons.find((r) => r.startsWith("from_")) ?? "")?.[1];
    }
    if (from === undefined || heads.includes(from)) break;
    heads.push(from);
  }
  return heads;
}

/**
 * The hold for one work item's head. A check-only run (`check-runner`) is one of the item's runs here, and only here and at its own `done`.
 *  A repository whose newest approval is in force and names no check has none (only an owner or admin writes one); permissions set
 * aside (the repository left the runner) are not a removal. Runs from before migration 1252 (`check_rules` null) are as before, and a run that ended with no commit
 * neither holds nor clears. A run whose repository is not recorded counts. Must run in a `withTenant` transaction.
 */
export async function readCheckHold(client: Pick<PoolClient, "query">, q: { accountId: string; workItemId: string; repoId: string; head: string }): Promise<CheckHold> {
  const approval = (await client.query<{ set_aside: boolean; check_argv: string[] | null; check_dev_shell: boolean | null }>(
    `SELECT set_aside, check_argv, check_dev_shell FROM repo_runner_sandbox_allowances WHERE account_id = $1 AND repo_id = $2 ORDER BY version DESC LIMIT 1`,
    [q.accountId, q.repoId],
  )).rows[0];
  if (approval !== undefined && !approval.set_aside && approval.check_argv === null) return null;
  const command = approval?.check_argv && approval.check_dev_shell !== null ? checkCommandDigest({ argv: approval.check_argv, dev_shell: approval.check_dev_shell }) : null;
  const { rows } = await client.query<{ reported: boolean; exit_code: number | null; timed_out: boolean; reason: string | null; head_sha: string | null; command_sha256: string | null; proto: number | null; trusted: boolean }>(
    `SELECT c.run_id IS NOT NULL AS reported, c.exit_code, COALESCE(c.timed_out, false) AS timed_out, c.reason, c.head_sha, c.command_sha256, ar.runner_protocol_version AS proto,
            (ar.runtime = 'runner' AND EXISTS (SELECT 1 FROM runners rn JOIN account_members am ON am.account_id = rn.account_id AND am.user_id = rn.registered_by AND am.role IN ('owner', 'admin')
                                              WHERE rn.account_id = ar.account_id AND rn.id = ar.runner_id AND rn.revoked_at IS NULL)) AS trusted
       FROM agent_runs ar LEFT JOIN run_checks c ON c.account_id = ar.account_id AND c.run_id = ar.id
      WHERE ar.account_id = $1 AND ar.work_item_id = $2 AND (ar.dispatch_repo_id = $3 OR ar.dispatch_repo_id IS NULL)
        AND ar.role IN ('executor', 'check-runner') AND ar.check_rules IS NOT NULL AND ar.status NOT IN ('pending', 'running')
        AND NOT EXISTS (SELECT 1 FROM run_events e WHERE e.account_id = ar.account_id AND e.run_id = ar.id AND e.kind = 'run.status_changed' AND e.payload->>'failureReason' = 'no_commit')
        AND (c.run_id IS NOT NULL OR (ar.job_signed->'job' ? 'check' AND ar.lease_generation > 0))
      ORDER BY ar.created_at, ar.id`,
    [q.accountId, q.workItemId, q.repoId],
  );
  if (rows.length === 0) return null;
  return judgeCheckHold(
    rows.map((r) => ({ reported: r.reported, exitCode: r.exit_code, timedOut: r.timed_out, reason: r.reason, headSha: r.head_sha, commandSha256: r.command_sha256, runnerProtocol: r.proto, trusted: r.trusted })),
    await carriedHeads(client, q),
    command,
  );
}
