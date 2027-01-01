import type { Target } from "@fx/features/src/surfaceClassification.js";
import type { SurfaceKey } from "@fx/features/src/surfaces.js";

/**
 * Which product surface each `/api/v1` operation belongs to (D#893). This is
 * the one file the dispatcher's surface gate reads, so the many route
 * modules are not touched when a surface is turned on or off.
 *
 * Reading the values (the same classes `surfaceClassification.ts` uses):
 *   - a surface key: refused with 404 `surface_off` while that surface is off
 *     for the caller's account;
 *   - `engine`: the engine product alone; its surface cannot be turned off,
 *     so these are always reachable;
 *   - `always`: what every product shares (the account, the audit log, the
 *     model key, repos, billing portal, event reads, connecting a runner).
 *     Always reachable. A few of them also have cloud-only behaviour that depends
 *     on the request body; those are decided by `bodySurface` below.
 *
 * Fail closed: an operation that is not in this map is refused, never
 * allowed. `test/routeSurfaces.test.ts` fails when a registry operation has
 * no entry here (or an entry names an operation that no longer exists), so
 * a new route cannot ship unclassified. Per module, the classes follow
 * `API_MODULES` in `@fx/features`; the only deliberate differences are
 * named in `PER_OPERATION_OVERRIDES` and are checked by the same test.
 *
 * Gate starts, never finishes: this map only decides whether a call may
 * begin. Turning a surface off never strands work already in flight.
 */
