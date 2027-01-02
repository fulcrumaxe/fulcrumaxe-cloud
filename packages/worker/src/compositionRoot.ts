import type { Pool, PoolClient } from "pg";
import { REVIEW_SCHEMA_ON } from "@fulcrumaxe/runner-protocol";
import { guardStartAdvance } from "./startAdvanceGuard.js";
import { surfaceOnFor } from "@fx/features/src/surfaceGuard.js";
import type { BranchSyncPort } from "@fx/github";
import { envKekSource, type KekSource } from "@fx/model-connection";
import { contextWindowTokensFor, outsideMeterOn } from "@fx/spend";
import type { HostLookup } from "@fx/net-guard";
import {
  RunnerTarget,
  VerifiedTarget,
  type RunnerLimitsPort,
  createJobIssuer,
  createPgJobContext,
  SandboxTarget,
  readerConfigFromEnv,
  SWEEP_TIME_BUDGET_MS,
  unwiredJobIssuer,
  unwiredRepoVisibility,
  sweepComputeSettle,
  sweepLostRuns,
  sweepOutsideMeter,
  type OutsideMeterResult,
  sweepSandboxReap,
  sandboxInventory,
  type SweepSandboxReapInput,
  type SweepSandboxReapResult,
  type SandboxInventoryInput,
  type SandboxInventoryResult,
  type LostSweepResult,
  type AuthorCheckProvider,
  buildPublishFirewallPolicy,
  PLANE_PUBLISH_ROLE,
  configureAgentRunWiring,
  createVercelSandboxPort,
  snapshotCleanupRecord,
  defaultResolvePayer,
  githubProxyForwardUrl,
  loadGithubForwardConfig,
  operatorMode,
  operatorTokenFor,
  overlapsAgentConfigDir,
  type ConnectionStatusPort,
  type CreateVercelSandboxPortOptions,
  type DecryptTenantKey,
  type ExecutionRun,
  type ExecutionTarget,
  type ExecutionTargetRegistry,
  type GithubForwardConfig,
  type HookResumePort,
  type ContinuationBasePort,
  type ContinuationBindingPort,
  type JobIssuer,
  type JobSigner,
  type ModelConnectionPort,
  type RepoVisibilityPort,
  type SandboxPort,
  type SandboxTargetDeps,
  type SweepResult as ComputeSettleSweepResult,
  type VercelSandboxSdk,
} from "@fx/runner";
import { endUnstartedRun, ensureSpecAnchorRun } from "@fx/runner";
import { createVerifyCloser } from "./verifyCloser.js";
import { createExtensionPolicyFor } from "./extensionPolicy.js";
import { createVercelKeepAlive, slotWaitUntil } from "./keepAlive.js";
import { createConnectionStatusPort, createDecryptTenantKey, createModelConnectionPort } from "./ports.js";
import { createWorkerPools, type WorkerPools } from "./pools.js";
import { runsPerDayOfAccountPlan } from "./runnerLimits.js";
import { loadJobSigner } from "./jobSigner.js";
import { loadGitTicketSigner } from "./gitTicketSigner.js";
import { createRunnerGitTicketFacade, type RunnerGitTicketFacade } from "./runnerGitTicket.js";
import { createRunnerPlanePushFacade, type RunnerPlanePushFacade } from "./runnerPlanePush.js";
import { createRunnerMemoryProposalsFacade, type RunnerMemoryProposalsFacade } from "./runnerMemoryProposals.js";
import { createRunnerMemorySyncFacade, type RunnerMemorySyncFacade } from "./runnerMemorySync.js";
import { createRunnerAppPublishFacade, type RunnerAppPublishDeps, type RunnerAppPublishFacade } from "./runnerAppPublish.js";
import { createRunnerPlaneMergeStore, type RunnerPlaneMergeStore } from "./runnerPlaneMerge.js";
import { RESTACK_CURES, wakeRestack, wakeRestacks } from "./restack.js";
import { gateRestackStart, restartHeldRestacks } from "./restackHeld.js";
import { releaseHeldStarts } from "./heldStarts.js";
import { createDuePartScan, createHeldArmScan, createMissedGateScan, createRefusedPublishScan,createStalePublishScan, refusedPublishItems } from "./publishWake.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { SIBLING_ENTRY, requestSiblingAdvance } from "./siblingConflictWake.js";
import { stageApprovalGate } from "@fx/core/src/work-items/stageApprovalGate.js";
import { createPlanePublish, createPublishSettler, type PlanePublish, type PlanePublishDeps } from "./planePublish.js";
import { createRunActionFacade, type RunActionFacade } from "./runActions.js";
import { disarmHeld, heldArms, type OpenDisarmGitHub } from "./holdDisarm.js";
import { createRunnerLeaseFacade, type RunnerLeaseFacade } from "./runnerLeases.js";
import { sweepInvariants, type InvariantSweeper } from "./invariantSweep.js";
import { runAskWindowTick } from "./askWindowTick.js";
import { purgeAap } from "./aapPurge.js";
import { createTombstoneSweeper, runTombstoneTick } from "./appBackendTombstoneSweep.js";
import { createRunnerNoticeSweeper, runnerNoticeReports, type RunnerNoticeSweeper } from "./runnerNotices.js";
import { createRunnerQueueSweeper, type RunnerQueueSweeper } from "./runnerQueueSweep.js";
import { createRunnerClaimFacade, type RunnerClaimFacade } from "./runnerClaims.js";
import { configuredWakeKey, readWakeKey } from "@fx/runner-cloud";
import { createRunnerDoneFacade, type RunnerDoneFacade } from "./runnerDone.js";
import { orderCheck, type CheckOrder, type BeforeCheckStart } from "./checkOnly.js";
import { createRunnerLeaseSweeper, type RunnerLeaseSweeper } from "./runnerLeaseSweep.js";
import { createRunHandoffs, type RunHandoffs } from "./runHandoffs.js";
import { createStageResume, STAGE_RESUME_PASS_SECONDS, type StageResume } from "./stageResume.js";
import { createGateReask, findGateReaskCandidates, reaskMergeGate, sweepMissedGateAsks, type GateReask } from "./gateReask.js";
import { sweepSetupRequestChecks as runSetupRequestCheckSweep, type CheckSweepCounts } from "@fx/core/src/setup-requests/checkSweep.js";
import type { LiveSecretsSource } from "@fx/core/src/memory/index.js";
import { sweepRepoInstructionFiles, type RepoFileRead, type RepoFileSweepCounts } from "@fx/core/src/memory/repoFileSweep.js";
import { sweepPlaneParity, type ParityCompute, type ParitySweepCounts } from "@fx/core/src/repos/planeParityChecks.js";
import { sweepTwins, type TwinParityCompute, type TwinSweepCounts, type TwinWorkPorts } from "@fx/core/src/repos/twinSweep.js";
import { sweepBranchCleanups as runBranchCleanupSweep, type BranchCleanupCounts, type BranchCleanupGithub } from "./branchCleanup.js";
import type { PrCloseOpen } from "./privatePrClose.js";
import type { IssueCloseOpen } from "./privateIssueClose.js";
import { reconcileHolder, sweepPrSlotHolders as runPrSlotSweep, type PrSlotSweepCounts, type PrStateOpen, type ReconcileOutcome } from "./prSlotReconcile.js";
import type { VercelEnvSource } from "@fx/core/src/setup-requests/checks.js";
import { answerAsk, type AskAnswerResult } from "@fx/core/src/decisions/answer.js";
import { createReversalPlanner } from "@fx/receipts";
import { createItemEnvelopeRaiser } from "./envelopeRaise.js";
import { confirmReversal as confirmReversalFor, requestReversal as requestReversalFor, retryReversal as retryReversalFor, type ReversalOutcome, type ReversalPrincipal } from "@fx/core/src/decisions/reversalRequest.js";
import { approveSubItem, type SubItemApprovalResult } from "@fx/core/src/decisions/approveSubItem.js";
import type { RunActionSignal } from "@fx/core/src/runActions/index.js";
import { createFollowUpPorts } from "./runnerFollowUp.js";
import { analysisSettings, discoverySettings } from "@fx/plan-data";
import { createProposalVerifySweep, type ProposalVerifyCounts, type ProposalVerifyDeps } from "./proposalVerify.js";
import { createDiscoverySchedule, emptyScheduleCounts, type DiscoveryScheduleCounts } from "./discoverySchedule.js";
import { createDiscoveryDrain, emptyDrainCounts, type DiscoveryDrainCounts, type DiscoveryDrainDeps } from "./discoveryDrain.js";
import { createPreviewHints, type PreviewResultParser } from "./previewHints.js";
import { createDocsCodeAnalysisSweep, type DocsCodeAnalysisCounts, type DocsCodeAnalysisDeps } from "./docsCodeAnalysis.js";
import { createVerifyStageSweep, type VerifyStageCounts, type VerifyStageDeps } from "./verifyStage.js";
import { createVerifyRun, readBrowserDriver, type VerifyRunDeps } from "./verifyRun.js";
import { restoreDueVerifyRuns } from "@fx/core/src/verify/changes.js";
import { createVerifySandbox, type VerifySandboxHooks } from "./verifySandbox.js";
import { createAutoStartSweep, type AutoStartCounts, type AutoStartDeps } from "./autoStartSweep.js";
import { PREVIEW_ROLE, createPreviewModule, type PreviewFacade, type PreviewSeatSource } from "./preview.js";
import { createRetryModule, type RetryFacade, type RetrySeatSource } from "./retry.js";
import { createAdvanceModule, type AdvanceFacade, type AdvanceModuleDeps } from "./advance.js";
import type { FixRoundHeadPorts } from "./fixRoundHeads.js";
import { createResumeModule, type ResumeFacade } from "./resumeDecision.js";
import { createContinueModule, type ContinueFacade } from "./continueAction.js";
import { createEnvelopeAsk } from "./envelopeAsk.js";
import { askAtSplit } from "./splitSpecChildren.js";
import { createRunnerPlanAsk } from "./runnerPlanAsk.js";
import { createStartGate } from "./startGateStep.js";
import { createFixGate } from "./fixGateStep.js";
import { createDecisionIntake } from "./decisionIntake.js";
import { createReceiptBlockRefresher, type OpenReceiptBlockHttp } from "./receiptBlock.js";
import type { ReversalGitOpeners } from "./reversalCompensate.js";
import { createSurveyStart, type SurveyStartFacade } from "./surveyStart.js";
import { createSeatResolver, retrySeatSourceOf, type SeatRequest, type SeatResult } from "./seat.js";
import { createRunStarter, type RunFollower } from "./starter.js";
import { reportError } from "@fx/telemetry";

