import type { NextRequest } from "next/server";
import { handleApiHeadRequest, handleApiRequest } from "@fx/api/src/handler.js";
import { appUserPool, platformOpsPool } from "@fx/api/src/sse/pools.js";
import { runActionDeps } from "@fx/api/src/routes/run-actions.js";
import { onboardingDeps } from "@fx/api/src/routes/onboarding.js";
import { envelopeDeps } from "@fx/api/src/routes/proposal-envelopes.js";
import { memoryEditDeps } from "@fx/api/src/routes/memory.js";
import { checkOrderDeps, publicChangeDeps, queueActionDeps } from "@fx/api/src/routes/work-item-actions.js";
import { setupRequestDeps } from "@fx/api/src/routes/setupRequests.js";
import { repoPairingDeps } from "@fx/api/src/routes/repoPairing.js";
import { interviewSignalsDeps } from "@fx/api/src/routes/interview-signals.js";
import { workItemIssueDeps } from "@fx/api/src/routes/work-item-issue.js";
import { platformBotLogins } from "../../../../lib/github/authorTrust";
import { twinRouteDeps } from "@fx/api/src/routes/repoTwins.js";
import { bringTwinIssue, closeTwinPublishPr, closeTwinSyncPr, issueTwinCreate, listTwinIssues, mergeTwinPr, readTwinCreate } from "@fx/runner-cloud";
import { createLivePlanePushPort } from "../../../../lib/github/planePushHosted";
import { mergeQueueModeDeps } from "@fx/api/src/routes/mergeQueueMode.js";
import { createMergeQueueModeReader } from "../../../../lib/mergeQueueMode";
import { decisionAskDeps } from "@fx/api/src/routes/decisionAsks.js";
import { subItemApprovalDeps } from "@fx/api/src/routes/subItemApprovals.js";
import { receiptReversalDeps } from "@fx/api/src/routes/receipts.js";
import { vercelConnectionDeps } from "@fx/api/src/routes/vercel-connection.js";
import { createVercelTokenValidator } from "@fx/model-connection";
import { createPinnedVercelFetch } from "../../../../lib/vercelPinnedFetch";
import { vercelOAuthClientFromEnv } from "../../../../lib/vercelOAuthConfig";
import { productionVercelEnvSource, productionVercelNames } from "../../../../lib/setupRequestEnvSource";
import { contextRuleDeps } from "@fx/api/src/routes/context-rules.js";
import { createRepoTreeSource, liveInstallationTokens, loadAppCredentials, type SyncRepos } from "@fx/github";
import { githubRouteDeps } from "@fx/api/src/routes/github.js";
import { buildSyncRepos } from "../../../../lib/github/repoSync";
import { openInstallationHttp } from "../../../../lib/github/installationHttp";
import { parsePreviewResult } from "@fx/pipeline";
import { operatorMode } from "@fx/worker";
import { httpRunActionSignalFromEnv } from "@fx/api/src/runActions/httpSignal.js";
import { machineServerDeps } from "@fx/api/src/machines/servers.js";
import { failRunnerLeases, runnerDeps } from "../../../../lib/runnerRoutes";
import { operateOnNow } from "../../../../lib/onboardingHandoff";
import { startPark, startServerDelete, startStatusWorker, startUnpark } from "../../../../lib/machineServers";
import { getWorker, previewEnabled, workerConfigured } from "../../../../lib/worker";
import { createStartRetryPush, openPublicPullRequestViaWorker } from "../../../../lib/retryPush";
import { dequeueQueuedItem } from "../../../../lib/mergeQueue";
import { createAppPrStateReader } from "../../../../lib/github/revertPrState";
import { getAuthorCheck } from "../../../../lib/github/authorCheck";
import { engineSettingsDeps } from "@fx/api/src/routes/engine.js";
import { engineHaltDeps } from "@fx/api/src/routes/engine-halt.js";
import { sessionHaltStopper } from "@fx/runner-cloud";
import { engineSeen } from "@fx/core/src/engine/panels.js";
import { runnerSeenFromCache } from "../../../../lib/runnerSeenCache";
import { createAppRepoVisibility } from "../../../../lib/github/repoVisibility";
import { createAppRepoIsNew } from "../../../../lib/github/repoIsNew";
import { repoPreflightDeps } from "@fx/api/src/routes/repoPreflight.js";
import { getPairingInspector } from "../../../../lib/github/pairingInspector";
import { createAppRunPullRequestPort } from "../../../../lib/github/runnerPullRequest";
import { relayDeps } from "@fx/api/src/appBridge/relay.js";
import { createRelayTokenMinter } from "../../../../lib/appToken/relayToken";

