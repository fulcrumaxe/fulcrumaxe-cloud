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
  memorySync(input: RunnerMemorySyncInput & { files: readonly MemorySyncFileInput[]; tooLarge?: readonly string[]; gone?: readonly string[]; deletedLocally?: readonly string[]; liveSecrets?: LiveSecretsSource }): Promise<RunnerMemorySyncResult>;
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

/** The results after which a file is known to be free of a secret and held by the cloud (or already known): its refused or too-long notice clears. `pending_full` counts: the secret scan runs before the cap. */
const NOTICE_CLEARING_RESULTS = new Set<string>(["stored", "duplicate", "previously_rejected", "pending_full"]);

const defaultLiveSecrets: LiveSecretsSource = () => liveInstallationTokens();
const DAY_SECONDS = 86_400;

/** A tenant transaction whose session names the verified runner (`app.runner_id`, for this transaction only), as the runner-side definers read it. */
async function withRunnerTenant<T>(pool: Pool, ids: RunnerMemorySyncInput, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  return withTenant(pool, ids.accountId, async (client) => {
    await client.query("SELECT set_config('app.runner_id', $1, true)", [ids.runnerId]);
    return fn(client);
  });
}

/**
 * The notices and the removal report of one message, written as the verified runner (the definers read the session's runner, never an argument): a `secret_detected` result becomes a `refused_secret` notice; a file that
 * was kept or is already known, and every name the runner reports gone, clears its notice; the runner's `too_large` list replaces its too-long notices. Only names and fixed words. A card id the runner reports as deleted
 * is flagged only when it is an APPROVED repository-scope card of the repository placed on this runner (cross-account and cross-repository ids are dropped silently, as an id that does not exist would be).
 */
async function recordNotices(
  pool: Pool,
  input: RunnerMemorySyncInput & { tooLarge?: readonly string[]; gone?: readonly string[]; deletedLocally?: readonly string[] },
  out: IngestMemorySyncResult,
): Promise<void> {
  const refused = out.files.filter((f) => f.result === "secret_detected").map((f) => f.name);
  const cleared = [...new Set([...out.files.filter((f) => NOTICE_CLEARING_RESULTS.has(f.result)).map((f) => f.name), ...(input.gone ?? [])])];
  const tooLarge = input.tooLarge === undefined ? null : [...input.tooLarge];
  const wantsDeleted = (input.deletedLocally?.length ?? 0) > 0;
  if (refused.length === 0 && cleared.length === 0 && tooLarge === null && !wantsDeleted) return;
  await withRunnerTenant(pool, input, async (client) => {
    if (refused.length > 0 || cleared.length > 0 || tooLarge !== null) {
      await client.query("SELECT runner_memory_notices_record($1::text[], $2::text[], $3::text[])", [refused, cleared, tooLarge]);
    }
    if (wantsDeleted) {
      const ref = await resolveRunnerRepoScopeRef(client, input.accountId, input.runnerId);
      if (ref === null) return;
      const mine = await client.query<{ id: string }>(
        `SELECT id FROM memory_entries WHERE account_id = $1 AND scope = 'repo' AND scope_ref = $2 AND status = 'approved' AND id = ANY($3::uuid[])`,
        [input.accountId, ref, [...input.deletedLocally!]],
      );
      if (mine.rows.length > 0) await client.query("SELECT runner_memory_deleted_record($1::uuid[])", [mine.rows.map((r) => r.id)]);
    }
  });
}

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
      if (room.left === 0 && input.files.length > 0) {
        // No file is looked at, but the runner's own report (the over-long list, the files it says are gone, the cards deleted on the machine) is not a file and is still taken.
        await recordNotices(runnerPool, input, { files: [], stored: 0, alreadyKnown: 0, refused: 0 });
        return { kind: "rate_limited", retryAfter: room.retryAfter };
      }
      // Files past what is left today are not looked at: the reply names the files it handled, and the runner keeps the others pending.
      const files = input.files.slice(0, room.left);
      const out = await ingestMemorySync({
        pool: runnerPool,
        accountId: input.accountId,
        runnerId: input.runnerId,
        files,
        liveSecrets: input.liveSecrets ?? defaultLiveSecrets,
        resolveRepoScopeRef: (client) => resolveRunnerRepoScopeRef(client, input.accountId, input.runnerId),
      });
      await recordNotices(runnerPool, input, out);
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
