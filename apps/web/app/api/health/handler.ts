import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { sessionSecretProblems } from "@fx/core/src/auth/session";
import { analysisSettings, envelopeDefaultMarginPct, hostedSandboxCapacityStatus, planDataStatus } from "@fx/plan-data";
import { fakeProviderInProduction } from "@fx/hetzner";
import { partnerLayerOn } from "@fx/partners/host";
import { enginePricePerMonthUsd, outsideMeterOn } from "@fx/spend";
import type { SurfaceKey } from "@fx/features/src/surfaces";
import { ENV_MANIFEST } from "../../../env-manifest";
import { HUMAN_MERGE_ONLY_ENV, HUMAN_MERGE_ONLY_INVALID_CODE } from "@fx/db/src/humanMergeOnly";
import { deployKindOf, evaluateEnv, type EnvLike, type EnvReport } from "../../../lib/env/check";
import type { CronLiveness } from "../../../lib/cronLiveness";
import type { DependencyStatus } from "../../../lib/dependencyHealth";
import { productionVercelEnvSource, VERCEL_ENV_SOURCE_UNCONFIGURED } from "../../../lib/setupRequestEnvSource";

/**
 * Liveness plus a check of the required settings (apps/web/env-manifest.ts).
 *
 * Anonymous callers get only a verdict: 200 {ok:true,config:"ok"} when every
 * setting required for this deployment's kind is present and valid, else
 * 503 {ok:false,config:"incomplete"}. Both carry planData: "ok" | "missing", the state of the plan data setting
 * (never a value); a missing plan data setting does not fail the verdict, since the app starts and shows the
 * unavailable state instead. No variable name appears, because a
 * list of missing secrets tells an attacker which protections are off.
 *
 * A caller that presents the deployment's CRON_SECRET as a bearer token (the
 * same credential the three cron routes already trust) also gets the detail:
 * which required settings are missing or invalid, by name and a fixed reason
 * code, and which optional features are off. Never a value. With CRON_SECRET
 * unset nobody gets the detail (fail closed).
 *
 * Every caller also gets `dependencies` (PH-3.4, apps/web/lib/dependencyHealth.ts): one `{name, ok, reason}` per outside dependency, both strings from a
 * closed list, never a value or a raw error. The `reconciler` entry may also carry `jobs` and `off`: job names only. A red dependency makes the answer 503 and is named there. The verdicts are cached for 30 s for the whole process.
 *
 * Every caller also gets `outside_meter`: "on" only when FX_OUTSIDE_METER is exactly "on" (any other value, or unset, is "off";
 * the same test the sweep and the tag minting use). It names no key and no connection.
 *
 * Every caller also gets `partners`: "on" only when FX_PARTNER_LAYER is exactly "on", else "off" (the partner layer's kill switch).
 *
 * The operator's detail also carries `surfaces`: for each product surface key, whether the environment has it on (the environment level, never one
 * account's override; `engine` is always true). It comes from the 30 s read in @fx/features, which answers the catalogue defaults when the database cannot be read.
 *
 * Every caller also gets `deploy_env` (FX_DEPLOY_ENV, or null when unset). Only when that is "staging" does the
 * body also carry `project_id` (VERCEL_PROJECT_ID) and `commit` (FX_DEPLOY_COMMIT when it is a commit id, else VERCEL_GIT_COMMIT_SHA, or null): the live-test
 * runner compares them before it runs anything that is not safe on production. Any other deployment, production
 * included, discloses neither.
 */

export function isOperator(authHeader: string | null, secret: string | undefined): boolean {
  if (!secret || !authHeader) return false;
  // Hash both sides so the comparison is constant-length whatever the header holds.
  const expected = createHash("sha256").update(`Bearer ${secret}`).digest();
  const actual = createHash("sha256").update(authHeader).digest();
  return timingSafeEqual(expected, actual);
}

/**
 * D#598 P1f-5d: the branch cleanup signs its one-use delete grants with the git-ticket key pair. Without the pair the sweep does nothing and records
 * nothing; the detail names it by this fixed code. Read from the manifest's own verdict (the pair's feature is among the disabled ones when either half
 * is absent), so the two setting names stay spelled in one place; the worker reports an invalid value itself when it is built.
 */