export const OPERATION_SURFACES: Readonly<Record<string, Target>> = {
  // engine (engine)
  deleteEngineData: "engine",
  getEngineSettings: "engine",
  getEngineStats: "engine",
  getEngineUsage: "engine",
  listEngineAgents: "engine",
  listEngineAsks: "engine",
  listEngineGates: "engine",
  listEngineLanes: "engine",
  listEngineLog: "engine",
  listEngineRepos: "engine",
  getEngineRepo: "engine",
  listEngineTimeline: "engine",
  setEngineSettings: "engine",
  // engine-bridge-connect (engine)
  connectEngineBridge: "engine",
  disconnectEngineBridge: "engine",
  getEngineBridgeConnect: "engine",
  // engine-commands (engine)
  cancelEngineCommand: "engine",
  issueEngineCommand: "engine",
  listEngineCommands: "engine",
  // engine-decisions (engine)
  answerEngineDecision: "engine",
  // engine-halt (engine)
  clearEngineRepoHalt: "engine",
  haltEngineRepo: "engine",
  // notification-preferences (engine)
  getEngineNotificationPreferences: "engine",
  setEngineNotificationPreferences: "engine",
  // engine-watch (engine)
  stopWatchingEngineRepo: "engine",
  watchEngineRepo: "engine",
  // enginePlan (engine)
  getEngineRepoPlan: "engine",
  // interview-gap (engine)
  checkInterviewUpload: "engine",
  fillInterviewGaps: "engine",
  // interview-sessions (engine)
  abandonInterviewSession: "engine",
  acceptInterviewSignal: "engine",
  answerInterviewQuestion: "engine",
  clearInterviewAnswer: "engine",
  editInterviewAnswer: "engine",
  finishInterviewSession: "engine",
  getInterviewPrd: "engine",
  getInterviewQuestion: "engine",
  getInterviewSession: "engine",
  getInterviewSettings: "engine",
  listInterviewManifests: "engine",
  listInterviewSessions: "engine",
  markInterviewNotSure: "engine",
  setInterviewSettings: "engine",
  skipInterviewQuestion: "engine",
  startInterviewSession: "engine",
  // interview-signals (engine)
  getInterviewRepoSignals: "engine",
  // interview-turn (engine)
  checkInterviewSection: "engine",
  // apps (apps)
  approveAppVersion: "apps",
  deleteApp: "apps",
  getAppModelLimits: "apps",
  installApp: "apps",
  listAppAudit: "apps",
  listApps: "apps",
  rejectAppVersion: "apps",
  revokeAppScope: "apps",
  setAppModelLimits: "apps",
  uninstallApp: "apps",
  // machine-credential (machines)
  connectHetznerCredential: "machines",
  getHetznerCredential: "machines",
  removeHetznerCredential: "machines",
  // machine-credential-scaleway (machines)
  connectScalewayCredential: "machines",
  getScalewayCredential: "machines",
  removeScalewayCredential: "machines",
  // machine-park (machines)
  cancelHetznerServerPark: "machines",
  parkHetznerServer: "machines",
  retryHetznerServerPark: "machines",
  // machine-licences (machines)
  createMachineLicenceCheckout: "machines",
  createMachineLicenceInstallation: "machines",
  listMachineLicences: "machines",
  // machine-servers (machines)
  cancelParkedHetznerServerStart: "machines",
  createHetznerServer: "machines",
  deleteHetznerServer: "machines",
  deleteHetznerServerWithProject: "machines",
  deleteOrphanedServer: "machines",
  getHetznerCatalog: "machines",
  getHetznerServer: "machines",
  keepOrphanedServer: "machines",
  retryServerPublicAddress: "machines",
  listHetznerServers: "machines",
  quoteHetznerServer: "machines",
  rebootHetznerServer: "machines",
  retryParkedHetznerServerStart: "machines",
  startParkedHetznerServer: "machines",
  // machine-ssh-keys (machines)
  addHetznerSshKey: "machines",
  deleteHetznerSshKey: "machines",
  listHetznerSshKeys: "machines",
  // new-project-interview (engine)
  startNewProjectInterview: "engine",
  // repo-github-identity (engine)
  getRepoGithubIdentity: "engine",
  setRepoGithubIdentity: "engine",
  // repoPreflight (engine)
  runRepoPreflight: "engine",
  // repoTwins (engine)
  adoptRepoTwinPlan: "engine",
  approveRepoTwinRules: "engine",
  bringRepoTwinIssue: "engine",
  checkRepoTwinAgain: "engine",
  createRepoTwinOnMachine: "engine",
  getRepoTwinCreate: "engine",
  setRepoTwinMode: "engine",
  getRepoTwin: "engine",
  getRepoTwinPaths: "engine",
  listRepoTwinIssues: "engine",
  mergeRepoTwinPr: "engine",
  pauseRepoTwin: "engine",
  removeRepoTwin: "engine",
  resumeRepoTwin: "engine",
  setRepoTwinPaths: "engine",
  // runnerDevice (shared: connecting a runner with a device code serves the pipeline as much as the engine)
  approveRunnerDeviceCode: "always",
  denyRunnerDeviceCode: "always",
  lookupRunnerDeviceCode: "always",
  // account (always)
  cancelAccountDeletion: "always",
  disconnectAllAccount: "always",
  exportAccountData: "always",
  requestAccountDeletion: "always",
  generateWallpaper: "always",
  listWallpapers: "always",
  getWallpaperImage: "always",
  deleteWallpaper: "always",
  getAccount: "always",
  listAccountNotices: "always",
  dismissAccountNotice: "always",
  pauseAccount: "always",
  resumeAccount: "always",
  updateAccountSettings: "always",
  // app-bridge (apps)
  callAppBridge: "apps",
  confirmAppEngineCommand: "apps",
  listAppBridgeCalls: "apps",
  // audit-log (always)
  listAuditLog: "always",
  // billing (always)
  createCheckoutSession: "always",
  createPortalSession: "always",
  getBudgets: "hosted_plans",
  getEngineBilling: "always",
  getMachineSpend: "always",
  getUsage: "always",
  setEngineQuantity: "always",
  updateBudgets: "hosted_plans",
  // events (always)
  listEvents: "always",
  listRunEvents: "always",
  // github (always)
  createRepoIntent: "always",
  getInstallUrl: "always",
  resyncGithubRepos: "always",
  // model-connection (always)
  deleteModelConnection: "always",
  getModelConnection: "always",
  putModelConnection: "always",
  testModelConnection: "always",
  // onboarding (always)
  getOnboarding: "always",
  getOnboardingPreview: "pipeline",
  putOnboardingTrack: "always",
  requestPreview: "pipeline",
  // repos (always)
  getRepo: "always",
  getRepoSettings: "always",
  listRepos: "always",
  patchRepoSettings: "always",
  // runs (always)
  getRun: "always",
  listRuns: "always",
  exportRuns: "always",
  // action-rules (pipeline)
  appendActionAccountRules: "pipeline",
  appendActionRepoRules: "pipeline",
  getActionAccountRules: "pipeline",
  getActionRepoRules: "pipeline",
  rollbackActionAccountRules: "pipeline",
  rollbackActionRepoRules: "pipeline",
  // ask-settings (pipeline)
  getAskSettings: "pipeline",
  setAskSetting: "pipeline",
  // assistant (assistant)
  approveAssistantLink: "assistant",
  mintAssistantToken: "assistant",
  pollAssistantLink: "assistant",
  sendAssistantMessage: "assistant",
  startAssistantLink: "assistant",
  // build-concurrency (pipeline)
  getAccountBuildConcurrency: "pipeline",
  getAccountBuildConcurrencyHistory: "pipeline",
  getRepoBuildConcurrency: "pipeline",
  getRepoBuildConcurrencyHistory: "pipeline",
  previewAccountBuildConcurrency: "pipeline",
  previewRepoBuildConcurrency: "pipeline",
  putAccountBuildConcurrency: "pipeline",
  putRepoBuildConcurrency: "pipeline",
  // context-rules (pipeline)
  deleteContextRule: "pipeline",
  listContextRules: "pipeline",
  putContextRule: "pipeline",
  // context-settings (pipeline)
  getRepoContextSettings: "pipeline",
  getWorkItemContextBudget: "pipeline",
  putRepoContextSettings: "pipeline",
  putRepoRoleContextBudget: "pipeline",
  putWorkItemContextBudget: "pipeline",
  // corrections (pipeline)
  acceptCorrection: "pipeline",
  createCorrection: "pipeline",
  listCorrections: "pipeline",
  rejectCorrection: "pipeline",
  // decision-settings (pipeline)
  applyDecisionPreset: "pipeline",
  getDecisionSettings: "pipeline",
  previewDecisionPreset: "pipeline",
  resetDecisionDials: "pipeline",
  setDecisionDial: "pipeline",
  // decisionAsks (pipeline)
  answerDecisionAsk: "pipeline",
  listDecisionAsks: "pipeline",
  // discovery (pipeline)
  getDiscoverySetting: "pipeline",
  setDiscoverySetting: "pipeline",
  // discussions (pipeline)
  createDiscussion: "pipeline",
  deleteComment: "pipeline",
  editComment: "pipeline",
  getDiscussion: "pipeline",
  listComments: "pipeline",
  listDiscussions: "pipeline",
  patchDiscussion: "pipeline",
  postComment: "pipeline",
  reviseDiscussion: "pipeline",
  // envelope-settings (pipeline)
  getAutostartEnvelope: "pipeline",
  getEnvelopeMargin: "pipeline",
  putAutostartEnvelope: "pipeline",
  putEnvelope: "pipeline",
  putEnvelopeMargin: "pipeline",
  // followUps (pipeline)
  getFollowUpSetting: "pipeline",
  listWorkItemFollowUps: "pipeline",
  makeFollowUpItem: "pipeline",
  setFollowUpSetting: "pipeline",
  // memory (memory)
  decideMemory: "memory",
  decideMemoryBatch: "memory",
  deleteMemory: "memory",
  editMemory: "memory",
  exportMemory: "memory",
  getMemoryHistory: "memory",
  getMemoryPendingCounts: "memory",
  getMemoryQueue: "memory",
  getMemorySyncStatus: "memory",
  keepMemoryRemovedOnServer: "memory",
  listMemory: "memory",
  listMemoryRuns: "memory",
  openMemoryCard: "memory",
  restoreMemory: "memory",
  restorePreviousMemory: "memory",
  revertMemory: "memory",
  // mergeReady (pipeline)
  listMergeReady: "pipeline",
  // plan (pipeline)
  getLatestPlanImport: "pipeline",
  getRepoPlan: "pipeline",
  removeRepoPlan: "pipeline",
  startPlanImport: "pipeline",
  // planWriteback (pipeline)
  getPlanWritebackSetting: "pipeline",
  setPlanWritebackSetting: "pipeline",
  // proposal-envelopes (pipeline)
  approveProposalBatch: "pipeline",
  estimateProposals: "pipeline",
  // proposals (pipeline)
  approveProposal: "pipeline",
  getProposal: "pipeline",
  listProposals: "pipeline",
  rejectProposal: "pipeline",
  restoreProposal: "pipeline",
  withdrawProposalApproval: "pipeline",
  // receipts (pipeline)
  confirmReversal: "pipeline",
  listWorkItemReceipts: "pipeline",
  markReceiptReviewed: "pipeline",
  retryReversal: "pipeline",
  reverseReceipt: "pipeline",
  // repoPairing (pipeline)
  deleteRepoPairing: "pipeline",
  getRepoPairing: "pipeline",
  listPairingCandidates: "pipeline",
  putRepoPairing: "pipeline",
  // roles (pipeline)
  listRoles: "pipeline",
  patchRole: "pipeline",
  // run-actions (pipeline)
  approveWorkItem: "pipeline",
  cancelRun: "pipeline",
  cancelWorkItem: "pipeline",
  getRunAction: "pipeline",
  retryRun: "pipeline",
  // run-context (pipeline)
  getRunContext: "pipeline",
  // run-handoff (pipeline)
  cancelRunHandoff: "pipeline",
  requestRunHandoff: "pipeline",
  // run-insight (pipeline)
  getRunInsight: "pipeline",
  // run-limits (pipeline)
  getRunLimits: "pipeline",
  putRunLimits: "pipeline",
  // runEventsExport (pipeline)
  exportRunEvents: "pipeline",
  // runner-concurrency (pipeline)
  getRunnerConcurrency: "pipeline",
  putRunnerConcurrency: "pipeline",
  resetRunnerConcurrency: "pipeline",
  // runner-routing (pipeline)
  putRepoRunnerRouting: "pipeline",
  putWorkItemRunnerRouting: "pipeline",
  // setupRequests (pipeline)
  createSetupRequest: "pipeline",
  getSetupRequest: "pipeline",
  keepPublicBranch: "pipeline",
  listSetupRequests: "pipeline",
  markSetupRequestDone: "pipeline",
  releasePublicBranch: "pipeline",
  replacePublicBranch: "pipeline",
  withdrawSetupRequest: "pipeline",
  // sitePreview (sitekit)
  getSitePreview: "sitekit",
  getSitePreviewRender: "sitekit",
  requestSitePreview: "sitekit",
  // sitekitBilling (sitekit)
  cancelSiteSync: "sitekit",
  createSiteSetupCheckout: "sitekit",
  createSiteSyncCheckout: "sitekit",
  getSiteBilling: "sitekit",
  listSites: "sitekit",
  // sites (sitekit)
  approveSiteVersion: "sitekit",
  attestSiteClaim: "sitekit",
  getSiteVersionReview: "sitekit",
  listSiteVersions: "sitekit",
  // stalledItems (pipeline)
  listStalledItems: "pipeline",
  // stats (pipeline)
  getStats: "pipeline",
  getWorkItemTimeline: "pipeline",
  // subItemApprovals (pipeline)
  approveSubItem: "pipeline",
  reapproveWorkItem: "pipeline",
  // tokens (developer_api)
  createToken: "developer_api",
  deleteToken: "developer_api",
  listTokens: "developer_api",
  revokeMyTokens: "developer_api",
  // vercel-connection (vercel)
  connectVercel: "vercel",
  disconnectVercel: "vercel",
  getVercelConnection: "vercel",
  getVercelConnectionDetails: "vercel",
  rotateVercelConnection: "vercel",
  startVercelSignIn: "vercel",
  // verify-settings (pipeline)
  getRepoVerifySettings: "pipeline",
  putRepoVerifySettings: "pipeline",
  // verifySignIn (pipeline)
  listVerifySignInNeeds: "pipeline",
  // webhook-endpoints (developer_api)
  createWebhookEndpoint: "developer_api",
  deleteWebhookEndpoint: "developer_api",
  getWebhookEndpoint: "developer_api",
  listWebhookDeliveries: "developer_api",
  listWebhookEndpoints: "developer_api",
  redeliverWebhookDelivery: "developer_api",
  rotateWebhookEndpointSecret: "developer_api",
  testWebhookEndpoint: "developer_api",
  updateWebhookEndpoint: "developer_api",
  // work-item-actions (pipeline)
  backToDiscussionWorkItem: "pipeline",
  checkWorkItemAgain: "pipeline",
  closeWorkItem: "pipeline",
  openPrWorkItem: "pipeline",
  queueAgainWorkItem: "pipeline",
  removeFromQueueWorkItem: "pipeline",
  reopenWorkItem: "pipeline",
  requestChangesWorkItem: "pipeline",
  respecWorkItem: "pipeline",
  retryPushWorkItem: "pipeline",
  treatWorkItemAsFeature: "pipeline",
  verifyAgainWorkItem: "pipeline",
  judgeVerifyPointWorkItem: "pipeline",
  fileVerifyJudgementBugWorkItem: "pipeline",
  // work-item-activity (pipeline)
  getWorkItemActivity: "pipeline",
  getWorkItemVerifyAttempt: "pipeline",
  // work-item-priority (pipeline)
  setWorkItemPriority: "pipeline",
  // work-item-issue (pipeline)
  getWorkItemGithubIssue: "pipeline",
  openWorkItemGithubIssue: "pipeline",
  // labs (labs)
  runVisualQaProbe: "labs",
  // work-items (pipeline)
  getWorkItem: "pipeline",
  listWorkItems: "pipeline",
};

