import type { PoolClient } from "pg";
import { APP_BACKEND_DESIRED_PATH, APP_BACKEND_FILE_PATH, AppBackendDesiredReply, AppBackendDesiredRequest, AppBackendFileRequest, appBackendDesiredDigest, appBackendJobOffered, type AppBackendDesiredReply as Desired } from "@fulcrumaxe/runner-protocol";
import { PgBundleStore, sha256Of } from "@fx/db/src/appBlobs.js";
import { reportError } from "@fx/telemetry";
import { RunnerHttpError, asRunner, parseJsonBody, parseMessage, pgCode, type RunnerCloudDeps, type RunnerHttpRequest, type RunnerHttpResponse } from "./http.js";
import { offerOf } from "./machineJob.js";
import { requireRunnerSurface, runnerSurfaceOn, verifyRunnerRequest, withRunnerSession } from "./verifyRunnerRequest.js";

/**
 * Forge workspace apps FA-11b: how a runner learns what to run, and reads the files of the backend it was told to start. All of it is decided by the database (migration 1174); this file maps refusals and builds the replies.
 *
 *   desired  Derived on every read from our own rows (the install and its approved scope, the machine it is assigned to, the account, the apps surface, the plan's cap and the isolation table); empty means stop all. The digest of the
 *            list rides on every claim and heartbeat reply, to a runner that listed `app_backend_v1` at protocol 22 or later and to no other, so every other runner's replies stay what they were. A runner whose digest differs
 *            from the one it last applied asks `POST /api/runner/app-backend/desired` for the list and stops anything not on it, without waiting for a job slot. A runner without the capability is 404 there.
 *   file     `POST /api/runner/app-backend/jobs/:job_id/file {path}` answers one file's raw bytes (no-store) of the version the job lists: the job must be this runner's, a start, delivered, inside its life and current, the path one
 *            of its signed files, and the install must still hold that exact file. The bytes are read from the content store by the version that holds them (never from the content origin) and checked against the signed hash
 *            and size before they leave. 404 `not_found` (another runner's or unknown job, a path the job does not list) and `surface_off`; 409 `job_not_active`, `job_stale`, `file_changed`.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_STORE = { "cache-control": "no-store" } as const;
const FILE_REFUSALS: Record<string, [number, string, string]> = {
  not_found: [404, "not_found", "no such file"],
  job_not_active: [409, "job_not_active", "this job is not running"],
  job_stale: [409, "job_stale", "the app was updated since this job was issued"],
};

/**
 * The installs this runner is to run now, or null for a runner that may not be told (no `app_backend_v1` on its latest hello at protocol 22 or later). The apps surface off, or a plan with no backend, is an empty list. Runs in the
 * runner's own session; the plan figure is the same plan data the issue route reads.
 */
export async function appBackendDesiredFor(client: PoolClient, deps: RunnerCloudDeps, runner: { accountId: string; runnerId: string }): Promise<Desired | null> {
  if (!appBackendJobOffered(await offerOf(client, runner))) return null;
  let installs: Desired["installs"] = [];
  if (await runnerSurfaceOn(deps, runner.accountId, "apps")) {
    const account = (await client.query<{ plan: string; hosted_plan_paid: boolean | null }>("SELECT plan, hosted_plan_paid FROM accounts WHERE id = $1", [runner.accountId])).rows[0];
    const limit = account === undefined ? 0 : (deps.appBackendLimit?.(account) ?? 0);
    installs = (await client.query<{ o_install: string; o_generation: number }>("SELECT o_install, o_generation FROM app_backend_desired($1::integer)", [limit])).rows.map((r) => ({ install_id: r.o_install, generation: r.o_generation }));
  }
  return AppBackendDesiredReply.parse({ digest: appBackendDesiredDigest(installs), installs });
}

/**
 * The digest a claim or heartbeat reply carries, or null: not a capable runner, or the list could not be read (in a savepoint, so a failure costs the digest and never the claim or heartbeat whose transaction this is; it is
 * reported, and the runner's next reply asks again).
 */
export async function appBackendDigestFor(client: PoolClient, deps: RunnerCloudDeps, runner: { accountId: string; runnerId: string }): Promise<string | null> {
  await client.query("SAVEPOINT app_backend_digest");
  try {
    const desired = await appBackendDesiredFor(client, deps, runner);
    await client.query("RELEASE SAVEPOINT app_backend_digest");
    return desired?.digest ?? null;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT app_backend_digest");
    reportError(error, { stage: "runner.app_backend_digest", route: "app_backend_digest" });
    return null;
  }
}

/** POST /api/runner/app-backend/desired: the whole list and its digest. */
export async function appBackendDesiredRun(deps: RunnerCloudDeps, req: RunnerHttpRequest): Promise<RunnerHttpResponse> {
  const runner = await verifyRunnerRequest(deps, APP_BACKEND_DESIRED_PATH, req, { replay: "once" });
  parseMessage(AppBackendDesiredRequest, parseJsonBody(req));
  const desired = await asRunner(() => withRunnerSession(deps.appUserPool, runner, (client) => appBackendDesiredFor(client, deps, runner)));
  if (desired === null) throw new RunnerHttpError(404, "not_found", "this runner runs no app backends");
  return { status: 200, body: desired, headers: NO_STORE };
}

/** POST /api/runner/app-backend/jobs/:job_id/file: one file of the job's version, raw. */
export async function appBackendFileRun(deps: RunnerCloudDeps, req: RunnerHttpRequest, jobId: string): Promise<RunnerHttpResponse> {
  const runner = await verifyRunnerRequest(deps, APP_BACKEND_FILE_PATH(jobId), req, { replay: "once" });
  // After the signature, not before: an unsigned caller must not learn from a 404 which ids are well formed.
  if (!UUID.test(jobId)) throw new RunnerHttpError(404, "not_found", "no such job");
  const { path } = parseMessage(AppBackendFileRequest, parseJsonBody(req));
  await requireRunnerSurface(deps, runner.accountId, "apps");
  const bytes = await asRunner(async () => {
    try {
      return await withRunnerSession(deps.appUserPool, runner, async (client) => {
        const want = (await client.query<{ o_holder: string; o_sha256: string; o_size: number }>("SELECT o_holder, o_sha256, o_size FROM app_backend_file($1::uuid, $2)", [jobId.toLowerCase(), path])).rows[0];
        const blob = want === undefined ? null : await new PgBundleStore(client).read(want.o_holder, path);
        return want !== undefined && blob !== null && blob.bytes.length === want.o_size && sha256Of(blob.bytes) === want.o_sha256 ? blob.bytes : null;
      });
    } catch (error) {
      const refusal = pgCode(error) === undefined ? undefined : FILE_REFUSALS[(error as { message?: string }).message ?? ""];
      if (refusal !== undefined) throw new RunnerHttpError(...refusal);
      throw error;
    }
  });
  if (bytes === null) throw new RunnerHttpError(409, "file_changed", "the stored file is not the one the job lists");
  return { status: 200, body: null, binary: bytes, headers: NO_STORE };
}
