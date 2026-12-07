import { randomUUID } from "node:crypto";
import { APP_BACKEND_CEILINGS, APP_BACKEND_JOB_TOO_LARGE, AppBackendRequest, MACHINE_JOB_MAX_LIFE_S, type AppBackendJob, type AppBackendJobKind, type SignedAppBackendJob } from "@fulcrumaxe/runner-protocol";
import { withTenant } from "@fx/db/src/withTenant.js";
import { RunnerHttpError, parseMessage, type RunnerCloudDeps, type RunnerHttpResponse, type SessionPrincipal } from "./http.js";
import { requireRunnerSurface } from "./verifyRunnerRequest.js";

/**
 * Forge workspace apps FA-11a: an owner or admin starts, stops or deletes an app's backend on one of the account's machines. POST /api/v1/apps/:id/backend/{start,stop,delete}; a session only, never a token.
 * The cloud reads everything it signs from its own rows (`app_backend_prepare`): the body names nothing but the machine of a start. Every refusal below is made by the database, in the same transaction that records the
 * job, so a refused call writes nothing. The route has no screen yet (FA-16); until a runner lists `app_backend_v1` (FA-12) a job is never offered and expires.
 *
 * Statuses: 202 `{job_id, generation}`; 403 `forbidden` (not an owner or admin); 404 `not_found` (an app that is not installed in this account, `surface_off`, a machine that is not this account's);
 * 409 `scope_not_approved`, `no_backend`, `machine_not_isolated`, `secret_not_set`, `secret_name_refused`, `job_mismatch`, `job_too_large`; 402 `backend_not_in_plan`; 503 `not_configured`.
 * A start on another machine than the one that runs the backend also records a stop for the old machine (FA-573): it is no longer on the machine's list, and the stop job is the record and the progress channel.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_STORE = { "cache-control": "no-store" } as const;
const KIND = { start: "app_backend_start", stop: "app_backend_stop", delete: "app_backend_delete" } as const satisfies Record<string, AppBackendJobKind>;
export type AppBackendAction = keyof typeof KIND;
/** What the database refuses with, by the message it raises, and how the route answers. */
const REFUSALS: Record<string, [number, string, string]> = {
  app_not_installed: [404, "not_found", "no such installed app"],
  surface_off: [404, "surface_off", "This feature is not part of your workspace yet."],
  runner_not_found: [404, "not_found", "no such machine"],
  scope_not_approved: [409, "scope_not_approved", "the app's backend call permission was not approved"],
  no_backend: [409, "no_backend", "this app has no backend to run"],
  machine_not_isolated: [409, "machine_not_isolated", "this machine also runs an engine project, so an app from the marketplace cannot run on it"],
  secret_not_set: [409, "secret_not_set", "a secret the app declares has no value yet"],
  secret_name_refused: [409, "secret_name_refused", "the app declares a secret name that is not allowed"],
  job_mismatch: [409, "job_mismatch", "the job did not match the app's records"],
  job_too_large: [409, "job_too_large", "the app declares more files, hosts or secrets than a job can carry (8 KiB)"],
  backend_not_in_plan: [402, "backend_not_in_plan", "the plan does not include another app backend"],
};
const refuse = (status: number, code: string, message: string): RunnerHttpError => new RunnerHttpError(status, code, message);
const tooLarge = (): RunnerHttpError => refuse(...REFUSALS["job_too_large"]!);
/** The schema message for a secret name the runner would refuse (a host-tool name the database rule does not know). Mapped to the named refusal, not a fault. */
const APP_BACKEND_SECRET_NAME_REFUSED = "not an allowed secret name";
/** Signs a job. The schema holds a job to 8 KiB, and what the app declares decides its size: a job over it is a named refusal, not a fault. Any other schema failure stays one. */
function signJob(sign: (job: AppBackendJob) => SignedAppBackendJob, job: AppBackendJob): SignedAppBackendJob {
  try {
    return sign(job);
  } catch (error) {
    const issues = (error as { issues?: { message?: string }[] }).issues;
    if (error instanceof Error && error.name === "ZodError" && issues?.some((i) => i.message === APP_BACKEND_JOB_TOO_LARGE)) throw tooLarge();
    if (error instanceof Error && error.name === "ZodError" && issues?.some((i) => i.message === APP_BACKEND_SECRET_NAME_REFUSED)) throw refuse(...REFUSALS["secret_name_refused"]!);
    throw error;
  }
}

