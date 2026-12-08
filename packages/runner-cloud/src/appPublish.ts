import { APP_PUBLISH_CAPABILITY, APP_PUBLISH_PATH, AppPublishMessage, AppPublishReply } from "@fulcrumaxe/runner-protocol";
import { RunnerHttpError, asRunner, parseJsonBody, parseMessage, requireLeases, type RunnerCloudDeps, type RunnerHttpRequest, type RunnerHttpResponse } from "./http.js";
import { takeBudget } from "./rateBudget.js";
import { runnerSurfaceOn, signedUrl, surfaceOffError, verifyRunnerRequest, withRunnerSession } from "./verifyRunnerRequest.js";

/**
 * D#473 FA-10b2: POST /api/runner/app-publish. A runner publishes an app folder of a repository the account has connected, at an exact commit, as a PENDING version. The owner approves it, and its
 * permissions, in the shell; nothing here (nor anything this route can reach) approves, installs or changes scopes.
 *
 * Order, each step before the next and each refusal fixed: the signed request (RFC 9421, single-use nonce) and the `apps` surface (`withSurface("apps")` on the route: 404 `surface_off`), THEN
 * the strict message, the runner's own latest hello listing `app_publish_v1` (403 `capability_missing`), a request to submit to the marketplace while `app_market` is off (404 `surface_off`),
 * and the hourly budget of 10 publishes per account (429 `rate_limited`). Only then is the worker asked, with the account and runner of the VERIFIED signature: the runner session value the
 * database trusts is set by the worker's call from that runner and from nothing the message says, so a request that failed verification can never reach it.
 *
 * `submit_to_marketplace: true` with `app_market` on is accepted and not acted on: the answer says `marketplace_submitted: false` (submission is FA-17's). The account's app is found by repository and folder, or made
 * (the plan limit is the worker's); the reply is ids and a hash, no file content, no path.
 */
const NO_STORE = { "cache-control": "no-store" } as const;
export const APP_PUBLISHES_PER_HOUR = 10;

/**
 * Where an owner reviews a pending version: the Apps window (`custom-apps`) of the web desktop, which the open Apps PR (#1647, `apps/workspace/apps/custom-apps/`) adds. The shell has no hash handler for it yet, so until that
 * review surface and a deep link land (#1647 or FA-16) the link opens the desktop; the query names the app and the version for the window to read. The origin is the cloud's own (FX_APP_ORIGIN).
 */
export const APP_PENDING_REVIEW_PATH = "/#/custom-apps";

/** The review link of a version: the configured origin, the review path, and the two ids as a query. Throws 503 `not_configured` when the origin is not configured. */
export function pendingUrlFor(origin: string | undefined, appId: string, versionId: string): string {
  return `${new URL(signedUrl(origin, "/")).origin}${APP_PENDING_REVIEW_PATH}?app=${encodeURIComponent(appId)}&version=${encodeURIComponent(versionId)}`;
}

/** What the worker's refusals mean on the wire. Anything else it names is a bundle problem (422) whose code is the reader's or the validator's own. */
const REFUSALS: Readonly<Record<string, [number, string]>> = {
  repo_not_connected: [404, "no such repository"],
  runner_refused: [403, "this runner may not publish"],
  runner_owner_inactive: [409, "the person who registered this runner is no longer a member of the account"],
  app_limit_reached: [409, "the account has reached its app limit"],
  not_configured: [503, "app publishing is not configured"],
};

export async function appPublishRun(deps: RunnerCloudDeps, req: RunnerHttpRequest): Promise<RunnerHttpResponse> {
  const runner = await verifyRunnerRequest(deps, APP_PUBLISH_PATH, req, { replay: "once" });
  const message = parseMessage(AppPublishMessage, parseJsonBody(req));
  const leases = requireLeases(deps);
  if (!leases.appPublish) throw new RunnerHttpError(503, "not_configured", "the runner API has no worker configured");

  const capable = await asRunner(() =>
    withRunnerSession(deps.appUserPool, runner, async (client) => (await client.query("SELECT 1 FROM runner_capabilities WHERE runner_id = $1 AND $2::text = ANY(capabilities)", [runner.runnerId, APP_PUBLISH_CAPABILITY])).rowCount === 1),
  );
  if (!capable) throw new RunnerHttpError(403, "capability_missing", "this runner did not say it publishes apps");
  if (message.submit_to_marketplace === true && !(await runnerSurfaceOn(deps, runner.accountId, "app_market"))) throw surfaceOffError();
  // A worker with no repository reader is refused here, BEFORE the hourly slot is spent (the lease would answer `not_configured` too, but only after the slot was taken).
  if (leases.appPublishReady && !(await asRunner(() => leases.appPublishReady!()))) throw new RunnerHttpError(503, "not_configured", "app publishing is not configured");
  const wait = await asRunner(() => withRunnerSession(deps.appUserPool, runner, (client) => takeBudget(client, runner.accountId, "app-publish", APP_PUBLISHES_PER_HOUR, 3600)));
  if (wait !== null) throw new RunnerHttpError(429, "rate_limited", "too many apps were published from this account; try again later", { retry_after: wait });

  const found = await asRunner(() => leases.appPublish!({ accountId: runner.accountId, runnerId: runner.runnerId, repoId: message.repo_id.toLowerCase(), commitSha: message.commit_sha, appPath: message.app_path }));
  if (found.kind === "refused") {
    const known = REFUSALS[found.code];
    if (known) throw new RunnerHttpError(known[0], found.code, known[1]);
    throw new RunnerHttpError(422, /^[a-z_]{1,48}$/.test(found.code) ? found.code : "bundle_invalid", "the app folder at that commit cannot be published");
  }
  return {
    status: 200,
    body: AppPublishReply.parse({ status: "pending", app_id: found.appId, version_id: found.versionId, version_hash: found.versionHash, created: found.created, marketplace_submitted: false, pending_url: pendingUrlFor(deps.origin, found.appId, found.versionId) }),
    headers: NO_STORE,
  };
}
