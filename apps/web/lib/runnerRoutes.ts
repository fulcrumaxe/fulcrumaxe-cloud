import type { NextRequest } from "next/server";
import type { Pool } from "pg";
import { NextResponse } from "next/server";
import { MAX_BODY_BYTES, RunnerHttpError, errorResponse, readDeviceCodeKey, readDeviceGlobalLimit, readWakeKey, requireRunnerSurface, toResponse } from "@fx/runner-cloud";
import type { FailRunnerLeases, PlaneMergePort, PlaneMergeStorePort, PlanePushHostedPort, RunnerCloudDeps, RunnerLeaseOps, RunnerHttpRequest, RunnerHttpResponse, SessionPrincipal, SetupInstallPort } from "@fx/runner-cloud";
import { createAppSecretSealer, createMachineLoginSealer, createStateCarrySealer } from "@fx/model-connection";
import { PgRateLimitStore, type RateLimitStore } from "@fx/api/src/ratelimit/store.js";
import { RateLimitedError } from "@fx/api/src/errors.js";
import { enforceSessionRateLimits, sessionLimitFor, type SessionLimit, type SessionSubject, sessionCharge } from "@fx/api/src/ratelimit/session.js";
import { bucketKeyForAnonIp, clientIpFromRequest } from "@fx/api/src/ratelimit/limits.js";
import { defaultAuthDeps } from "../app/api/auth/_lib/deps";
import { recordEngineUsage, runnerLimitsFor } from "@fx/worker";
import { createAppRepoVisibility } from "./github/repoVisibility";
import { createAppRepoIsNew } from "./github/repoIsNew";
import { createInstallationAccountReader } from "./github/installationAccount";
import { getWorker } from "./worker";
import { engineUpdateRestartNow, finishNow, installPrNow } from "./onboardingHandoff";
import { markWorkPending } from "@fx/core/src/pendingWork";
import { createAppRunPullRequestPort } from "./github/runnerPullRequest";
import { openInstallationHttp, readRepoAppIdentity } from "./github/installationHttp";
import { openForEngineRemoval } from "./github/localOnlyHttp";
import { readPlanePushIdentity } from "@fx/core/src/repos/planePushIdentity.js";
import { createLivePlanePushPort } from "./github/planePushHosted";
import { createLiveEngineCodeTokenPorts, createLiveEngineRepoTokenPort, createLiveSetupPushPort } from "./github/setupPush";
import { createPlaneMergeOps } from "./planeMerge";
import { openPlanSource } from "./github/planSource";
import { runnerSeenFromCache } from "./runnerSeenCache";
import { applyRefreshedSessionCookie, resolveActiveSession } from "./shell/session-guard";
import { isVerifyTokenShaped } from "@fx/core/src/auth/verifyRunSession";
import { sessionTokenFromCookieHeader } from "@fx/core/src/auth/sessionCookie";
import { surfaceIsOn } from "./surfaces/requireSurface";
import { appBackendLimitFor } from "@fx/spend";

/**
 * D#6 R2a: the thin edge between Next and `@fx/runner-cloud`, which decides everything. The signed URL's origin is
 * FX_APP_ORIGIN (the CSRF step's "configured workspace origin"); while it is unset the runner routes answer 503.
 */

/** The worker's lease-fail method, resolved per call: null (and so a 503 `leases_not_failed`) while no worker is configured. */
export const failRunnerLeases: FailRunnerLeases = async (input) => {
  const worker = await getWorker();
  if (!worker) throw new Error("no worker configured");
  return worker.failRunnerLeases(input);
};

