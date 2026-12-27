import type { Target } from "@fx/features/src/surfaceClassification";

/**
 * Which product surface each `apps/web` route file belongs to (D#893), one exact entry per `ROUTES.allowlist` line, for the route families mapped so far.
 *
 *   - a surface key other than `engine`: the route answers 404 `surface_off` while the account does not have it, before any side effect;
 *   - `engine`: the engine product alone, always reachable, never asks the database;
 *   - `always`: shared by every product and always reachable; some are (marked) gated by their content, never by the route itself.
 *
 * The inventory test (`test/runnerSurfaceInventory.test.ts`) fails on a `runner/` or `runners/` allowlist line with no entry here, on an entry whose route is gone, on a
 * route whose source does not declare its non-engine surface, and on an entry that disagrees with the catalogue (`classifyWebRoute`). Adding a route means adding it here.
 * The families listed in `MAPPED_PREFIXES` are the ones the inventory covers; the next step extends both.
 */
export const MAPPED_PREFIXES: readonly string[] = ["runner/", "runners/", "v1/memory/repos/"];

export const WEB_ROUTE_SURFACES: Readonly<Record<string, Target>> = {
  "runner/app-backend/desired/route.ts": "always", // an empty list is the answer while the surface is off: never gated
  "runner/app-backend/installs/[id]/state/route.ts": "always", // finish path: never gated
  "runner/app-backend/jobs/[job_id]/file/route.ts": "always", // bound to a delivered job; the route asks the apps surface itself
  "runner/app-backend/jobs/[job_id]/secrets/route.ts": "always", // bound to a delivered job; the route asks the apps surface itself
  "runner/app-relay/calls/[id]/answer/route.ts": "always", // finish path: an answer is always accepted for a call that is still open
  "runner/app-relay/claim/route.ts": "always", // the route asks the apps surface itself, after the signature
  "runner/claim/route.ts": "always", // gated by run kind inside the claim, never by route
  "runner/deploy-order-claim/route.ts": "pipeline",
  "runner/deploy-order-report/route.ts": "always", // finish path: never gated
  "runner/device/poll/route.ts": "always",
  "runner/device/start/route.ts": "always",
  "runner/engine/code-push-token/route.ts": "engine",
  "runner/engine/commands/[id]/ack/route.ts": "engine",
  "runner/engine/commands/pull/route.ts": "engine",
  "runner/engine/decide/route.ts": "engine",
  "runner/engine/dials/route.ts": "engine",
  "runner/engine/events/route.ts": "engine",
  "runner/engine/repo-token/route.ts": "engine",
  "runner/engine/repo-token-stop/route.ts": "engine",
  "runner/git-ticket/route.ts": "always",
  "runner/github-identity/route.ts": "engine",
  "runner/heartbeat/route.ts": "always",
  "runner/hello/route.ts": "always",
  "runner/machine-job/[job_id]/carry/begin/route.ts": "engine",
  "runner/machine-job/[job_id]/carry/chunk/[index]/route.ts": "engine",
  "runner/machine-job/[job_id]/carry/fail/route.ts": "engine",
  "runner/machine-job/[job_id]/carry/imported/route.ts": "engine",
  "runner/machine-job/[job_id]/carry/seal/route.ts": "engine",
  "runner/machine-job/[job_id]/progress/route.ts": "always",
  "runner/machine-job/[job_id]/twin-create-progress/route.ts": "engine",
  "runner/machine-job/claim/route.ts": "always",
  "runner/machine-login/[request_id]/code/route.ts": "engine",
  "runner/machine-login/[request_id]/gh-report/route.ts": "engine",
  "runner/machine-login/[request_id]/report/route.ts": "engine",
  "runner/memory-proposals/route.ts": "memory",
  "v1/memory/repos/[id]/restore/route.ts": "memory", // a session route: refused before anything is charged or issued
  "runner/memory-sync/route.ts": "memory",
  "runner/app-publish/route.ts": "apps",
  "runner/plane-merge-claim/route.ts": "pipeline",
  "runner/plane-merge-report/route.ts": "always", // finish path: never gated
  "runner/plane-merge-verify/route.ts": "pipeline",
  "runner/plane-push-pairing/route.ts": "pipeline",
  "runner/plane-push-report/route.ts": "always", // finish path: never gated
  "runner/plane-push-token/route.ts": "pipeline",
  "runner/register/route.ts": "always",
  "runner/revoke/route.ts": "always",
  "runner/runs/[id]/done/route.ts": "always", // finish path: never gated
  "runner/runs/[id]/events/route.ts": "always", // finish path: never gated
  "runner/setup/[setup_id]/plan/route.ts": "engine",
  "runner/setup/[setup_id]/progress/route.ts": "engine",
  "runner/setup/[setup_id]/push-token/route.ts": "engine",
  "runner/wake/route.ts": "always",
  "runners/[id]/check/route.ts": "always",
  "runners/[id]/claude-login/cancel/route.ts": "engine",
  "runners/[id]/claude-login/code/route.ts": "engine",
  "runners/[id]/claude-login/route.ts": "engine",
  "runners/[id]/claude-logout/route.ts": "engine",
  "runners/[id]/drain/route.ts": "always",
  "runners/[id]/gh-login/cancel/route.ts": "engine",
  "runners/[id]/gh-login/route.ts": "engine",
  "runners/[id]/gh-logout/route.ts": "engine",
  "runners/[id]/labels/route.ts": "pipeline",
  "runners/[id]/pause/route.ts": "always",
  "runners/[id]/plan-consent/route.ts": "pipeline",
  "runners/[id]/rank/route.ts": "pipeline",
  "runners/[id]/remove/route.ts": "always",
  "runners/[id]/rename/route.ts": "always",
  "runners/[id]/repos/route.ts": "always",
  "runners/[id]/resume/route.ts": "always",
  "runners/[id]/revoke/route.ts": "always",
  "runners/[id]/sandbox-commands/route.ts": "pipeline",
  "runners/approvals/route.ts": "pipeline",
  "runners/registration-codes/route.ts": "always",
  "runners/provisioning-tokens/[id]/route.ts": "always",
  "runners/provisioning-tokens/route.ts": "always",
  "runners/repos/[id]/execution-mode/route.ts": "pipeline",
  "runners/repos/[id]/move/route.ts": "engine",
  "runners/repos/[id]/place/route.ts": "engine",
  "runners/repos/[id]/plan-approval-dial/route.ts": "pipeline",
  "runners/repos/[id]/remove/route.ts": "engine",
  "runners/repos/[id]/sandbox-allowances/route.ts": "pipeline",
  "runners/repos/[id]/switch/route.ts": "engine",
  "runners/repos/picker/route.ts": "engine",
  "runners/revoke-all/route.ts": "always",
  "runners/route.ts": "always",
  "runners/runs/[id]/approve/route.ts": "pipeline",
};

