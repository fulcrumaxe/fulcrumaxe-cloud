import { machineJobOffered } from "@fulcrumaxe/runner-protocol";
import { markRunnerWork } from "@fx/core/src/pendingWork.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { RunnerHttpError, type RunnerCloudDeps, type RunnerHttpResponse, type SessionPrincipal } from "./http.js";
import { asPerson, insertJob, loadSessionTarget, machineStopping, requireOwnerOrAdmin, signerOf } from "./engineSession.js";

/**
 * D#601 memory sync: POST /api/v1/memory/repos/:id/restore, the "Restore memories" button. An owner or admin on a session (no API token) asks the machine the project is placed on to write the project's approved memories into
 * its memory directory again. It issues one `memory_restore` machine job through the same issuer, signer and wake as the engine jobs (`machine_job_issue`, then `markRunnerWork`: the runner is told at once, nothing polls).
 * The job carries no arguments: the runner reads what to write from the signed GET memory-sync, so nothing about the memories rides in the job.
 *
 * Refusals: 403 `forbidden` (not an owner or admin); 404 `not_found` (a repository that is not the account's); 409 `not_placed`, `runner_removed`, `machine_parking`, and `runner_cannot_restore`: the placed machine's
 * latest hello does not list `mem_restore_v1` (an older runner never receives the job, so the person is told now instead of waiting for it to expire); 503 `not_configured` (no job signer). A restore already waiting
 * for the machine that is still valid is returned as it is (`already_issued: true`), not issued twice; one past its `expires_at` does not count, so a new job is issued.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_STORE = { "cache-control": "no-store" };
const refuse = (status: number, code: string, message: string): RunnerHttpError => new RunnerHttpError(status, code, message);

export interface IssuedMemoryRestore {
  job_id: string;
  kind: "memory_restore";
  already_issued: boolean;
}

export async function issueMemoryRestore(deps: RunnerCloudDeps, principal: SessionPrincipal, repoId: string): Promise<IssuedMemoryRestore> {
  const signer = await signerOf(deps);
  const { accountId } = principal;
  const issued = await asPerson(() =>
    withTenant(deps.appUserPool, accountId, principal.userId, async (client) => {
      await requireOwnerOrAdmin(client);
      const target = await loadSessionTarget(client, accountId, repoId);
      // One issuer per repo at a time, so two clicks issue one restore.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`memory_restore:${accountId}:${repoId}`]);
      const caps = (await client.query<{ protocol_version: number; capabilities: string[] | null }>(
        `SELECT r.protocol_version, c.capabilities FROM runners r LEFT JOIN runner_capabilities c ON c.account_id = r.account_id AND c.runner_id = r.id WHERE r.account_id = $1 AND r.id = $2`,
        [accountId, target.runnerId],
      )).rows[0];
      if (!caps || !machineJobOffered("memory_restore", "any", { protocol_version: caps.protocol_version, capabilities: caps.capabilities ?? [] })) {
        throw refuse(409, "runner_cannot_restore", "this machine's runner is too old to restore memories; update it first");
      }
      if (await machineStopping(client, accountId, target.runnerId)) throw refuse(409, "machine_parking", "this machine is being stopped, so memories cannot be restored on it");
      const waiting = (await client.query<{ id: string }>(
        `SELECT id FROM machine_jobs WHERE account_id = $1 AND repo_id = $2 AND runner_id = $3 AND kind = 'memory_restore' AND state IN ('issued', 'delivered') AND expires_at > now() ORDER BY issued_at DESC, id DESC LIMIT 1`,
        [accountId, repoId, target.runnerId],
      )).rows[0];
      if (waiting) return { job_id: waiting.id, kind: "memory_restore" as const, already_issued: true };
      const jobId = await insertJob(client, deps, signer, target, { kind: "memory_restore", args: {} });
      return { job_id: jobId, kind: "memory_restore" as const, already_issued: false };
    }),
  );
  // Push, not poll: a hint written after the commit and only for a job issued now; the next claim finds the job whatever happens to the hint.
  if (!issued.already_issued) void markRunnerWork(accountId);
  return issued;
}

/** POST /api/v1/memory/repos/:id/restore. 200 `{job_id, kind, already_issued}`. */
export async function restoreMemories(deps: RunnerCloudDeps, principal: SessionPrincipal, repoId: string): Promise<RunnerHttpResponse> {
  if (!UUID.test(repoId)) throw refuse(404, "not_found", "no such repository");
  return { status: 200, body: await issueMemoryRestore(deps, principal, repoId.toLowerCase()), headers: NO_STORE };
}
