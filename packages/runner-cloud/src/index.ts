/** @fx/runner-cloud: the cloud side of the local runner (private). R2a is runner identity; see README.md. */
export { readRepoMachines, type RepoMachine } from "./repoMachine.js";
export * from "./http.js";
export { appBackendSecretsRun, appBackendStateRun } from "./appBackendPull.js";
export { APP_RELAY_ANSWER_BODY_BYTES, appRelayAnswerRun, appRelayClaimRun } from "./appRelayRunner.js";
export { appBackendDesiredFor, appBackendDesiredRun, appBackendDigestFor, appBackendFileRun } from "./appBackendReconcile.js";
export {
  isUsableEd25519Key,
} from "./strictEd25519.js";
export {
  requireRunnerSurface,
  runnerSurfaceOn,
  signedUrl,
  surfaceOffError,
  verifyKeyBoundRequest,
  verifyRunnerRequest,
  verifySelfSignedRequest,
  withRunnerSession,
  type VerifiedRunner,
} from "./verifyRunnerRequest.js";
export {
  CODE_TTL_MINUTES,
  hashRegistrationCode,
  mintRegistrationCode,
  newRegistrationCode,
} from "./registrationCodes.js";
export {
  MAX_OUTSTANDING_PROVISIONING_TOKENS,
  PROVISIONING_TOKEN_DEFAULT_TTL_SECONDS,
  PROVISIONING_TOKEN_MAX_TTL_SECONDS,
  PROVISIONING_TOKEN_PREFIX,
  hashProvisioningToken,
  listProvisioningTokens,
  mintProvisioningToken,
  newProvisioningToken,
  revokeProvisioningToken,
  type ProvisioningTokenEntry,
} from "./provisioningTokens.js";
export {
  REGISTER_PATH,
  registerRunner,
} from "./register.js";
export {
  BOUND_SOURCE_IP_HEADER,
  boundSourceIp,
} from "./boundSourceIp.js";
export {
  NODESOURCE_KEY_FINGERPRINT,
  SERVER_TOKEN_REPO_COUNT,
  SERVER_TOKEN_TTL_SECONDS,
  SCALEWAY_TOKEN_TTL_SECONDS,
  SCALEWAY_STAGE_NAMES,
  STAGE_NAMES,
  HOST_FIREWALL_STAGE,
  MICROVM_STAGE,
  serverTokenTtlSeconds,
  hostFirewallRules,
  type ServerTarget,
  STAGE_DIR,
  USER_DATA_MAX_BYTES,
  BYPASS_ENV_NAME,
  BYPASS_SECRET,
  BOOT_ERROR_CLASS,
  BOOT_REPORT_FILE,
  BWRAP_APPARMOR_DIR,
  BWRAP_APPARMOR_LOADED,
  BWRAP_APPARMOR_PATH,
  BWRAP_APPARMOR_UBUNTU_FILE,
  BWRAP_PROBE,
  BWRAP_APPARMOR_PROFILE,
  BWRAP_APPARMOR_STAGING_FILE,
  BOOT_REPORT_HEADER,
  BOOT_REPORT_PATH,
  BOOT_REPORT_SECRET,
  renderUserData,
  type IssuedServerToken,
  type UserDataInput,
} from "./userData.js";
export {
  KIT_URL,
  NODE_PIN,
  OWNER_CODE_SHA256,
  TAILSCALE_AUTH_KEY,
  WORKSPACES_STAGE_NAMES,
  renderWorkspacesUserData,
  type WorkspacesUserDataInput,
} from "./workspacesUserData.js";
export { hashBootReportSecret, newBootReportSecret } from "./bootReport.js";
export {
  mintServerProvisioningToken,
  type ServerProvisioningToken,
} from "./serverToken.js";
export {
  DEVICE_CODE_KEY_MIN_BYTES,
  DEVICE_START_GLOBAL_PER_HOUR_DEFAULT,
  DEVICE_START_PER_IP_PER_HOUR,
  approveDeviceCode,
  denyDeviceCode,
  ed25519Thumbprint,
  hashDeviceCode,
  hashUserCode,
  lookupDeviceCode,
  newDeviceCode,
  newUserCode,
  pollDevice,
  readDeviceCodeKey,
  readDeviceGlobalLimit,
  startDevice,
} from "./deviceFlow.js";
export {
  REVOKE_PATH,
  revokeAllRunners,
  revokeRunner,
  selfRevokeRunner,
} from "./revoke.js";
export {
  FLEET_SETTING_ACTIONS,
  applyRunnerSetting,
  checkRunner,
  removeRunner,
  setRunnerRepos,
  type FleetSettingAction,
} from "./fleetControls.js";
export {
  RUNNER_CHECK_REPLY_MS,
  checkStatusOf,
  runnerReplyOf,
  type RunnerCheckStatus,
  type RunnerReply,
} from "./runnerReply.js";
export {
  CLAIM_PATH,
  claimRun,
} from "./claim.js";
export {
  HEARTBEAT_PATH,
  heartbeatRun,
} from "./heartbeat.js";
export {
  SANDBOX_COMMAND_LIFE_SECONDS,
  SANDBOX_COMMAND_MAX_OPEN,
  enqueueSandboxCommand,
  exchangeSandboxCommands,
} from "./sandboxCommands.js";
export {
  ENGINE_COMMANDS_PULL_PATH,
  ackEngineCommand,
  engineCommandAckPath,
  pullEngineCommands,
  type EngineCommandSigner,
} from "./engineCommands.js";
export {
  ENGINE_DECIDE_PATH,
  engineDecide,
  parseEngineDecide,
  pgEngineDecidePorts,
  type EngineDecideAuditEntry,
  type EngineDecidePorts,
  type EngineGate,
} from "./engineDecide.js";
export {
  eventsPath,
  ingestEvents,
} from "./ingestEvents.js";
export {
  ENGINE_EVENTS_PATH,
  engineSeqInOrder,
  ingestEngineEvents,
  parseEngineBatch,
  type EngineUsagePort,
  type EngineUsageSubject,
} from "./ingestEngineEvents.js";
export {
  DISPATCH_BASE_KIND,
  branchOf,
  donePath,
  doneRun,
} from "./done.js";
export {
  CHECK_BOUNDS,
  normaliseCheck,
} from "./checkResult.js";
export {
  gitTicketRun,
} from "./gitTicket.js";
export {
  planeMergeClaimRun,
  planeMergeReportRun,
  planeMergeVerifyRun,
  settleAuthorizedOrder,
  type SettleHint,
  type SettleOutcome,
} from "./planeMerge.js";
export {
  DEPLOY_ORDER_ELIGIBLE_SQL,
  deployOrderClaimRun,
  deployOrderReportRun,
  deployOrderWaiting,
} from "./deployOrder.js";
export {
  setupPushTokenRun,
} from "./setupPush.js";
export { engineCodePushTokenRun, engineRepoTokenRun, engineRepoTokenStopRun } from "./engineRepoToken.js";
export { githubIdentityReportRun } from "./githubIdentity.js";
export {
  SEED_DEFAULT_CATEGORY,
  claimSetupFinish,
  completeSetupFinish,
  pickSeedCategory,
  seedDiscussionText,
  teamLogText,
  type SetupFinishClaim,
  type SetupFinishDeps,
  type SetupFinishOutcome,
  type SetupFinishRow,
} from "./setupFinish.js";
export { retryFinish, FINISH_RETRY_SPACING_MS } from "./setupFinishRetry.js";
export {
  installMergeRun,
  installSummaryRun,
} from "./setupInstallMerge.js";
export {
  claimEngineUpdate,
  completeEngineUpdatePr,
  engineUpdateBranch,
  engineUpdatePullRequestText,
  type EngineUpdateClaim,
  type EngineUpdateOutcome,
  type EngineUpdatePrDeps,
} from "./engineUpdatePr.js";
export {
  claimSetupInstall,
  completeSetupInstall,
  installPathRefused,
  installPullRequestText,
  type SetupInstallClaim,
  type SetupInstallDeps,
  type SetupInstallFailure,
  type SetupInstallOutcome,
} from "./setupInstallPr.js";
export {
  stateCarryBeginRun,
  stateCarryChunkPutRun,
  stateCarryChunkTakeRun,
  stateCarryFailRun,
  stateCarryImportedRun,
  stateCarrySealRun,
} from "./stateCarry.js";
export { abandonCarryRoute, readRepoCarries, retryCarryRoute, type RepoCarry } from "./stateCarryPerson.js";
export {
  machineJobClaimRun,
  machineJobProgressRun,
  offeredMachineJobs,
  setupProgressRun,
} from "./machineJob.js";
export {
  ENGINE_SOURCE_REPO,
  buildPlanFile,
  engineTarballUrl,
  issueProjectSetup,
  retryInstall,
  setupPlanRun,
  type IssuedSetupJob,
} from "./setupJobs.js";
export { setupLayoutStateRun, type SetupLayoutState } from "./setupLayoutState.js";
export { adoptExistingEngine, type AdoptedSetup } from "./setupAdopt.js";
export { retryEngineStop } from "./engineStopRetry.js";
export { readEngineBehind, readEngineLayoutOffer, readEngineUpdateCard, updateEngine, type EngineBehind, type EngineLayoutOffer, type EngineUpdateCard, type IssuedEngineUpdate } from "./engineUpdate.js";
export { readAutoApply, readEngineUpdateAuto, runAutoEngineUpdateMerge, setEngineUpdateAuto, type AutoMergeOutcome, type EngineUpdateAutoRead } from "./engineUpdateAuto.js";
export { ENGINE_MERGE_REASONS, assessEngineUpdateMerge, mergeEngineUpdate, readAwaitingEngineUpdate, readEngineUpdateMerge, runEngineUpdateMerge, type EngineMergeAssessment, type EngineMergeOutcome, type EngineMergeReason, type EngineUpdateMergeFacts, type EngineUpdateMergeRead } from "./engineUpdateMerge.js";
export { guardTwinVisibility, type TwinVisibilityGuard } from "./twinVisibility.js";
export { checkTwinSeed, issueTwinSeed, type IssuedTwinSeed, type TwinSeedCheck } from "./twinSeed.js";
export { buildTwinSyncText, checkTwinSync, closeTwinSyncPr, issueTwinSync, openTwinSyncPr, type IssuedTwinSync, type TwinSyncCheck, type TwinSyncClose, type TwinSyncPrOpen } from "./twinSync.js";
export { mergeTwinPr, TwinMergeAuditFailed, TWIN_MERGE_AUDIT_FAILED_STAGE, type TwinMerge } from "./twinMerge.js";
export { bringTwinIssue, listTwinIssues, TwinIssueRecordFailed, TWIN_ISSUE_RECORD_FAILED_STAGE, type TwinIssueBring, type TwinIssueItem, type TwinIssueList } from "./twinIssues.js";
export { checkTwinPublish, closeTwinPublishPr, issueTwinPublish, TWIN_PUBLISH_CLOSE_COMMENT, type IssuedTwinPublish, type TwinPublishCheck, type TwinPublishClose } from "./twinPublish.js";
export {
  moveEngineProject,
  type MovedEngine,
} from "./engineMove.js";
export {
  ENGINE_SESSION_NAME_PREFIX,
  issueEngineSessionDelete,
  issueEngineSessionStart,
  issueEngineSessionStop,
  issueEngineSessionStopWhile,
  issueHaltStopLocked,
  sessionHaltStopper,
  startEngine,
  type EngineStopReason,
  type IssuedSessionJob,
  type StopHold,
  type PersonStopReason,
  type SessionHaltStop,
} from "./engineSession.js";
export { issueMemoryRestore, restoreMemories, type IssuedMemoryRestore } from "./memoryRestore.js";
export { TWIN_CREATE_FAILURE_WORDS, checkTwinCreateReady, eligibleTwinMachines, issueTwinCreate, readTwinCreate, twinCreatePhase, twinCreateProgressRun, type IssuedTwinCreate, type TwinCreateInput, type TwinCreateMachine, type TwinCreateRead, type TwinCreateReady } from "./twinCreate.js";
export { issueAppBackendJob, type AppBackendAction } from "./appBackendJobs.js";
export { appBackendMachines, appBackendStatus, appInstallSecretStatus, setAppInstallSecret } from "./appInstallSecrets.js";
export { cancelGhLogin, ghLoginReportRun, readGhLogin, signOutOfGh, startGhLogin } from "./ghLogin.js";
export {
  cancelClaudeLogin,
  exchangeMachineCommands,
  machineLoginCodeRun,
  machineLoginReportRun,
  readClaudeLogin,
  signOutOfClaude,
  startClaudeLogin,
  submitClaudeLoginCode,
} from "./machineLogin.js";
export {
  draftRoute,
  readDraft,
} from "./planDraft.js";
export {
  retrySurvey,
  startSurvey,
  startSurveyRoute,
  type StartedSurvey,
} from "./surveyJobs.js";
export {
  clampRetryAfter,
  engineLeaseFor,
  runnersTakeEngineLease,
} from "./engineLease.js";
export {
  issueSystemStops,
  type SystemStopDeps,
  type SystemStopPass,
  type SystemStopReason,
  type SystemStopReportError,
  type SystemStopResult,
  type SystemStopScope,
} from "./engineSystemStops.js";
export { engineSessionSpendGuard, type EngineSpendGuardResult } from "./engineSpendGuard.js";
export {
  drainOperateQueue,
  type OperateQueueAction,
  type OperateQueueDeps,
  type OperateQueueOutcome,
  type OperateQueuePass,
  type OperateQueueScope,
} from "./engineOperateQueue.js";
export {
  issueSystemStarts,
  type SystemStartCause,
  type SystemStartDeps,
  type SystemStartPass,
  type SystemStartResult,
  type SystemStartScope,
} from "./engineSystemStarts.js";
export {
  memoryProposalsRun,
} from "./memoryProposals.js";
export { memorySyncRun } from "./memorySync.js";
export { APP_PENDING_REVIEW_PATH, APP_PUBLISHES_PER_HOUR, appPublishRun, pendingUrlFor } from "./appPublish.js";
export {
  PLANE_PUSH_REPORT_CODES,
  planePushPairingRun,
  planePushReportRun,
  planePushTokenRun,
} from "./planePush.js";
export {
  FX_GATE1_DESCRIPTIONS,
  FX_GATE1_LABEL,
  FX_GATE1_STATUS_CONTEXT,
  GATE1_ATTEST_DOCUMENTS,
  GATE1_QUEUE_DOCUMENTS,
  GATE1_STATUS_DOCUMENTS,
  GITHUB_GRAPHQL_DOCUMENTS,
  SETUP_FINISH_DOCUMENTS,
  SETUP_INSTALL_DOCUMENTS,
  LOCAL_ONLY_ALLOWLIST,
  LOCAL_ONLY_REVIEW_STATUS_CONTEXT,
  LocalOnlyGithubError,
  localOnlyGithub,
  localOnlyViolation,
  type GithubClient,
  type GithubGraphqlOperation,
  type LocalOnlyGithub,
  type GithubRequest,
  type GithubResponse,
  type LocalOnlyAllowlistEntry,
} from "./localOnlyGithub.js";
export {
  EngineRemovalError,
  buildEngineRemovalPr,
  type EngineRemovalCode,
  type EngineRemovalInput,
  type EngineRemovalResult,
} from "./engineRemovalPr.js";
export {
  HELLO_PATH,
  protocolVersionSupported,
  runnerHello,
} from "./hello.js";
export {
  WAKE_PATH,
  acceptsWakeJson,
  runnerWake,
  type WakeDeps,
} from "./wake.js";
export {
  RUNNER_SEEN_REFRESH_MS,
  RUNNER_SEEN_TTL_SECONDS,
  RUNNER_WAKE_CACHE_NAMESPACE,
  RUNNER_WAKE_LIVENESS_SECONDS,
  RUNNER_WAKE_SLOT_SECONDS,
  RUNNER_SEEN_WRITER_MAX_ENTRIES,
  runnerSeenKey,
  runnerSeenReader,
  seenValueOf,
  type RunnerSeenReader,
  type RunnerSeenStore,
  runnerSeenWriter,
  type RunnerSeenWriteStore,
  type RunnerSeenWriter,
} from "./wakeSeen.js";
export {
  WAKE_SAFETY_JITTER_SECONDS,
  wakeSafetyRetryAfterSeconds,
  WAKE_KEY_MIN_BYTES,
  configuredWakeKey,
  mintWakeToken,
  readWakeKey,
  verifyWakeToken,
  wakeGrantFor,
  type WakeRunner,
} from "./wakeToken.js";
export {
  ALREADY_FINISHING_REASON,
  ALREADY_PAUSED_REASON,
  NOT_HELD_REASON,
  NOT_YOUR_RUNNER_REASON,
  SET_BY_SOMEONE_ELSE_REASON,
  accountLineOf,
  fleetControlsOf,
  type AccountLine,
  type FleetControl,
  type FleetControls,
} from "./fleetView.js";
export {
  REVOKED_REGISTRANT_LEFT_NOTE,
  RUNNER_STATES,
  RUN_WAIT_REASONS,
  capacityOf,
  classifyRunner,
  getRunWait,
  getRunWaitReason,
  getRunnerStates,
  loadLabel,
  waitReasonOf,
  type AccountRunnerCaps,
  type RawRun,
  type RunWaitReason,
  type RunnerCapacity,
  type RunnerFacts,
  type RunnerRow,
  type RunnerRunning,
  type RunnerState,
} from "./readModel.js";
export {
  listRunners,
} from "./fleetList.js";
export {
  listMachines,
  moveProjectRoute,
} from "./machines.js";
export {
  PICKER_MAX_INSTALLATIONS,
  PICKER_MAX_REPOS,
  PICKER_OWNERS_TIMEOUT_MS,
  PICKER_OWNERS_TTL_MS,
  PICKER_UNKNOWN_TTL_MS,
  PICKER_VISIBILITY_TTL_MS,
  clearPickerVisibilityCache,
  listPickerRepos,
  requirePickerRole,
  type PickerOwner,
  type PickerRepo,
} from "./repoPicker.js";
export {
  placeProjectRoute,
} from "./projectConfirm.js";
export { REPO_NEWNESS_READ_TIMEOUT_MS, readRepoNewness, type RepoNewness } from "./repoNewness.js";
export {
  cleanupOpen,
  issueDueCleanups,
  readRepoRemovals,
  type RepoRemoval,
} from "./machineCleanups.js";
export {
  switchMachineProject,
  switchProjectRoute,
  type SwitchHooks,
  type SwitchInput,
  type SwitchedProject,
} from "./projectSwitch.js";
export {
  removeProjectCloudOnly,
  removeProjectIn,
  removeProjectRoute,
  removeProjectsOnRunner,
  type ProjectRemoval,
  type RemovalHooks,
  type RemovalPrReply,
} from "./projectRemoval.js";
export {
  readMachineFacts,
  readMachineFactsIn,
  type MachineFacts,
} from "./machineFacts.js";
export {
  LOAD_STALE_AFTER_INTERVALS,
  PLACEMENT_MIN_DISK_FREE_MB,
  PLACEMENT_MIN_MEM_AVAIL_MB,
  STATE_CARRY_MAX_BYTES,
  assessMachine,
  autoPlaceProject,
  moveProject,
  placeProject,
  placementOrder,
  readMachineCapacity,
  type EngineCoverageCheck,
  type IneligibleReason,
  type MachineCapacity,
} from "./placement.js";
export {
  anyRunnerCanTakeConflictRound,
} from "./conflictReach.js";
export {
  approveRun,
} from "./approvals.js";
export {
  APPROVALS_LIMIT,
  listApprovals,
  type ApprovalEntry,
} from "./approvalsList.js";
export {
  setPlanConsent,
} from "./planConsent.js";
export {
  PLACEMENTS,
  auditPlacementChange,
  cancelPendingRunsOnLeftSide,
  type Placement,
} from "./itemPlacement.js";
export {
  HANDOFF_DEADLINE_MS,
  HANDOFF_PROTOCOL_VERSION,
  cancelHandoff,
  handoffDeadlineFor,
  requestHandoff,
  type HandoffCloudTarget,
  type HandoffDeps,
  type HandoffReservations,
} from "./handoff.js";
export {
  getPlanApprovalDial,
  setPlanApprovalDial,
} from "./planApprovalDial.js";
export {
  CHANGE_TYPES,
  MAX_FILE_PAGES,
  READY_FALLBACK_LINE,
  RunPullRequestError,
  TITLE_MAX,
  createRunPullRequestPort,
  loadRunPullRequestText,
  pullRequestBody,
  pullRequestTitle,
  type BranchState,
  type ChangedFiles,
  type PullRequestRef,
  type PullRequestRepo,
  type RunPullRequestFailure,
  type PullRequestText,
  type RunPullRequestPort,
  type RunPullRequestText,
  type SeedTarget,
  type SetupFinishPort,
  type SetupInstallPort,
} from "./runPullRequest.js";
export {
  MAX_ENTRY_PATTERNS,
  MAX_SCOPE_ENTRIES,
  MAX_SCOPE_PATTERNS,
  loadAcceptanceScope,
  parseAcceptanceScope,
  pathInScope,
  pathsOutsideScope,
  type AcceptanceScope,
  type TenantQueryable,
} from "./acceptanceScope.js";
export {
  getRepoMode,
} from "./repoMode.js";
export {
  CLOUD_VERIFIED_COPY_SHA256,
  LOCAL_AUTO_MERGE_COPY_SHA256,
  SETTABLE_MODES,
  setExecutionMode,
  type RepoVisibilityAnswer,
} from "./executionMode.js";
export {
  CHECK_UNREADABLE_MESSAGE,
  getSandboxAllowances,
  setAsideSandboxAllowances,
  setSandboxAllowances,
  suggestCheckFromFile,
  type SuggestedCheck,
} from "./sandboxAllowances.js";
export {
  CONFLICT_ATTESTATION_EVENT,
} from "./conflictAttest.js";
export {
  ENGINE_DIALS_PATH,
  engineDials,
  parseDialsQuery,
  pgEngineDialsPorts,
  type DialResolver,
  type EngineDialsPorts,
} from "./engineDials.js";
export {
  catalogueResolver,
  defaultEngineDialsPorts,
} from "./engineDialsDefaults.js";

// Forge FA-14: the one "is this runner there?" rule, for the apps relay (packages/api has no direct dependency on @fx/runner).
export { runnerIsLive } from "@fx/runner";