/**
 * The cloud-only routes outside the runner families (D#893 PR-5b), and the crons. The inventory test (`test/cloudRouteSurfaceInventory.test.ts`) holds them to the same rules:
 * an exact entry per allowlist line of these families, a route that declares its surface in its own source, agreement with the catalogue.
 *
 *   - the three `/api/v1` files that exist only for a longer duration or a wired dependency are gated inside the dispatcher, after it resolves the principal
 *     (`packages/api/src/routeSurfaces.ts`, `surfaceGate.ts`): an account without the surface gets 404 `surface_off`, with no second credential parser in front of it;
 *   - `branding/partner` and the site-kit page have no caller to ask, so they read the environment level;
 *   - a gated cron skips its tick while its surface is off everywhere (`lib/surfaces/cronSurface.ts`);
 *   - the settle crons (`run-action-sweep`, `compute-settle-sweep`) and the three platform sweeps are `always`: gate starts, never finishes.
 *   - `gh-proxy` is NOT mapped here: it is closed by its own auth, and its sandbox path is refused for an account with `pipeline` off (`gateRunResolverBySurface`, pinned by `test/surfaceProbe.test.ts`).
 */
export const CLOUD_MAPPED_PREFIXES: readonly string[] = ["cron/", "v1/assistant/", "v1/runs/[id]/handoff/", "v1/repos/[id]/plan-imports/", "branding/partner/", "shell/app-ticket/"];

export const CLOUD_ROUTE_SURFACES: Readonly<Record<string, Target>> = {
  "branding/partner/route.ts": "partners",
  "cron/api-sweep/route.ts": "developer_api",
  "cron/branch-cleanup/route.ts": "pipeline",
  "cron/compute-settle-sweep/route.ts": "always", // settle cron: never gated
  "cron/handoff-sweep/route.ts": "pipeline",
  "cron/invariant-sweep/route.ts": "always",
  "cron/merge-queue-sweep/route.ts": "pipeline",
  "cron/proposal-verify-sweep/route.ts": "pipeline",
  "cron/reconcile/route.ts": "always",
  "cron/run-action-sweep/route.ts": "always", // settle cron: never gated
  "cron/runner-sweeper/route.ts": "always",
  "cron/setup-request-check/route.ts": "pipeline", // shared: the engine's twin parity always runs; plane parity and the repo file import are skipped
  "cron/stage-resume-sweep/route.ts": "pipeline",
  "shell/app-ticket/route.ts": "apps",
  "v1/assistant/messages/route.ts": "assistant",
  "v1/repos/[id]/plan-imports/route.ts": "pipeline",
  "v1/runs/[id]/handoff/route.ts": "pipeline",
};

/** The surface of an allowlist entry, or `undefined` when it is not mapped (a caller treats that as a refusal). */
export function surfaceOfRoute(entry: string): Target | undefined {
  if (Object.hasOwn(WEB_ROUTE_SURFACES, entry)) return WEB_ROUTE_SURFACES[entry];
  return Object.hasOwn(CLOUD_ROUTE_SURFACES, entry) ? CLOUD_ROUTE_SURFACES[entry] : undefined;
}
