/**
 * D#6: what a verification session may do with each route. A verification session is the limited sign-in that checks a merged
 * change in a browser (`@fx/core/src/auth/verifyRunSession.ts`). This is the list; `test/verifyClasses.test.ts` keeps it complete,
 * and `verifyAllowsRequest` below is the one place it is read to decide a request.
 *
 * The promise the list keeps: such a session can click through features, but it cannot approve, spend, merge, deploy, or touch
 * secrets or billing. It saves no product change, except on staging with `FX_VERIFY_SAVES` on: then the few `reversible`
 * writes below, which the database records and the server puts back. Anything looser needs the owner's approval, not a review
 * of an edit here.
 *
 * Classes:
 *   - `allow_read`     a read the session may make;
 *   - `refuse_read`    a read it may not make: tokens, credentials, keys, webhooks, connection and sign-in pages, audit trails,
 *                      memory and raw event exports, every GET that belongs to a machine, a cron job or a callback, and every
 *                      GET that does something: changes saved data, or opens a stored credential;
 *   - `allow_unsaved`  a write it may make because it changes no product data: browser error and timing reports, and the
 *                      workspace preferences call, which stores nothing;
 *   - `reversible`     a saved change the server can put back (migration 1244). Open only where `verifySavesOn` says so, and only
 *                      for the rows verifyTargets.ts names;
 *   - `refuse`         everything else.
 *
 * Fail closed: an operation or route that is not listed is refused. Every new route and page must be added here, or the guard
 * test fails. What these lists cannot name is refused by rule, and the middleware step and the session checks hold to it:
 *   - the workflow endpoints the build generates under `/.well-known/workflow/`;
 *   - a server action, a `pages/` route or a WebSocket upgrade (the app has none);
 *   - a response the middleware writes itself (the guard pins every place that does).
 */
export type VerifyClass = "allow_read" | "refuse_read" | "allow_unsaved" | "reversible" | "refuse";

// ---- `/api/v1` operations, by operationId (one group of lines per route module). ----

const ALLOW_READ = [
  "listAccountNotices", // account-notices
  "listApps getAppModelLimits", // apps
  "getAskSettings", // ask-settings
  "getAccountBuildConcurrency getAccountBuildConcurrencyHistory getRepoBuildConcurrency getRepoBuildConcurrencyHistory", // build-concurrency
  "listContextRules", // context-rules
  "getRepoContextSettings getWorkItemContextBudget", // context-settings
  "listCorrections", // corrections
  "getDecisionSettings", // decision-settings
  "listDecisionAsks", // decisionAsks
  "getDiscoverySetting", // discovery
  "listDiscussions getDiscussion listComments", // discussions
  "listEngineRepos getEngineRepo listEngineAgents listEngineLanes listEngineGates listEngineAsks listEngineLog listEngineTimeline", // engine
  "getEngineStats getEngineSettings", // engine
  "getEngineBridgeConnect", // engine-bridge-connect
  "listEngineCommands", // engine-commands
  "getEngineRepoPlan", // enginePlan
  "listEvents listRunEvents", // events
  "getFollowUpSetting listWorkItemFollowUps", // followUps
  "listInterviewManifests listInterviewSessions getInterviewSession getInterviewQuestion getInterviewPrd getInterviewSettings", // interview-sessions
  "listMachineLicences", // machine-licences
  "listHetznerServers getHetznerServer", // machine-servers
  "listMemory getMemoryQueue getMemoryPendingCounts listMemoryRuns getMemoryHistory getMemorySyncStatus", // memory
  "listMergeReady", // mergeReady
  "getEngineNotificationPreferences", // notification-preferences
  "getOnboarding getOnboardingPreview", // onboarding
  "getActionAccountRules getActionRepoRules", // visual QA probe and engine plan
  "getLatestPlanImport getRepoPlan", // plan
  "getPlanWritebackSetting", // planWriteback
  "listProposals getProposal", // proposals
  "listWorkItemReceipts", // receipts
  "getRepoGithubIdentity", // repo-github-identity
  "getRepoPairing", // repoPairing
  "getRepoTwin getRepoTwinPaths listRepoTwinIssues", // repoTwins
  "listRepos getRepo getRepoSettings", // repos
  "listRoles", // roles
  "getRunAction", // run-actions
  "getRunContext", // run-context
  "getRunInsight", // run-insight
  "getRunnerConcurrency", // runner-concurrency
  "listRuns exportRuns getRun", // runs
  "listSetupRequests getSetupRequest", // setupRequests
  "getSitePreviewRender getSitePreview", // sitePreview
  "listSites", // sitekitBilling
  "listSiteVersions getSiteVersionReview", // sites
  "listStalledItems", // stalledItems
  "getWorkItemTimeline", // stats
  "getRepoVerifySettings", // verify-settings
  "listVerifySignInNeeds", // verifySignIn
  "listWallpapers getWallpaperImage", // wallpapers
  "getWorkItemActivity getWorkItemVerifyAttempt", // work-item-activity
  "listWorkItems getWorkItem", // work-items
];
/**
 * Billing and spend figures, money limits and subscription state: never read by such a session. A page asks for several of
 * these by itself when it opens, so their refusals are told apart from a refused click (`isWithheldBillingRead`).
 */
