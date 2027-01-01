import type { SurfaceKey } from "./surfaces.js";

/**
 * Which surface each part of the product belongs to. This is the single
 * place a new app, onboarding step, API module, web route, cron or plan
 * is classified; `test/surfaceInventory.test.ts` fails when one appears
 * (or disappears) without an entry here.
 *
 * Reading the classes:
 *   - a surface key: hidden when that surface is off;
 *   - `always`: what every product needs and no key guards: sign-in, health,
 *     the Stripe webhook, invoices, the theme app, and the things the engine
 *     product and the hosted product share (onboarding, repos, the model
 *     key, billing, the runner itself and the screens that connect one).
 *     Their cloud parts are hidden by tab, step, plan or request value
 *     (see `gate`);
 *   - `engine`: only what belongs to the engine product alone.
 *
 * `gate: "content"` marks an entry that is shared at route level but has
 * cloud-only behaviour inside it. It is gated by a body value, a run
 * kind or a webhook event, never by the route alone: gating the route
 * would break the engine product that shares it.
 *
 * Rule for every later enforcement step: gate STARTS, never FINISHES.
 * Settle and finish paths stay open after a surface is turned off so
 * money and leases always close.
 */
export type Target = SurfaceKey | "always";

export interface Classified {
  readonly surface: Target;
  readonly gate?: "content";
  readonly note?: string;
}

const eng: Classified = { surface: "engine" };
const machines: Classified = { surface: "machines" };
const always: Classified = { surface: "always" };
const pipe: Classified = { surface: "pipeline" };

// ---------------------------------------------------------------------------
// Desktop apps (apps/workspace/profiles/cloud.json: app_modules + dock_order)
// ---------------------------------------------------------------------------
export const DESKTOP_APPS: Readonly<Record<string, Classified>> = {
  runners: { surface: "always", note: "Holds connect-this-computer. The Fleet tab's routing and runner jobs are hidden under pipeline." },
  team: eng,
  "project-interview": { surface: "engine", note: "Follow-up and gap-check turns use the model key when the account has one." },
  onboarding: { surface: "always", note: "The pipeline track, the track choice and the preview are hidden under pipeline." },
  repos: { surface: "always", note: "The auto-merge settings rows are hidden under pipeline." },
  "model-key": { surface: "always", note: "Optional for an engine account." },
  "budget-billing": { surface: "always", note: "Hosted plans, budgets and the share-figures switch are hidden under hosted_plans." },
  themes: always,
  account: always,
  heritage: { surface: "always", note: "Shell build module, not an app of its own." },
  pipeline: pipe,
  "needs-you": pipe,
  runs: { surface: "pipeline", note: "The assistant panel inside it follows the assistant surface." },
  roles: pipe,
  memory: { surface: "memory" },
  "site-review": { surface: "sitekit" },
  vercel: { surface: "vercel" },
  "custom-apps": { surface: "apps", note: "The Apps window: the account's private app list and installs." },
  developer: { surface: "developer_api" },
  compute: { surface: "compute", note: "Listed in dock_order only; not built yet." },
};

/**
 * Surfaces whose key exists (catalogue, CHECK constraint) before anything is classified under it. `engine_assistant` carries the Engine
 * Console chat (phase 2) and `app_market` (D#473 FA-01) waits for its routes and windows (`apps` left the list with the backend job routes, FA-11a, and the runner app-publish route, FA-10b2). No route exists yet for either; each
 * route will map itself to its key in `OPERATION_SURFACES`, at which point the key leaves this list (`test/surfaceInventory.test.ts` fails while a
 * reserved key is already claimed, so the list cannot go stale).
 */
export const RESERVED_SURFACES: readonly SurfaceKey[] = ["engine_assistant", "app_market"];