/**
 * D#31 API-1b: the one catch-all every `/api/v1/*` request goes through
 * (`GET /api/v1/openapi.json` gets its own more-specific route file once
 * API-1c adds it -- Next matches the more specific segment first, so this
 * file is never reached for it). Every method handler below just
 * forwards to `handleApiRequest`, which does routing (against
 * `packages/api`'s registry, not anything hand-rolled here), authn/authz
 * and error mapping. `/api/<resource>` and `/api/v2/*` 404 without any
 * code at all: no route file exists at either path, so Next's own router
 * never reaches this file for them.
 *
 * Short `maxDuration` (TA: "JSON goes through one catch-all, and SSE
 * uses its own maxDuration = 800 files") -- this file only ever returns
 * a single JSON response, never a stream.
 */
export const maxDuration = 30;

// The app_user and platform_ops pools are shared with the SSE route files
// (packages/api/src/sse/pools.ts), so one function instance holds one set of
// connections, not one per route. `resolvePrincipal` needs the platform_ops
// pool to re-check a session cookie's epoch and per-session revocation (D#31
// API-1c security fix round item 1, CWE-613).

// D#2 VCREDS: this is the one file that runs in the /api/v1 process next to the handler's module
// graph (the same instance of run-actions.ts), so the signal seam is installed here. The routes
// answer 503 until a worker can be built AND the kick URL and secret are both set.
runActionDeps.getRunActionSignal = () => (workerConfigured() ? httpRunActionSignalFromEnv() : null);
// D#6: Run the check again is one call to the worker, which reads the commit from its own record.
checkOrderDeps.order = async (who, beforeStart) => (await getWorker())?.orderCheck(who, beforeStart) ?? { ok: false, reason: "unavailable" };
// D#31 AUTHOR-CHECK-WIRE: the retry author check, the same function the worker is handed (lib/worker.ts).
runActionDeps.getAuthorCheck = getAuthorCheck;
// D#598 P1f-6b: Try the push again starts a durable job; Open the pull request again is one call to the worker. Both answer 503 until a worker can be built.
publicChangeDeps.startRetryPush = (args) => (workerConfigured() ? createStartRetryPush()(args) : Promise.reject(new Error("worker not configured")));
publicChangeDeps.openPublicPullRequest = openPublicPullRequestViaWorker;
// D#845 MC-7: a created Hetzner server starts its queued status worker; a delete revokes the server's runner and fails that runner's leases through the worker.
machineServerDeps.startStatusWorker = startStatusWorker;
// D#845 MC-12: Also delete server removes the project and deletes its server in one queued run.
machineServerDeps.startServerDelete = startServerDelete;
machineServerDeps.startPark = startPark;
machineServerDeps.startUnpark = startUnpark;
machineServerDeps.failRunnerLeases = failRunnerLeases;
// D#694 B6-5: Remove from queue asks the host to take the pull request out, with the repository's merge-gate token.
queueActionDeps.dequeue = (args) => dequeueQueuedItem(appUserPool(), args);
// Engine bridge EB-5: ticking a repo for the engine asks GitHub whether it is private, now, through the same live read the runner's public-repo guard uses.
let engineVisibility: ReturnType<typeof createAppRepoVisibility> | undefined;
engineSettingsDeps.getVisibility = () => (accountId, repoId) => (engineVisibility ??= createAppRepoVisibility()).visibility({ accountId, repoId });
// PH-4.9-F3: the new-project interview confirms `kind: "new"`, which the server only accepts for a repo GitHub says has no commit.
let engineIsNew: ReturnType<typeof createAppRepoIsNew> | undefined;
engineSettingsDeps.getIsNew = () => (accountId, repoId) => (engineIsNew ??= createAppRepoIsNew()).isNew({ accountId, repoId });
// D#845 (push, not poll): operate switched on, or a repo ticked while it is on, starts that account's queued sessions right after the response; the reconcile tick is the backstop.
engineSettingsDeps.afterOperateOn = (accountId) => operateOnNow(undefined, accountId);
// D#587 bug 102: a halt of an engine session also stops that session (a signed stop with the reason `halt`, in the halt's own transaction); null until a worker can sign it.
engineHaltDeps.sessionHaltStop = () => sessionHaltStopper(runnerDeps());
// D#893 G8: the repo preflight reads the repo's settings through the App's read-only installation token (Metadata read), one client per call.
repoPreflightDeps.open = (target) => openInstallationHttp("read", target);
// The engine panels count the runner's wake check (`seen:<rid>`) as hearing from it, so a quiet runner that uploads every 5 minutes still reads live.
engineSeen.reader = () => runnerSeenFromCache();
// D#291 PI-6b: the interview reads a repository's shape through the read-only App's `repo_signals` client (the kind refuses every other App itself).
interviewSignalsDeps.open = (target) => openInstallationHttp("repo_signals", target);
// Migration 1276: the GitHub issue a person asks for, for an item with none.
workItemIssueDeps.open = (target) => openInstallationHttp("item_issue_open", target);
workItemIssueDeps.botLogins = () => platformBotLogins();
// D#598 PAIR-PICKER-API: the pairing routes ask GitHub (public, default branch, App installed) through this reader.
repoPairingDeps.getInspector = () => getPairingInspector();
// D#845 ON-27c2: removing a private twin closes the publish pull request it still has open on the public repository (a fixed comment; the live public-push port checks the branch is ours).
twinRouteDeps.closePublishPr = ({ accountId, userId, twinId }) => closeTwinPublishPr({ appUserPool: appUserPool(), planePush: createLivePlanePushPort() }, { accountId, userId }, twinId);
// D#845 ON-27d3: and the sync pull request it still has open on the private repository (closed through the App, as the install's pull request is).
twinRouteDeps.closeSyncPr = ({ accountId, userId, twinId }) => closeTwinSyncPr({ appUserPool: appUserPool(), setupInstall: createAppRunPullRequestPort() }, { accountId, userId }, twinId);
// D#845 ON-27d4c: Merge on the card merges the twin's open publish pull request through the App, as the install pull request's Merge does (one squash at the head it read).
twinRouteDeps.mergePr = ({ accountId, userId, twinId, confirmNoChecks }) => mergeTwinPr({ appUserPool: appUserPool(), setupInstall: createAppRunPullRequestPort() }, { accountId, userId }, twinId, { confirmNoChecks });
// D#845 ON-27f: the card's list of the public repo's open issues, and Bring into the private repo (the App's issues write on the twin's private repo; the visibility is read live before the write).
twinRouteDeps.listIssues = ({ accountId, userId, twinId }) => listTwinIssues(runnerDeps(), { accountId, userId }, twinId);
// D#845 (private twin made on the person's machine): the create is a signed job for the person's own machine, and the read shows its progress and the machines that could take one; neither holds a GitHub permission of ours.
twinRouteDeps.createOnMachine = ({ accountId, userId, repoId, runnerId, owner, name }) => issueTwinCreate(runnerDeps(), { accountId, userId }, repoId, { runner_id: runnerId, owner, name });
twinRouteDeps.readCreate = ({ accountId, userId, repoId, owner }) => readTwinCreate(runnerDeps(), { accountId, userId }, repoId, owner);
twinRouteDeps.bringIssue = ({ accountId, userId, twinId, issue }) => bringTwinIssue(runnerDeps(), { accountId, userId }, twinId, issue);
// FU-387: Refresh from GitHub runs the same repo sync the webhook and the install callback run, one installation at a time.
let resyncRepos: SyncRepos | undefined;
githubRouteDeps.syncInstallation = (id) => (resyncRepos ??= buildSyncRepos({ platformOpsPool: platformOpsPool(), appUserPool: appUserPool(), appCredentials: loadAppCredentials(process.env) }))(id);
// D#694 B7-2: the Repos screen's merge queue line, read through the hosted `read` client (one reader per process, so its five-minute cache is shared).
let mergeQueueReader: ReturnType<typeof createMergeQueueModeReader> | undefined;
mergeQueueModeDeps.getReader = () => (mergeQueueReader ??= createMergeQueueModeReader(appUserPool()));
// D#598 P8b-2: Mark done runs the request's own check at once, against the same credential source the once-a-minute sweep uses.
setupRequestDeps.getEnvSource = () => productionVercelEnvSource;
// D#598 P8d-2: connecting or replacing a Vercel token is checked with Vercel through the same net-guarded, address-pinned fetch.
vercelConnectionDeps.getValidator = () => createVercelTokenValidator({ fetch: createPinnedVercelFetch() });
// D#598 P8c-2a: an answer to a decision ask runs on the worker, which alone holds the receipt login; null (a 503) until a worker can be built.
decisionAskDeps.getAnswerer = async () => {
  const worker = await getWorker();
  return worker === null ? null : (input) => worker.answerDecisionAsk(input);
};
// D#483 S5-b2a: a person's Approve on one sub-item runs on the worker too (the receipt login); null (a 503) until a worker can be built.
subItemApprovalDeps.getApprover = async () => {
  const worker = await getWorker();
  return worker === null ? null : (input) => worker.approveSubItem(input);
};
// D#7 DP7-2e: reversing a decision and confirming its estimate write receipts and compensation rows on the worker (the receipt login); null (a 503) until a worker can be built.
receiptReversalDeps.getService = async () => {
  const worker = await getWorker();
  return worker === null ? null : { request: (input) => worker.requestReversal(input), confirm: (input) => worker.confirmReversal(input), retry: (input) => worker.retryReversal(input) };
};
// D#7 DP7-2h: a revert row's pr_state is one live read-only GET per row at list time, never stored.
receiptReversalDeps.getPrStateReader = () => createAppPrStateReader();
vercelConnectionDeps.getNames = () => productionVercelNames;
// AR-06: the Sign in with Vercel client, or null (the screen says not set up and /api/health names the two settings).
vercelConnectionDeps.getOAuthClient = () => {
  const client = vercelOAuthClientFromEnv();
  return client === null ? null : { clientId: client.clientId, redirectUri: client.redirectUri };
};
// D#601 MEM-4a2b: an edited memory is scanned against this process's live installation tokens, the same source the worker's intake uses.
memoryEditDeps.liveSecrets = () => liveInstallationTokens();
// D#600 CX-9a: saving a pin measures the repository's files; the tree is read with the one-repository `repo_map` token (read only), the same reader the prompt's map uses.
contextRuleDeps.openTree = async (r) => createRepoTreeSource(await openInstallationHttp("repo_map", { repoId: r.repoId, owner: r.owner, name: r.name }), { owner: r.owner, name: r.name });
onboardingDeps.projectPreviewResult = parsePreviewResult;
// D#2 H14c-3-3a: the preview is offered only behind the FX_ONBOARDING_PREVIEW flag, on a worker that can run it.
onboardingDeps.previewAvailable = previewEnabled;
// The operator exception: an operator account needs no model connection of its own for a preview (the same decision the worker takes).
onboardingDeps.isOperatorAccount = (accountId) => operatorMode(process.env, accountId).active;
// The same decision prices a limit by what the account really pays: an operator account pays no model, so its model budget does not cap a limit (packages/api proposal-envelopes.ts).
envelopeDeps.isOperatorAccount = (accountId) => operatorMode(process.env, accountId).active;
// Forge FA-14: the apps relay signs its per-call token here, because packages/api never holds a key.
relayDeps.mintToken = createRelayTokenMinter(process.env);

