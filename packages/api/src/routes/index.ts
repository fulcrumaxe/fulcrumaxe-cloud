import { validateRegistry, type RouteEntry } from "../registry.js";
import { accountRoutes } from "./account.js";
import { accountExportRoutes } from "./accountExport.js";
import { accountDisconnectAllRoutes } from "./accountDisconnectAll.js";
import { accountDeletionRoutes } from "./accountDeletion.js";
import { runRoutes } from "./runs.js";
import { workItemRoutes } from "./work-items.js";
import { workItemPriorityRoutes } from "./work-item-priority.js";
import { workItemIssueRoutes } from "./work-item-issue.js";
import { tokenRoutes } from "./tokens.js";
import { statsRoutes } from "./stats.js";
import { workItemActivityRoutes } from "./work-item-activity.js";
import { runContextRoutes } from "./run-context.js";
import { contextRuleRoutes } from "./context-rules.js";
import { contextSettingsRoutes } from "./context-settings.js";
import { runInsightRoutes } from "./run-insight.js";
import { webhookEndpointRoutes } from "./webhook-endpoints.js";
import { eventRoutes } from "./events.js";
import { modelConnectionRoutes } from "./model-connection.js";
import { vercelConnectionRoutes } from "./vercel-connection.js";
import { machineCredentialRoutes } from "./machine-credential.js";
import { machineCredentialScalewayRoutes } from "./machine-credential-scaleway.js";
import { machineLicenceRoutes } from "./machine-licences.js";
import { machineServerRoutes } from "./machine-servers.js";
import { machineSshKeyRoutes } from "./machine-ssh-keys.js";
import { appRoutes } from "./apps.js";
import { machineParkRoutes } from "./machine-park.js";
import { machineUnparkRoutes } from "./machine-unpark.js";
import { repoRoutes } from "./repos.js";
import { roleRoutes } from "./roles.js";
import { decisionSettingRoutes } from "./decision-settings.js";
import { engineBridgeConnectRoutes } from "./engine-bridge-connect.js";
import { engineCommandRoutes } from "./engine-commands.js";
import { actionRuleRoutes } from "./action-rules.js";
import { askSettingRoutes } from "./ask-settings.js";
import { discoveryRoutes } from "./discovery.js";
import { followUpRoutes } from "./followUps.js";
import { planWritebackRoutes } from "./planWriteback.js";
import { setupRequestRoutes } from "./setupRequests.js";
import { decisionAskRoutes } from "./decisionAsks.js";
import { engineDecisionRoutes } from "./engine-decisions.js";
import { subItemApprovalRoutes } from "./subItemApprovals.js";
import { receiptRoutes } from "./receipts.js";
import { mergeReadyRoutes } from "./mergeReady.js";
import { verifySignInRoutes } from "./verifySignIn.js";
import { stalledItemRoutes } from "./stalledItems.js";
import { githubRoutes } from "./github.js";
import { billingRoutes } from "./billing.js";
import { runLimitRoutes } from "./run-limits.js";
import { runnerConcurrencyRoutes } from "./runner-concurrency.js";
import { runnerDeviceRoutes } from "./runnerDevice.js";
import { buildConcurrencyRoutes } from "./build-concurrency.js";
import { verifySettingsRoutes } from "./verify-settings.js";
import { runnerRoutingRoutes } from "./runner-routing.js";
import { auditLogRoutes } from "./audit-log.js";
import { appBridgeRoutes } from "./app-bridge.js";
import { runActionRoutes } from "./run-actions.js";
import { workItemActionRoutes } from "./work-item-actions.js";
import { onboardingRoutes } from "./onboarding.js";
import { runEventsExportRoutes } from "./runEventsExport.js";
import { commentRoutes, discussionRoutes } from "./discussions.js";
import { siteRoutes } from "./sites.js";
import { sitekitBillingRoutes } from "./sitekitBilling.js";
import { sitePreviewRoutes } from "./sitePreview.js";
import { planRoutes } from "./plan.js";
import { proposalRoutes } from "./proposals.js";
import { proposalEnvelopeRoutes } from "./proposal-envelopes.js";
import { envelopeSettingRoutes } from "./envelope-settings.js";
import { correctionRoutes } from "./corrections.js";
import { assistantRoutes } from "./assistant.js";
import { runHandoffRoutes } from "./run-handoff.js";
import { memoryRoutes } from "./memory.js";
import { engineRoutes } from "./engine.js";
import { engineHaltRoutes } from "./engine-halt.js";
import { engineWatchRoutes } from "./engine-watch.js";
import { accountNoticeRoutes } from "./account-notices.js";
import { notificationPreferenceRoutes } from "./notification-preferences.js";
import { enginePlanRoutes } from "./enginePlan.js";
import { repoGithubIdentityRoutes } from "./repo-github-identity.js";
import { repoPreflightRoutes } from "./repoPreflight.js";
import { interviewSessionRoutes } from "./interview-sessions.js";
import { newProjectInterviewRoutes } from "./new-project-interview.js";
import { interviewGapRoutes } from "./interview-gap.js";
import { interviewSignalsRoutes } from "./interview-signals.js";
import { interviewTurnRoutes } from "./interview-turn.js";
import { labsVisualQaRoutes } from "./labs-visual-qa.js";
import { wallpaperRoutes } from "./wallpapers.js";