const BILLING_READS = [
  "getMachineSpend getEngineBilling getUsage getBudgets", // billing
  "getSiteBilling", // sitekitBilling
  "getAccount", // account: the plan, its status and when it ends
  "getAutostartEnvelope getEnvelopeMargin", // envelope-settings
  "getRunLimits", // run-limits: money limits per run
  "estimateProposals", // proposal-envelopes: the remaining budget
  "getEngineUsage", // engine
  "getStats", // stats
];
/** The one billing read that is not an operation: the plan list, one of the reads behind the shell's session route. */
export const VERIFY_PLAN_LIST_PATH = "/api/plans";
const BILLING_ROUTES: ReadonlySet<string> = new Set([...BILLING_READS.flatMap((line) => line.split(" ")), VERIFY_PLAN_LIST_PATH]);

/**
 * True for a recorded refusal that is only a withheld billing figure: a read, which a page may make on its own. It changed nothing
 * and was no click. A check whose subject is that figure has still not seen it, so it cannot pass on the strength of this.
 */
export function isWithheldBillingRead(refused: { method: string; route: string }): boolean {
  return (refused.method === "GET" || refused.method === "HEAD") && BILLING_ROUTES.has(refused.route);
}

const REFUSE_READ = [
  ...BILLING_READS,
  "listAppBridgeCalls", // app-bridge
  "listAppAudit", // apps
  "listAuditLog", // audit-log
  "getInstallUrl", // github
  "getHetznerCredential", // machine-credential
  "getScalewayCredential", // machine-credential-scaleway
  "getHetznerCatalog quoteHetznerServer", // machine-servers: open the stored cloud key and call the provider with it
  "getRepoTwinCreate", // repoTwins: expires overdue machine jobs and can mark a twin ready
  "listHetznerSshKeys", // machine-ssh-keys
  "exportMemory", // memory
  "getModelConnection", // model-connection
  "listPairingCandidates", // repoPairing
  "exportRunEvents", // runEventsExport
  "listTokens", // tokens
  "getWorkItemGithubIssue", // work-item-issue: opens the installation's credential to ask GitHub about the repository
  "getVercelConnectionDetails getVercelConnection", // vercel-connection
  "listWebhookEndpoints getWebhookEndpoint listWebhookDeliveries", // webhook-endpoints
];
const REFUSE = [
  "updateAccountSettings pauseAccount resumeAccount", // account
  "requestAccountDeletion cancelAccountDeletion", // accountDeletion
  "disconnectAllAccount", // accountDisconnectAll
  "exportAccountData", // accountExport
  "callAppBridge confirmAppEngineCommand", // app-bridge
  "installApp approveAppVersion rejectAppVersion revokeAppScope uninstallApp deleteApp setAppModelLimits", // apps
  "setAskSetting", // ask-settings
  "sendAssistantMessage mintAssistantToken startAssistantLink pollAssistantLink approveAssistantLink", // assistant
  "updateBudgets createPortalSession createCheckoutSession setEngineQuantity", // billing
  "previewAccountBuildConcurrency putAccountBuildConcurrency previewRepoBuildConcurrency putRepoBuildConcurrency", // build-concurrency
  "putRepoContextSettings putRepoRoleContextBudget putWorkItemContextBudget", // context-settings
  "createCorrection", // corrections
  "previewDecisionPreset applyDecisionPreset setDecisionDial resetDecisionDials", // decision-settings
  "answerDecisionAsk", // decisionAsks
  "setDiscoverySetting", // discovery
  "patchDiscussion", // discussions: who may see one, and whether it is a security matter
  "setEngineSettings deleteEngineData", // engine
  "connectEngineBridge disconnectEngineBridge", // engine-bridge-connect
  "issueEngineCommand cancelEngineCommand", // engine-commands
  "answerEngineDecision", // engine-decisions
  "haltEngineRepo clearEngineRepoHalt", // engine-halt
  "watchEngineRepo stopWatchingEngineRepo", // engine-watch
  "putEnvelope putAutostartEnvelope putEnvelopeMargin", // envelope-settings
  "setFollowUpSetting makeFollowUpItem", // followUps
  "createRepoIntent resyncGithubRepos", // github
  "checkInterviewUpload fillInterviewGaps", // interview-gap
  "editInterviewAnswer skipInterviewQuestion markInterviewNotSure clearInterviewAnswer", // interview-sessions
  "abandonInterviewSession finishInterviewSession", // interview-sessions
  "getInterviewRepoSignals acceptInterviewSignal", // interview-signals
  "checkInterviewSection", // interview-turn
  "runVisualQaProbe", // labs-visual-qa
  "parkHetznerServer cancelHetznerServerPark retryHetznerServerPark", // machine-park
  "createHetznerServer deleteHetznerServer rebootHetznerServer keepOrphanedServer deleteOrphanedServer deleteHetznerServerWithProject retryServerPublicAddress", // machine-servers
  "createMachineLicenceCheckout createMachineLicenceInstallation", // machine-licences: a run never buys, and never takes a licence's place
  "addHetznerSshKey deleteHetznerSshKey", // machine-ssh-keys
  "startParkedHetznerServer cancelParkedHetznerServerStart retryParkedHetznerServerStart", // machine-unpark
  "openMemoryCard decideMemory editMemory decideMemoryBatch revertMemory deleteMemory restoreMemory restorePreviousMemory keepMemoryRemovedOnServer", // memory
  "putModelConnection deleteModelConnection testModelConnection", // model-connection
  "startNewProjectInterview", // new-project-interview
  "setEngineNotificationPreferences", // notification-preferences
  "requestPreview", // onboarding
  "appendActionAccountRules rollbackActionAccountRules appendActionRepoRules rollbackActionRepoRules acceptCorrection rejectCorrection", // visual QA probe and engine plan
  "startPlanImport removeRepoPlan", // plan
  "setPlanWritebackSetting", // planWriteback
  "approveProposalBatch", // proposal-envelopes
  "approveProposal rejectProposal restoreProposal withdrawProposalApproval", // proposals
  "markReceiptReviewed reverseReceipt confirmReversal retryReversal", // receipts
  "setRepoGithubIdentity", // repo-github-identity
  "putRepoPairing deleteRepoPairing", // repoPairing
  "runRepoPreflight", // repoPreflight
  "createRepoTwinOnMachine setRepoTwinPaths adoptRepoTwinPlan pauseRepoTwin resumeRepoTwin checkRepoTwinAgain approveRepoTwinRules setRepoTwinMode", // repoTwins
  "mergeRepoTwinPr bringRepoTwinIssue removeRepoTwin", // repoTwins
  "patchRepoSettings", // repos
  "patchRole", // roles
  "approveSubItem cancelRun cancelWorkItem retryRun approveWorkItem", // run-actions
  "requestRunHandoff cancelRunHandoff", // run-handoff
  "putRunLimits", // run-limits
  "resetRunnerConcurrency putRunnerConcurrency", // runner-concurrency
  "putRepoRunnerRouting putWorkItemRunnerRouting", // runner-routing
  "lookupRunnerDeviceCode approveRunnerDeviceCode denyRunnerDeviceCode", // runnerDevice
  "keepPublicBranch replacePublicBranch releasePublicBranch createSetupRequest withdrawSetupRequest markSetupRequestDone", // setupRequests
  "requestSitePreview", // sitePreview
  "createSiteSetupCheckout createSiteSyncCheckout cancelSiteSync", // sitekitBilling
  "attestSiteClaim approveSiteVersion", // sites
  "reapproveWorkItem", // subItemApprovals
  "createToken revokeMyTokens deleteToken", // tokens
  "connectVercel startVercelSignIn rotateVercelConnection disconnectVercel", // vercel-connection
  "putRepoVerifySettings", // verify-settings
  "generateWallpaper", // wallpapers
  "createWebhookEndpoint updateWebhookEndpoint deleteWebhookEndpoint rotateWebhookEndpointSecret testWebhookEndpoint redeliverWebhookDelivery", // webhook-endpoints
  "requestChangesWorkItem respecWorkItem backToDiscussionWorkItem checkWorkItemAgain treatWorkItemAsFeature retryPushWorkItem openPrWorkItem", // work-item-actions
  "removeFromQueueWorkItem queueAgainWorkItem verifyAgainWorkItem", // work-item-actions
  "judgeVerifyPointWorkItem fileVerifyJudgementBugWorkItem", // work-item-actions: a check never answers for the person
  "openWorkItemGithubIssue", // work-item-issue: writes to the person's repository
];