/**
 * D#2 H14c-3-1: the production composition root, as a library. `createWorker`
 * is called ONCE per process (by the thin apps/web routes H14c-3b adds); it
 * builds everything that must exist exactly once:
 *
 *  - the two pools, after their startup guards passed (pools.ts);
 *  - ONE `GithubForwardConfig`, from the process environment and nowhere else,
 *    handed to the sandbox target (which passes it to `buildFirewallPolicy`);
 *  - ONE real `SandboxPort`, its credentials constructor arguments (never a
 *    port per run: per-run limits travel through the target's per-run seam);
 *  - the production `ExecutionTargetRegistry`.
 *
 * Three of the four `WorkerPorts` have production bodies here (ports.ts: the
 * KEK open, the model-connection read, the run-id `markBroken` wrapper), built
 * from the pools and the KEK in the environment; passing one in replaces it
 * (a test seam). `hooks` has no default: its body is H14c-3-3, so the caller
 * must supply it.
 */

export interface WorkerPorts {
  /** Opens a tenant's sealed model key. Its plaintext only ever reaches the firewall policy. */
  decryptTenantKey: DecryptTenantKey;
  modelConnection: ModelConnectionPort;
  connectionStatus: ConnectionStatusPort;
  /** How a finished sandbox resumes the run's workflow hook. */
  hooks: HookResumePort;
  /** The retry author check (D#31 AUTHOR-CHECK-WIRE); kept for the run-action facade, absent means no check. */
  authorCheck?: AuthorCheckProvider;
  /** Starts whatever follows a running run to its end (apps/web starts the follower workflow). Absent, no preview can start: `previewReady()` stays false. */
  follow?: RunFollower;
  /** D#6 R3a: builds and records the signed job for a runner run. Absent, the worker builds the real issuer when the job-signing key is in the environment (R3b); with neither, a run for a `runner_local` repo cannot be dispatched. */
  jobIssuer?: JobIssuer;
  /** D#6 R3a: reads whether a repo is private (apps/web supplies the live GitHub read, R3b). Absent, every repo reads as unknown and a runner run is refused. */
  repoVisibility?: RepoVisibilityPort;
  /** D#6 R2b-3f: reads a continuation's branch head at dispatch (apps/web supplies the live GitHub read). Absent, a continuation (a fix round or a follow-up of one) cannot be issued. */
  continuationBase?: ContinuationBasePort;
  /** FIXROUND-BASE-SYNC: merges a pull request's base branch into its private branch before a fix round. Absent: such a round is refused `base_sync_unavailable`. */
  branchSync?: BranchSyncPort;
  /** D#599 PL-2b: reads the item's pull request, the default branch and a branch's protection to bind a continuation on `fx/issue-<n>`. Absent, such a continuation is refused (`continues_base_unavailable`) and nothing is recorded; a continuation on a run branch does not need it. */
  continuationBinding?: ContinuationBindingPort;
  /** D#6 R2b criterion 12: the runner tier's limits. Absent, they are read from the plan data (`runnerLimitsFor`), and unavailable plan data refuses every runner run. */
  runnerLimits?: RunnerLimitsPort;
  /** D#598 P1f-5b: what the paired-publish step needs from outside the worker (the built hook, the commit identity, the GitHub reads). Absent, the step answers `not_configured` and starts nothing. */
  /** The script a tester's named tests are run with and without the change by (apps/web gives it only where FX_BEHAVIOUR_RUNS is on). Absent: none is run. */
  behaviourScript?: string;
  /** D#473 FA-10b2: a `repo_map` tree reader for one repository (apps/web supplies the live one). Absent, a runner-signed app publish is refused `not_configured` (503). */
  appPublishTree?: RunnerAppPublishDeps["openTree"];
  planePublish?: Pick<PlanePublishDeps, "hook" | "identity" | "privateHead" | "privateDefaultHead" | "hosted" | "pullRequests" | "stackBase" | "mainHoldsChange" | "mainCarries" | "onlyBaseMerges" | "proofMode" | "sleep">;
  /** Restack (restack.ts): sets a stacked piece's private pull request base to the default branch. Absent: no restack is planned. */
  retargetToDefault?: FixRoundHeadPorts["retargetToDefault"];
  /** Restack: whether the private default branch holds a merged parent's work. Absent: no restack is planned. */
  holdsParent?: FixRoundHeadPorts["holdsParent"];
  /** Parts of a planned change: whether a head holds the merged parts' merge commits. Absent: the base is merged in to find out. */
  holdsPulls?: FixRoundHeadPorts["holdsPulls"];
}

export interface CreateWorkerOptions {
  /** The process environment; the one place the pools' and the forward config's variables are read from. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Vercel Sandbox credentials: ids are constructor arguments, the token is fetched before every SDK call (OIDC tokens rotate). */
  vercel: { teamId: string; projectId: string; getToken: () => Promise<string> };
  /** `hooks` is required; any other port given replaces the production body. */
  ports: Pick<WorkerPorts, "hooks"> & Partial<WorkerPorts>;
  /**
   * The only sandbox-target dependencies a caller may set (H14c-3-2b); every
   * other dependency is built here. Absent, a run limit ends the run and the
   * target's default timeout applies.
   */
  targetOverrides?: Pick<SandboxTargetDeps, "extensionPolicyFor" | "defaultTimeoutMs" | "keepAlive" | "agentStartTimeoutMs">;
  /** Port-wide runner limits (C46); omitted fields take the runner defaults. Validated at build. */
  portLimits?: CreateVercelSandboxPortOptions["limits"];
  /** pipeline's buildPreviewPrompt (this package cannot import @fx/pipeline). Absent, no preview can start: `previewReady()` stays false. */
  previewPrompt?: (repo: { owner: string; name: string }) => string;
  /**
   * D#483 S4-b2b: the claim verifier's injected pieces (pipeline's prompt builder and output recorder; this package cannot import
   * @fx/pipeline) and its read-only GitHub reader. Absent, `sweepProposalVerification` starts nothing and answers `idle: "not_configured"`.
   */
  verify?: Pick<ProposalVerifyDeps, "prompt" | "record" | "github">;
  /**
   * D#483 S4-c2: the install and payment discovery drain's injected pieces: the read-only plan source and pipeline's `parsePreviewResult` (this package cannot import
   * @fx/pipeline). Absent, `sweepDiscoveryQueue` runs nothing and answers `idle: "not_configured"`.
   */
  discovery?: { openSource: DiscoveryDrainDeps["openSource"]; previewResult: PreviewResultParser };
  /**
   * D#483 S4-f3: the docs-and-code analysis pass's injected pieces (pipeline's `buildAnalystPrompt` and `parseAnalystOutput`; this package cannot import
   * @fx/pipeline). It reads the repository through `verify.github`. Absent (or without `verify`), `sweepDocsCodeAnalysis` starts nothing and answers `idle: "not_configured"`.
   */
  analysis?: Pick<DocsCodeAnalysisDeps, "prompt" | "parse" | "ideasSoFar">;
  /**
   * D#749 V3a: the post-merge verify stage's injected pieces: what the host says about a merge and a deployed commit, the reader of the app's /api/health, and the next
   * stage's entry. Absent, `sweepVerifyStage` runs nothing and answers `idle: "not_configured"`.
   * D#749 V3c: `run` holds the tester hand-offs' injected pieces (pipeline's prompt builder and answer rules, and the per-job and per-repository figures; this package imports neither
   * @fx/pipeline nor plan data's figures). The seat (the real resolver), the starter (the one that accepts a run queued for a runner) and the repository's browser driver (its verify setting)
   * are wired here. With `run`, the stage's `ready` and `settle` are the real ones (an explicit `ready` or `settle` wins, for a test); without it a qualified row stays `deploying`.
   */
  verifyStage?: Pick<VerifyStageDeps, "host" | "health" | "ready" | "settle"> & { run?: Pick<VerifyRunDeps, "prompt" | "outcome" | "limits" | "sandboxOutcome">; /** D#6 P5: present, a repository with no runner may be checked in our sandbox (the settings of #1956 decide which). */ sandbox?: VerifySandboxHooks };
  /** D#483 S5-b1a-2: the auto-start gate's injected price of an item's first run (pipeline's `firstRunReservationUsd`). Absent, `sweepAutoStart` starts nothing and answers `idle: "not_configured"`. */
  autoStart?: Pick<AutoStartDeps, "firstRunUsd" | "child" | "followUp" | "closeIssue">;
  /** The merge gate's GitHub client for taking back an armed merge after a hold (holdDisarm.ts). Absent, Stop takes nothing back from GitHub. */
  mergeArm?: OpenDisarmGitHub;
  /**
   * D#7 DP6a-WIRING: the client for the receipt block on an item's pull request (apps/web opens it with the `receipt_block` token purpose). Absent, no block is
   * written and nothing else changes.
   */
  receiptBlock?: { connect: OpenReceiptBlockHttp };
  /** D#7 DP7-2d: the GitHub clients a reversal closes a pull request or opens a revert with (apps/web/lib/github/reversalGit.ts). Absent, no reversal is carried out. */
  reversal?: ReversalGitOpeners;
  /** D#483 P1: the stage driver's injected pieces (apps/web owns the workflow and the pipeline). Absent, `advance_work_item` is refused `advance_unavailable`. */
  advance?: Pick<AdvanceModuleDeps, "startAdvance" | "triage" | "panel" | "spec" | "build" | "buildFailed" | "buildWaitReason" | "prState" | "review" | "lightSpec" | "respec" | "amendSpec"> & { buildFreeSlots?: (pool: Pool, accountId: string, workItemId: string) => Promise<number>; takeBuildSlot?: <T>(pool: Pool, accountId: string, workItemId: string, move: () => Promise<T>) => Promise<{ granted: true; value: T } | { granted: false; reason: string }>; capacity?: (pool: Pool) => NonNullable<AdvanceModuleDeps["capacity"]> };
}

/**
 * What a caller gets: the execution-target registry (the dispatch entry), the
 * run-action facade (plain-data methods bound to the runner login's pool) and
 * `close()`. No pool, client, login, port or target deps: a web route that
 * calls `createWorker` must not be able to reach the runner login's pool (CARRY-8).
 *
 * AUTHORITY WARNING: the run-action methods do not decide who may call them.
 * `cancelRun`'s principal must come from an authenticated request (account from
 * the session); token principals are refused. `claimRunAction`, `settleRunAction`,
 * `listDueRunActions` and `purgeRunActions` work across tenants and are for the
 * worker's own sweep/kick only, never directly callable from a user request.
 * H14c-3b's CARRY-28 enforces caller authorisation.
 */