export const BRANCH_CLEANUP_SIGNER_UNCONFIGURED = "branch_cleanup_signer_unconfigured";
/** D#845 ON-22: STRIPE_PRICE_ID_ENGINE is unset, so the Engine plan is not offered. The server still starts. */
export const ENGINE_PRICE_UNSET = "engine_price_unset";
/** D#845: STRIPE_RECONCILE_KEY is unset (outside production, where it is required), so nothing re-syncs a missed Stripe webhook. Named by this fixed code. */
export const STRIPE_RECONCILE_UNSET = "stripe_reconcile_unset";
/** D#845 ON-22 (ruling 36.3): the plan data has no `enginePlan` block (the per-engine price), so the Engine plan is not offered even with a Stripe price set. Named by this fixed code. */
export const ENGINE_PLAN_UNCONFIGURED = "engine_plan_unconfigured";
const GIT_TICKET_FEATURE = "Cloud-verified runner git";
/** The two signing settings are the secret entries of that feature (the issuer and the public keys are the proxy's and are not secret). */
const SIGNER_SETTINGS = new Set(ENV_MANIFEST.filter((e) => e.feature === GIT_TICKET_FEATURE && e.secret).map((e) => e.name));

/** D#845 MC-2: without the machine key Hetzner Cloud is off and nothing can be sealed or opened; named by this fixed code, read from the manifest's own verdict. */
/** PH-4.10n: a plan's Stripe price differs from the shown price; the plans are named in the operator's `price_mismatch` list and new purchases of them are refused until they agree. */
export const PLAN_PRICE_MISMATCH = "plan_price_mismatch";

/** PH-4.10n: a configured plan price could not be read, so in-app charges for it (an engine raise, a plan added to a subscription) are refused until it can be. */
export const PLAN_PRICE_UNVERIFIED = "plan_price_unverified";

/** PH-4.10q: a Payment Link sells one of our prices; the links are named in the operator's `payment_links` list. */
export const PAYMENT_LINK_SELLS_PLAN = "payment_link_sells_plan";

/** FU-444: the Payment Links look failed, so none can be vouched for (the guard fails closed); named in the operator's detail like a price that could not be read. */
export const PAYMENT_LINKS_UNVERIFIED = "payment_links_unverified";

export const MACHINE_KEK_UNSET = "machine_kek_unset";
const MACHINE_FEATURE = "Hetzner Cloud machines";

/** D#845 ON-8b: no engine release is published (or every one is withdrawn), so no setup job can be issued; named by this fixed code, in the operator's detail only. */
export const ENGINE_RELEASE_UNSET = "engine_release_unset";

/** D#845 MC-13a: the staging fake provider switch is set on a deployment that is not staging (an unset kind counts as production). Operator detail only; the route and the client refuse it regardless. */
export const FAKE_PROVIDER_IN_PRODUCTION = "fake_provider_in_production";

/** D#587: the staging-only bypass for rented servers is set (to anything) on a deployment whose kind is not staging (an unset kind counts as production). It is never used there; this makes a misplaced secret visible. Operator detail only. */
export const RENTED_SERVER_BYPASS_OUTSIDE_STAGING = "rented_server_bypass_outside_staging";
const rentedServerBypassOutsideStaging = (env: EnvLike): boolean => (env.FX_RENTED_SERVER_PROTECTION_BYPASS ?? "") !== "" && env.FX_DEPLOY_KIND !== "staging";