/**
 * Operations inside an `always` module that belong to a narrower surface than
 * their module. Each is a decision of its own: the budgets read and write are
 * the hosted-plan budgets (`model-and-compute-budgets` in the plan
 * classification), and the onboarding preview is the pipeline track's preview run.
 */
export const PER_OPERATION_OVERRIDES: Readonly<Record<string, SurfaceKey>> = {
  getBudgets: "hosted_plans",
  updateBudgets: "hosted_plans",
  requestPreview: "pipeline",
  getOnboardingPreview: "pipeline",
};

/** The surface of an operation, or undefined when it is not classified (the caller must then refuse). */
export function surfaceOfOperation(operationId: string): Target | undefined {
  return Object.hasOwn(OPERATION_SURFACES, operationId) ? OPERATION_SURFACES[operationId] : undefined;
}

/**
 * A surface that depends on the request body, checked after the body is
 * validated and before any handler or side effect. Undefined means the body
 * adds no requirement. These two routes are shared with the engine product,
 * so they cannot be gated by route:
 *   - checkout: only `plan: "engine"` stays; every hosted plan needs `hosted_plans`;
 *   - onboarding track choice: `pipeline` needs the pipeline surface.
 * Anything that is not the engine value is treated as the cloud value, so an
 * unexpected body can never open a surface.
 */