/**
 * The writes a check may make where saves are on: the ones our own app's journeys need and nothing near an approval, money, a
 * merge, a deploy or a secret. Each has a target check in verifyTargets.ts. A new write route belongs on this list only if the
 * database can put its change back and it reaches nothing outside the database; say why beside it.
 */
const REVERSIBLE = [
  "deleteWallpaper", // wallpapers: the check's own practice picture only
  "putContextRule deleteContextRule", // context-rules: an exclude on the check's own practice item only, which no run reads
  "dismissAccountNotice", // account-notices: the person's own notice
  "createDiscussion reviseDiscussion postComment editComment deleteComment", // discussions: the run's own, for an item of its own
  "closeWorkItem reopenWorkItem", // work-item-actions: items the run made
  "setWorkItemPriority", // work-item-priority: the check's own practice cards only; the database refuses a priority or place change on any other row (1263)
  "putOnboardingTrack", // onboarding: a track not chosen yet
  "setInterviewSettings", // interview-sessions: the account's one switch
  "startInterviewSession answerInterviewQuestion", // interview-sessions: from no setup, and only the run's own interview is answered
];

// ---- Operations named by method and path instead of by operationId. A guard over the stored machine keys reads every source
// file for the functions that handle them, and these four operations carry those functions' names, so they are written by path.
const REFUSE_BY_PATH = [
  "POST,DELETE /api/v1/machine-credentials/hetzner",
  "POST,DELETE /api/v1/machine-credentials/scaleway",
];

