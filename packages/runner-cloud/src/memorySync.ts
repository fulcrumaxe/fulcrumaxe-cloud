import { MEMORY_SYNC_PATH, MEM_SYNC_CAPABILITY, MemorySyncDownReply, MemorySyncMessage, MemorySyncReply } from "@fulcrumaxe/runner-protocol";
import { RunnerHttpError, asRunner, parseJsonBody, parseMessage, requireLeases, type RunnerCloudDeps, type RunnerHttpRequest, type RunnerHttpResponse } from "./http.js";
import { verifyRunnerRequest, withRunnerSession, type VerifiedRunner } from "./verifyRunnerRequest.js";

/**
 * D#601 memory sync: `/api/runner/memory-sync`. What Claude Code learns on a server (or on a person's own machine) is saved to the Memory app, and comes back on a fresh server. The cloud's Memory app is the
 * source of truth; the machine's memory directory is a cache. One path, two methods:
 *
 *  - POST: up. The files the runner found (at most 20) and how many it still holds unsaved. Every file becomes a `proposed` card written by the runner (never approved here: a person opens each card and approves
 *    it in the Memory queue, so that queue is the consent). The same intake runs as for any proposal (secret scan, 1 KiB, duplicate check, 20 pending), plus `previously_rejected`. The reply names each file and
 *    a fixed word, never a byte of its text. The count is stored on the runner row (`memory_unsynced`, `memory_unsynced_at`), which is what the delete-server sheet reads.
 *  - GET: down (at most one per runner per five minutes, 429 `rate_limited` with `retry_after`, the same database-side rule as the POST). The approved repository-scope memories of the project placed on this runner, and the ids of that repository's memories that are no longer approved.
 *
 * Verified like every signed runner route: the RFC 9421 signature with a single-use nonce (the GET has no body and the same signature), then, for a POST, the strict message. The runner's own latest hello must
 * have listed `mem_sync_v1` (`capability_missing`, 403). A POST is taken at most once in five minutes per runner (429 `rate_limited` with `retry_after`): the database function that stores the count is the limit, so two
 * messages that race cannot both pass. Nothing the runner sends names an account, a repository, a work item or a role: the repository is the one placed on the runner, read from our rows by the worker.
 */
const NO_STORE = { "cache-control": "no-store" } as const;

/** Runs `fn` as the verified runner when its latest hello listed `mem_sync_v1`; throws 403 `capability_missing` otherwise. */
async function requireCapability<T>(deps: RunnerCloudDeps, runner: VerifiedRunner, fn: (client: Parameters<Parameters<typeof withRunnerSession>[2]>[0]) => Promise<T>): Promise<T> {
  return asRunner(() =>
    withRunnerSession(deps.appUserPool, runner, async (client) => {
      const { rowCount } = await client.query("SELECT 1 FROM runner_capabilities WHERE account_id = $1 AND runner_id = $2 AND $3::text = ANY(capabilities)", [runner.accountId, runner.runnerId, MEM_SYNC_CAPABILITY]);
      if (rowCount !== 1) throw new RunnerHttpError(403, "capability_missing", "this runner did not say it syncs memories");
      return fn(client);
    }),
  );
}

export async function memorySyncRun(deps: RunnerCloudDeps, req: RunnerHttpRequest): Promise<RunnerHttpResponse> {
  if (req.method !== "POST" && req.method !== "GET") throw new RunnerHttpError(405, "method_not_allowed", "use GET or POST");
  const runner = await verifyRunnerRequest(deps, MEMORY_SYNC_PATH, req, { replay: "once" });
  const leases = requireLeases(deps);

  if (req.method === "GET") {
    if (req.body.byteLength > 0) throw new RunnerHttpError(400, "invalid_message", "this request takes no body");
    if (!leases.memorySyncDown) throw new RunnerHttpError(503, "not_configured", "the runner API has no worker configured");
    // The database's own limit, as for the POST: one read per runner per five minutes, taken and stored in one statement, so two reads that race cannot both pass.
    const wait = await requireCapability(deps, runner, async (client) => {
      const { rows } = await client.query<{ wait: number }>("SELECT runner_memory_sync_down_record() AS wait");
      return rows[0]?.wait ?? 1;
    });
    if (wait > 0) throw new RunnerHttpError(429, "rate_limited", "memories were read too recently; try again later", { retry_after: wait });
    const down = await asRunner(() => leases.memorySyncDown!({ accountId: runner.accountId, runnerId: runner.runnerId }));
    return { status: 200, body: MemorySyncDownReply.parse({ memories: down.memories, not_approved: down.notApproved }), headers: NO_STORE };
  }

  const message = parseMessage(MemorySyncMessage, parseJsonBody(req));
  if (!leases.memorySync) throw new RunnerHttpError(503, "not_configured", "the runner API has no worker configured");
  const wait = await requireCapability(deps, runner, async (client) => {
    const { rows } = await client.query<{ wait: number }>("SELECT runner_memory_sync_record($1::integer) AS wait", [message.unsynced]);
    return rows[0]?.wait ?? 1;
  });
  if (wait > 0) throw new RunnerHttpError(429, "rate_limited", "memories were sent too recently; try again later", { retry_after: wait });
  const found = await asRunner(() =>
    leases.memorySync!({ accountId: runner.accountId, runnerId: runner.runnerId, files: message.files.map(({ name, sha256, kind, body, why }) => ({ name, sha256, kind, body, why: why ?? null })),
      ...(message.too_large === undefined ? {} : { tooLarge: message.too_large }),
      ...(message.gone === undefined ? {} : { gone: message.gone }),
      ...(message.deleted_locally === undefined ? {} : { deletedLocally: message.deleted_locally }),
    }),
  );
  if (found.kind === "rate_limited") throw new RunnerHttpError(429, "rate_limited", "today's memory allowance for this project is used; try again later", { retry_after: found.retryAfter });
  return { status: 200, body: MemorySyncReply.parse({ stored: found.stored, already_known: found.alreadyKnown, refused: found.refused, files: found.files }), headers: NO_STORE };
}