/** The worker's claim, heartbeat and events methods, resolved per call: a 503 `not_configured` while no worker is configured. */
const leases: RunnerLeaseOps = {
  claimRunnerRun: async (input) => (await requireWorker()).claimRunnerRun(input),
  heartbeatRunnerRun: async (input) => (await requireWorker()).heartbeatRunnerRun(input),
  ingestRunnerEvents: async (input) => (await requireWorker()).ingestRunnerEvents(input),
  beginRunnerDone: async (input) => (await requireWorker()).beginRunnerDone(input),
  noteScopeRefusal: async (input) => (await requireWorker()).noteScopeRefusal(input),
  noteCloudClose: async (input) => (await requireWorker()).noteCloudClose(input),
  finishRunnerDone: async (input) => (await requireWorker()).finishRunnerDone(input),
  completeHandoffOnDone: async (input) => (await requireWorker()).completeHandoffOnDone(input),
  gitTicketContext: async (input) => (await requireWorker()).gitTicketContext(input),
  signGitTicket: async (input) => (await requireWorker()).signGitTicket(input),
  planePushGrant: async (input) => (await requireWorker()).planePushGrant(input),
  planePushPairing: async (input) => (await requireWorker()).planePushPairing(input),
  planePushSettleGrant: async (input) => (await requireWorker()).planePushSettleGrant(input),
  planePushReportContext: async (input) => (await requireWorker()).planePushReportContext(input),
  planePushRecordReport: async (input) => (await requireWorker()).planePushRecordReport(input),
  memoryProposals: async (input) => (await requireWorker()).memoryProposals(input),
  memorySync: async (input) => (await requireWorker()).memorySync(input),
  memorySyncDown: async (input) => (await requireWorker()).memorySyncDown(input),
  appPublish: async (input) => (await requireWorker()).appPublish(input),
  appPublishReady: async () => (await requireWorker()).appPublishReady(),
};

/** The live GitHub side of an executor's `done` (D#6 R2b-3f). Built once; it opens a client per call, so nothing is read from the environment until a `done` needs one. */
let installationAccount: ReturnType<typeof createInstallationAccountReader> | undefined;
let pullRequests: SetupInstallPort | undefined;
/** D#598 P1f-2: the GitHub side of the public-push routes. Built on first use; a missing App answers the routes' fixed `not_configured`. */
let planePush: PlanePushHostedPort | undefined;
let setupPush: ReturnType<typeof createLiveSetupPushPort> | undefined;
let engineRepoToken: ReturnType<typeof createLiveEngineRepoTokenPort> | undefined;
let engineCodeToken: ReturnType<typeof createLiveEngineCodeTokenPorts> | undefined;

/**
 * D#6 PUBLIC-MERGE PR2b: the merge-order routes' store, gate and GitHub reads. Built on first use over the worker (resolved per call, so a missing worker is a 503
 * `not_configured`), the review stage's own fenced clients and the run-pull-request port that closes the private copy.
 */
let planeMerge: PlaneMergePort | undefined;
function livePlaneMerge(): PlaneMergePort {
  const ops = createPlaneMergeOps({
    withPool: async (fn) => (await requireWorker()).withRunnerPool(fn),
    reconcile: async (input) => (await requireWorker()).reconcilePrHolder(input),
    closePrivate: (repo, number) => (pullRequests ??= createAppRunPullRequestPort()).close({ repo, number }),
  });
  const store: PlaneMergeStorePort = {
    claimNext: async (input) => (await requireWorker()).planeMerge.claimNext(input),
    grantReadToken: async (input) => (await requireWorker()).planeMerge.grantReadToken(input),
    fence: async (input) => (await requireWorker()).planeMerge.fence(input),
    authorize: async (input) => (await requireWorker()).planeMerge.authorize(input),
    finish: async (input) => (await requireWorker()).planeMerge.finish(input as Parameters<Awaited<ReturnType<typeof requireWorker>>["planeMerge"]["finish"]>[0]),
    getById: async (input) => (await requireWorker()).planeMerge.getById(input),
    runnerTrusted: async (input) => (await requireWorker()).planeMerge.runnerTrusted(input),
    runnerHasCapability: async (input) => (await requireWorker()).planeMerge.runnerHasCapability(input),
  };
  return { store, goPhase: ops.goPhase, readPublicPull: ops.readPublicPull, readPublicQueue: ops.readPublicQueue, orderedConfig: ops.orderedConfig, recordEnqueued: ops.recordEnqueued, recordMerged: ops.recordMerged };
}

async function requireWorker() {
  const worker = await getWorker();
  if (!worker) throw new RunnerHttpError(503, "not_configured", "the runner API has no worker configured");
  return worker;
}

let visibilityPort: ReturnType<typeof createAppRepoVisibility> | undefined;
const liveVisibility = (): ReturnType<typeof createAppRepoVisibility> => (visibilityPort ??= createAppRepoVisibility());
let newnessPort: ReturnType<typeof createAppRepoIsNew> | undefined;
const liveNewness = (): ReturnType<typeof createAppRepoIsNew> => (newnessPort ??= createAppRepoIsNew());