// ---- Route files and pages under apps/web/app, as "METHOD[,METHOD] /path" with the folder names Next uses (a page is a
// GET; a route group folder is not part of the path). The catch-all `/api/v1/[...path]` is not here: it dispatches the
// operations above. ----

const FILE_ALLOW_READ = [
  "GET /.well-known/jwks.json", "GET /api/branding/partner", "GET /api/branding", "GET /api/health", "GET /api/machines", "GET /api/mode",
  "GET /api/runners/approvals", "GET /api/runners/repos/[id]/execution-mode", "GET /api/runners/repos/[id]/plan-approval-dial",
  "GET /api/runners/repos/[id]/sandbox-allowances", "GET /api/runners/repos/picker", "GET /api/runners", "GET /api/shell/session", "GET /api/system/mode",
  "GET /api/v1/apps/[id]/backend/machines", "GET /api/v1/apps/[id]/backend", "GET /api/v1/engine/repos/[id]/layout",
  "GET /api/v1/engine/repos/[id]/update/auto", "GET /api/v1/events", "GET /api/v1/openapi.json",
  "GET /api/v1/runs/[id]/events", "GET /api/v1/runs/export", "GET /api/v1/setups/[id]/draft", "GET /api/v1/setups/[id]/install/summary",
  "GET /api/v1/setups/[id]/layout", "GET /install.sh", "GET /", "GET /usercontent/[[...path]]",
  "GET /privacy", "GET /publisher-terms", "GET /site-kit", "GET /terms", // public pages: no account data
];
const FILE_REFUSE_READ = [
  "GET /api/shell/verify-refused",
  "GET /api/%5Ffake/hetzner/[...path]", "GET /api/%5Ffake/scaleway/[...path]", "GET /api/auth/github/callback", "GET /api/auth/github",
  "GET /api/auth/test/callback", "GET /api/cron/api-sweep", "GET /api/cron/branch-cleanup", "GET /api/cron/compute-settle-sweep",
  "GET /api/cron/handoff-sweep", "GET /api/cron/invariant-sweep", "GET /api/cron/merge-queue-sweep", "GET /api/cron/proposal-verify-sweep",
  "GET /api/cron/reconcile", "GET /api/cron/run-action-sweep", "GET /api/cron/runner-sweeper", "GET /api/cron/setup-request-check",
  "GET /api/cron/stage-resume-sweep", "GET /api/gh-proxy/[...path]", "GET /api/github/create-repo/callback", "GET /api/github/install/[kind]/callback",
  "GET /api/internal/errors/digest", "GET /api/internal/reconcile/release", "GET /api/runner/engine/dials",
  "GET /api/runner/machine-job/[job_id]/carry/chunk/[index]", "GET /api/runner/machine-login/[request_id]/code", "GET /api/runner/memory-sync",
  "GET /api/runner/setup/[setup_id]/plan", "GET /api/runner/wake", "GET /api/runners/[id]/claude-login", "GET /api/runners/[id]/gh-login",
  "GET /api/runners/provisioning-tokens", "GET /api/v1/apps/[id]/backend/secrets", "GET /api/v1/assistant/messages",
  "GET /api/vercel-connection/callback",
  // Settles a finished update and can have the engine on the owner's machine restarted.
  "GET /api/v1/engine/repos/[id]/update/merge",
  // The page where a person types the code that links a machine to the account.
  "GET /link",
];
const FILE_ALLOW_UNSAVED = [
  "POST /api/csp-report", "POST /api/rum", "POST /api/shell/session",
];
const FILE_REFUSE = [
  "POST,PUT,PATCH,DELETE,OPTIONS /api/shell/verify-refused",
  "POST,PUT,DELETE /api/%5Ffake/hetzner/[...path]", "POST,PUT,DELETE /api/%5Ffake/scaleway/[...path]", "POST /api/auth/invitations/accept",
  "POST /api/auth/signout", "POST /api/cron/api-sweep", "POST /api/cron/proposal-verify-sweep", "POST /api/cron/stage-resume-sweep",
  "HEAD,POST,PUT,PATCH,DELETE /api/gh-proxy/[...path]", "POST /api/github/webhook", "POST /api/internal/reconcile/release",
  "POST /api/internal/run-actions/kick", "POST /api/machine-boot/report", "POST /api/runner/app-backend/desired",
  "POST /api/runner/app-backend/installs/[id]/state", "POST /api/runner/app-backend/jobs/[job_id]/file",
  "POST /api/runner/app-backend/jobs/[job_id]/secrets", "POST /api/runner/app-publish", "POST /api/runner/app-relay/calls/[id]/answer",
  "POST /api/runner/app-relay/claim", "POST /api/runner/claim", "POST /api/runner/deploy-order-claim", "POST /api/runner/deploy-order-report",
  "POST /api/runner/device/poll", "POST /api/runner/device/start", "POST /api/runner/engine/code-push-token", "POST /api/runner/engine/commands/[id]/ack",
  "POST /api/runner/engine/commands/pull", "POST /api/runner/engine/decide", "POST /api/runner/engine/events", "POST /api/runner/engine/repo-token-stop",
  "POST /api/runner/engine/repo-token", "POST /api/runner/git-ticket", "POST /api/runner/github-identity", "POST /api/runner/heartbeat",
  "POST /api/runner/hello", "POST /api/runner/machine-job/[job_id]/carry/begin", "PUT /api/runner/machine-job/[job_id]/carry/chunk/[index]",
  "POST /api/runner/machine-job/[job_id]/carry/fail", "POST /api/runner/machine-job/[job_id]/carry/imported",
  "POST /api/runner/machine-job/[job_id]/carry/seal", "POST /api/runner/machine-job/[job_id]/progress",
  "POST /api/runner/machine-job/[job_id]/twin-create-progress", "POST /api/runner/machine-job/claim",
  "POST /api/runner/machine-login/[request_id]/gh-report", "POST /api/runner/machine-login/[request_id]/report", "POST /api/runner/memory-proposals",
  "POST /api/runner/memory-sync", "POST /api/runner/plane-merge-claim", "POST /api/runner/plane-merge-report", "POST /api/runner/plane-merge-verify",
  "POST /api/runner/plane-push-pairing", "POST /api/runner/plane-push-report", "POST /api/runner/plane-push-token", "POST /api/runner/register",
  "POST /api/runner/revoke", "POST /api/runner/runs/[id]/done", "POST /api/runner/runs/[id]/events", "POST /api/runner/setup/[setup_id]/progress",
  "POST /api/runner/setup/[setup_id]/push-token", "POST /api/runners/[id]/check", "POST /api/runners/[id]/claude-login/cancel",
  "POST /api/runners/[id]/claude-login/code", "POST /api/runners/[id]/claude-login", "POST /api/runners/[id]/claude-logout",
  "POST /api/runners/[id]/drain", "POST /api/runners/[id]/gh-login/cancel", "POST /api/runners/[id]/gh-login", "POST /api/runners/[id]/gh-logout",
  "POST /api/runners/[id]/labels", "POST /api/runners/[id]/pause", "POST /api/runners/[id]/plan-consent", "POST /api/runners/[id]/rank",
  "POST /api/runners/[id]/remove", "POST /api/runners/[id]/rename", "POST /api/runners/[id]/repos", "POST /api/runners/[id]/resume",
  "POST /api/runners/[id]/revoke", "POST /api/runners/[id]/sandbox-commands", "DELETE /api/runners/provisioning-tokens/[id]",
  "POST /api/runners/provisioning-tokens", "POST /api/runners/registration-codes", "POST /api/runners/repos/[id]/execution-mode",
  "POST /api/runners/repos/[id]/move", "POST /api/runners/repos/[id]/place", "PUT /api/runners/repos/[id]/plan-approval-dial",
  "POST /api/runners/repos/[id]/remove", "PUT /api/runners/repos/[id]/sandbox-allowances", "POST /api/runners/repos/[id]/switch",
  "POST /api/runners/revoke-all", "POST /api/runners/runs/[id]/approve", "POST /api/shell/app-ticket", "POST /api/stripe/webhook",
  "POST /api/v1/account/export", "POST /api/v1/account/wallpapers/generate", "POST /api/v1/apps/[id]/backend/delete",
  "POST /api/v1/apps/[id]/backend/secrets", "POST /api/v1/apps/[id]/backend/start", "POST /api/v1/apps/[id]/backend/stop",
  "POST,PUT,PATCH,DELETE,OPTIONS,HEAD /api/v1/assistant/messages", "POST /api/v1/engine/repos/[id]/carry/abandon",
  "POST /api/v1/engine/repos/[id]/carry/retry", "POST /api/v1/engine/repos/[id]/migrate-layout", "POST /api/v1/engine/repos/[id]/retry-stop",
  "POST /api/v1/engine/repos/[id]/start", "PUT /api/v1/engine/repos/[id]/update/auto", "POST /api/v1/engine/repos/[id]/update/merge",
  "POST /api/v1/engine/repos/[id]/update", "POST,PUT,PATCH,DELETE,OPTIONS,HEAD /api/v1/events", "POST /api/v1/memory/repos/[id]/restore",
  "POST /api/v1/repos/[id]/plan-imports", "POST,PUT,PATCH,DELETE,OPTIONS,HEAD /api/v1/runs/[id]/events", "POST /api/v1/runs/[id]/handoff",
  "POST /api/v1/setups/[id]/adopt-engine", "POST /api/v1/setups/[id]/draft/[action]", "PUT /api/v1/setups/[id]/draft",
  "POST /api/v1/setups/[id]/finish/retry", "POST /api/v1/setups/[id]/install/merge", "POST /api/v1/setups/[id]/install/retry",
  "POST /api/v1/setups/[id]/survey/retry", "POST /api/v1/setups/[id]/survey/start",
];

