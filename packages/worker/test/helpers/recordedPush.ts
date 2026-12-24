import { execFileSync } from "node:child_process";
import type { Pool } from "pg";

/**
 * The record the gh-proxy would have written for a run's push of a branch (`platform_ref_pushes`): `old` is the newest tip recorded for that ref, or none for the
 * push that created it. `bare` is the private repository as a bare git directory. A branch that does not exist records nothing.
 */
export async function recordRunPush(admin: Pick<Pool, "query">,bare: string, i: { accountId: string; repoId: string; workItemId: string; runId: string; branch: string; old?: string | null; tip?: string }): Promise<void> {
  let tip = i.tip;
  try {
    tip ??= execFileSync("git", ["-C", bare, "rev-parse", "--verify", "-q", `refs/heads/${i.branch}`], { encoding: "utf8" }).trim();
  } catch {
    return;
  }
  const ref = `refs/heads/${i.branch}`;
  const last = await admin.query<{ new_sha: string }>("SELECT new_sha FROM platform_ref_pushes WHERE account_id = $1 AND work_item_id = $2 AND ref = $3 ORDER BY created_at DESC LIMIT 1", [i.accountId, i.workItemId, ref]);
  const old = i.old !== undefined ? i.old : (last.rows[0]?.new_sha ?? null);
  await admin.query("INSERT INTO platform_ref_pushes (account_id, repo_id, work_item_id, run_id, runtime, ref, old_sha, new_sha) VALUES ($1, $2, $3, $4, 'production', $5, $6, $7)", [i.accountId, i.repoId, i.workItemId, i.runId, ref, old === tip ? null : old, tip]);
}