function detail(report: EnvReport, env: EnvLike, engineReleaseUnset = false, priceMismatch: readonly string[] = [], priceUnverified: readonly string[] = [], paymentLinks: readonly string[] = [], paymentLinksUnverified = false) {
  return {
    ...(priceUnverified.length > 0 ? { price_unverified: [...priceUnverified] } : {}),
    ...(paymentLinks.length > 0 ? { payment_links: [...paymentLinks] } : {}),
    ...(paymentLinksUnverified ? { payment_links_unverified: true } : {}),
    ...(priceMismatch.length > 0 ? { price_mismatch: [...priceMismatch] } : {}),
    deploy_kind: report.kind,
    missing: report.missing,
    invalid: report.invalid,
    invalid_optional: report.invalidOptional,
    disabled: report.disabled,
    // D#483 S5-e1: a plan-data figure that is absent is named by a fixed code, never a value. Approval still works; the envelope pre-fill is the bare estimate.
    // D#598 P8b: the setup-request env-var check has no credential source bound yet, so it answers "unavailable" and Mark done is the way on.
    unconfigured: [...(envelopeDefaultMarginPct() === null ? ["envelope_margin_unconfigured"] : []), ...(hostedSandboxCapacityStatus() === "ok" ? [] : ["hosted_sandbox_capacity_unconfigured"]), ...(analysisSettings().on ? [] : ["analysis_unconfigured"]), ...(productionVercelEnvSource.available ? [] : [VERCEL_ENV_SOURCE_UNCONFIGURED]), ...(report.disabled.some((d) => SIGNER_SETTINGS.has(d.name)) ? [BRANCH_CLEANUP_SIGNER_UNCONFIGURED] : []), ...(report.disabled.some((d) => d.feature === MACHINE_FEATURE) ? [MACHINE_KEK_UNSET] : []), ...(report.disabled.some((d) => d.name === "STRIPE_PRICE_ID_ENGINE") ? [ENGINE_PRICE_UNSET] : []), ...(report.disabled.some((d) => d.name === "STRIPE_RECONCILE_KEY") ? [STRIPE_RECONCILE_UNSET] : []), ...(enginePricePerMonthUsd() === null ? [ENGINE_PLAN_UNCONFIGURED] : []), ...(engineReleaseUnset ? [ENGINE_RELEASE_UNSET] : []), ...(priceMismatch.length > 0 ? [PLAN_PRICE_MISMATCH] : []), ...(priceUnverified.length > 0 ? [PLAN_PRICE_UNVERIFIED] : []), ...(paymentLinks.length > 0 ? [PAYMENT_LINK_SELLS_PLAN] : []), ...(paymentLinksUnverified ? [PAYMENT_LINKS_UNVERIFIED] : []), ...(fakeProviderInProduction(env) ? [FAKE_PROVIDER_IN_PRODUCTION] : []), ...(rentedServerBypassOutsideStaging(env) ? [RENTED_SERVER_BYPASS_OUTSIDE_STAGING] : [])],
  };
}

const orNull = (value: string | undefined): string | null => (value === undefined || value === "" ? null : value);

const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * The commit this deployment runs. A deployment made from the command line (`vercel deploy`) carries no git metadata, so the platform's own commit is empty for it;
 * the command stamps the commit it deploys as FX_DEPLOY_COMMIT (runtime setting) and that wins when it is a commit id. Anything else in it (a typo, a branch name, text)
 * is ignored rather than echoed, and the platform's value is the fallback.
 */
function deployedCommit(env: EnvLike): string | null {
  const stamped = (env.FX_DEPLOY_COMMIT ?? "").trim().toLowerCase();
  return COMMIT_ID.test(stamped) ? stamped : orNull(env.VERCEL_GIT_COMMIT_SHA);
}

/** The deployment's self-description. The Vercel project id and commit are given to staging only. */
function identity(env: EnvLike) {
  const deploy_env = orNull(env.FX_DEPLOY_ENV);
  if (deploy_env !== "staging") return { deploy_env };
  return { deploy_env, project_id: orNull(env.VERCEL_PROJECT_ID), commit: deployedCommit(env) };
}

/**
 * The session secret rotation window is judged as a trio (packages/core/src/auth/session.ts): one half set without the other,
 * an end further out than the session lifetime allows, and an expired previous secret still set are errors in every deploy
 * kind, because they mean a rotation is half done or a retired secret is still present.
 */
function withSessionSecretProblems(report: EnvReport, env: EnvLike, nowMs: number): EnvReport {
  const rotationNames = new Set(["FX_SESSION_SECRET_PREVIOUS", "FX_SESSION_SECRET_PREVIOUS_UNTIL", "FX_SESSION_SECRET_ROTATED_AT"]);
  // The three are optional, so the manifest check files a malformed value as optional-invalid; a malformed rotation setting is an error.
  const malformed = report.invalidOptional.filter((i) => rotationNames.has(i.name));
  const problems = [...malformed, ...sessionSecretProblems(env as NodeJS.ProcessEnv, nowMs)];
  if (problems.length === 0) return report;
  return {
    ...report,
    ok: false,
    invalid: [...report.invalid, ...problems],
    invalidOptional: report.invalidOptional.filter((i) => !rotationNames.has(i.name)),
  };
}