export interface Worker extends PlanePublish, Pick<SurveyStartFacade, "startSurveyRun" | "endSurveyAtDeadline">, RunActionFacade, RunnerLeaseFacade, RunnerClaimFacade, RunnerDoneFacade, RunnerGitTicketFacade, RunnerPlanePushFacade, RunnerMemoryProposalsFacade, RunnerMemorySyncFacade, RunnerAppPublishFacade, RunnerQueueSweeper, RunnerLeaseSweeper, Pick<RunHandoffs, "sweepRunHandoffs" | "completeRunHandoff" | "completeHandoffOnDone">, RunnerNoticeSweeper, InvariantSweeper, Pick<StageResume, "sweepParkedStages">, Pick<GateReask, "wakeMergeGate" | "wakeConflictingSiblings">, PreviewFacade, RetryFacade, AdvanceFacade, ResumeFacade, ContinueFacade {
  registry: ExecutionTargetRegistry;
  /** Restack (restack.ts): the default branch of a repository was pushed; answers how many workflows it started. */
  wakeRestacks(input: { accountId: string; repoId: string }): Promise<number>;
  /** The refused publishes of one repository that may be retried by themselves (`autoRetryPublish` decides each). */
  refusedPublishItems(input: { accountId: string; repoId: string }): Promise<string[]>;
  /** The backstop for a lost push event: the repositories holding such a refusal, a page of accounts at a time. */
  refusedPublishRepos(): Promise<Array<{ accountId: string; repoId: string }>>;
  /** Publish runs that never left `pending`, settled by the lost-run settler at its own age; a page of accounts at a time. Each failure is one line and the rest go on. */
  settleStalePublishes(): Promise<void>;
  /** Takes back the armed merges of held items (holdDisarm.ts), a page of accounts at a time. Nothing without `mergeArm`. */
  sweepHeldArms(): Promise<void>;
  /** EB-8a: signs an engine bridge command with the job-signing key; null while that key is not configured (the pull route then answers 503). */
  engineCommandSigner: Pick<JobSigner, "keyId" | "signEngineCommand" | "signSandboxCommand" | "signMachineJob" | "signAppBackendJob" | "signMachineCommand"> | null;
  /** D#2 H14c-3-2d-2: resolves one run's card, model, limits, sandbox timeout and spend facts, or refuses with a fixed reason. Starts nothing. */
  resolveRunSeat(request: SeatRequest): Promise<SeatResult>;
  /** D#6: "Run the check again": orders only the repository's check on the commit the item is held for. */
  orderCheck(who: { accountId: string; workItemId: string; userId: string }, beforeStart?: BeforeCheckStart): Promise<CheckOrder>;
  /**
   * D#2 COMPUTE-SETTLE CS-2b-2: one tick of the deferred compute settle. Works across tenants like `listDueRunActions`:
   * for the cron only, never callable from a user request. Takes no input and returns counts. The same tick first settles
   * runs that are `running` while their sandbox is gone (`lost`), so a run stopped from outside ends within a few minutes.
   */
  sweepComputeSettle(): Promise<ComputeSettleSweepResult & { lost: LostSweepResult; outside: OutsideMeterResult }>;
  /**
   * D#2 SANDBOX-REAPER-1a (C82): one pass of the sandbox reaper, over plain data. Like `sweepComputeSettle` it works across
   * tenants and is for the cron only, never callable from a user request; the pool, the provider port and the stop path stay
   * inside. `pass: "terminal"` deletes executor sandboxes whose work items have all ended; `ephemeral` is the 1-day safety net and `idle` the 7-day rule and cap (REAPER-2);
   * there is no `off` mode: the caller decides that and never calls.
   * The reconcile cron calls it (REAPER-1b); the kill switch (`FX_SANDBOX_REAP_MODE`) is read there.
   */
  sweepSandboxReap(input: SweepSandboxReapInput): Promise<SweepSandboxReapResult>;
  /**
   * D#598 P8b: one pass of the setup-request check sweep (the once-a-minute cron). Works across tenants like the other sweeps and is for
   * the cron only: the list is one definer (migration 0874) and the rest runs per request under its own tenant. `envSource` is where a
   * provider's variable names come from; the caller binds it.
   */
  sweepSetupRequestChecks(input: { envSource: VercelEnvSource; planeParity?: ParityCompute; twin?: { compute: TwinParityCompute; ports: TwinWorkPorts }; repoFiles?: { read: RepoFileRead; liveSecrets: LiveSecretsSource }; deadlineAt?: number }): Promise<CheckSweepCounts & { parity?: ParitySweepCounts; twin?: TwinSweepCounts; repoFiles?: RepoFileSweepCounts }>;
  /**
   * D#598 P1f-5d: one pass of the branch cleanup sweep (a cron of its own, behind its own pending-work marker): removes the private branches of closed or
   * merged paired items whose head still is the recorded one. `github` is the GitHub client opener (apps/web binds it); the signing key is read here. For the cron only.
   */
  sweepBranchCleanups(input: { github: BranchCleanupGithub; closePr?: PrCloseOpen; closeIssue?: IssueCloseOpen }): Promise<BranchCleanupCounts>;
  /** D#598: one pass of the stale pull-request sweep (items in a pull-request stage whose pull request was closed or merged without its webhook). */
  sweepPrSlotHolders(input: { github: PrStateOpen }): Promise<PrSlotSweepCounts>;
  /** D#6 PUBLIC-MERGE PR2b: reads ONE item's pull request from GitHub and moves the item as the webhook would when it merged or closed (the same read as the sweep, at most once per window). */
  reconcilePrHolder(input: { github: PrStateOpen; accountId: string; workItemId: string }): Promise<ReconcileOutcome>;
  /**
   * D#6 PUBLIC-MERGE PR2b: runs `fn` with the runner login's pool, for a pipeline callback that apps/web supplies (the merge gate run again in the go phase of a merge
   * order, as the review stage's `mergeGate` is handed the same pool). The pool is lent for the call and never returned.
   */
  withRunnerPool<T>(fn: (pool: Pool) => Promise<T>): Promise<T>;
  /** D#6 PUBLIC-MERGE PR2b: the merge-order store (order placement, claims, the single write grant, the end of an order). Its holder owns the authority warning in runnerPlaneMerge.ts. */
  planeMerge: RunnerPlaneMergeStore;
  /**
   * D#483 S4-b2b: one pass of the claim verifier sweep (its own cron). Works across tenants like the other sweeps and is for the cron only:
   * the list is one definer (migration 0889), the rest runs per proposal under its own tenant, and one pass at a time holds an advisory lock.
   * The `discovery.*` figures are read from the plan data on every pass (fail closed: missing is `idle: "discovery_unconfigured"`).
   */
  sweepProposalVerification(): Promise<ProposalVerifyCounts>;
  /** D#483 S4-f3: one pass of the docs-and-code analysis (the verifier cron runs it after its own pass). Starts runs for queued analyses of sandbox repositories and merges what they propose. */
  sweepDocsCodeAnalysis(): Promise<DocsCodeAnalysisCounts>;
  /** D#749 V3a: one pass of the post-merge verify stage (the verifier cron runs it after the analysis pass). Off by default: it lists only repositories that turned verification on. */
  sweepVerifyStage(): Promise<VerifyStageCounts>;
  /** D#483 S5-b1a-2: one pass of the auto-start gate (the verifier cron runs it after its own pass). Works across tenants and is for the cron only; every start is one transaction on the receipt login. */
  sweepAutoStart(): Promise<AutoStartCounts>;
  /** D#483 S4-c2: runs the queued install and payment discoveries and withdraws a removed repository's `new` proposals. */
  sweepDiscoveryQueue(): Promise<DiscoveryDrainCounts>;
  /** D#483 S5-g2: queues each due repository's sweep discovery and, when its default branch head changed, its analysis (the verifier cron runs it first; it runs nothing itself). */
  sweepDiscoverySchedule(): Promise<DiscoveryScheduleCounts>;
  /**
   * D#598 P8c-2a: a person's answer to a decision ask. It runs on the worker's RECEIPT pool (the only login that can call the receipt and ask
   * definers), which is never handed out: the caller passes the session principal and the choice, and gets the result or a thrown `AskAnswerError`.
   * `signal` kicks the resume request the answer files; without it the run-action sweep finds the request anyway.
   */
  answerDecisionAsk(input: { principal: { accountId: string; userId: string; tokenId?: string }; askId: string; choice: string; signal?: RunActionSignal }): Promise<AskAnswerResult>;
  /**
   * D#483 S5-b2a: a person's Approve on one sub-item of an approved parent. Like `answerDecisionAsk`, it runs on the RECEIPT pool, which is never
   * handed out; a token principal is refused (`SubItemApprovalError`, 403 `session_required`) before any connection.
   */
  /**
   * D#7 DP7-2e: a person's reverse and confirm on a decision receipt. Like `answerDecisionAsk`, both run on the RECEIPT pool, which is never handed out; a token
   * principal is refused (`ReversalRequestError`, 403 `session_required`) before any connection is used for a write.
   */
  requestReversal(input: { principal: ReversalPrincipal; receiptId: string; confirmEstimateUsd?: number }): Promise<ReversalOutcome>;
  confirmReversal(input: { principal: ReversalPrincipal; reversalId: string; confirmEstimateUsd: number }): Promise<ReversalOutcome>;
  /** D#7 DP7-2g: a person's retry of a failed compensation, on the same row. */
  retryReversal(input: { principal: ReversalPrincipal; reversalId: string }): Promise<ReversalOutcome>;
  approveSubItem(input: { principal: { accountId: string; userId: string; tokenId?: string }; workItemId: string; key: string; viaParentApproval?: boolean; pressed?: boolean; idempotencyKey?: string }): Promise<SubItemApprovalResult>;
  /** D#2 SANDBOX-REAPER-1b (C82): the per-account inventory, rebuilt from the provider's list and the run rows. Plain data in and out; for the cron only. */
  sandboxInventory(input: SandboxInventoryInput): Promise<SandboxInventoryResult>;
  close(): Promise<void>;
}

/** Package-internal (not exported from index.ts): what tests inspect, plus the test seams. */
export interface BuiltWorker extends Worker {
  pools: WorkerPools;
  sandboxPort: SandboxPort;
  githubForward: GithubForwardConfig;
  /** The exact deps the sandbox target was built with. */
  targetDeps: SandboxTargetDeps;
  authorCheck: AuthorCheckProvider;
}

export interface BuildWorkerOptions extends CreateWorkerOptions {
  sdk?: VercelSandboxSdk;
  lookup?: HostLookup;
  /** Test seam; defaults to `envKekSource(env)` (FX_KEK_V{n}). */
  kek?: KekSource;
  createPools?: (env: Readonly<Record<string, string | undefined>>) => Promise<WorkerPools>;
  /** Test seam for the retry seat (D#31 API-6b-2); absent, a retry takes its seat from resolveRunSeat. */
  retrySeats?: RetrySeatSource;
}