export function bodySurface(operationId: string, body: unknown): SurfaceKey | undefined {
  const field = (name: string): unknown => (typeof body === "object" && body !== null ? (body as Record<string, unknown>)[name] : undefined);
  if (operationId === "createCheckoutSession") return field("plan") === "engine" ? undefined : "hosted_plans";
  if (operationId === "putOnboardingTrack") return field("track") === "engine" ? undefined : "pipeline";
  return undefined;
}

interface OpenApiLike {
  paths: Record<string, Record<string, unknown>>;
}

function operationIdOf(item: unknown): string | undefined {
  if (typeof item !== "object" || item === null) return undefined;
  const id = (item as { operationId?: unknown }).operationId;
  return typeof id === "string" ? id : undefined;
}

/**
 * The served API reference minus the operations of surfaces that are off.
 * `flags` is `surfaceFlags()` output. An operation with no classification is
 * hidden (the same refusal the dispatcher applies), a path left with no
 * operation is dropped, and nothing else in the document changes. The
 * checkout and onboarding-track operations stay listed: their engine values
 * are always available.
 */
export function filterOpenApiBySurfaces<T extends OpenApiLike>(doc: T, flags: Readonly<Record<SurfaceKey, boolean>>): T {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [path, item] of Object.entries(doc.paths)) {
    const kept: Record<string, unknown> = {};
    let operations = 0;
    let removed = 0;
    for (const [key, value] of Object.entries(item)) {
      const id = operationIdOf(value);
      if (id === undefined) {
        kept[key] = value;
        continue;
      }
      operations += 1;
      const surface = surfaceOfOperation(id);
      const on = surface === "always" || surface === "engine" || (surface !== undefined && flags[surface] === true);
      if (on) kept[key] = value;
      else removed += 1;
    }
    if (operations === 0 || removed < operations) paths[path] = kept;
  }
  return { ...doc, paths };
}