export async function issueAppBackendJob(deps: RunnerCloudDeps, principal: SessionPrincipal, appId: string, action: AppBackendAction, rawBody?: unknown): Promise<RunnerHttpResponse> {
  if (!UUID.test(appId)) throw refuse(404, "not_found", "no such installed app");
  const body = rawBody == null && action !== "start" ? {} : parseMessage(AppBackendRequest, rawBody);
  if (action === "start" && body.runner_id === undefined) throw refuse(400, "invalid_message", "a start names the machine");
  const kind = KIND[action];
  // Gates start, never finishes: only a start asks the surface; a stop and a delete are always allowed.
  if (action === "start") await requireRunnerSurface(deps, principal.accountId, "apps");
  const signer = await deps.engineCommandSigner?.();
  if (signer?.signAppBackendJob === undefined) throw refuse(503, "not_configured", "the cloud cannot issue an app backend job now");
  const sign = signer.signAppBackendJob.bind(signer);
  const jobId = randomUUID();
  const issued = (deps.now ?? (() => new Date()))();
  const expires = new Date(issued.getTime() + MACHINE_JOB_MAX_LIFE_S * 1000);
  try {
    const generation = await withTenant(deps.appUserPool, principal.accountId, principal.userId, async (client) => {
      const account = (await client.query<{ plan: string; hosted_plan_paid: boolean | null }>("SELECT plan, hosted_plan_paid FROM accounts WHERE id = $1", [principal.accountId])).rows[0];
      const limit = account === undefined ? 0 : (deps.appBackendLimit?.(account) ?? 0);
      // FU-573: where the backend runs now, read before the start replaces the assignment (null when it runs nowhere).
      const holder = kind === "app_backend_start" ? ((await client.query<{ h: string | null }>("SELECT app_backend_holder($1::uuid) AS h", [appId.toLowerCase()])).rows[0]?.h ?? null) : null;
      const p = (await client.query<{ o_install: string; o_runner: string; o_origin: "authored" | "marketplace"; o_generation: number; o_backend: Record<string, unknown> | null; o_files: { path: string; sha256: string; size: number }[] }>(
        "SELECT * FROM app_backend_prepare($1::uuid, $2::uuid, $3, $4)", [appId.toLowerCase(), body.runner_id ?? null, kind, limit])).rows[0]!;
      const common = { v: 1 as const, job_id: jobId, runner_id: p.o_runner, install_id: p.o_install, generation: p.o_generation, origin: p.o_origin, requires_engine: "any" as const, issued_at: issued.toISOString(), expires_at: expires.toISOString() };
      const bk = p.o_backend ?? {};
      const job: AppBackendJob =
        kind === "app_backend_start"
          ? {
              ...common, kind, runtime: "node22", entry: String(bk["entry"]),
              limits: { ...APP_BACKEND_CEILINGS, disk_mb: Math.min(Number(bk["data_mb"]), APP_BACKEND_CEILINGS.disk_mb) },
              egress_hosts: bk["egress"] as string[], egress_from_secret: bk["egress_from_secret"] as string[],
              secret_names: ((bk["secrets"] ?? []) as { name: string }[]).map((s) => s.name), files: p.o_files,
            }
          : kind === "app_backend_stop" ? { ...common, kind, reason: "person" } : { ...common, kind };
      const signed = signJob(sign, job);
      await client.query("SELECT app_backend_issue($1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb, $6, $7, $8)", [jobId, appId.toLowerCase(), p.o_runner, kind, JSON.stringify(signed), issued, expires, limit]);
      // FU-573: a start on another machine stops the old one. The generation is the assignment's own (that machine's memory is its own and it is no longer listed), and the old stop never replaces the start.
      if (holder !== null && holder !== p.o_runner) {
        const stopId = randomUUID();
        const stop = signJob(sign, { ...common, job_id: stopId, runner_id: holder, kind: "app_backend_stop", reason: "person" });
        await client.query("SELECT app_backend_issue_old_stop($1::uuid, $2::uuid, $3::uuid, $4::jsonb, $5, $6)", [stopId, appId.toLowerCase(), holder, JSON.stringify(stop), issued, expires]);
      }
      return p.o_generation;
    });
    return { status: 202, body: { job_id: jobId, generation }, headers: NO_STORE };
  } catch (error) {
    if (error instanceof RunnerHttpError) throw error;
    const code = (error as { code?: string }).code;
    if (code === "42501") throw refuse(403, "forbidden", "only an owner or admin can run an app's backend");
    if (code === "23514" && (error as { constraint?: string }).constraint === "machine_jobs_app_size_check") throw tooLarge();
    const refusal = REFUSALS[(error as { message?: string }).message ?? ""];
    if (refusal !== undefined) throw refuse(...refusal);
    throw error;
  }
}