/** The caps the claim refuses against (the worker's `runnerLimits`: a missing heavy figure reads as 1), so a waiting run can be told an account cap holds it. */
function accountRunnerCaps(): { total: number; heavy: number } {
  const { maxConcurrentRunnerJobs, maxConcurrentHeavyRunnerJobs } = runnerLimitsFor('runner');
  return { total: maxConcurrentRunnerJobs, heavy: maxConcurrentHeavyRunnerJobs ?? 1 };
}

/** The fleet page's account line: the runner plan's flat figure, or a hosted plan's default (the account's own setting replaces it). Throws while the plan data cannot say. */
function accountJobLimit(plan: string): { jobs: number; hosted: boolean } {
  const limits = runnerLimitsFor(plan);
  return "hosted" in limits ? { jobs: limits.defaultAccountJobs, hosted: true } : { jobs: limits.maxConcurrentRunnerJobs, hosted: false };
}

/** D#6 R-CHK-1: the repo's declared `.fulcrumaxe/runner-sandbox.json` at its default branch tip (null when absent), through the read-only plan client. Only ever a suggestion for the Repos form. */
const ALLOWANCE_FILE_MAX_BYTES = 64 * 1024;
async function readAllowanceFile(target: { repoId: string; owner: string; name: string }): Promise<string | null> {
  const source = openPlanSource(target);
  return source.file(".fulcrumaxe/runner-sandbox.json", (await source.head()).sha, ALLOWANCE_FILE_MAX_BYTES);
}

/** D#845 ON-16a1: the engine removal pull request's client: the repository's `merge_gate` installation client behind the `engineRemove` fence (no DELETE, no merge). */
const engineRemovalGithub: NonNullable<RunnerCloudDeps["engineRemovalGithub"]> = async (target) =>
  (await openForEngineRemoval(openInstallationHttp, target)) as unknown as Awaited<ReturnType<NonNullable<RunnerCloudDeps["engineRemovalGithub"]>>>;

/** D#598 P1f-2b: the platform commit identity, read from the hosted settings on every call (a changed or removed setting applies to the next token). Null while either is missing or malformed. */
function planePushIdentity(): { name: string; email: string } | null {
  const read = readPlanePushIdentity(process.env);
  return read.ok ? read.identity : null;
}

/** D#845 MC-8a: the machine key reader for the Claude sign-in link. Built once; the key is read on each use, so an unset key is a 503 on the sign-in routes and nothing more. */
let machineLoginSealer: ReturnType<typeof createMachineLoginSealer> | undefined;
let stateCarrySealer: ReturnType<typeof createStateCarrySealer> | undefined;
let appSecretSealer: ReturnType<typeof createAppSecretSealer> | undefined;

/** D#845 ON-10b2: the worker's survey start and deadline look, resolved per call (null, and so a 503 `not_configured`, while no worker is configured). */
const surveyRuns: NonNullable<RunnerCloudDeps["surveyRuns"]> = async () => {
  const worker = await getWorker();
  return worker === null ? null : { startSurveyRun: (input) => worker.startSurveyRun(input), endSurveyAtDeadline: (input) => worker.endSurveyAtDeadline(input) };
};
/** The deadline Workflow's start, imported on first use so the workflow bundle is not part of every route's module graph. */
const surveyDeadline: NonNullable<RunnerCloudDeps["surveyDeadline"]> = { start: async (args) => (await import("./surveyDeadline")).startSurveyDeadline(args) };

