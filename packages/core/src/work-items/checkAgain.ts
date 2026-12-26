import type { PoolClient } from 'pg';
import { CHECK_RUN_ROLE, checkCommandDigest } from '@fulcrumaxe/runner-protocol';

/**
 * D#6: "Run the check again". The commit is never taken from the person: it is the one the newest merge check held for the repository's check, read from our own
 * record. Null when the item is not at Review passed, or the newest merge check did not hold it for the check.
 * `onRunner` is false when the item's work now runs in our sandbox (its placement, else the repository's mode): the check runs only on the person's own runner.
 */
export async function readHeldCheck(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string): Promise<{ repoId: string; headSha: string; onRunner: boolean } | null> {
  const row = (
    await client.query<{ repo_id: string; head_sha: string | null; reasons: unknown; on_runner: boolean }>(
      `SELECT w.repo_id, e.head_sha, e.reasons,
              CASE w.placement WHEN 'cloud' THEN false WHEN 'runner' THEN true ELSE COALESCE(g.execution_mode, 'sandbox') IN ('runner_local', 'runner_verified') END AS on_runner
         FROM work_items w
         JOIN repos g ON g.account_id = w.account_id AND g.id = w.repo_id
         JOIN LATERAL (SELECT d.head_sha, d.reasons FROM work_item_driver_events d WHERE d.account_id = w.account_id AND d.work_item_id = w.id AND d.kind = 'merge_gate' ORDER BY d.seq DESC LIMIT 1) e ON true
        WHERE w.account_id = $1::uuid AND w.id = $2::uuid AND w.stage = 'review_passed' AND w.repo_id IS NOT NULL`,
      [accountId, workItemId],
    )
  ).rows[0];
  const held = Array.isArray(row?.reasons) && row.reasons.some((r) => typeof r === 'string' && r.startsWith('check_'));
  return held && row.head_sha !== null ? { repoId: row.repo_id, headSha: row.head_sha, onRunner: row.on_runner } : null;
}

/** Whether the card offers it: the item is held by its check, its work runs on a runner, and no check-only run of the current command has failed on that commit (a pass that left it held does not count). The order itself asks again. */
export async function readCheckAgain(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string): Promise<boolean> {
  const held = await readHeldCheck(client, accountId, workItemId);
  if (held === null || !held.onRunner) return false;
  const approved = (
    await client.query<{ check_argv: string[] | null; check_dev_shell: boolean | null }>(
      'SELECT check_argv, check_dev_shell FROM repo_runner_sandbox_allowances WHERE account_id = $1::uuid AND repo_id = $2::uuid AND NOT set_aside ORDER BY version DESC LIMIT 1',
      [accountId, held.repoId],
    )
  ).rows[0];
  if (!approved?.check_argv || approved.check_dev_shell === null) return false;
  const answered = await client.query(
    `SELECT 1 FROM agent_runs r JOIN run_checks c ON c.account_id = r.account_id AND c.run_id = r.id
      WHERE r.account_id = $1::uuid AND r.work_item_id = $2::uuid AND r.role = $3 AND r.head_sha = $4 AND c.command_sha256 = $5 AND (c.timed_out OR c.exit_code <> 0) LIMIT 1`,
    [accountId, workItemId, CHECK_RUN_ROLE, held.headSha, checkCommandDigest({ argv: approved.check_argv, dev_shell: approved.check_dev_shell })],
  );
  return answered.rows.length === 0;
}