async function dispatch(req: NextRequest): Promise<Response> {
  return handleApiRequest(req, appUserPool(), platformOpsPool());
}

export const GET = dispatch;
export const POST = dispatch;
export const PUT = dispatch;
export const PATCH = dispatch;
export const DELETE = dispatch;

/**
 * D#31 API-1c (live-checked against a real `next start`, per the
 * PR 126 reviewer's flag): "Headers: every /api/v1 response ... sends
 * Cache-Control ... and X-Request-Id" applies to every response on this
 * surface, not just the five methods above. Left to Next's own automatic
 * handling, neither is true -- see `handleApiHeadRequest`'s own doc
 * comment (packages/api/src/handler.ts) for HEAD, and OPTIONS bypasses
 * `handleApiRequest` entirely under Next's default handling (a bare 204
 * or 405 built only from the set of exported method names, carrying
 * neither header). Both confirmed live before this fix. Wiring both
 * through the same dispatcher means every response on this surface goes
 * through the one place `Cache-Control` and `X-Request-Id` are set.
 * OPTIONS is dispatched as-is: no registry entry declares `OPTIONS`, so
 * it 404s `not_found` through the exact same error-mapping path every
 * other unmatched method already uses -- consistent, and no special
 * case, rather than a hand-rolled Allow-header response the Spec never
 * asked for.
 */
export async function HEAD(req: NextRequest): Promise<Response> {
  return handleApiHeadRequest(req, appUserPool(), platformOpsPool());
}

export const OPTIONS = dispatch;