// ---------------------------------------------------------------------------
// Onboarding steps (ENGINE_STEPS in @fx/core engineTrack, ONBOARDING_STEPS in progress)
// ---------------------------------------------------------------------------
export const ONBOARDING_TRACK_STEPS: Readonly<Record<"engine" | "pipeline", Readonly<Record<string, Classified>>>> = {
  engine: {
    machine: eng,
    claude: eng,
    github_app: eng,
    project: eng,
    plan: eng,
    install: eng,
    live: eng,
  },
  pipeline: {
    model_key: { surface: "pipeline", note: "Only as a step; the Model Key app stays shared." },
    readonly_app: pipe,
    preview: pipe,
    pay: { surface: "hosted_plans" },
    write_app: pipe,
    first_pr: pipe,
  },
};

/** The first-visit track choice is shown only while more than one track is offered. */
export const ONBOARDING_TRACK_CHOICE: Classified = { surface: "pipeline", gate: "content", note: "Chosen by the track value in the request." };

// ---------------------------------------------------------------------------
// API modules: packages/api/src/routes/<name>.ts
// `helper` = a module that declares no operationId (shared code, the index).
// ---------------------------------------------------------------------------
export type ApiModuleClass = Classified | "helper";

const shared: Classified = { surface: "always", gate: "content" };

export const API_MODULES: Readonly<Record<string, ApiModuleClass>> = {
  // engine
  engine: eng,
  "engine-bridge-connect": eng,
  "engine-commands": eng,
  "engine-decisions": eng,
  "engine-halt": eng,
  "engine-watch": eng,
  "notification-preferences": eng,
  enginePlan: eng,
  repoPreflight: eng,
  repoTwins: eng,
  "machine-credential": machines,
  "machine-credential-scaleway": machines,
  "machine-licences": machines,
  "machine-servers": machines,
  "machine-ssh-keys": machines,
  apps: { surface: "apps" },
  "machine-park": machines,
  "machine-unpark": machines,
  "new-project-interview": eng,
  "interview-sessions": eng,
  "interview-gap": eng,
  "interview-turn": eng,
  "interview-signals": eng,
  "repo-github-identity": eng,
  // shared (route-level always on; cloud-only behaviour inside is gated by content)
  runnerDevice: always,
  account: always,
  "account-notices": always,
  accountExport: always,
  wallpapers: always,
  accountDisconnectAll: always,
  accountDeletion: always,
  events: always,
  github: always,
  "audit-log": always,
  "app-bridge": { surface: "apps" },
  "model-connection": always,
  repos: always,
  onboarding: { ...shared, note: "/onboarding/preview and the pipeline track choice are pipeline." },
  billing: { ...shared, note: "Checkout is gated by its plan value: engine stays, starter/team/scale are hosted_plans." },
  runs: { ...shared, note: "Survey runs are agent runs and stay; hosted run reads follow the run kind." },
  // pipeline
  "action-rules": pipe,
  "ask-settings": pipe,
  "build-concurrency": pipe,
  "context-rules": pipe,
  "context-settings": pipe,
  corrections: pipe,
  decisionAsks: pipe,
  "decision-settings": pipe,
  discovery: pipe,
  discussions: pipe,
  "envelope-settings": pipe,
  followUps: pipe,
  mergeReady: pipe,
  plan: pipe,
  planWriteback: pipe,
  "proposal-envelopes": pipe,
  proposals: pipe,
  receipts: pipe,
  repoPairing: pipe,
  roles: pipe,
  "run-actions": pipe,
  "run-context": pipe,
  "run-handoff": pipe,
  "run-insight": pipe,
  "run-limits": pipe,
  runEventsExport: pipe,
  "runner-concurrency": pipe,
  "runner-routing": pipe,
  setupRequests: pipe,
  stalledItems: pipe,
  stats: pipe,
  subItemApprovals: pipe,
  "verify-settings": pipe,
  verifySignIn: pipe,
  "work-item-actions": pipe,
  "work-item-activity": pipe,
  "work-item-priority": pipe,
  "work-item-issue": pipe,
  "work-items": pipe,
  // the rest
  assistant: { surface: "assistant" },
  "labs-visual-qa": { surface: "labs", note: "The Visual QA live probe. The handler refuses with 404 surface_off while labs is off." },
  memory: { surface: "memory" },
  sites: { surface: "sitekit" },
  sitekitBilling: { surface: "sitekit" },
  sitePreview: { surface: "sitekit" },
  tokens: { surface: "developer_api" },
  "webhook-endpoints": { surface: "developer_api" },
  "vercel-connection": { surface: "vercel" },
  // helpers: no operationId of their own
  index: "helper",
  "decision-labels": "helper",
  mergeQueueMode: "helper",
  "proposal-shared": "helper",
  reversalPrState: "helper",
  runnerLineWords: "helper",
  runnerWait: "helper",
  "split-parent-children": "helper",
  "split-parent-envelope": "helper",
};

