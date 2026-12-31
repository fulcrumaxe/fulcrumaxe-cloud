import type { Pool } from "pg";
import { NextRequest, NextResponse } from "next/server";
import { createPool } from "@fx/db/src/pool";
import {
  handleGithubWebhookEventForApp,
  isHandledEventName,
  loadAppCredentials,
  recordInstallationLifecycle,
  selectWebhookApp,
  verifyWebhookSignature,
  type ApplyHooks,
  type AppCredentialsSource,
  type GithubWebhookDbDeps,
  type GithubWebhookPayload,
  type HandleWebhookResult,
} from "@fx/github";
import { buildSyncRepos } from "../../../../lib/github/repoSync";
import { closeOpenedIssues } from "@fx/worker";
import { createIssueCloseOpener } from "../../../../lib/github/issueClose";
import { wakeMergeQueue } from "../../../../lib/mergeQueue";
import { wakeGateReask } from "../../../../lib/gateReask";
import { wakeSiblingConflicts } from "../../../../lib/siblingConflictWake";
import { wakePlaneParity } from "../../../../lib/planeParityWake";
import { wakeTwinParity } from "../../../../lib/twinParityWake";
import { wakeEngineUpdateAuto } from "../../../../lib/engineUpdateAutoWake";
import { markTwinParityDue } from "@fx/core/src/repos/twinParityDue.js";
import { wakeRepoInstructionImport, wakeRepoInstructionImportOnConnect } from "../../../../lib/repoInstructionWake";
import { intakeAllowlist } from "../../../../lib/github/intakeTrust";
import { issueAuthorPermission } from "../../../../lib/github/issueAuthorPermission";
import { platformBotLogins } from "../../../../lib/github/authorTrust";
import { deleteTwinPublishBranch } from "../../../../lib/github/twinPublishBranch";
import { buildLeakDetectorDeps } from "../../../../lib/github/leakDetectorDeps";
import { repoHasEngineLoop } from "../../../../lib/github/repoHasEngineLoop";
import { issueHasLabel, senderPermission } from "../../../../lib/github/senderPermission";
import { emitDomainEvent } from "@fx/core/src/domain-events/emit.js";
import { markWorkPending } from "@fx/core/src/pendingWork";
import { markDiscoveryDrainPending } from "../../../../lib/discoveryWake";
import { engineUpdateRestartNow, finishNow } from "../../../../lib/onboardingHandoff";
import { reportError } from "@fx/telemetry";

/**
 * D#2 H13a: GitHub App webhook intake. Every piece of actual logic --
 * signature verification (body criterion 1), event mapping (body
 * criterion 2), tenant resolution, and the database write (C18, C7, C25
 * item 2) -- lives in @fx/github's handleGithubWebhookEvent; this file
 * only translates NextRequest/NextResponse and supplies real deps from
 * env, matching apps/web/app/api/stripe/webhook/handler.ts's pattern
 * (injectable deps + an injectable `handle`, so handler.test.ts stays a
 * thin route-layer test with no real Postgres).
 *
 * Reads the RAW body via a capped stream read -- GitHub's signature is
 * computed over the exact bytes sent, and Route handlers have no default
 * body-size cap (same reasoning as the Stripe handler's own fix round 2).
 */

/** GitHub webhook payloads are well under this; anything larger is refused rather than buffered. */
export const MAX_GITHUB_WEBHOOK_BODY_BYTES = 5_000_000;

class BodyTooLargeError extends Error {}

async function readBodyCapped(req: NextRequest, maxBytes: number): Promise<string> {
  const reader = req.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new BodyTooLargeError();
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
}

export interface GithubWebhookHandlerDeps extends GithubWebhookDbDeps {
  /** Per-App credentials; the delivery's target-id header picks which kind's webhook secret verifies it. */
  appCredentials: AppCredentialsSource;
  /**
   * D#845 Ruling 122: called after a merged install pull request has moved its setup to the finish phase, so the Discussions, the team-log issue and the first session start are made right after the delivery is answered
   * instead of on the next reconcile tick (the marker below stays the backstop). Must not throw or wait. Absent: only the tick acts.
   */
  afterSetupFinished?: (() => void) | undefined;
  /** Bug 54: called after a merged engine update has moved to its restart phase, so the restart is issued right after the delivery is answered. Must not throw or wait. Absent (or a failure): the reconcile tick, which counts a waiting restart as work, issues it. */
  afterEngineUpdateMerged?: ((accountId: string, repoId: string) => void) | undefined;
}