function table(groups: readonly (readonly [VerifyClass, readonly string[]])[], keysOf: (line: string) => string[]): ReadonlyMap<string, VerifyClass> {
  const out = new Map<string, VerifyClass>();
  for (const [cls, lines] of groups) {
    for (const key of lines.flatMap(keysOf)) {
      if (out.has(key)) throw new Error(`verifyClasses: ${key} is listed twice`);
      out.set(key, cls);
    }
  }
  return out;
}

const byPath = (line: string): string[] => {
  const [methods, path] = line.split(" ") as [string, string];
  return methods.split(",").map((method) => `${method} ${path}`);
};

/**
 * By operationId, and for the few above by "METHOD /path". Read it through `verifyClassOfOperation`, which looks a route up
 * under both, so this map and the lookup cannot disagree.
 */
export const VERIFY_OPERATION_CLASSES: ReadonlyMap<string, VerifyClass> = new Map([
  ...table([["allow_read", ALLOW_READ], ["refuse_read", REFUSE_READ], ["reversible", REVERSIBLE], ["refuse", REFUSE]], (line) => line.split(" ")),
  ...table([["refuse", REFUSE_BY_PATH]], byPath),
]);

export const VERIFY_ROUTE_FILE_CLASSES = table(
  [["allow_read", FILE_ALLOW_READ], ["refuse_read", FILE_REFUSE_READ], ["allow_unsaved", FILE_ALLOW_UNSAVED], ["refuse", FILE_REFUSE]],
  byPath,
);