// ---------------------------------------------------------------------------
// Crons (apps/web/vercel.json)
//   `gate: "content"` is not used here. A cron is either skipped per
//   account when its surface is off, always runs, or is a settle cron
//   that is never gated.
// ---------------------------------------------------------------------------
export type CronClass =
  | { readonly kind: "always" }
  | { readonly kind: "gated"; readonly surface: SurfaceKey }
  | { readonly kind: "settle"; readonly surface: SurfaceKey };

export const CRONS: Readonly<Record<string, CronClass>> = {
  "invariant-sweep": { kind: "always" },
  reconcile: { kind: "always" },
  "runner-sweeper": { kind: "always" },
  "stage-resume-sweep": { kind: "gated", surface: "pipeline" },
  "proposal-verify-sweep": { kind: "gated", surface: "pipeline" },
  "merge-queue-sweep": { kind: "gated", surface: "pipeline" },
  "branch-cleanup": { kind: "gated", surface: "pipeline" },
  "handoff-sweep": { kind: "gated", surface: "pipeline" },
  // The design lists this as vercel/pipeline. It checks Vercel setup requests raised by pipeline stages, so it sits with pipeline.
  "setup-request-check": { kind: "gated", surface: "pipeline" },
  "api-sweep": { kind: "gated", surface: "developer_api" },
  "run-action-sweep": { kind: "settle", surface: "pipeline" },
  "compute-settle-sweep": { kind: "settle", surface: "compute" },
};

// ---------------------------------------------------------------------------
// Plans and billing
// ---------------------------------------------------------------------------
export const PLANS: Readonly<Record<string, Classified>> = {
  "engine-plan": eng,
  "machine-servers-billing": eng,
  "billing-portal-and-invoices": always,
  "hosted-plan-starter": { surface: "hosted_plans" },
  "hosted-plan-team": { surface: "hosted_plans" },
  "hosted-plan-scale": { surface: "hosted_plans" },
  "model-and-compute-budgets": { surface: "hosted_plans" },
  "runner-plan": { surface: "pipeline", note: "Off at first (owner answer 12-02)." },
  "sitekit-plans": { surface: "sitekit" },
  "partner-billing": { surface: "partners" },
};

// ---------------------------------------------------------------------------
// apps/web route files (apps/web/app/api/ROUTES.allowlist), as ordered rules.
// First match wins. A `match` is a path prefix, except one ending in
// `route.ts`, which must equal the whole entry. A later step replaces these
// with an exact per-path map.
// ---------------------------------------------------------------------------
export interface WebRouteRule extends Classified {
  readonly match: string;
  /** True for a settle cron: it finishes work already started and must NEVER be gated, whatever its surface says. */
  readonly neverGate?: true;
}

const cronRules: WebRouteRule[] = Object.keys(CRONS).map((name) => {
  const c = CRONS[name]!;
  if (c.kind === "settle") return { match: `cron/${name}/`, surface: c.surface, neverGate: true, note: "Settle cron: gate starts, never finishes." };
  return { match: `cron/${name}/`, surface: c.kind === "always" ? "always" : c.surface };
});