export function runnerDeps(): RunnerCloudDeps {
  const auth = defaultAuthDeps();
  return {
    appUserPool: auth.appUserPool,
    // D#893: the stored-state reader behind every gated runner route and the claim's run-kind gate (30 s memo, catalogue fallback, never "all on").
    surfaceOn: (accountId, surface) => surfaceIsOn(auth.appUserPool, accountId, surface),
    origin: process.env.FX_APP_ORIGIN,
    failRunnerLeases,
    leases,
    engineUsage: { record: recordEngineUsage },
    maxRunners: (plan) => runnerLimitsFor(plan).maxRunners,
    accountRunnerCaps: accountRunnerCaps,
    accountJobLimit,
    repoVisibility: (accountId, repoId) => liveVisibility().visibility({ accountId, repoId }),
    repoIsNew: (accountId, repoId) => liveNewness().isNew({ accountId, repoId }),
    installationAccount: (installationAccount ??= createInstallationAccountReader()),
    pullRequests: (pullRequests ??= createAppRunPullRequestPort()),
    appBotIdentity: readRepoAppIdentity,
    setupInstall: (pullRequests ??= createAppRunPullRequestPort()),
    // D#845 Ruling 122: a `push ok` report opens the install pull request right after it is answered; the reconcile tick is the backstop.
    afterSetupPush: () => installPrNow(),
    // D#845 Ruling 122: the person's "Merge and continue" click starts the finish phase right after the answer; the webhook and the tick are the backstops.
    afterInstallMerge: (setupId) => finishNow(undefined, setupId),
    // D#587 bug 79: a merged update found by the card's read (its webhook was lost) restarts the engine now, as the webhook's merge does; the reconcile tick is the backstop.
    afterEngineUpdateMerged: (accountId, repoId) => {
      void markWorkPending("reconcile");
      engineUpdateRestartNow(undefined, accountId, repoId);
    },
    planePush: (planePush ??= createLivePlanePushPort()),
    setupPush: (setupPush ??= createLiveSetupPushPort()),
    engineRepoToken: (engineRepoToken ??= createLiveEngineRepoTokenPort()),
    engineCodeToken: (engineCodeToken ??= createLiveEngineCodeTokenPorts()),
    planeMerge: (planeMerge ??= livePlaneMerge()),
    readAllowanceFile,
    engineRemovalGithub,
    planePushIdentity,
    wakeKey,
    runnerSeen: runnerSeenFromCache(),
    deviceCodeKey: () => readDeviceCodeKey(process.env),
    deviceFlowGlobalPerHour: () => readDeviceGlobalLimit(process.env),
    appBackendLimit: appBackendLimitFor,
    engineCommandSigner: async () => (await getWorker())?.engineCommandSigner ?? null,
    machineLoginSealer: (machineLoginSealer ??= createMachineLoginSealer()),
    stateCarrySealer: (stateCarrySealer ??= createStateCarrySealer()),
    appSecretSealer: (appSecretSealer ??= createAppSecretSealer()),
    surveyRuns,
    surveyDeadline,
  };
}

/** D#6 RUNNER-WAKE R3a: the wake token's HMAC key, read on every call. Missing or shorter than 32 bytes: null, and no runner is sent a wake grant. */
const wakeKey = (): Buffer | null => readWakeKey(process.env);

/** Reads at most `max` bytes of the body, or returns null as soon as it is over. A declared length over the cap is refused unread. */
export async function readCappedBody(req: Request, max: number): Promise<Uint8Array | null> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > max) return null;
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

function send(res: RunnerHttpResponse): NextResponse {
  if (res.binary !== undefined) return new NextResponse(Buffer.from(res.binary), { status: res.status, headers: { "cache-control": "no-store", "content-type": "application/octet-stream", ...res.headers } });
  return NextResponse.json(res.body, { status: res.status, headers: { "cache-control": "no-store", ...res.headers } });
}

/**
 * Registration is the one runner route with no signature from a known runner to key a limit on (the runner row does not
 * exist yet), so it is limited per client address, before the body is read or any query is made (CWE-770). Real use is one
 * registration per machine; 10 a minute leaves room for several machines behind one address and still caps a guessing
 * run against the code space. The WAF rule in README.md is the outer layer.
 */
export const REGISTER_LIMIT_PER_IP_PER_MINUTE = 10;

let cachedStore: RateLimitStore | undefined;
const defaultStore = (): RateLimitStore => (cachedStore ??= new PgRateLimitStore(defaultAuthDeps().appUserPool));

/** A guard that answers 429 with Retry-After once `limit` requests from one address have been seen this minute. A store failure throws (a 500): never served unlimited. */
export function perIpLimit(routeName: string, limit: number, store: () => RateLimitStore = defaultStore, clientIp: (req: Request) => string = clientIpFromRequest): RequestGuard {
  return async (req) => {
    const decision = await store().checkAndIncrement(bucketKeyForAnonIp(routeName, clientIp(req)), limit);
    if (decision.allowed) return null;
    return { status: 429, body: { error: { code: "rate_limited", message: "too many requests" }, retry_after: decision.retryAfterSeconds }, headers: { "retry-after": String(decision.retryAfterSeconds) } };
  };
}

/** Runs before the body is read. A response ends the request. */
export type RequestGuard = (req: NextRequest) => Promise<RunnerHttpResponse | null>;