/** The preview module's seat source over the root's own resolver: the PM's card, the repo, the preview purpose. The limits are copied into a plain record (the resolver types them as an interface); a refusal passes through. */
/**
 * FIXROUND-REFRESH-HEAD: the reads a fix round makes before it starts, from ports the worker already has: the private branch head through the continuation
 * base read (the issuer's own port), and the paired public branch head through the hosted publish reads (a `plane_push` token minted and revoked per read).
 */
export function fixRoundHeadPorts(ports: Pick<WorkerPorts, "continuationBase" | "planePublish" | "branchSync" | "retargetToDefault" | "holdsParent" | "holdsPulls">): FixRoundHeadPorts {
  const base = ports.continuationBase;
  const hosted = ports.planePublish?.hosted;
  return {
    ...(base ? { privateHead: (input: { repo: { id: string; owner: string; name: string }; branch: string }) => base.headOid(input) } : {}),
    ...(ports.branchSync ? { syncBase: (input: Parameters<BranchSyncPort["sync"]>[0]) => ports.branchSync!.sync(input) } : {}),
    ...(hosted?.branchHead ? { publicHead: hosted.branchHead.bind(hosted) } : {}),
    ...(ports.planePublish?.stackBase ? { stackBase: ports.planePublish.stackBase } : {}),
    ...(ports.retargetToDefault ? { retargetToDefault: ports.retargetToDefault } : {}),
    ...(ports.holdsParent ? { holdsParent: ports.holdsParent } : {}),
    ...(ports.holdsPulls ? { holdsPulls: ports.holdsPulls } : {}),
  };
}

export function previewSeatSourceOf(resolve: (request: SeatRequest) => Promise<SeatResult>): PreviewSeatSource {
  return {
    previewSeat: async (accountId, repoId) => {
      const result = await resolve({ accountId, role: PREVIEW_ROLE, repoId, purpose: "preview" });
      return result.ok ? { ok: true, seat: { ...result.seat, limits: { ...result.seat.limits } } } : result;
    },
  };
}

/** C59 §5: a run's workdir is never the runner's agent-config directory or under it. */
export function assertWorkdirAllowed(workdir: string | undefined): void {
  if (workdir !== undefined && overlapsAgentConfigDir(workdir)) {
    throw new Error("worker: a run's workdir must be outside the runner's agent config directory");
  }
}

/**
 * Wraps a target so a run naming a forbidden workdir is refused before it reaches the port (the port refuses it too). Everything else is the target's own,
 * bound to it. The mapped type needs an entry for EVERY member of the interface, so a method added to `ExecutionTarget` fails the type check here until it is
 * forwarded (a hand-written subset once lost the follower's optional methods). A member the target lacks stays absent from the wrapper, not present and undefined:
 * callers read absence as "this target cannot do that".
 */
export function guardWorkdir(target: ExecutionTarget): ExecutionTarget {
  const members: { [K in keyof Required<ExecutionTarget>]: ExecutionTarget[K] } = {
    runtime: target.runtime,
    forRole: target.forRole && ((role) => guardWorkdir(target.forRole!(role))),
    admit: target.admit.bind(target),
    precheck: target.precheck?.bind(target),
    dispatch: async (run: ExecutionRun) => {
      assertWorkdirAllowed(run.workdir);
      return target.dispatch(run);
    },
    cancel: target.cancel.bind(target),
    resume: async (run: ExecutionRun, sessionId: string | null) => {
      assertWorkdirAllowed(run.workdir);
      return target.resume(run, sessionId);
    },
    finalize: target.finalize.bind(target),
    settleIfLost: target.settleIfLost?.bind(target),
    followSlice: target.followSlice?.bind(target),
    settleAttachLost: target.settleAttachLost?.bind(target),
    revisitSavedMeter: target.revisitSavedMeter?.bind(target),
  };
  return Object.fromEntries(Object.entries(members).filter(([, member]) => member !== undefined)) as unknown as ExecutionTarget;
}

/** Fails at build time, not at the first decrypt; the message names the variable, never a value. */
function assertCurrentKek(kek: KekSource): void {
  const version = kek.currentVersion();
  try {
    kek.keyFor(version);
  } catch {
    throw new Error(`worker: FX_KEK_V${version} must be set to a base64-encoded 32-byte key`);
  }
}

function readerOf(env: Readonly<Record<string, string | undefined>>): Pick<SandboxTargetDeps, "reader"> {
  const reader = readerConfigFromEnv(env);
  return reader === undefined ? {} : { reader };
}