/**
 * D#6 M1G-a: a malformed human-merge-only list is an error in every deploy kind, not a quiet optional miss: the merge gate
 * is then locking EVERY repository to human merges (fail closed), and the operator has to fix the value. The detail names the
 * setting and the fixed code `human_merge_only_config_invalid`, never the value.
 */
function withHumanMergeOnlyProblem(report: EnvReport): EnvReport {
  const bad = report.invalidOptional.filter((i) => i.name === HUMAN_MERGE_ONLY_ENV);
  if (bad.length === 0) return report;
  return {
    ...report,
    ok: false,
    invalid: [...report.invalid, ...bad.map((i) => ({ name: i.name, reason: HUMAN_MERGE_ONLY_INVALID_CODE }))],
    invalidOptional: report.invalidOptional.filter((i) => i.name !== HUMAN_MERGE_ONLY_ENV),
  };
}

export const VERIFY_SESSION_SETTING_ON_PRODUCTION = "verify_session_setting_on_production";
const VERIFY_SESSION_SETTINGS = ["FX_VERIFY_SESSION_REPO_IDS", "FX_VERIFY_SESSION_USER_ID", "FX_VERIFY_SAVES"] as const;

/**
 * D#6: verification sessions are for staging only. The code refuses them on production whatever is set; a setting that is there anyway
 * was put where it must not be, so it is an error in the verdict, named without its value.
 */
function withVerifySessionProblem(report: EnvReport, env: EnvLike): EnvReport {
  if (deployKindOf(env) !== "production" && env.FX_DEPLOY_ENV !== "production") return report;
  const present = VERIFY_SESSION_SETTINGS.filter((name) => (env[name] ?? "").trim() !== "");
  if (present.length === 0) return report;
  return {
    ...report,
    ok: false,
    invalid: [...report.invalid, ...present.map((name) => ({ name, reason: VERIFY_SESSION_SETTING_ON_PRODUCTION }))],
    invalidOptional: report.invalidOptional.filter((i) => !present.some((name) => name === i.name)),
  };
}

/**
 * CRON-OBS-1: `cron` (per-sweep cache tick age and last-connected age, see lib/cronLiveness.ts) is part of the OPERATOR branch only. The caller
 * reads it (it may open one database connection) only for an operator who asked for it, and the public body is unchanged.
 */
export function healthResponse(env: EnvLike, authHeader: string | null, nowMs: number = Date.now(), cron?: CronLiveness, engineReleaseUnset = false, priceMismatch: readonly string[] = [], priceUnverified: readonly string[] = [], paymentLinks: readonly string[] = [], paymentLinksUnverified = false, surfaces?: Readonly<Record<SurfaceKey, boolean>>, dependencies?: readonly DependencyStatus[]): NextResponse {
  const report = withVerifySessionProblem(withHumanMergeOnlyProblem(withSessionSecretProblems(evaluateEnv(ENV_MANIFEST, env, deployKindOf(env)), env, nowMs)), env);
  // PH-3.4: a dependency that is red makes the answer 503 and is named in `dependencies`; the verdict on the settings (`config`) stays its own.
  const ok = report.ok && (dependencies ?? []).every((d) => d.ok);
  const body = { ok, config: report.ok ? "ok" : "incomplete", ...(dependencies ? { dependencies: dependencies.map((d) => ({ name: d.name, ok: d.ok, reason: d.reason, ...(d.jobs ? { jobs: [...d.jobs] } : {}), ...(d.off ? { off: [...d.off] } : {}) })) } : {}), planData: planDataStatus(), outside_meter: outsideMeterOn(env.FX_OUTSIDE_METER) ? "on" : "off", partners: partnerLayerOn(env) ? "on" : "off", ...identity(env) };
  const init = { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } };
  if (isOperator(authHeader, env.CRON_SECRET)) return NextResponse.json({ ...body, ...detail(report, env, engineReleaseUnset, priceMismatch, priceUnverified, paymentLinks, paymentLinksUnverified), ...(cron ? { cron } : {}), ...(surfaces ? { surfaces: { ...surfaces } } : {}) }, init);
  return NextResponse.json(body, init);
}
