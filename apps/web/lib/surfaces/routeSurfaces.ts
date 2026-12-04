import type { Target } from "@fx/features/src/surfaceClassification";

/**
 * Which product surface each `apps/web` route file belongs to (D#893), one exact entry per `ROUTES.allowlist` line, for the route families mapped so far.
 *
 *   - a surface key other than `engine`: the route answers 404 `surface_off` while the account does not have it, before any side effect;
 *   - `engine`: the base product, always reachable, never asks the database;
 *   - `always`: platform plumbing, or (marked) a shared route gated by its content, never by the route itself.
 *
 * The inventory test (`test/runnerSurfaceInventory.test.ts`) fails on a `runner/` or `runners/` allowlist line with no entry here, on an entry whose route is gone, on a
 * route whose source does not declare its non-engine surface, and on an entry that disagrees with the catalogue (`classifyWebRoute`). Adding a route means adding it here.
 * The families listed in `MAPPED_PREFIXES` are the ones the inventory covers; the next step extends both.
 */
export const MAPPED_PREFIXES: readonly string[] = ["runner/", "runners/"];

export const WEB_ROUTE_SURFACES: Readonly<Record<string, Target>> = {
  "runner/claim/route.ts": "always", // gated by run kind inside the claim, never by route
  "runner/deploy-order-claim/route.ts": "pipeline",
  "runner/deploy-order-report/route.ts": "always", // finish path: never gated
  "runner/device/poll/route.ts": "engine",
  "runner/device/start/route.ts": "engine",
  "runner/engine/commands/[id]/ack/route.ts": "engine",
  "runner/engine/commands/pull/route.ts": "engine",
  "runner/engine/decide/route.ts": "engine",
  "runner/engine/dials/route.ts": "engine",
  "runner/engine/events/route.ts": "engine",
  "runner/engine/repo-token/route.ts": "engine",
  "runner/engine/repo-token-stop/route.ts": "engine",
  "runner/git-ticket/route.ts": "engine",
  "runner/github-identity/route.ts": "engine",
  "runner/heartbeat/route.ts": "engine",
  "runner/hello/route.ts": "engine",
  "runner/machine-job/[job_id]/carry/begin/route.ts": "engine",
  "runner/machine-job/[job_id]/carry/chunk/[index]/route.ts": "engine",
  "runner/machine-job/[job_id]/carry/fail/route.ts": "engine",
  "runner/machine-job/[job_id]/carry/imported/route.ts": "engine",
  "runner/machine-job/[job_id]/carry/seal/route.ts": "engine",
  "runner/machine-job/[job_id]/progress/route.ts": "engine",
  "runner/machine-job/claim/route.ts": "engine",
  "runner/machine-login/[request_id]/code/route.ts": "engine",
  "runner/machine-login/[request_id]/gh-report/route.ts": "engine",
  "runner/machine-login/[request_id]/report/route.ts": "engine",
  "runner/memory-proposals/route.ts": "memory",
  "runner/plane-merge-claim/route.ts": "pipeline",
  "runner/plane-merge-report/route.ts": "always", // finish path: never gated
  "runner/plane-merge-verify/route.ts": "pipeline",
  "runner/plane-push-pairing/route.ts": "pipeline",
  "runner/plane-push-report/route.ts": "always", // finish path: never gated
  "runner/plane-push-token/route.ts": "pipeline",
  "runner/register/route.ts": "engine",
  "runner/revoke/route.ts": "engine",
  "runner/runs/[id]/done/route.ts": "always", // finish path: never gated
  "runner/runs/[id]/events/route.ts": "always", // finish path: never gated
  "runner/setup/[setup_id]/plan/route.ts": "engine",
  "runner/setup/[setup_id]/progress/route.ts": "engine",
  "runner/setup/[setup_id]/push-token/route.ts": "engine",
  "runner/wake/route.ts": "engine",
  "runners/[id]/check/route.ts": "engine",
  "runners/[id]/claude-login/cancel/route.ts": "engine",
  "runners/[id]/claude-login/code/route.ts": "engine",
  "runners/[id]/claude-login/route.ts": "engine",
  "runners/[id]/claude-logout/route.ts": "engine",
  "runners/[id]/drain/route.ts": "engine",
  "runners/[id]/gh-login/cancel/route.ts": "engine",
  "runners/[id]/gh-login/route.ts": "engine",
  "runners/[id]/gh-logout/route.ts": "engine",
  "runners/[id]/labels/route.ts": "pipeline",
  "runners/[id]/pause/route.ts": "engine",
  "runners/[id]/plan-consent/route.ts": "pipeline",
  "runners/[id]/rank/route.ts": "pipeline",
  "runners/[id]/remove/route.ts": "engine",
  "runners/[id]/rename/route.ts": "engine",
  "runners/[id]/repos/route.ts": "engine",
  "runners/[id]/resume/route.ts": "engine",
  "runners/[id]/revoke/route.ts": "engine",
  "runners/[id]/sandbox-commands/route.ts": "pipeline",
  "runners/approvals/route.ts": "pipeline",
  "runners/registration-codes/route.ts": "engine",
  "runners/provisioning-tokens/[id]/route.ts": "engine",
  "runners/provisioning-tokens/route.ts": "engine",
  "runners/repos/[id]/execution-mode/route.ts": "pipeline",
  "runners/repos/[id]/move/route.ts": "engine",
  "runners/repos/[id]/place/route.ts": "engine",
  "runners/repos/[id]/plan-approval-dial/route.ts": "pipeline",
  "runners/repos/[id]/remove/route.ts": "engine",
  "runners/repos/[id]/sandbox-allowances/route.ts": "pipeline",
  "runners/repos/[id]/switch/route.ts": "engine",
  "runners/repos/picker/route.ts": "engine",
  "runners/revoke-all/route.ts": "engine",
  "runners/route.ts": "engine",
  "runners/runs/[id]/approve/route.ts": "pipeline",
};

/** The surface of an allowlist entry, or `undefined` when it is not mapped (a caller treats that as a refusal). */
export function surfaceOfRoute(entry: string): Target | undefined {
  return Object.hasOwn(WEB_ROUTE_SURFACES, entry) ? WEB_ROUTE_SURFACES[entry] : undefined;
}