export async function buildWorker(options: BuildWorkerOptions): Promise<BuiltWorker> {
  const env = options.env ?? process.env;
  // D#2 RLR-5: read first, so a fault flag on a deployment that is not staging stops the build before any pool opens.
  const reader = readerOf(env);
  const kek = options.kek ?? envKekSource(env);
  // The default decrypt is the only user of the KEK: refuse to build (before any pool opens) without the current version's key.
  if (!options.ports.decryptTenantKey) assertCurrentKek(kek);
  const pools = await (options.createPools ?? createWorkerPools)(env);
  try {
    const githubForward = loadGithubForwardConfig(env);
    const sandboxPort = createVercelSandboxPort({
      // Reviewers hand their verdict in as structured output only where this says "on"; anything else, or unset, is the final block alone.
      structuredReviews: env.FX_REVIEW_STRUCTURED_OUTPUT === REVIEW_SCHEMA_ON,
      teamId: options.vercel.teamId,
      projectId: options.vercel.projectId,
      getToken: options.vercel.getToken,
      sdk: options.sdk,
      limits: options.portLimits,
      onSnapshotCleanup: snapshotCleanupRecord(pools.runnerPool),
    });
    const targetDeps: SandboxTargetDeps = {
      pool: pools.runnerPool,
      sandboxPort,
      githubForward,
      ...(options.ports.behaviourScript !== undefined ? { behaviourScript: options.ports.behaviourScript } : {}),
      lookup: options.lookup,
      decryptTenantKey: options.ports.decryptTenantKey ?? createDecryptTenantKey(kek),
      modelConnection: options.ports.modelConnection ?? createModelConnectionPort(pools.runnerPool),
      connectionStatus: options.ports.connectionStatus ?? createConnectionStatusPort(pools.platformOpsPool),
      outsideMeterOn: () => outsideMeterOn(env.FX_OUTSIDE_METER),
      // D#2 RLR-5: sliced reading and the staging fault flags. A fault flag on a deployment that is not staging stops the build here, before any pool is used.
      ...reader,
      hooks: options.ports.hooks,
      // The payer is read from targetDeps at call time, so an extension is held against the account `admit` charged.
      extensionPolicyFor:
        options.targetOverrides?.extensionPolicyFor ??
        createExtensionPolicyFor({ pool: pools.runnerPool, resolvePayer: (run) => (targetDeps.resolvePayer ?? defaultResolvePayer)(run), operatorToken: (accountId, payer) => operatorTokenFor(env, accountId, payer) }),
      defaultTimeoutMs: options.targetOverrides?.defaultTimeoutMs,
      // The stream and finalize of a run outlive the call that started it: ask the platform to keep that invocation alive.
      keepAlive: options.targetOverrides?.keepAlive ?? createVercelKeepAlive(slotWaitUntil), // loud on Vercel when the platform gave no context
      agentStartTimeoutMs: options.targetOverrides?.agentStartTimeoutMs,
      // The operator exception: the token is read here, per call, only for accounts the operator decision admits.
      operatorToken: (accountId, payerAccountId) => operatorTokenFor(env, accountId, payerAccountId),
    };
    // D#6 P5: one object signs, checks and revokes the deploy verifier's session, for the target and for the stage.
    const verifySandbox = options.verifyStage?.sandbox ? createVerifySandbox({ pool: pools.runnerPool, platformOpsPool: pools.platformOpsPool, env, hooks: options.verifyStage.sandbox }) : undefined;
    if (verifySandbox) targetDeps.verifyAccess = verifySandbox;
    const sandboxTarget = new SandboxTarget(targetDeps);
    // D#6 R3a: the runner target holds no money and starts nothing; it queues a run for a runner. It needs the runner login's pool only to count the day's runs.
    // D#6 R3b: the job-signing key is read here, once, and goes straight into the signer. Without it the issuer stays unwired and a runner run cannot be dispatched.
    const repoVisibility = options.ports.repoVisibility ?? unwiredRepoVisibility;
    const jobSigner = loadJobSigner(env);
    const jobIssuer = options.ports.jobIssuer ?? (jobSigner ? createJobIssuer({ pool: pools.runnerPool, signer: jobSigner, visibility: repoVisibility, context: createPgJobContext(pools.runnerPool), contextWindowTokensFor, ...(options.ports.continuationBase ? { continuationBase: options.ports.continuationBase } : {}), ...(options.ports.continuationBinding ? { continuationBinding: options.ports.continuationBinding } : {}) }) : unwiredJobIssuer);
    const runnerLimits = options.ports.runnerLimits ?? { runsPerDay: runsPerDayOfAccountPlan(pools.runnerPool) };
    const runnerTarget = new RunnerTarget({ pool: pools.runnerPool, issuer: jobIssuer, visibility: repoVisibility, limits: runnerLimits }, "runner_local");
    // D#6 R5b-2a: a cloud-verified repository's agents run on the runner, and its four reviewers in the sandbox target above, on the customer's key.
    const guardedSandbox = guardWorkdir(sandboxTarget);
    const runnerVerifiedTarget = new RunnerTarget({ pool: pools.runnerPool, issuer: jobIssuer, visibility: repoVisibility, limits: runnerLimits }, "runner_verified");
    const registry: ExecutionTargetRegistry = Object.freeze({ sandbox: guardedSandbox, runner_local: guardWorkdir(runnerTarget), runner_verified: new VerifiedTarget(guardWorkdir(runnerVerifiedTarget), guardedSandbox) });
    // The runner's workflow steps and the follower's bodies reach the pool and the registry through this, never through arguments.
    configureAgentRunWiring({ pool: pools.runnerPool, registry });
    const openArm = options.mergeArm;
    const runActions = createRunActionFacade(pools.runnerPool, registry, openArm && ((accountId, workItemId) => disarmHeld({ pool: pools.runnerPool, openGitHub: openArm }, { accountId, workItemId })));
    const runnerLeases = createRunnerLeaseFacade(pools.runnerPool);
    const runnerQueue = createRunnerQueueSweeper(pools.runnerPool, { onError: (runId) => console.warn(JSON.stringify({ event: "runner.queue_sweep_failed", run_id: runId })) });
    // D#6 RUNNER-WAKE: the wake gate is the one minting uses (a usable FX_RUNNER_WAKE_KEY), read on each call so a changed setting applies at once.
    const wakeEnabled = (): boolean => configuredWakeKey(() => readWakeKey(env)) !== null;
    const runnerNotices = createRunnerNoticeSweeper(pools.runnerPool, { ...runnerNoticeReports({ report: reportError, warn: (line) => console.warn(line) }), wakeEnabled });
    const authorCheck = options.ports.authorCheck ?? (() => null);
    const resolveRunSeat = createSeatResolver({ pool: pools.runnerPool, isOperatorAccount: (accountId) => operatorMode(env, accountId).active });
    // The three pieces a preview needs, wired together: its seat (from the resolver), the production run starter and the prompt builder.
    // Any one missing and `previewReady()` is false.
    // Two starters over one follower: the advance module polls its runs' status with the queued time credited, so it accepts a run
    // queued for a runner; a preview waits on its run's end and is sandbox-only, so it refuses one (D#6 C29).
    const previewStarter = options.ports.follow ? createRunStarter({ pool: pools.runnerPool, registry, follow: options.ports.follow, queued: "refuse" }) : null;
    // D#7 DP6a-WIRING: the receipt block's refresher, read on the receipt login's pool (a member of app_user, so RLS scopes every read to the tenant).
    const receiptBlock = options.receiptBlock ? createReceiptBlockRefresher({ pool: pools.receiptPool, connect: options.receiptBlock.connect, log: (line) => console.info(line) }) : undefined;
    const afterReceipt = receiptBlock?.hook;
    const advanceStarter = options.ports.follow ? createRunStarter({ pool: pools.runnerPool, registry, follow: options.ports.follow, queued: "accept" }) : null;
    const preview = createPreviewModule(pools.runnerPool, { seats: previewSeatSourceOf(resolveRunSeat), starter: previewStarter, promptFor: options.previewPrompt ?? null, isOperatorAccount: (accountId) => operatorMode(env, accountId).active });
    // D#893: the one place a stage-driver workflow is started from. Every start (a person's approval, a resume, a continue, a gate re-ask) passes the pipeline surface here.
    const startAdvance = options.advance?.startAdvance ? guardStartAdvance(pools.runnerPool, options.advance.startAdvance) : null;
    // D#483 S5-k3b-h: one capacity queue, asked by the advance module's gate and by a person's Retry.
    const capacity = options.advance?.capacity ? options.advance.capacity(pools.runnerPool) : null;
    const retry = createRetryModule(pools.runnerPool, registry, { seats: options.retrySeats ?? retrySeatSourceOf(resolveRunSeat), authorCheck, capacity, follow: options.ports.follow ?? null, branchHead: fixRoundHeadPorts(options.ports).privateHead });
    const takeBackArm = openArm && ((accountId: string, workItemId: string) => disarmHeld({ pool: pools.runnerPool, openGitHub: openArm }, { accountId, workItemId }));
    const advance = createAdvanceModule(pools.runnerPool, { starter: advanceStarter, ...(takeBackArm ? { takeBackArm } : {}), follow: options.ports.follow ?? null, resolveRunSeat, startAdvance, triage: options.advance?.triage ?? null, panel: options.advance?.panel ?? null, spec: options.advance?.spec ?? null, build: options.advance?.build ?? null, buildFailed: options.advance?.buildFailed ?? null, buildWaitReason: options.advance?.buildWaitReason ?? null, capacity, prState: options.advance?.prState ?? null, review: options.advance?.review ?? null, lightSpec: options.advance?.lightSpec ?? null, respec: options.advance?.respec ?? null, amendSpec: options.advance?.amendSpec ?? null, registry, fixHeads: fixRoundHeadPorts(options.ports), isOperatorAccount: (accountId) => operatorMode(env, accountId).active, raiseEnvelopeAsk: createEnvelopeAsk(pools.receiptPool), noChange: { ...(options.ports.planePublish?.pullRequests ? { port: options.ports.planePublish.pullRequests } : {}), ...(options.ports.planePublish?.stackBase ? { stackBase: options.ports.planePublish.stackBase } : {}) }, startGate: createStartGate(pools.receiptPool), fixGate: createFixGate(pools.receiptPool, afterReceipt), decisionIntake: createDecisionIntake({ runnerPool: pools.runnerPool, receiptPool: pools.receiptPool, ...(afterReceipt ? { afterReceipt } : {}) }) });
    // D#7 DP11c: the performer of `resume_decision` starts one run through the advance module's keyed start and a workflow that follows it.
    const resume = createResumeModule(pools.runnerPool, { startRun: advance.advanceStartRun, startFix: advance.advanceStartFix, startAdvance });
    // D#2 H14c-3-3b-4: the performer of `continue_work_item` (a customer's Continue on an item parked at a run limit).
    const continuation = createContinueModule(pools.runnerPool, registry, { resolveRunSeat, startAdvance, follow: options.ports.follow ?? null, takeBuildSlot: options.advance?.takeBuildSlot ? (accountId, workItemId, move) => options.advance!.takeBuildSlot!(pools.runnerPool, accountId, workItemId, move) : null });
    // D#483 S4-b2b: the claim verifier's sweep. A sandbox repository's run shares the preview's starter (it refuses a queued run). S4-b2c: a cloud-verified
    // repository's run is a runner job and shares the advance module's starter (its wait is the next pass's status read, which credits queued time).
    const verifySweep =
      previewStarter && options.verify
        ? createProposalVerifySweep({ pool: pools.runnerPool, resolveSeat: resolveRunSeat, starter: previewStarter, ...(advanceStarter ? { runnerStarter: advanceStarter } : {}), visibility: repoVisibility, github: options.verify.github, settings: discoverySettings, prompt: options.verify.prompt, record: options.verify.record })
        : async (): Promise<ProposalVerifyCounts> => ({ idle: "not_configured", listed: 0, started: 0, waiting: 0, recorded: 0, daily_limit: 0, daily_cap: 0, skipped: 0, failed: 0 });
    const discoveryDrain = options.discovery
      ? createDiscoveryDrain({ pool: pools.runnerPool, openSource: options.discovery.openSource, previewHints: createPreviewHints(pools.runnerPool, options.discovery.previewResult) })
      : async (): Promise<DiscoveryDrainCounts> => emptyDrainCounts("not_configured");
    const discoverySchedule = options.discovery
      ? createDiscoverySchedule({ pool: pools.runnerPool, openSource: options.discovery.openSource, settings: analysisSettings })
      : async (): Promise<DiscoveryScheduleCounts> => emptyScheduleCounts("not_configured");
    const docsCodeAnalysis =
      previewStarter && options.verify && options.analysis
        ? createDocsCodeAnalysisSweep({ pool: pools.runnerPool, resolveSeat: resolveRunSeat, starter: previewStarter, ...(advanceStarter ? { runnerStarter: advanceStarter } : {}), visibility: repoVisibility, github: options.verify.github, settings: analysisSettings, prompt: options.analysis.prompt, parse: options.analysis.parse, ...(options.analysis.ideasSoFar ? { ideasSoFar: options.analysis.ideasSoFar } : {}) })
        : async (): Promise<DocsCodeAnalysisCounts> => ({ idle: "not_configured", listed: 0, started: 0, waiting: 0, recorded: 0, daily_cap: 0, skipped: 0, failed: 0 });
    // D#749 V3c: the tester hand-offs over the pieces this root already holds: the real seat resolver, the starter that accepts a run queued for a runner (the job waits for one; its end is
    // the next pass's read) and the repository's browser driver, read from its verify settings. With no follower there is no starter, so nothing could start a job and no hand-off is wired.
    const verifyRun =
      options.verifyStage?.run && advanceStarter
        ? createVerifyRun({ pool: pools.runnerPool, starter: advanceStarter, resolveSeat: resolveRunSeat, browserDriver: (q) => readBrowserDriver(pools.runnerPool, q), ...(verifySandbox ? { sandbox: verifySandbox, endUnstarted: (accountId: string, runId: string) => endUnstartedRun(pools.runnerPool, accountId, runId, registry) } : {}), ...options.verifyStage.run })
        : undefined;
    const stageReady = options.verifyStage?.ready ?? verifyRun?.ready;
    const stageSettle = options.verifyStage?.settle ?? verifyRun?.settle;
    const stageOpened = verifyRun?.opened;
    const stageDailyHold = verifyRun?.dailyHold;
    const verifyStage = options.verifyStage
      ? createVerifyStageSweep({ pool: pools.runnerPool, host: options.verifyStage.host, health: options.verifyStage.health, ...(stageReady ? { ready: stageReady } : {}), ...(stageSettle ? { settle: stageSettle } : {}), ...(stageOpened ? { opened: stageOpened } : {}), ...(stageDailyHold ? { dailyHold: stageDailyHold } : {}) })
      : async (): Promise<VerifyStageCounts> => ({ idle: "not_configured", listed: 0, opened: 0, ordered: 0, waiting: 0, ready: 0, started: 0, held: 0, settled: 0, unverified: 0, no_merge_commit: 0, failed: 0, active: 0 });
    // D#6: every tick first puts back what an ended verification run left changed, whether or not the stage is wired.
    const verifyStageTick = async (): Promise<VerifyStageCounts> => {
      const failed = (err: unknown): void => reportError(err, { stage: "verify_changes.sweep" });
      await restoreDueVerifyRuns(pools.platformOpsPool, failed).catch(failed);
      return verifyStage();
    };
    const autoStart = options.autoStart
      ? createAutoStartSweep({ receiptPool: pools.receiptPool, ...(options.ports.planePublish?.mainCarries ? { mainCarries: options.ports.planePublish.mainCarries } : {}), ensureAnchor: (input) => ensureSpecAnchorRun(pools.runnerPool, input), firstRunUsd: options.autoStart.firstRunUsd, ...(options.autoStart.child ? { child: options.autoStart.child } : {}), ...(options.autoStart.followUp ? { followUp: options.autoStart.followUp } : {}), ...(options.autoStart.closeIssue ? { closeIssue: options.autoStart.closeIssue } : {}) }).sweepAutoStart
      : async (): Promise<AutoStartCounts> => ({ idle: "not_configured", listed: 0, started: 0, asked: 0, held_by_rule: 0, no_room: 0, not_ready: 0, replayed: 0, failed: 0 });
    // D#483 S5-k1b: the parked-stage sweep restarts a stage whose workflow gave up waiting for a spending limit, once the limit allows it.
    const stageResume = createStageResume(pools.runnerPool, { resolveRunSeat, raiseEnvelopeAsk: createEnvelopeAsk(pools.receiptPool), isOperatorAccount: (accountId) => operatorMode(env, accountId).active, startAdvance, buildWaitReason: options.advance?.buildWaitReason ? (accountId, workItemId) => options.advance!.buildWaitReason!(pools.runnerPool, accountId, workItemId) : null, buildFreeSlots: options.advance?.buildFreeSlots ? (accountId, workItemId) => options.advance!.buildFreeSlots!(pools.runnerPool, accountId, workItemId) : null });
    // D#6 GATE-REASK-ON-PUBLIC-OPEN: the webhook's wake for a merge gate that stopped on something time clears.
    const gateReask = createGateReask(pools.runnerPool, { startAdvance });
    // D#6 R2b-3 (C21 section 4): the run after a lost lease or a usage limit is dispatched through the runner target; a second loss fails the work item through the stage driver.
    const followUp = createFollowUpPorts({ pool: pools.runnerPool, registry, buildFailed: (accountId, workItemId, runId, code) => advance.advanceBuildFailed(accountId, workItemId, runId, code) });
    // D#599 HO-2b: a handoff finishes from the runner's event, from `done`, or from the 30 s sweep. The branch head is read through the continuation base (GitHub), the stage driver parks an item whose move cannot go on, and the
    // child's own start (`dispatchChild`) is the seam PL-2's cross-side job fills; until it is wired a child cannot start, and the handoff fails closed with the work saved on its branch.
    const runHandoffs = createRunHandoffs(pools.runnerPool, {
      ...(options.ports.continuationBase ? { base: options.ports.continuationBase } : {}),
      park: async ({ accountId, workItemId, runId, code }) => {
        await advance.advanceBuildFailed(accountId, workItemId, runId, code);
      },
      onError: (runId) => console.warn(JSON.stringify({ event: "run.handoff_failed", run_id: runId })),
    });
    // A run whose ask cannot be raised is skipped, and named here with the database's error code (never its text); the claim goes on to the next run (D#7 DW-R7).
    const raiseMemberPlan = createRunnerPlanAsk(pools.receiptPool, { onFailure: (runId, error) => console.warn(JSON.stringify({ event: "runner.member_plan_ask_run_failed", run_id: runId, code: (error as { code?: unknown } | null)?.code ?? null })) });
    const runnerClaims = createRunnerClaimFacade(pools.runnerPool, { visibility: repoVisibility, ...(jobSigner ? { bindJob: (signed, input) => jobSigner.bindClaim(signed, input) } : {}), followUp, wakeEnabled, raiseMemberPlanAsks: (i) => raiseMemberPlan(i).catch((): number => { console.warn(JSON.stringify({ event: "runner.member_plan_ask_failed", runner_id: i.runnerId })); return 0; }), onError: (runId) => console.warn(JSON.stringify({ event: "runner.follow_up_failed", run_id: runId })), onHandedOff: (i) => runHandoffs.completeRunHandoff({ ...i, forced: false }) });
    // D#6: a passed check-only run asks the item's merge check again, as a finished check on GitHub does.
    const runnerDone = createRunnerDoneFacade(pools.runnerPool, { checkPassed: (input) => reaskMergeGate(pools.runnerPool, { startAdvance }, input) });
    // D#6 R5a-2b (C27 section 1.6): the ticket key is read here, once. Without it (or without the forward host) the ticket route answers 503 and nothing else changes.
    const gitTicketSigner = loadGitTicketSigner(env);
    const runnerGitTickets = createRunnerGitTicketFacade(pools.runnerPool, { signer: gitTicketSigner, audience: githubProxyForwardUrl(githubForward) });
    // D#598 P1f-2: the public-push token and report routes' database half. Needs no setting of its own.
    const publicHost = options.ports.planePublish?.hosted;
    const runnerPlanePush = createRunnerPlanePushFacade(pools.runnerPool, { ...(publicHost?.branchHead ? { publicHead: publicHost.branchHead.bind(publicHost) } : {}), ...(publicHost?.pullRequestState ? { pullRequestState: publicHost.pullRequestState.bind(publicHost) } : {}) });
    // D#6 PUBLIC-MERGE PR2b: the merge-order store, over the same login.
    const planeMerge = createRunnerPlaneMergeStore(pools.runnerPool);
    // D#598 P1f-5b: the sandbox publish step and "Try the push again". The pool, the port and the proxy-only policy are the worker's own.
    const planePublish = createPlanePublish(options.ports.planePublish ? { ...options.ports.planePublish, fixHeads: fixRoundHeadPorts(options.ports), pool: pools.runnerPool, port: sandboxPort, askGate: async (i) => { await reaskMergeGate(pools.runnerPool, { startAdvance }, { accountId: i.accountId, workItemId: i.workItemId, publishedHead: i.publicHead, opened: i.opened }); }, askLook: async (i) => { await requestSiblingAdvance(pools.runnerPool, { startAdvance }, { accountId: i.accountId, workItemId: i.workItemId, prNumber: i.prNumber, merged: { repoFullName: i.codeRepo, prNumber: i.mergedPr }, lookHead: i.since ? `${i.privateHead}:${i.since}` : i.privateHead, ...(i.overlap? { overlap: true } : { partLook: true }) }); }, pipelineOn:(accountId: string) => surfaceOnFor(pools.platformOpsPool, accountId, "pipeline"),networkPolicy: () => buildPublishFirewallPolicy({ githubForward, lookup: options.lookup }) } : null);
    // Restack (restack.ts): a refused stacked piece takes its merged parent in with nobody pressing (the default branch was pushed), and on "Try the push again".
    const restackDeps = { startAdvance, approval: (client: PoolClient, accountId: string, workItemId: string) => stageApprovalGate(client, accountId, workItemId, SIBLING_ENTRY) };
    const unpressedRestack = gateRestackStart(pools.runnerPool, restackDeps);
    const retryPublish: PlanePublish["retryPublish"] = async (i) => {
      const result = await planePublish.retryPublish(i);
      if (result.kind === "refused" && RESTACK_CURES.includes(result.code)) await wakeRestack(pools.runnerPool, fixRoundHeadPorts(options.ports), restackDeps, i, true).catch(() => console.warn(JSON.stringify({ event: "plane.restack_wake_failed", work_item_id: i.workItemId })));
      return result;
    };
    const refusedPublishRepos = createRefusedPublishScan({ platformOpsPool: pools.platformOpsPool, runnerPool: pools.runnerPool });
    const runnerLeaseSweep = createRunnerLeaseSweeper(pools.runnerPool, { followUp, onError: (runId) => console.warn(JSON.stringify({ event: "runner.lease_sweep_failed", run_id: runId })) });
    // A publish run is settled by its recorded pp- name and attempt, never by a name derived from the role.
    const publishSettler = createPublishSettler({ pool: pools.runnerPool, port: sandboxPort });
    // D#6 P5: verify rows no pass will look at again, and verifier runs nobody is going to end, across accounts. On this tick whether or not a stage is wired here.
    const closeAbandonedVerify = createVerifyCloser(pools.runnerPool, (accountId, runId, rowFinished) => endUnstartedRun(pools.runnerPool, accountId, runId, registry, { rowFinished }));
    const stalePublishes = createStalePublishScan({ platformOpsPool: pools.platformOpsPool, runnerPool: pools.runnerPool });
    // On the backstop's slot: finding them walks the accounts on the platform_ops login, which the compute settle's tick never uses.
    const settleStalePublishes = async (): Promise<void> => {
      for (const stale of await stalePublishes()) {
        try {
          await publishSettler.settleIfLost({ id: stale.runId, accountId: stale.accountId });
        } catch {
          // fx-swallow-ok: a fixed-code line; this run is tried again, and the others are not held up by it
          console.warn(JSON.stringify({ event: "plane.stale_publish_sweep_failed", run_id: stale.runId }));
        }
      }
    };
    // Holds that no press of Stop reports (a stage, auto-merge turned off) and take-backs that failed: the backstop's slot, and each gate wake of a repository.
    const disarmAll = async (arms: Awaited<ReturnType<typeof heldArms>>): Promise<void> => {
      if (!openArm) return;
      for (const arm of arms) await disarmHeld({ pool: pools.runnerPool, openGitHub: openArm }, arm);
    };
    const heldArmScan = createHeldArmScan({ platformOpsPool: pools.platformOpsPool, runnerPool: pools.runnerPool });
    const duePartScan = createDuePartScan({ platformOpsPool: pools.platformOpsPool, runnerPool: pools.runnerPool });
    const missedGateScan = createMissedGateScan({ platformOpsPool: pools.platformOpsPool, runnerPool: pools.runnerPool });
    const sweepHeldArms = async (): Promise<void> => {
      // Gate answers no event will ask about again.
      await sweepMissedGateAsks(pools.runnerPool, { startAdvance }, await missedGateScan());
      // The same backstop slot: held parts whose look is due and that no delivery will start any more. One review per reviewed head (the claim).
      for (const { accountId, workItemId, prNumber, merged } of await duePartScan()) {
        await requestSiblingAdvance(pools.runnerPool, { startAdvance }, { accountId, workItemId, prNumber, merged, partLook: true }).catch(() =>
          // fx-swallow-ok: a fixed-code line; the next pass asks again
          console.warn(JSON.stringify({ event: "sibling_conflict_wake.sweep_failed", work_item_id: workItemId })));
      }
      if (openArm) await disarmAll(await heldArmScan());
    };
    const wakeMergeGate: GateReask["wakeMergeGate"] = async (input) => {
      try {
        // A merge or close can hold back an item of the repository paired with this one: with a paired change the pull request is in the public repository and the item in the private one.
        if (openArm) await disarmAll(await withTenant(pools.runnerPool, input.accountId, async (c) => {
          const paired = input.wake.closed === true ? await c.query<{ repo_id: string }>("SELECT repo_id FROM repo_pairing WHERE account_id = $1 AND lower(code_repo) = lower($2) AND repo_id <> $3", [input.accountId, input.wake.repoFullName, input.repoId]) : { rows: [] };
          const arms = [];
          for (const repoId of [input.repoId, ...paired.rows.map((r) => r.repo_id)]) arms.push(...(await heldArms(c, input.accountId, repoId, { pauseUnanswered: true })));
          return arms;
        }));
      } catch {
        // fx-swallow-ok: a fixed-code line; the sweep looks again, and the gate's own wake goes on
        console.warn(JSON.stringify({ event: "hold.wake_disarm_failed", account_id: input.accountId }));
      }
      if (input.wake.closed === true) return 0;
      // A hold label was set: what GitHub already has of the items' merges is taken back. Nothing is asked of the gate here.
      if (input.wake.labeled === true) {
        for (const workItemId of openArm ? await findGateReaskCandidates(pools.runnerPool, input, input.wake) : []) await disarmHeld({ pool: pools.runnerPool, openGitHub: openArm! }, { accountId: input.accountId, workItemId, label: "set" });
        return 0;
      }
      // A hold label came off: a take-back still open is settled first, so that a person's removal after this is theirs.
      if (openArm && input.wake.labelLook === true && input.wake.labelCheck !== true) {
        for (const workItemId of await findGateReaskCandidates(pools.runnerPool, input, input.wake)) await disarmHeld({ pool: pools.runnerPool, openGitHub: openArm }, { accountId: input.accountId, workItemId });
      }
      return gateReask.wakeMergeGate(input);
    };
    const runSweepComputeSettle = async (): Promise<ComputeSettleSweepResult & { lost: LostSweepResult; outside: OutsideMeterResult }> => {
      // The lost-run check goes first and spends part of the tick's time; the settle gets what is left of its budget.
      const began = performance.now();
      let lost: LostSweepResult = { listed: 0, young: 0, stale: 0, settled: 0, alive: 0, unknown: 0, failed: 0, skipped: 0 };
      try {
        lost = await sweepLostRuns({ pool: pools.runnerPool, target: { settleIfLost: (run) => (run.role === PLANE_PUBLISH_ROLE ? publishSettler.settleIfLost(run) : sandboxTarget.settleIfLost(run)) }, onError: (runId) => console.warn(JSON.stringify({ event: "run.lost_sweep_failed", run_id: runId })) });
      } catch {
        // fx-swallow-ok: the list itself failed (a fixed-code line is logged); the compute settle below must still run this tick
        console.warn(JSON.stringify({ event: "run.lost_sweep_list_failed" }));
      }
      // Before the settle, so that a compute hold of a run ended here is its to close.
      await closeAbandonedVerify();
      const left = Math.max(SWEEP_TIME_BUDGET_MS - (performance.now() - began), 0);
      const settled = await sweepComputeSettle({ pool: pools.runnerPool, target: sandboxTarget, timeBudgetMs: left });
      // D#221 OM-2b: the outside meter rides the same tick. It never fails the settle above.
      let outside: OutsideMeterResult = { listed: 0, waiting: 0, read: 0, final: 0, unavailable: 0, failed: 0, skipped: 0 };
      try {
        outside = await sweepOutsideMeter({ pool: pools.runnerPool, modelConnection: targetDeps.modelConnection, decryptTenantKey: targetDeps.decryptTenantKey, flagOn: () => outsideMeterOn(env.FX_OUTSIDE_METER), onError: (runId) => console.warn(JSON.stringify({ event: "run.outside_meter_failed", run_id: runId })), onEscalate: (e) => console.warn(JSON.stringify({ event: "run.outside_meter_needs_owner", run_id: e.runId, kind: e.kind, gateway_usd: e.gatewayUsd, metered_usd: e.meteredUsd })) });
      } catch {
        // fx-swallow-ok: the list itself failed (a fixed-code line is logged); the next tick tries again
        console.warn(JSON.stringify({ event: "run.outside_meter_list_failed" }));
      }
      return { ...settled, lost, outside };
    };
    const runSweepSandboxReap = (input: SweepSandboxReapInput): Promise<SweepSandboxReapResult> =>
      sweepSandboxReap({ pool: pools.runnerPool, port: sandboxPort, stopStray: (run) => sandboxTarget.stopStraySandbox(run) }, input);
    // D#7 DP4b-1: the ask-withdrawal sweep rides the invariant sweep's tick (the same cron, the same cross-tenant shape) on the RECEIPT pool; it never throws, so it cannot fail the invariant result.
    // Forge FA-03c-3b: the stop of an uninstalled or deleted app's backend rides the same tick, on the platform_ops pool. With the worker's signer it issues stop and delete jobs; without one it still removes aged and reported
    // tombstones and says once, at startup, that signing is unavailable.
    const sweepTombstones = createTombstoneSweeper({ pool: pools.platformOpsPool, ...(jobSigner ? { sign: (job: Parameters<typeof jobSigner.signAppBackendJob>[0]) => jobSigner.signAppBackendJob(job) } : {}), warn: (line) => console.warn(line) });
    const runInvariantTick = async (): Promise<Awaited<ReturnType<typeof sweepInvariants>>> => {
      const result = await sweepInvariants({ pool: pools.runnerPool, report: reportError, warn: (line) => console.warn(line) });
      const reversals = options.reversal ? { git: options.reversal, ...(receiptBlock ? { refreshBlock: receiptBlock.refresh } : {}) } : undefined;
      const { nextAskDueAt } = await runAskWindowTick({ pool: pools.receiptPool, warn: (line) => console.warn(line), ...(afterReceipt ? { afterReceipt } : {}), ...(reversals ? { reversals } : {}) });
      await purgeAap({ pool: pools.receiptPool, ready: pools.aapReady, warn: (line) => console.warn(line) });
      await runTombstoneTick(sweepTombstones, (line) => console.warn(line));
      return { ...result, nextAskDueAt };
    };
    const sweepSetupRequestChecks: Worker["sweepSetupRequestChecks"] = async (input) => {
      const counts = await runSetupRequestCheckSweep({ pool: pools.runnerPool, envSource: input.envSource });
      const deadline = input.deadlineAt !== undefined ? { deadlineAt: input.deadlineAt } : {};
      const parity = input.planeParity ? await sweepPlaneParity({ pool: pools.runnerPool, compute: input.planeParity, ...deadline }) : undefined;
      // D#845 ON-27d4b: the twins' parity checks and work run beside the plane parity pass, in the time it leaves.
      const twin = input.twin ? await sweepTwins({ pool: pools.runnerPool, ...input.twin, ...deadline }) : undefined;
      // D#601 MEM-5b: the repo instruction file import runs after the parity pass, in whatever time the tick has left.
      const repoFiles = input.repoFiles ? await sweepRepoInstructionFiles({ pool: pools.runnerPool, ...input.repoFiles, ...deadline }) : undefined;
      if (!parity && !twin && !repoFiles) return counts;
      const extra = [parity, twin, repoFiles].filter((c): c is NonNullable<typeof c> => c !== undefined);
      return {
        ...counts,
        listed: counts.listed + extra.reduce((n, c) => n + c.listed, 0),
        nextDueAt: [counts.nextDueAt, ...extra.map((c) => c.nextDueAt)].reduce<number | null>((a, b) => (a === null ? b : b === null ? a : Math.min(a, b)), null),
        ...(parity ? { parity } : {}),
        ...(twin ? { twin } : {}),
        ...(repoFiles ? { repoFiles } : {}),
      };
    };
    const runSandboxInventory = (input: SandboxInventoryInput): Promise<SandboxInventoryResult> => sandboxInventory({ pool: pools.runnerPool, port: sandboxPort }, input);
    return {
      ...planePublish,
      retryPublish,
      refusedPublishItems: (input: { accountId: string; repoId: string }) => refusedPublishItems(pools.runnerPool, input),
      refusedPublishRepos,
      settleStalePublishes,
      ...runActions,
      ...runnerLeases,
      ...runnerClaims,
      ...runnerDone,
      // D#6: "Run the check again". No starter (no follower) means nothing can be queued.
      orderCheck: (who: { accountId: string; workItemId: string; userId: string }, beforeStart?: BeforeCheckStart): Promise<CheckOrder> =>
        advanceStarter ? orderCheck({ pool: pools.runnerPool, starter: advanceStarter, resolveRunSeat, wakeEnabled: wakeEnabled() }, who, beforeStart) : Promise.resolve({ ok: false, reason: "unavailable" }),
      ...runnerGitTickets,
      ...runnerPlanePush,
      ...createRunnerMemoryProposalsFacade(pools.runnerPool),
      ...createRunnerMemorySyncFacade(pools.runnerPool),
      ...createRunnerAppPublishFacade(pools.runnerPool, options.ports.appPublishTree),
      ...runnerLeaseSweep,
      sweepRunHandoffs: runHandoffs.sweepRunHandoffs,
      // The held restacks (restackHeld.ts) are looked at on the same tick and keep it wanted while one waits.
      sweepParkedStages: async (entries) => {
        const out = await stageResume.sweepParkedStages(entries);
        const held = await restartHeldRestacks({ runnerPool: pools.runnerPool, platformOpsPool: pools.platformOpsPool, ports: fixRoundHeadPorts(options.ports), wake: restackDeps });
        const starts = await releaseHeldStarts({ runnerPool: pools.runnerPool, platformOpsPool: pools.platformOpsPool, reask: { startAdvance } });
        const again = Date.now() + STAGE_RESUME_PASS_SECONDS * 1000;
        return held.waiting + starts.waiting === 0 ? out : { ...out, nextDueAt: Math.min(out.nextDueAt ?? again, again) };
      },
      wakeMergeGate,
      sweepHeldArms,
      wakeConflictingSiblings: gateReask.wakeConflictingSiblings,
      wakeRestacks: (input: { accountId: string; repoId: string }) => wakeRestacks(pools.runnerPool, fixRoundHeadPorts(options.ports), unpressedRestack, input),
      sweepSetupRequestChecks,
      approveSubItem: async (input) => {
        // The launches the split parent's own approval makes: the question about the whole split comes before the first of them (once; it is remembered).
        if (input.viaParentApproval === true) await askAtSplit(pools.runnerPool, createEnvelopeAsk(pools.receiptPool), { accountId: input.principal.accountId, userId: input.principal.userId, workItemId: input.workItemId, isOperatorAccount: (accountId) => operatorMode(env, accountId).active });
        return approveSubItem({ pool: pools.receiptPool, principal: input.principal, ...(afterReceipt ? { afterReceipt } : {}), ...(options.autoStart?.child ? { child: options.autoStart.child } : {}) }, { workItemId: input.workItemId, key: input.key, ...(input.viaParentApproval === true ? { viaParentApproval: true } : {}), ...(input.pressed !== undefined ? { pressed: input.pressed } : {}), ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}) });
      },
      requestReversal: (input) => requestReversalFor({ pool: pools.receiptPool, planner: createReversalPlanner(pools.receiptPool) }, input.principal, { receiptId: input.receiptId, ...(input.confirmEstimateUsd === undefined ? {} : { confirmEstimateUsd: input.confirmEstimateUsd }) }),
      retryReversal: (input) => retryReversalFor({ pool: pools.receiptPool, planner: createReversalPlanner(pools.receiptPool) }, input.principal, { reversalId: input.reversalId }),
      confirmReversal: (input) => confirmReversalFor({ pool: pools.receiptPool, planner: createReversalPlanner(pools.receiptPool) }, input.principal, { reversalId: input.reversalId, confirmEstimateUsd: input.confirmEstimateUsd }),
      answerDecisionAsk: (input) => answerAsk({ pool: pools.receiptPool, principal: input.principal, reversal: createReversalPlanner(pools.receiptPool), envelopeRaise: createItemEnvelopeRaiser((accountId) => operatorMode(env, accountId).active), ...(afterReceipt ? { afterReceipt } : {}), ...(input.signal ? { signal: input.signal } : {}), ...(options.autoStart?.child ? { child: options.autoStart.child } : {}) }, { askId: input.askId, choice: input.choice }),
      sweepBranchCleanups: (input) => runBranchCleanupSweep({ pool: pools.runnerPool, signer: gitTicketSigner, github: input.github, ...(input.closePr ? { closePr: input.closePr } : {}), ...(input.closeIssue ? { closeIssue: input.closeIssue } : {}) }),
      sweepPrSlotHolders: (input) => runPrSlotSweep({ pool: pools.runnerPool, openClient: input.github }),
      reconcilePrHolder: (input) => reconcileHolder(pools.runnerPool, input.github, input.accountId, input.workItemId),
      planeMerge,
      withRunnerPool: (fn) => fn(pools.runnerPool),
      sweepProposalVerification: verifySweep,
      sweepDocsCodeAnalysis: docsCodeAnalysis,
      sweepVerifyStage: verifyStageTick,
      sweepAutoStart: autoStart,
      sweepDiscoveryQueue: discoveryDrain,
      sweepDiscoverySchedule: discoverySchedule,
      completeRunHandoff: runHandoffs.completeRunHandoff,
      completeHandoffOnDone: runHandoffs.completeHandoffOnDone,
      ...runnerQueue,
      ...runnerNotices,
      sweepInvariants: runInvariantTick,
      ...preview,
      ...retry,
      ...advance,
      ...resume,
      ...continuation,
      resolveRunSeat,
      ...createSurveyStart({ pool: pools.runnerPool, registry, resolveRunSeat }),
      sweepComputeSettle: runSweepComputeSettle,
      sweepSandboxReap: runSweepSandboxReap,
      sandboxInventory: runSandboxInventory,
      registry,
      engineCommandSigner: jobSigner ? { keyId: jobSigner.keyId, signEngineCommand: (command) => jobSigner.signEngineCommand(command), signSandboxCommand: (command) => jobSigner.signSandboxCommand(command), signMachineJob: (job) => jobSigner.signMachineJob(job), signAppBackendJob: (job) => jobSigner.signAppBackendJob(job), signMachineCommand: (command) => jobSigner.signMachineCommand(command) } : null,
      pools,
      sandboxPort,
      githubForward,
      targetDeps,
      authorCheck,
      close: () => pools.close()
    };
  } catch (err) {
    await pools.close();
    throw err;
  }
}