/**
 * Every other runner route (those with no guard of their own) is limited per client address too, ahead of the body and of the signature check's key lookup (PH-4.2 F3, CWE-770): a client with no key at all
 * could otherwise make the cloud run one database lookup per request. The figure is 1000 a minute (about 17 a second) for one address, shared by all the routes. A real runner makes well under 400 requests a
 * minute even with ten jobs at once (a claim every 4 s at most, a heartbeat every 30 s and an events flush every 2 to 5 s per job, the engine bridge's flush every 2 s), so one address behind a shared
 * network can carry several machines and still be far from the cap. The per-runner budget after the signature is in `@fx/runner-cloud` (`RUNNER_REQUESTS_PER_MINUTE`). The wake route reads no database and is not counted.
 */
export const RUNNER_LIMIT_PER_IP_PER_MINUTE = 1000;
let guardStore: (() => RateLimitStore) | undefined;
/** Tests that call a runner route without a database give the default guard a store of their own. Never called by product code. */
export function useRunnerGuardStore(store: (() => RateLimitStore) | undefined): void {
  guardStore = store;
}

/** The most addresses one instance remembers at once. Past it, a new address is not remembered and goes straight to the database guard. */
export const LOCAL_PREFILTER_MAX_KEYS = 50_000;

/**
 * An in-process 60 second window in front of `inner` (the database guard), so a flood from one address does not cost a database write per request once it is over the cap. The count here is only this
 * instance's share of the address's requests, so over the cap here is always over the cap in the database too: refusing early never refuses a request the database would have allowed. Below the cap, and for an
 * address the full map cannot hold, the request goes to `inner`, so the database guard is never skipped for a request that could be allowed. Expired windows are dropped when the map fills.
 */
export function localPrefilter(routeName: string, limit: number, inner: RequestGuard, options: { now?: () => number; maxKeys?: number; clientIp?: (req: Request) => string } = {}): RequestGuard {
  const now = options.now ?? Date.now;
  const maxKeys = options.maxKeys ?? LOCAL_PREFILTER_MAX_KEYS;
  const clientIp = options.clientIp ?? clientIpFromRequest;
  const windows = new Map<string, { start: number; count: number }>();
  return async (req) => {
    const at = now();
    const key = bucketKeyForAnonIp(routeName, clientIp(req));
    let w = windows.get(key);
    if (w && at - w.start >= 60_000) {
      windows.delete(key);
      w = undefined;
    }
    if (!w) {
      if (windows.size >= maxKeys) for (const [k, v] of windows) if (at - v.start >= 60_000) windows.delete(k);
      if (windows.size >= maxKeys) return inner(req); // full: not remembered, the database decides
      w = { start: at, count: 0 };
      windows.set(key, w);
    }
    w.count++;
    if (w.count > limit) {
      const wait = Math.max(1, Math.ceil((w.start + 60_000 - at) / 1000));
      return { status: 429, body: { error: { code: "rate_limited", message: "too many requests" }, retry_after: wait }, headers: { "retry-after": String(wait) } };
    }
    return inner(req);
  };
}
const apiGuard = localPrefilter("runner-api", RUNNER_LIMIT_PER_IP_PER_MINUTE, perIpLimit("runner-api", RUNNER_LIMIT_PER_IP_PER_MINUTE, () => (guardStore ?? defaultStore)()));
const defaultGuard: RequestGuard = (req) => apiGuard(req);

/**
 * D#893: the deps factory of a runner-signed route that belongs to a cloud-only surface. The route is refused with 404 `surface_off` once the signature has named the runner (so
 * an unsigned call is still a 401) and before anything is written: no request budget bump, no nonce row. The inventory test requires every non-engine runner route to use it.
 */
export const withSurface = (surface: string, deps: () => RunnerCloudDeps = runnerDeps) => (): RunnerCloudDeps => ({ ...deps(), routeSurface: surface });