/**
 * The one array every other piece of API-1 reads from: the catch-all's
 * dispatch table (`handler.ts`), the OpenAPI document (`openapi.ts`),
 * and the inventory test. A new resource is one module in
 * `packages/api/src/routes/` plus one line here.
 *
 * API-1c adds the first entry (`GET /api/v1/account`); every task after
 * that keeps extending this same array. D#31 API-3a adds `runRoutes` and
 * `workItemRoutes` (runs and work-item reads). API-3b adds `tokenRoutes`.
 * D#45 S3 adds `statsRoutes` (`GET /stats`, `GET /work-items/{id}/timeline`).
 * D#31 API-4b adds `webhookEndpointRoutes`. D#31 API-5 adds `eventRoutes`
 * (the JSON half of the two event streams; the SSE half is the two route
 * files under apps/web/app/api/v1/). D#31 API-2 adds `modelConnectionRoutes`; D#598 P8d-2 adds `vercelConnectionRoutes`.
 * D#31 API-8a adds `repoRoutes` and `roleRoutes`. API-8c adds `githubRoutes`.
 * API-7a adds `billingRoutes` (usage and budgets reads).
 * API-8d adds `runLimitRoutes` (run limits read and set).
 * API-7b adds `auditLogRoutes`. API-6a-2 adds `runActionRoutes`.
 * D#45 S8a adds `runEventsExportRoutes` (the per-run NDJSON download).
 * D#483 P4 adds `workItemActivityRoutes` (what the pipeline is doing for one work item); P5 adds `runInsightRoutes`. D#600 CX-8 adds `runContextRoutes` (what one run loaded into its context); CX-5a adds `contextRuleRoutes` (the pins and excludes).
 */
export const ROUTES: RouteEntry[] = [
  ...accountRoutes,
  ...accountExportRoutes,
  ...accountDisconnectAllRoutes,
  ...accountDeletionRoutes,
  ...runRoutes,
  ...workItemRoutes,
  ...workItemPriorityRoutes,
  ...workItemIssueRoutes,
  ...tokenRoutes,
  ...statsRoutes,
  ...workItemActivityRoutes,
  ...workItemActionRoutes,
  ...runInsightRoutes,
  ...runContextRoutes,
  ...contextRuleRoutes,
  ...contextSettingsRoutes,
  ...webhookEndpointRoutes,
  ...eventRoutes,
  ...modelConnectionRoutes,
  ...vercelConnectionRoutes,
  ...machineCredentialRoutes,
  ...machineCredentialScalewayRoutes,
  ...machineLicenceRoutes,
  ...machineServerRoutes,
  ...machineSshKeyRoutes,
  ...appRoutes,
  ...machineParkRoutes,
  ...machineUnparkRoutes,
  ...repoRoutes,
  ...roleRoutes,
  ...decisionSettingRoutes,
  ...askSettingRoutes,
  ...discoveryRoutes,
  ...followUpRoutes,
  ...planWritebackRoutes,
  ...setupRequestRoutes,
  ...decisionAskRoutes,
  ...engineDecisionRoutes,
  ...subItemApprovalRoutes,
  ...receiptRoutes,
  ...mergeReadyRoutes,
  ...verifySignInRoutes,
  ...stalledItemRoutes,
  ...actionRuleRoutes,
  ...githubRoutes,
  ...billingRoutes,
  ...runLimitRoutes,
  ...runnerConcurrencyRoutes,
  ...runnerDeviceRoutes,
  ...buildConcurrencyRoutes,
  ...verifySettingsRoutes,
  ...runnerRoutingRoutes,
  ...auditLogRoutes,
  ...appBridgeRoutes,
  ...runActionRoutes,
  ...onboardingRoutes,
  ...runEventsExportRoutes,
  ...discussionRoutes,
  ...commentRoutes,
  ...siteRoutes,
  ...sitekitBillingRoutes,
  ...sitePreviewRoutes,
  ...planRoutes,
  ...proposalRoutes,
  ...proposalEnvelopeRoutes,
  ...envelopeSettingRoutes,
  ...correctionRoutes,
  ...assistantRoutes,
  ...runHandoffRoutes,
  ...memoryRoutes,
  ...engineCommandRoutes,
  ...engineBridgeConnectRoutes,
  ...engineRoutes,
  ...engineHaltRoutes,
  ...engineWatchRoutes,
  ...notificationPreferenceRoutes,
  ...accountNoticeRoutes,
  ...enginePlanRoutes,
  ...repoGithubIdentityRoutes,
  ...repoPreflightRoutes,
  ...interviewSessionRoutes,
  ...newProjectInterviewRoutes,
  ...interviewSignalsRoutes,
  ...interviewTurnRoutes,
  ...interviewGapRoutes,
  ...labsVisualQaRoutes,
  ...wallpaperRoutes,
];

// Fails fast (at import time, so both the test suite and `next start`
// itself refuse to boot) if any startsRun:true entry ever lists 'token'.
validateRegistry(ROUTES);