let instance: Promise<Worker> | undefined;

/**
 * The public factory. Safe to call from every route: the first call builds the
 * worker (pools, guards, port, registry) and every later call, concurrent or
 * not, gets the same promise, so a cold route never reopens pools or re-runs
 * the guards. The first call's options win. A failed build is not kept, so the
 * next call tries again. Returns only the registry and `close()`; `close()`
 * also forgets the instance.
 */
export function createWorker(options: CreateWorkerOptions): Promise<Worker> {
  if (instance) return instance;
  const mine: Promise<Worker> = buildWorker(options).then(
    ({
      registry,
      engineCommandSigner,
      resolveRunSeat,
      orderCheck,
      startSurveyRun,
      endSurveyAtDeadline,
      sweepComputeSettle,
      sweepAutoStart,
      sweepDiscoveryQueue,
      sweepDiscoverySchedule,
      sweepSandboxReap,
      sandboxInventory: inventory,
      close,
      claimRunAction,
      settleRunAction,
      listDueRunActions,
      purgeRunActions,
      cancelRun,
      performCancelRun,
      performCancelWorkItem,
      failRunnerLeases,
      claimRunnerRun,
      heartbeatRunnerRun,
      ingestRunnerEvents,
      beginRunnerDone,
      noteScopeRefusal,
      noteCloudClose,
      finishRunnerDone,
      gitTicketContext,
      signGitTicket,
      planePushGrant,
      planePushPairing,
      planePushSettleGrant,
      planePushReportContext,
      planePushRecordReport,
      memoryProposals,
      memorySync,
      memorySyncDown,
      appPublish,
      appPublishReady,
      sweepRunnerLeases,
      sweepRunHandoffs,
      completeRunHandoff,
      completeHandoffOnDone,
      publishPairedChange,
      retryPublish,
      autoRetryPublish,
      refusedPublishItems,
      refusedPublishRepos,
      settleStalePublishes,
      sweepHeldArms,
      settlePairedBuild,
      openPublicPullRequest,
      sweepRunnerQueue,
      sweepRunnerNotices,
      sweepInvariants: runInvariants,
      sweepParkedStages,
      wakeMergeGate,
      wakeConflictingSiblings,
      wakeRestacks,
      sweepSetupRequestChecks,
      answerDecisionAsk,
      requestReversal,
      confirmReversal,
      retryReversal,
      approveSubItem,
      sweepBranchCleanups,
      sweepPrSlotHolders,
      reconcilePrHolder,
      planeMerge,
      withRunnerPool,
      sweepProposalVerification,
      sweepDocsCodeAnalysis,
      sweepVerifyStage,
      performStartPreview,
      previewReady,
      performRetryRun,
      performAdvanceWorkItem,
      performRespecWorkItem,
      performAmendSpec,
      performResumeDecision,
      performContinueWorkItem,
      advanceLoadItem,
      advanceStartRun,
      advanceRunOutcome,
      advanceTriage,
      advancePanel,
      advanceSpec,
      advanceBuild,
      advanceBuildFailed,
      advanceDecision,
      advanceRecordFollowUps,
      advanceBuildChangedNothing,
      advanceRecordNoChange,
      advancePrFound,
      advanceLightSpec,
      advanceRespec,
      advanceLoadReview,
      advanceLoadSpecText,
      advanceRecordRound,
      advanceRecordMergeOnly,
      advanceFailedChecks,
      advanceStartFix,
      capacityClaimPass,
      advanceStartCheckFix,
      advanceContinue,
      advanceReviewRuns,
      advanceDeltaRuns,
      advanceEarlierReviews,
      advanceMergeGate,
      advanceMergeOrder,
      advanceVerifiedReviewGate,
      advanceRecordEvent,
      advanceCancel,
      advanceHaltUnpublished,
      advanceCancelStepRuns,
      advanceStartGate,
      advanceFixGate
    }) => {
      let closing: Promise<void> | undefined;
      return {
        registry,
        engineCommandSigner,
        resolveRunSeat,
        orderCheck,
        startSurveyRun,
        endSurveyAtDeadline,
        sweepComputeSettle,
        sweepSandboxReap,
        sandboxInventory: inventory,
        claimRunAction,
        settleRunAction,
        listDueRunActions,
        purgeRunActions,
        cancelRun,
        performCancelRun,
        performCancelWorkItem,
        failRunnerLeases,
        claimRunnerRun,
        heartbeatRunnerRun,
        ingestRunnerEvents,
        beginRunnerDone,
        noteScopeRefusal,
        noteCloudClose,
        finishRunnerDone,
        gitTicketContext,
        signGitTicket,
        planePushGrant,
        planePushPairing,
        planePushSettleGrant,
        planePushReportContext,
        publishPairedChange,
        retryPublish,
        autoRetryPublish,
        refusedPublishItems,
        refusedPublishRepos,
        settleStalePublishes,
        sweepHeldArms,
        settlePairedBuild,
        openPublicPullRequest,
        planePushRecordReport,
        memoryProposals,
        memorySync,
        memorySyncDown,
        appPublish,
        appPublishReady,
        sweepRunnerLeases,
        sweepRunHandoffs,
        completeRunHandoff,
        completeHandoffOnDone,
        sweepRunnerQueue,
        sweepRunnerNotices,
        sweepInvariants: runInvariants,
        sweepParkedStages,
        wakeMergeGate,
        wakeConflictingSiblings,
        wakeRestacks,
        sweepSetupRequestChecks,
        answerDecisionAsk,
        requestReversal,
        confirmReversal,
        retryReversal,
        approveSubItem,
        sweepBranchCleanups,
        sweepPrSlotHolders,
        reconcilePrHolder,
        planeMerge,
        withRunnerPool,
        sweepProposalVerification,
        sweepDocsCodeAnalysis,
        sweepVerifyStage,
        sweepAutoStart,
        sweepDiscoveryQueue,
        sweepDiscoverySchedule,
        performStartPreview,
        previewReady,
        performRetryRun,
        performAdvanceWorkItem,
        performRespecWorkItem,
        performAmendSpec,
        performResumeDecision,
        performContinueWorkItem,
        advanceLoadItem,
        advanceStartRun,
        advanceRunOutcome,
        advanceTriage,
        advancePanel,
        advanceSpec,
        advanceBuild,
        advanceBuildFailed,
        advanceDecision,
        advanceRecordFollowUps,
        advanceBuildChangedNothing,
        advanceRecordNoChange,
        advancePrFound,
        advanceLightSpec,
        advanceRespec,
        advanceLoadReview,
        advanceLoadSpecText,
        advanceRecordRound,
        advanceRecordMergeOnly,
        advanceFailedChecks,
        advanceStartFix,
        capacityClaimPass,
        advanceStartCheckFix,
        advanceContinue,
        advanceReviewRuns,
        advanceDeltaRuns,
        advanceEarlierReviews,
        advanceMergeGate,
        advanceMergeOrder,
        advanceVerifiedReviewGate,
        advanceRecordEvent,
        advanceCancel,
        advanceHaltUnpublished,
        advanceCancelStepRuns,
        advanceStartGate,
        advanceFixGate,
        // Once only; and it forgets the instance only while that is still this one,
        // so a stale close() after a rebuild neither clears nor closes the newer worker.
        // A rejected close is not kept: the next call tries again. That is safe because the
        // pools' own close settles every pool end and so does not reject on a second `end()`.
        close: () => {
          if (instance === mine) instance = undefined;
          closing ??= close().catch((err: unknown) => {
            closing = undefined;
            throw err;
          });
          return closing;
        },
      };
    },
    (err: unknown) => {
      if (instance === mine) instance = undefined;
      throw err;
    },
  );
  instance = mine;
  return mine;
}

/** Test-only (not exported from index.ts). */
export function forgetWorkerForTests(): void {
  instance = undefined;
}
