import type { Pool, PoolClient } from "pg";
import { MEMORY_SYNC_STORED_PER_DAY } from "@fulcrumaxe/runner-protocol";
import { withTenant } from "@fx/db/src/withTenant.js";
import { ingestMemorySync, type IngestMemorySyncResult, type MemorySyncFileInput } from "@fx/core/src/memory/syncIntake.js";
import { repoScopeRef, type LiveSecretsSource, type MemoryKind } from "@fx/core/src/memory/index.js";
import { liveInstallationTokens } from "@fx/github";

/**
 * D#601 memory sync: the worker's half of `POST` and `GET /api/runner/memory-sync`. The route has already verified the signature, the strict message, the runner's `mem_sync_v1` capability and the five-minute
 * limit; the account and runner are the verified signature's. Everything about the project (which repository, which installation) is read here from the cloud's own rows, never from the message: the repository
 * is the one PLACED on this runner (`project_placements`, one per runner), named by the same key the retriever reads (`repoScopeRef(gh_node_id, gh_installation_id)`). A runner with no placement, or a repository the cloud
 * cannot name (no stored node id, no installation: a disconnected repository), gets `scope_unresolved` for every file and two empty lists on the way down, and nothing is written.
 */
export interface RunnerMemorySyncInput {
  accountId: string;
  runnerId: string;
}
export type RunnerMemorySyncResult = ({ kind: "ingested" } & IngestMemorySyncResult) | { kind: "rate_limited"; retryAfter: number };
export interface RunnerMemorySyncDown {
  memories: Array<{ id: string; version: number; kind: MemoryKind; body: string; why: string | null; content_sha256: string }>;
  notApproved: string[];
}

export interface RunnerMemorySyncFacade {
  memorySync(input: RunnerMemorySyncInput & { files: readonly MemorySyncFileInput[]; liveSecrets?: LiveSecretsSource }): Promise<RunnerMemorySyncResult>;
  memorySyncDown(input: RunnerMemorySyncInput): Promise<RunnerMemorySyncDown>;
}

/** The repository placed on a runner, as the retriever keys it, or null when there is none or it cannot be named. Both account and runner are in every predicate, on top of row security. */
export async function resolveRunnerRepoScopeRef(client: PoolClient, accountId: string, runnerId: string): Promise<string | null> {
  const { rows } = await client.query<{ gh_node_id: string | null; gh_installation_id: string | null }>(
    `SELECT r.gh_node_id, i.gh_installation_id::text AS gh_installation_id
       FROM project_placements p
       JOIN repos r ON r.account_id = p.account_id AND r.id = p.repo_id
       LEFT JOIN installations i ON i.account_id = r.account_id AND i.id = r.installation_id
      WHERE p.account_id = $1 AND p.runner_id = $2`,
    [accountId, runnerId],
  );
  const row = rows[0];
  return row?.gh_node_id && row.gh_installation_id ? repoScopeRef(row.gh_node_id, row.gh_installation_id) : null;
}

const defaultLiveSecrets: LiveSecretsSource = () => liveInstallationTokens();
const DAY_SECONDS = 86_400;

export function createRunnerMemorySyncFacade(runnerPool: Pool): RunnerMemorySyncFacade {
  return {
    async memorySync(input) {
      // At most MEMORY_SYNC_STORED_PER_DAY cards a day for the placed repository (derived from the cards themselves, so there is no counter to drift): cards of a sync carry `file_sha`, a proposal of a run does not.
      const room = await withTenant(runnerPool, input.accountId, async (client) => {
        const ref = await resolveRunnerRepoScopeRef(client, input.accountId, input.runnerId);
        if (ref === null) return { ref, left: MEMORY_SYNC_STORED_PER_DAY, retryAfter: 0 };
        const { rows } = await client.query<{ n: string; oldest: Date | null }>(
          `SELECT count(*)::text AS n, min(created_at) AS oldest FROM memory_entries
            WHERE account_id = $1 AND scope = 'repo' AND scope_ref = $2 AND author_kind = 'runner_agent' AND provenance ? 'file_sha' AND created_at > now() - interval '1 day'`,
          [input.accountId, ref],
        );
        const used = Number(rows[0]!.n);
        const oldest = rows[0]!.oldest;
        // The wait ends when the oldest of today's cards is a day old.
        const retryAfter = oldest === null ? 0 : Math.max(1, Math.ceil(DAY_SECONDS - (Date.now() - oldest.getTime()) / 1000));
        return { ref, left: Math.max(0, MEMORY_SYNC_STORED_PER_DAY - used), retryAfter };
      });
      if (room.left === 0 && input.files.length > 0) return { kind: "rate_limited", retryAfter: room.retryAfter };
      // Files past what is left today are not looked at: the reply names the files it handled, and the runner keeps the others pending.
      const files = input.files.slice(0, room.left);
      const out = await ingestMemorySync({
        pool: runnerPool,
        accountId: input.accountId,
        files,
        liveSecrets: input.liveSecrets ?? defaultLiveSecrets,
        resolveRepoScopeRef: (client) => resolveRunnerRepoScopeRef(client, input.accountId, input.runnerId),
      });
      return { kind: "ingested", ...out };
    },
    async memorySyncDown(input) {
      return withTenant(runnerPool, input.accountId, async (client) => {
        const ref = await resolveRunnerRepoScopeRef(client, input.accountId, input.runnerId);
        if (ref === null) return { memories: [], notApproved: [] };
        const approved = await client.query<RunnerMemorySyncDown["memories"][number]>(
          `SELECT id, version, kind, body, why, content_sha256 FROM memory_entries
            WHERE account_id = $1 AND scope = 'repo' AND scope_ref = $2 AND status = 'approved' ORDER BY created_at, id LIMIT 200`,
          [input.accountId, ref],
        );
        const gone = await client.query<{ id: string }>(
          `SELECT id FROM memory_entries
            WHERE account_id = $1 AND scope = 'repo' AND scope_ref = $2 AND status IN ('retired', 'deleted', 'superseded') ORDER BY updated_at DESC, id LIMIT 400`,
          [input.accountId, ref],
        );
        return { memories: approved.rows, notApproved: gone.rows.map((r) => r.id) };
      });
    },
  };
}