/** A runner-signed route. The per-address guard and then the body cap come before anything else; no cookie or token is read. */
export async function handleRunnerRequest(
  req: NextRequest,
  run: (deps: RunnerCloudDeps, request: RunnerHttpRequest) => Promise<RunnerHttpResponse>,
  deps: () => RunnerCloudDeps = runnerDeps,
  /** Replaces the default per-address limit (`register` and the device routes pass their own, tighter one). */
  guard: RequestGuard = defaultGuard,
  /** D#845 MC-9b2: the state-carry chunk route alone passes a larger cap (4 MiB); every other runner route keeps 256 KiB. */
  maxBodyBytes: number = MAX_BODY_BYTES,
): Promise<NextResponse> {
  return send(
    await toResponse(async () => {
      const refused = await guard(req);
      if (refused) return refused;
      const body = await readCappedBody(req, maxBodyBytes);
      if (!body) throw new RunnerHttpError(413, "body_too_large", "the request body is too large");
      return run(deps(), { method: req.method, headers: Object.fromEntries(req.headers), body, clientIp: clientIpFromRequest(req) });
    }),
  );
}

/** Charges a session caller's buckets for `rule`; throws `RateLimitedError` over the cap. Tests give `handleSessionRequest` their own. */
export type SessionLimiter = (pool: Pool, subject: SessionSubject, rule: SessionLimit) => Promise<void>;
const pgLimiter: SessionLimiter = (pool, subject, rule) => enforceSessionRateLimits(new PgRateLimitStore(pool), pool, subject, rule);

/** A session route: the signed-in user is the only identity; a runner signature has no meaning here and gets 401. */
export async function handleSessionRequest(
  req: NextRequest,
  run: (deps: RunnerCloudDeps, principal: SessionPrincipal, body: unknown) => Promise<RunnerHttpResponse>,
  options: { json: boolean; deps?: () => RunnerCloudDeps; sessionPool?: () => Pool; limit?: SessionLimit; limiter?: SessionLimiter; /** D#893: the product surface the route belongs to; absent only for an engine route. */ surface?: string } = { json: false },
): Promise<NextResponse> {
  const deps = (options.deps ?? runnerDeps)();
  // The session guard is the one thing here that needs the platform_ops login (it reads the session epoch); the runner code never sees it.
  const resolved = await resolveActiveSession(req, { platformOpsPool: (options.sessionPool ?? (() => defaultAuthDeps().platformOpsPool))() }, { verification: true });
  if (!resolved) {
    // D#6: a verification session refused here gets the same 403 as on /api/v1, so a page does not read it as signed out.
    if (isVerifyTokenShaped(sessionTokenFromCookieHeader(req.headers.get("cookie")) ?? "")) return send(errorResponse(new RunnerHttpError(403, "verify_refused", "A verification run may not do this.")));
    return send(errorResponse(new RunnerHttpError(401, "unauthorized", "sign in required")));
  }
  // D#893: the surface gate. The caller is known and signed in; nothing has been charged, read or run yet, so a refused call does no work (a surface the account does not have is a 404 `surface_off`).
  if (options.surface !== undefined) {
    try {
      await requireRunnerSurface(deps, resolved.session.accountId, options.surface);
    } catch (err) {
      if (!(err instanceof RunnerHttpError)) throw err;
      return applyRefreshedSessionCookie(send(errorResponse(err)), resolved.refreshedToken);
    }
  }
  // PH-4.9 F1 (CWE-770): the rule the `/api/v1` dispatcher applies to a session caller. A route's own `limit` wins; otherwise a write takes the default write limit and a plain read none.
  // Charged before the body is read or anything runs; a store failure is a 500, never an unlimited call.
  const rule = sessionLimitFor({ method: req.method, sessionLimit: options.limit });
  if (rule) {
    try {
      await (options.limiter ?? pgLimiter)(deps.appUserPool, ...sessionCharge(resolved.session, resolved.verify?.runId, rule));
    } catch (err) {
      if (!(err instanceof RateLimitedError)) throw err;
      const retryAfter = Math.max(1, Math.ceil(err.retryAfterSeconds));
      return applyRefreshedSessionCookie(send({ status: 429, body: { error: { code: "rate_limited", message: "too many requests; try again shortly" }, retry_after: retryAfter }, headers: { "retry-after": String(retryAfter) } }), resolved.refreshedToken);
    }
  }
  const body = options.json ? await req.json().catch(() => null) : null;
  const principal: SessionPrincipal = { accountId: resolved.session.accountId, userId: resolved.session.userId, ...(resolved.verify ? { verifyRunId: resolved.verify.runId } : {}) };
  const res = await toResponse(() => run(deps, principal, body));
  return applyRefreshedSessionCookie(send(res), resolved.refreshedToken);
}
