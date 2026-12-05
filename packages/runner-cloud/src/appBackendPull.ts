import { APP_BACKEND_SECRETS_PATH, APP_BACKEND_STATE_PATH, AppBackendSecretsReply, AppBackendSecretsRequest, AppBackendStateReply, AppBackendStateReport } from "@fulcrumaxe/runner-protocol";
import { MachineOpsError } from "@fx/model-connection";
import { RunnerHttpError, asRunner, parseJsonBody, parseMessage, pgCode, type RunnerCloudDeps, type RunnerHttpRequest, type RunnerHttpResponse } from "./http.js";
import { requireRunnerSurface, verifyRunnerRequest, withRunnerSession } from "./verifyRunnerRequest.js";

/**
 * Forge workspace apps FA-11b: what a runner pulls and reports for an app backend, on runner-signed routes (a single-use nonce each). The decisions are the database's (migration 1174); the routes only map its refusals.
 *
 *   POST /api/runner/app-backend/jobs/:job_id/secrets   The values of the secrets a delivered start job names, opened from the installer's sealed store. The job must be this runner's, a start, delivered, inside its life and still the
 *     install's current one; anything else is refused by the definer and nothing is opened. 200 `{secrets: [{name, value}]}` with `Cache-Control: no-store`; 404 `not_found` (a job that is not this runner's, a kind with no secrets, any
 *     id that is not a job) and `surface_off`; 409 `job_not_active`, `secret_not_set`; 503 `not_configured` (no sealer, or no machine key). The values are in that one reply and nowhere else: not in a log line, an error, a stored row.
 *   POST /api/runner/app-backend/installs/:install_id/state   The runner's report: `{state, code}`, both closed, no free text. Accepted only for an install whose current assignment names this runner; another runner's, another
 *     account's or an unknown install is 404 `not_found`. Never gated by the surface: a stop must always be reportable. 200 `{recorded: true}`; 400 for any extra field or a word outside the closed lists.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_STORE = { "cache-control": "no-store" } as const;
const notFound = (what: string): RunnerHttpError => new RunnerHttpError(404, "not_found", `no such ${what}`);

/** What the database refuses a pull with, by the message it raises. */
const PULL_REFUSALS: Record<string, [number, string, string]> = {
  not_found: [404, "not_found", "no such job"],
  job_not_active: [409, "job_not_active", "this job is not running"],
  secret_not_set: [409, "secret_not_set", "a secret the app declares has no value yet"],
};

export async function appBackendSecretsRun(deps: RunnerCloudDeps, req: RunnerHttpRequest, jobId: string): Promise<RunnerHttpResponse> {
  const runner = await verifyRunnerRequest(deps, APP_BACKEND_SECRETS_PATH(jobId), req, { replay: "once" });
  // After the signature, not before: an unsigned caller must not learn from a 404 which ids are well formed.
  if (!UUID.test(jobId)) throw notFound("job");
  parseMessage(AppBackendSecretsRequest, parseJsonBody(req));
  await requireRunnerSurface(deps, runner.accountId, "apps");
  const sealer = deps.appSecretSealer;
  if (!sealer) throw new RunnerHttpError(503, "not_configured", "the cloud cannot open an app's secrets now");
  const rows = await asRunner(async () => {
    try {
      return await withRunnerSession(deps.appUserPool, runner, async (client) =>
        (await client.query<{ o_name: string; o_sealed: Buffer; o_account: string; o_install: string }>("SELECT o_name, o_sealed, o_account, o_install FROM app_backend_secrets($1::uuid)", [jobId.toLowerCase()])).rows);
    } catch (error) {
      const refusal = pgCode(error) === undefined ? undefined : PULL_REFUSALS[(error as { message?: string }).message ?? ""];
      if (refusal !== undefined) throw new RunnerHttpError(...refusal);
      throw error;
    }
  });
  try {
    const secrets = rows.map((r) => ({ name: r.o_name, value: sealer.open({ accountId: r.o_account, installId: r.o_install, name: r.o_name }, r.o_sealed) }));
    return { status: 200, body: AppBackendSecretsReply.parse({ secrets }), headers: NO_STORE };
  } catch (error) {
    // fx-swallow-ok: only a fixed answer leaves: an unset machine key is a configuration state, a blob that does not open is not for this route to explain (nothing of the error, a name or a value is kept)
    if (error instanceof MachineOpsError && error.code === "machine_kek_unset") throw new RunnerHttpError(503, "not_configured", "the cloud cannot open an app's secrets now");
    throw new RunnerHttpError(409, "secret_unreadable", "a stored secret could not be opened");
  }
}

export async function appBackendStateRun(deps: RunnerCloudDeps, req: RunnerHttpRequest, installId: string): Promise<RunnerHttpResponse> {
  const runner = await verifyRunnerRequest(deps, APP_BACKEND_STATE_PATH(installId), req, { replay: "once" });
  if (!UUID.test(installId)) throw notFound("install");
  const body = parseMessage(AppBackendStateReport, parseJsonBody(req));
  const recorded = await asRunner(async () => {
    try {
      return await withRunnerSession(deps.appUserPool, runner, async (client) => (await client.query<{ ok: boolean }>("SELECT app_backend_report($1::uuid, $2, $3) AS ok", [installId.toLowerCase(), body.state, body.code])).rows[0]?.ok === true);
    } catch (error) {
      if (pgCode(error) === "22023") throw new RunnerHttpError(400, "invalid_message", "the message does not match the protocol");
      throw error;
    }
  });
  if (!recorded) throw notFound("install");
  return { status: 200, body: AppBackendStateReply.parse({ recorded: true }), headers: NO_STORE };
}