/** A registry route as the dispatcher holds it: its operationId, method and `/api/v1/x/{id}` path. */
export interface VerifyRoute {
  operationId: string;
  method: string;
  path: string;
}

/**
 * The class of one `/api/v1` route: the only way to read `VERIFY_OPERATION_CLASSES`. Unlisted is `refuse`. A route listed
 * both by id and by path throws, whatever the two classes say.
 */
export function verifyClassOfOperation(route: VerifyRoute, classes: ReadonlyMap<string, VerifyClass> = VERIFY_OPERATION_CLASSES): VerifyClass {
  const byId = classes.get(route.operationId);
  const atPath = classes.get(`${route.method} ${route.path.replace(/\{(\w+)\}/g, "[$1]")}`);
  if (byId !== undefined && atPath !== undefined) throw new Error(`verifyClasses: ${route.operationId} is listed by id and by path`);
  return byId ?? atPath ?? "refuse";
}

/** The class of one method on one route file (`/api/runners/[id]/drain`). Unlisted is `refuse`. */
export function verifyClassOfRouteFile(method: string, path: string): VerifyClass {
  return VERIFY_ROUTE_FILE_CLASSES.get(`${method} ${path}`) ?? "refuse";
}

const FILE_PATTERNS = [...VERIFY_ROUTE_FILE_CLASSES.keys()].map((key) => {
  const [method, path] = key.split(" ") as [string, string];
  const segments = path.split("/").map((part) => (/^\[\[?\.\.\./.test(part) ? ".+" : /^\[.+\]$/.test(part) ? "[^/]+" : part.replaceAll(".", "\\.")));
  return { key, method, pattern: new RegExp(`^${segments.join("/")}$`), parameters: path.split("[").length - 1 };
});

/** The route file a request's method and path belong to (a literal folder wins over a parameter), as its list key; undefined for none. */
export function verifyRouteFileOf(method: string, pathname: string): string | undefined {
  return FILE_PATTERNS.filter((f) => f.method === method && f.pattern.test(pathname)).sort((a, b) => a.parameters - b.parameters)[0]?.key;
}

/** What only a request shows, refused whatever the route: an OPTIONS, a protocol upgrade (WebSocket) or a generated workflow endpoint. Returns the name it is recorded under. */
export function verifyRefusesTransport(method: string, pathname: string, upgrade: string | null): string | null {
  if (upgrade !== null) return "(upgrade)";
  if (method.toUpperCase() === "OPTIONS") return "(options)";
  return /^\/\.well-known\/workflow(\/|$)/i.test(pathname) ? "(workflow)" : null;
}

/**
 * Whether a check may save at all. Off unless this is staging (both markers, as for signing a session) AND the setting says so:
 * a production deployment stays closed even with the setting on. Read on every call.
 */
export function verifySavesOn(env: Record<string, string | undefined> = process.env): boolean {
  return env.FX_DEPLOY_KIND === "staging" && env.FX_DEPLOY_ENV === "staging" && env.FX_VERIFY_SAVES === "1";
}

/**
 * The ONE place a class is turned into yes or no, called once the request's route is known: a matched `/api/v1` operation, or a route
 * file's list key (`verifyRouteFileOf`). No route, no class and a class this does not name are all refused. A HEAD runs its route's GET,
 * so it is allowed only where that GET is an allowed read.
 */
export function verifyAllowsRequest(method: string, target: VerifyRoute | { fileKey: string | undefined }): boolean {
  const asked = method.toUpperCase();
  if (asked === "OPTIONS") return false;
  const cls = "operationId" in target ? verifyClassOfOperation(target) : VERIFY_ROUTE_FILE_CLASSES.get(target.fileKey ?? "");
  if (cls === "allow_read") return asked === "GET" || asked === "HEAD";
  if (cls === "reversible") return "operationId" in target && asked !== "HEAD" && asked !== "GET" && verifySavesOn();
  return cls === "allow_unsaved" && asked !== "HEAD";
}