let cachedAppUserPool: Pool | undefined;
let cachedPlatformOpsPool: Pool | undefined;

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} must be set`);
  }
  return value;
}

export { markDiscoveryDrainPending };

export function defaultGithubWebhookDeps(): GithubWebhookHandlerDeps {
  if (!cachedAppUserPool) {
    cachedAppUserPool = createPool(requireEnv("DATABASE_URL_APP_USER"));
  }
  if (!cachedPlatformOpsPool) {
    cachedPlatformOpsPool = createPool(requireEnv("DATABASE_URL_PLATFORM_OPS"));
  }
  // C7 / C25 item 2 hook points. D#31 API-4a wires the real
  // `emitDomainEvent` here (comment 18587796: "API-4 wires the real
  // emitDomainEvent into H13a's hook point with one registration line").
  // `syncDefaultBranchMcpConfig` (D#47 M12) is still unwired.
  //
  // eventMapper.ts's `EmitDomainEvent` returns Promise<void>; @fx/core's
  // `emitDomainEvent` returns Promise<EmittedDomainEvent> (the caller
  // rarely needs the generated id back). TypeScript's "a function
  // returning anything is assignable where void is expected" leniency
  // only applies to the return value itself, not through a Promise's type
  // parameter -- Promise<EmittedDomainEvent> is not assignable to
  // Promise<void> -- so this one-line adapter discards it explicitly.
  const hooks: ApplyHooks = {
    emitDomainEvent: async (client, event) => {
      await emitDomainEvent(client, event);
    },
  };
  return {
    appCredentials: loadAppCredentials(process.env),
    appUserPool: cachedAppUserPool,
    platformOpsPool: cachedPlatformOpsPool,
    hooks,
    // D#519 MQ3-b: a pull request or CI event for a repo with a live merge-queue entry wakes the queue. The merge gate asks itself again when the public pull
    // request opens or its checks finish green (D#6). A merged pull request also wakes the repository's other open pull requests that now conflict. They are independent: one failing does not skip the others.
    onRepoEvent: async (event) => {
      // D#893: the wakes of the merge queue, gate re-ask, sibling conflicts, plane parity and instruction import are the pipeline's; an account without that surface gets only the twin parity wake.
      const pool = cachedAppUserPool!;
      const wakes: Array<Promise<unknown>> = event.pipelineOn === false ? [wakeTwinParity(pool, event, markTwinParityDue), wakeEngineUpdateAuto(pool, event)] : [wakeEngineUpdateAuto(pool, event), wakeMergeQueue(pool, event), wakeGateReask(pool, event), wakeSiblingConflicts(pool, event), wakePlaneParity(pool, event), wakeTwinParity(pool, event, markTwinParityDue), wakeRepoInstructionImport(pool, event)];
      const results = await Promise.allSettled(wakes);
      const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed) throw failed.reason;
    },
    onDiscoveryQueued: async (accountId, runs) => {
      await markDiscoveryDrainPending();
      await wakeRepoInstructionImportOnConnect(cachedAppUserPool!, accountId, runs.map((r) => r.repoId));
    },
    afterSetupFinished: () => finishNow(),
    afterEngineUpdateMerged: (accountId, repoId) => engineUpdateRestartNow(undefined, accountId, repoId),
    allowlist: intakeAllowlist() ?? undefined,
    issueAuthorPermission,
    deleteTwinPublishBranch,
    // D#845 TR-10: the leak detector on a two-repo twin's public repository; always wired in production.
    leakDetector: buildLeakDetectorDeps(),
    botLogins: () => platformBotLogins(),
    // Migration 1276: the issue the platform opened for an item is closed once the item's work is in.
    closeOpenedIssues: async (target) => closeOpenedIssues(cachedAppUserPool!, createIssueCloseOpener(), target),
    senderPermission,
    issueHasLabel,
    repoHasEngineLoop,
    syncRepos: buildSyncRepos({
      platformOpsPool: cachedPlatformOpsPool,
      appUserPool: cachedAppUserPool,
      appCredentials: loadAppCredentials(process.env),
    }),
  };
}

/** One coded line for every pull request delivery from an engine install branch, so a dropped or unmatched merge is visible (the head ref is ours to name; nothing else from the payload is written). */
function logInstallPullRequestDelivery(eventName: string, payload: unknown, result: HandleWebhookResult): void {
  if (eventName !== "pull_request") return;
  const p = payload as { action?: unknown; pull_request?: { head?: { ref?: unknown }; merged?: unknown } } | null;
  const ref = p?.pull_request?.head?.ref;
  if (typeof ref !== "string" || !/^fx\/engine-install-[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$/.test(ref)) return;
  console.log(
    JSON.stringify({
      event: "onboarding.install_pr_webhook",
      action: typeof p?.action === "string" ? p.action.slice(0, 32) : null,
      merged: p?.pull_request?.merged === true,
      handled: result.handled,
      applied: result.handled ? result.result.applied : result.reason.slice(0, 64),
      outcome: result.handled && "outcome" in result.result ? String(result.result.outcome) : null,
    }),
  );
}

export async function githubWebhookHandler(
  req: NextRequest,
  deps: GithubWebhookHandlerDeps = defaultGithubWebhookDeps(),
  handle = handleGithubWebhookEventForApp,
): Promise<NextResponse> {
  // Body criterion 1: signature presence is checked BEFORE the body is
  // read -- an unauthenticated caller must not be able to make this
  // function buffer an arbitrarily large body before ever being rejected.
  const signatureHeader = req.headers.get("x-hub-signature-256");
  if (!signatureHeader) {
    return NextResponse.json({ error: "missing_signature" }, { status: 401 });
  }
  // D#2 H13e-2: the sending App is chosen by GitHub's target-id header,
  // BEFORE the body is read or any HMAC is computed. An absent or unknown
  // id (including a kind that is not configured) gets the same generic 401
  // as a bad signature; the secrets are never tried in turn.
  const app = selectWebhookApp(deps.appCredentials, req.headers.get("x-github-hook-installation-target-id"));
  if (!app) {
    return NextResponse.json({ error: "invalid_signature" }, { status: 401 });
  }

  const contentLengthHeader = req.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader);
    if (!Number.isFinite(contentLength) || contentLength > MAX_GITHUB_WEBHOOK_BODY_BYTES) {
      return NextResponse.json({ error: "payload_too_large" }, { status: 413 });
    }
  }

  let rawBody: string;
  try {
    rawBody = await readBodyCapped(req, MAX_GITHUB_WEBHOOK_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return NextResponse.json({ error: "payload_too_large" }, { status: 413 });
    }
    throw err;
  }

  // Body criterion 1: constant-time compare, 401 on a bad signature --
  // BEFORE anything else touches the payload or the database.
  if (!verifyWebhookSignature(rawBody, signatureHeader, app.webhookSecret)) {
    return NextResponse.json({ error: "invalid_signature" }, { status: 401 });
  }

  const eventName = req.headers.get("x-github-event");
  const deliveryId = req.headers.get("x-github-delivery");
  if (!eventName || !deliveryId) {
    return NextResponse.json({ error: "missing_event_headers" }, { status: 400 });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    // fx-swallow-ok: a body that is not JSON is the sender's mistake and is answered 400; the signature was already verified
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }

  if (!isHandledEventName(eventName)) {
    // Out-of-scope event (e.g. star, fork, ping): acknowledged and
    // ignored, same shape as the Stripe handler's own out-of-scope
    // events -- GitHub retries on anything but 2xx.
    return NextResponse.json({ handled: false, reason: "unhandled_event_type" }, { status: 200 });
  }

  // D#2 H17e: the verified delivery records who installed the App (and its
  // deleted/suspended state) before the per-kind gate decides anything else.
  if (eventName === "installation") {
    await recordInstallationLifecycle(deps, app.kind, payload);
    // Wakes the reconciler for the next cron tick (it is otherwise gated to every fourth slot). Its jobs still run on their own intervals, so this
    // does not re-sync installations sooner by itself (that job is 6-hourly); it makes sure a tick is not skipped while one is due.
    void markWorkPending("reconcile");
  }
  // CRON-OBS-1: repositories added to an installation wake the reconciler the same way. If this delivery's own repo sync is lost, the
  // repo re-sync job (github_repos, on its own interval) must not then wait for the reconciler's slow slot grid to be allowed to connect.
  if (eventName === "installation_repositories" && (payload as { action?: unknown } | null)?.action === "added") {
    void markWorkPending("reconcile");
  }

  const result: HandleWebhookResult = await handle(deps, eventName, payload as GithubWebhookPayload, deliveryId, app.kind);
  // D#845 ON-13a4: a merged install pull request moves its setup to the finish phase; wake the reconciler so the Discussions and the team-log issue are made on the next tick.
  // D#845 ON-15c: a merged engine update is waiting for its restart: the same wake.
  if (result.handled && (result.result.applied === "setup_install_pr_closed" || result.result.applied === "engine_update_pr_closed") && result.result.outcome === "finished") void markWorkPending("reconcile");
  logInstallPullRequestDelivery(eventName, payload, result);
  // D#845 Ruling 122: a person is waiting on the finish of a merged install, so it runs now; a failure here is the tick's to redo (the claim lease lapses).
  if (result.handled && result.result.applied === "setup_install_pr_closed" && result.result.outcome === "finished") {
    try {
      deps.afterSetupFinished?.();
    } catch (err) {
      reportError(err, { stage: "github_webhook.after_setup_finished", route: "/api/github/webhook", code: "internal_error" });
    }
  }
  // Bug 54: the restart of a merged engine update is issued now (the tick's pass, held to this repo), followed by the runner wake inside it; a failure leaves it to the tick, which counts a waiting restart as work.
  if (result.handled && result.result.applied === "engine_update_pr_closed" && result.result.outcome === "finished") {
    try {
      deps.afterEngineUpdateMerged?.(result.result.accountId, result.result.repoId);
    } catch (err) {
      reportError(err, { stage: "github_webhook.after_engine_update_merged", route: "/api/github/webhook", code: "internal_error" });
    }
  }
  // The tenant ids of an engine update stay internal (they went to the restart above): the sender of the delivery is answered without them.
  if (result.handled && result.result.applied === "engine_update_pr_closed") {
    const { accountId: _accountId, repoId: _repoId, ...rest } = result.result;
    return NextResponse.json({ ...result, result: rest }, { status: 200 });
  }
  return NextResponse.json(result, { status: 200 });
}