export const WEB_ROUTE_RULES: readonly WebRouteRule[] = [
  ...cronRules,
  // cloud-only inside otherwise engine path prefixes: first, so they win
  { match: "runners/approvals/", surface: "pipeline" },
  // Fleet tab (routing settings, sandbox allowance commands): pipeline, per the design, which hides the Fleet tab under pipeline.
  // plan-consent belongs to the repos app's plan-consent panel, a pipeline plan feature.
  // Left under the shared `runners/` rule: `check` (a runner action next to pause and drain), `repos` (which repos a runner
  // serves), and `revoke-all` (credential revoke, a safety path that must never be hidden).
  { match: "runners/[id]/rank/", surface: "pipeline", note: "Fleet tab routing setting." },
  { match: "runners/[id]/labels/", surface: "pipeline", note: "Fleet tab routing setting." },
  { match: "runners/[id]/sandbox-commands/", surface: "pipeline", note: "Fleet tab sandbox allowance commands." },
  { match: "runners/[id]/plan-consent/", surface: "pipeline", note: "Repos app plan-consent panel." },
  { match: "runners/runs/", surface: "pipeline" },
  { match: "runners/repos/[id]/execution-mode/", surface: "pipeline" },
  { match: "runners/repos/[id]/sandbox-allowances/", surface: "pipeline" },
  { match: "runners/repos/[id]/plan-approval-dial/", surface: "pipeline" },
  // finish paths: report what held work did; they start nothing, so they are never gated (first match wins, so these come before the prefix rules)
  { match: "runner/plane-push-report/", surface: "always", gate: "content", note: "Finish path; never gated." },
  { match: "runner/plane-merge-report/", surface: "always", gate: "content", note: "Finish path; never gated." },
  { match: "runner/deploy-order-report/", surface: "always", gate: "content", note: "Finish path; never gated." },
  { match: "runner/app-backend/", surface: "always", gate: "content", note: "Bound to a delivered job or an assigned install, which the cloud's own rows decide; a stop must always be reportable and listed, so the route is never gated (the secrets pull asks the apps surface itself)." },
  { match: "runner/plane-push-", surface: "pipeline" },
  { match: "runner/plane-merge-", surface: "pipeline" },
  { match: "runner/deploy-order-", surface: "pipeline" },
  { match: "runner/memory-proposals/", surface: "memory" },
  { match: "runner/memory-sync/", surface: "memory" },
  { match: "v1/memory/repos/", surface: "memory" },
  { match: "runner/app-publish/", surface: "apps" },
  { match: "gh-proxy/", surface: "pipeline", note: "Hosted sandbox git proxy." },
  { match: "v1/assistant/", surface: "assistant" },
  { match: "v1/runs/[id]/handoff/", surface: "pipeline" },
  { match: "v1/repos/[id]/plan-imports/", surface: "pipeline" },
  { match: "v1/apps/[id]/backend/", surface: "apps", gate: "content", note: "Tier A and D app backend jobs; only a start asks the surface in the handler, a stop and a delete are always allowed." },
  { match: "branding/partner/", surface: "partners" },
  // shared, gated by content (run kind, webhook event, operationId), never by route
  { match: "runner/app-relay/", surface: "always", gate: "content", note: "A claim and an answer for a relayed backend call, both bound to the calling machine's own rows; the claim asks the apps surface itself, and an answer is always accepted for a call that is still open." },
  { match: "runner/claim/", surface: "always", gate: "content", note: "Gated by run kind at the start: survey and setup are engine, a pipeline stage is pipeline." },
  { match: "runner/runs/[id]/", surface: "always", gate: "content", note: "Finish path; never gated." },
  { match: "github/webhook/", surface: "always", gate: "content", note: "Split per event: issue intake and merge-queue wake are pipeline." },
  { match: "stripe/webhook/", surface: "always", note: "Never gated: billing truth is always recorded." },
  { match: "v1/[...path]/", surface: "always", gate: "content", note: "The dispatcher; each operationId has its own surface." },
  // engine
  { match: "%5Ffake/hetzner/", surface: "engine", note: "Test fake of the machine provider." },
  { match: "%5Ffake/scaleway/", surface: "engine", note: "Test fake of the Scaleway machine provider." },
  { match: "machines/", surface: "engine" },
  { match: "machine-boot/", surface: "engine" },
  { match: "github/create-repo/", surface: "engine" },
  { match: "runner/engine/", surface: "engine" },
  // The machine job is the transport app backends use too: claim and progress are shared, the rest of it is the engine's.
  { match: "runner/machine-job/claim/", surface: "always" },
  { match: "runner/machine-job/[job_id]/progress/", surface: "always" },
  { match: "runner/machine-job/", surface: "engine" },
  { match: "runner/machine-login/", surface: "engine" },
  { match: "runner/setup/", surface: "engine" },
  { match: "runner/github-identity/", surface: "engine" },
  // Signing in on a managed server, and moving a project between machines, are the engine's.
  { match: "runners/[id]/claude-", surface: "engine" },
  { match: "runners/[id]/gh-", surface: "engine" },
  { match: "runners/repos/[id]/move/", surface: "engine" },
  { match: "runners/repos/[id]/place/", surface: "engine" },
  { match: "runners/repos/[id]/remove/", surface: "engine" },
  { match: "runners/repos/[id]/switch/", surface: "engine" },
  { match: "runners/repos/picker/", surface: "engine" },
  // A runner and the machines that have one: shared, whatever the product.
  { match: "runner/device/", surface: "always" },
  { match: "runner/register/", surface: "always" },
  { match: "runner/hello/", surface: "always" },
  { match: "runner/heartbeat/", surface: "always" },
  { match: "runner/revoke/", surface: "always" },
  { match: "runner/wake/", surface: "always" },
  { match: "runner/git-ticket/", surface: "always" },
  { match: "runners/", surface: "always" },
  { match: "v1/engine/", surface: "engine" },
  { match: "v1/setups/", surface: "engine" },
  // platform plumbing
  { match: "auth/", surface: "always" },
  { match: "branding/", surface: "always", note: "The route itself; the product name later follows the product profile." },
  { match: "csp-report/", surface: "always" },
  { match: "github/install/", surface: "always" },
  { match: "vercel-connection/", surface: "always", note: "The browser's return from Sign in with Vercel; it connects only the signed-in person's own account and answers a fixed redirect." },
  { match: "health/", surface: "always" },
  { match: "internal/", surface: "always" },
  { match: "mode/", surface: "always" },
  { match: "rum/", surface: "always" },
  { match: "shell/session/", surface: "always" },
  { match: "shell/verify-refused/", surface: "always" },
  { match: "shell/app-ticket/", surface: "apps", note: "Mints a load ticket for an install of the signed-in account; the route asks the apps surface itself, so with it off nothing is signed." },
  { match: "system/mode/", surface: "always" },
  { match: "v1/account/export/", surface: "always", gate: "content", note: "The dispatcher gates it (operationId exportAccountData is always)." },
  { match: "v1/account/wallpapers/generate/", surface: "always", note: "Its own route file for the longer time limit; the dispatcher classifies it by operationId (generateWallpaper is always)." },
  { match: "v1/events/", surface: "always" },
  { match: "v1/openapi.json/", surface: "always", note: "Later filtered to the surfaces that are on." },
  { match: "v1/runs/[id]/events/", surface: "always" },
  { match: "v1/runs/export/", surface: "always", note: "Its own route file for the longer time limit; the dispatcher classifies it by operationId (exportRuns is always)." },
];

/** First matching rule for an allowlist entry such as `runners/[id]/pause/route.ts`, or undefined. */
export function classifyWebRoute(entry: string): WebRouteRule | undefined {
  return WEB_ROUTE_RULES.find((rule) => (rule.match.endsWith("route.ts") ? entry === rule.match : entry.startsWith(rule.match)));
}

/** Pages outside the API tree that carry a surface. Root, `/link` and `install.sh` are shared. */
export const WEB_PAGES: Readonly<Record<string, Classified>> = {
  "app/route.ts": { surface: "always", note: "The root." },
  "app/link/": { surface: "always", note: "Machine code page (ON-2)." },
  "app/install.sh/": { surface: "always" },
  "app/(sitekit)/": { surface: "sitekit", note: "Site kit landing page." },
};
