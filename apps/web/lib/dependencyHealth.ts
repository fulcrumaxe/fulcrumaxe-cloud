import { createPrivateKey, createPublicKey } from "node:crypto";
import type { Pool } from "pg";
import { createPool } from "@fx/db/src/pool";
import { APP_ENV_NAMES, createRunnerGitTicketKeys, loadAppCredentials, mintAppJwt, signRunnerGitTicket, verifyRunnerGitTicket, type AppKind } from "@fx/github";
import { GIT_TICKET_KEY_ID_ENV, GIT_TICKET_SIGNING_KEY_ENV, readGitTicketSettings } from "@fx/features/src/gitTicketKey";
import { ENV_MANIFEST } from "../env-manifest";
import { deployKindOf, isRequired, type EnvLike } from "./env/check";
import { readCronLiveness, type CronLiveness } from "./cronLiveness";

/**
 * PH-3.4: the dependency half of /api/health. One verdict per outside thing the app cannot work without, named from a closed list, so a dependency
 * that is switched off turns health red under its own name.
 *
 * What is shown, to every caller, is `{name, ok, reason}` with both strings taken from the two closed lists below. A raw error, a URL, a token or a
 * setting value never reaches the result: each probe returns a reason code and nothing else, and a probe that throws becomes `error`.
 *
 * Cost control, because an anonymous caller can ask: every verdict is cached for 30 s for the whole process, and at most one check per dependency is
 * in flight at a time (a second caller waits for the first's answer). A burst of requests therefore costs one outbound call per dependency per 30 s.
 * Every check has its own short timeout, and all of them run in parallel. No call here is billable: a SELECT 1, an account read, `GET /app`, a local
 * signature round trip, the cache and table reads the cron view already makes, a lap-time read, and an unauthenticated reachability request.
 *
 * An unconfigured dependency is `unconfigured` and not red, unless the env manifest requires one of its settings for this deploy kind: then it is red
 * (`unconfigured_required`).
 */

export const DEPENDENCY_NAMES = ["database", "stripe", "github_app_team", "github_app_team_readonly", "github_app_sitekit", "runner_signer", "cron", "reconciler", "model_gateway_reachable"] as const;
export type DependencyName = (typeof DEPENDENCY_NAMES)[number];

export const DEPENDENCY_REASONS = ["ok", "unconfigured", "unconfigured_required", "unreachable", "timeout", "auth_failed", "invalid_config", "stale", "lap_breach", "never_completed", "failing", "setting_lost", "waiting_unknown", "switched_off", "error"] as const;
export type DependencyReason = (typeof DEPENDENCY_REASONS)[number];

export interface DependencyStatus {
  name: DependencyName;
  ok: boolean;
  reason: DependencyReason;
  /** `reconciler` only: the names of the jobs that make it red. */
  jobs?: string[];
  /** `reconciler` only: the names of the jobs that are switched off or not configured. */
  off?: string[];
}

/** One reconcile job as the probe reads it. */
export interface LapRead {
  name?: string;
  breach: boolean;
  neverCompleted: boolean;
  off?: boolean;
  lostSetting?: boolean;
  /** A fixed code when the read of what is waiting for the job failed. */
  waitingUnknown?: string | null;
  lastResultCode?: string | null;
}

type Verdict = DependencyReason | { reason: DependencyReason; jobs?: string[]; off?: string[] };

/** Stored result codes of a run that ended in a fault of its own, as opposed to one that ran out of time or was not reached. */
const FAILING_CODES: ReadonlySet<string> = new Set(["error", "breaker_tripped", "retry"]);
const JOB_NAME = /^[a-z][a-z0-9_]{0,28}$/;
const MAX_JOBS_SHOWN = 32;
/** Job names are seeded by migrations; anything else is not echoed, and the list is bounded. */
const jobNames = (laps: readonly LapRead[]): string[] => laps.flatMap((l) => (l.name !== undefined && JOB_NAME.test(l.name) ? [l.name] : [])).slice(0, MAX_JOBS_SHOWN);

function reconcilerVerdict(laps: readonly LapRead[]): Verdict {
  // No job row at all means the reconciler has never run here.
  if (laps.length === 0) return "never_completed";
  const breached = laps.filter((l) => l.breach);
  const off = jobNames(laps.filter((l) => l.off));
  const extra = off.length > 0 ? { off } : {};
  // Every job switched off is the reconciler's own kill switch: nothing is being reconciled.
  if (laps.every((l) => l.lastResultCode === "disabled")) return { reason: "switched_off", ...extra };
  if (breached.length === 0) return { reason: "ok", ...extra };
  // The most actionable first. `unconfigured_required`: never set up, and work is waiting for it.
  const reason: DependencyReason = breached.some((l) => FAILING_CODES.has(l.lastResultCode ?? ""))
    ? "failing"
    : breached.some((l) => l.lostSetting)
      ? "setting_lost"
      : breached.some((l) => Boolean(l.waitingUnknown))
        ? "waiting_unknown"
        : breached.some((l) => l.neverCompleted && l.lastResultCode === "not_configured")
          ? "unconfigured_required"
          : breached.some((l) => l.neverCompleted)
            ? "never_completed"
            : "lap_breach";
  const jobs = jobNames(breached);
  // Which reads of waiting work failed, by job, as fixed codes.
  const unread = breached.flatMap((l) => (l.waitingUnknown && l.name !== undefined && JOB_NAME.test(l.name) ? [`${l.name}:${l.waitingUnknown.slice(0, 40)}`] : [])).slice(0, MAX_JOBS_SHOWN);
  // At most one line per health cache period.
  console.log(JSON.stringify({ event: "health.reconciler", reason, jobs, codes: breached.slice(0, MAX_JOBS_SHOWN).map((l) => String(l.lastResultCode ?? "none").slice(0, 40)), ...(unread.length > 0 ? { waiting_unknown: unread } : {}) }));
  return { reason, ...(jobs.length > 0 ? { jobs } : {}), ...extra };
}

/** How long a verdict is reused, for every caller of the process. */
export const DEPENDENCY_CACHE_MS = 30_000;
/** The longest one check may take. */
export const DEPENDENCY_TIMEOUT_MS = 3_000;
/** The longest the reconciler probe's "is work waiting?" reads may take together: below the probe's own limit, so a slow one is named. */
export const WAITING_READS_TIMEOUT_MS = 1_500;
/** The default of FX_GATEWAY_HEALTH_URL. Unauthenticated: the model list is public, so the probe spends nothing. */
export const DEFAULT_GATEWAY_HEALTH_URL = "https://ai-gateway.vercel.sh/v1/models";

/** The only thing the Stripe probe needs from the SDK. */
export interface StripeProbeClient {
  accounts: { retrieve(params?: Record<string, never>, options?: { timeout?: number }): Promise<unknown> };
}

export interface ProbeDeps {
  fetch: typeof fetch;
  /** The platform_ops pool, or null while its login is not set. */
  pool: (env: EnvLike) => Pick<Pool, "query"> | null;
  stripeClient: (key: string) => Promise<StripeProbeClient>;
  readCron: (pool: Pick<Pool, "query"> | null, env: EnvLike) => Promise<CronLiveness>;
  readLaps: (pool: Pick<Pool, "query">, env: EnvLike) => Promise<ReadonlyArray<LapRead>>;
  now: () => number;
  timeoutMs: number;
}

interface Probe {
  name: DependencyName;
  /** Manifest settings whose requirement for this deploy kind makes an unconfigured dependency red. */
  requiredBy: readonly string[];
  configured(env: EnvLike, kind: ReturnType<typeof deployKindOf>): boolean;
  run(env: EnvLike, deps: ProbeDeps, signal: AbortSignal): Promise<Verdict>;
}

let cachedPool: Pool | undefined;
function platformOpsPool(env: EnvLike): Pool | null {
  if (cachedPool) return cachedPool;
  const url = env.DATABASE_URL_PLATFORM_OPS;
  if (!url) return null;
  cachedPool = createPool(url, { max: 2, connectionTimeoutMillis: DEPENDENCY_TIMEOUT_MS, query_timeout: DEPENDENCY_TIMEOUT_MS, statement_timeout: DEPENDENCY_TIMEOUT_MS });
  return cachedPool;
}

const set = (value: string | undefined): boolean => value !== undefined && value !== "";

const FACTOR = 2;
/** The staging liveness check's rule (scripts/ops/cron-liveness-check.mjs): a sweep is dead only when the cache tick AND the database row both say so. */
function cronStale(cron: CronLiveness): boolean {
  const entries = Object.values(cron.sweeps);
  if (entries.length === 0) return true;
  const limit = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
  return entries.some((s) => {
    if (!limit(s.schedule_ms) || !limit(s.backstop_ms)) return true;
    const cacheStale = s.tick_age_ms === null || s.tick_age_ms > FACTOR * s.schedule_ms;
    const dbStale = s.connected_age_ms === null || s.connected_age_ms > FACTOR * s.backstop_ms;
    if (cron.paused) return s.connects_while_paused === false ? cacheStale : dbStale;
    return cacheStale && dbStale;
  });
}

const GITHUB_APP_KINDS: ReadonlyArray<{ name: DependencyName; kind: AppKind; requiredBy: readonly string[] }> = [
  { name: "github_app_team", kind: "team", requiredBy: ["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY_PEM"] },
  { name: "github_app_team_readonly", kind: "team_readonly", requiredBy: ["GITHUB_APP_TEAM_READONLY_ID", "GITHUB_APP_TEAM_READONLY_PRIVATE_KEY_PEM"] },
  { name: "github_app_sitekit", kind: "sitekit", requiredBy: ["GITHUB_APP_SITEKIT_ID", "GITHUB_APP_SITEKIT_PRIVATE_KEY_PEM"] },
];

const githubProbe = (name: DependencyName, kind: AppKind, requiredBy: readonly string[]): Probe => ({
  name,
  requiredBy,
  configured: (env) => Object.values(APP_ENV_NAMES[kind]).some((n) => set(env[n])),
  async run(env, deps, signal) {
    let creds;
    try {
      creds = loadAppCredentials(env as Record<string, string | undefined>, () => undefined)(kind);
    } catch {
      // fx-swallow-ok: a partly set or duplicated App configuration is the finding; the loader's message is not shown
      return "invalid_config";
    }
    const jwt = await mintAppJwt(creds.appId, creds.privateKeyPem, deps.now);
    let res: Response;
    try {
      res = await deps.fetch("https://api.github.com/app", {
        headers: { accept: "application/vnd.github+json", authorization: `Bearer ${jwt}`, "x-github-api-version": "2022-11-28", "user-agent": "fulcrumaxe-cloud" },
        redirect: "error",
        signal,
      });
    } catch {
      // fx-swallow-ok: a network failure is the finding; the error text can carry the request's URL and headers and is not shown
      return "unreachable";
    }
    if (res.status !== 200) {
      await res.body?.cancel();
      return res.status === 401 ? "auth_failed" : "unreachable";
    }
    const body = (await res.json()) as { id?: unknown } | null;
    return body !== null && typeof body === "object" && String(body.id) === creds.appId ? "ok" : "invalid_config";
  },
});

/** The same parse as the setting check and the worker's signer: an Ed25519 key, with `\n` written as two characters read as a newline. */
async function signerRoundTrip(env: EnvLike, now: () => number): Promise<DependencyReason> {
  const settings = readGitTicketSettings(env);
  const pem = (settings.pem ?? "").replace(/\\n/g, "\n");
  const keyId = settings.keyId ?? "";
  if (pem === "" || keyId === "") return "invalid_config";
  let privateKey;
  try {
    privateKey = createPrivateKey(pem);
  } catch {
    // fx-swallow-ok: the parser's message can quote key material; a fixed reason is all that is kept
    return "invalid_config";
  }
  if (privateKey.asymmetricKeyType !== "ed25519") return "invalid_config";
  const jwk = createPublicKey(privateKey).export({ format: "jwk" });
  const keys = createRunnerGitTicketKeys({ keys: [{ ...jwk, kid: keyId, alg: "EdDSA" }] });
  if (keys === null) return "invalid_config";
  const issuer = "https://health.invalid";
  const audience = "health-probe";
  const input = {
    issuer,
    audience,
    runnerId: "00000000-0000-4000-8000-000000000001",
    accountId: "00000000-0000-4000-8000-000000000002",
    runId: "00000000-0000-4000-8000-000000000003",
    leaseGeneration: 1,
    repo: { id: "00000000-0000-4000-8000-000000000004", owner: "health", name: "probe" },
    ref: "fx/00000000-0000-4000-8000-000000000003-g1",
  };
  const at = new Date(now());
  try {
    const { ticket } = await signRunnerGitTicket(input, { keyId, privateKey }, at);
    await verifyRunnerGitTicket(ticket, { keys, issuer, audience, now: () => at });
  } catch {
    // fx-swallow-ok: a failed round trip is the finding; the library's refusal is a fixed code and nothing of it is shown
    return "invalid_config";
  }
  return "ok";
}

const PROBES: readonly Probe[] = [
  {
    name: "database",
    requiredBy: ["DATABASE_URL_PLATFORM_OPS"],
    configured: (env) => set(env.DATABASE_URL_PLATFORM_OPS),
    async run(env, deps) {
      const pool = deps.pool(env);
      if (pool === null) return "unconfigured";
      try {
        await pool.query("SELECT 1");
        return "ok";
      } catch {
        // fx-swallow-ok: a refused or dropped connection is the finding; the driver's message carries the connection string's host and is not shown
        return "unreachable";
      }
    },
  },
  {
    name: "stripe",
    requiredBy: ["STRIPE_SECRET_KEY", "STRIPE_RECONCILE_KEY"],
    configured: (env) => set(env.STRIPE_RECONCILE_KEY) || set(env.STRIPE_SECRET_KEY),
    async run(env, deps) {
      const key = env.STRIPE_RECONCILE_KEY || env.STRIPE_SECRET_KEY;
      if (!key) return "unconfigured";
      try {
        await (await deps.stripeClient(key)).accounts.retrieve({}, { timeout: deps.timeoutMs });
        return "ok";
      } catch (error) {
        // fx-swallow-ok: only the SDK's error type is read, to pick a fixed reason; the message can quote the key's prefix and is not kept
        const type = (error as { type?: unknown } | null)?.type;
        if (type === "StripeAuthenticationError") return "auth_failed";
        // A restricted key may be refused this one read; the answer still proves Stripe is reachable and the key is known to it.
        if (type === "StripePermissionError") return "ok";
        return "unreachable";
      }
    },
  },
  ...GITHUB_APP_KINDS.map((k) => githubProbe(k.name, k.kind, k.requiredBy)),
  {
    name: "runner_signer",
    requiredBy: [GIT_TICKET_SIGNING_KEY_ENV, GIT_TICKET_KEY_ID_ENV],
    configured: (env) => {
      const { pem, keyId } = readGitTicketSettings(env);
      return set(pem) || set(keyId);
    },
    run: (env, deps) => signerRoundTrip(env, deps.now),
  },
  {
    name: "cron",
    requiredBy: ["CRON_SECRET"],
    // Crons exist on a deployed environment only; a laptop or a preview has none to judge.
    configured: (env, kind) => kind !== "local" && set(env.CRON_SECRET),
    async run(env, deps) {
      const cron = await deps.readCron(deps.pool(env), env);
      return cronStale(cron) ? "stale" : "ok";
    },
  },
  {
    name: "reconciler",
    requiredBy: ["DATABASE_URL_PLATFORM_OPS"],
    configured: (env, kind) => kind !== "local" && set(env.DATABASE_URL_PLATFORM_OPS),
    async run(env, deps) {
      const pool = deps.pool(env);
      if (pool === null) return "unconfigured";
      return reconcilerVerdict(await deps.readLaps(pool, env));
    },
  },
  {
    name: "model_gateway_reachable",
    requiredBy: [],
    // Only a deployed environment (or an explicit address) reaches out: a laptop and the test suites make no outbound call.
    configured: (env, kind) => set(env.FX_GATEWAY_HEALTH_URL) || kind !== "local",
    async run(env, deps, signal) {
      const url = env.FX_GATEWAY_HEALTH_URL || DEFAULT_GATEWAY_HEALTH_URL;
      try {
        const res = await deps.fetch(url, { method: "GET", headers: { accept: "application/json", "user-agent": "fulcrumaxe-cloud" }, redirect: "manual", signal });
        // Reachability only: any answer from the gateway's own server proves the path; a 5xx is the gateway failing.
        await res.body?.cancel();
        return res.status < 500 ? "ok" : "unreachable";
      } catch {
        // fx-swallow-ok: a network failure is the finding; the error text can carry the address and is not shown
        return "unreachable";
      }
    },
  },
];

const defaultDeps = (): ProbeDeps => ({
  fetch: (input, init) => fetch(input, init),
  pool: platformOpsPool,
  stripeClient: async (key) => (await import("@fx/billing")).reconcileStripeClient(key) as unknown as StripeProbeClient,
  readCron: (pool, env) => readCronLiveness(Date.now(), pool, undefined, env as Record<string, string | undefined>),
  readLaps: async (pool, env) => {
    const { readLapState, parseSandboxReapMode } = await import("@fx/reconcile");
    return (await readLapState(pool as Pool, { reapDeletes: parseSandboxReapMode(env.FX_SANDBOX_REAP_MODE).mode === "on", waitingTimeoutMs: WAITING_READS_TIMEOUT_MS })).laps;
  },
  now: Date.now,
  timeoutMs: DEPENDENCY_TIMEOUT_MS,
});

/** One probe, with its timeout. Never throws and never returns anything outside the closed reason list. */
async function judge(probe: Probe, env: EnvLike, deps: ProbeDeps): Promise<DependencyStatus> {
  const kind = deployKindOf(env);
  if (!probe.configured(env, kind)) {
    const required = ENV_MANIFEST.some((e) => probe.requiredBy.includes(e.name) && isRequired(e, env, kind));
    return required ? { name: probe.name, ok: false, reason: "unconfigured_required" } : { name: probe.name, ok: true, reason: "unconfigured" };
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<DependencyReason>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve("timeout");
    }, deps.timeoutMs);
  });
  const verdict = await Promise.race<Verdict>([
    probe.run(env, deps, controller.signal).catch((): DependencyReason => {
      // fx-swallow-ok: the failure is the verdict; its message may carry a URL, a token or a connection string, so only the fixed reason survives
      return "error";
    }),
    timedOut,
  ]);
  clearTimeout(timer);
  const { reason, ...lists } = typeof verdict === "string" ? { reason: verdict } : verdict;
  if (reason === "unconfigured") return { name: probe.name, ok: true, reason };
  return { name: probe.name, ok: reason === "ok", reason: (DEPENDENCY_REASONS as readonly string[]).includes(reason) ? reason : "error", ...lists };
}

interface Entry {
  at: number;
  status: DependencyStatus;
}
const cache = new Map<DependencyName, Entry>();
const inflight = new Map<DependencyName, Promise<DependencyStatus>>();

/** Test hook: forget every cached verdict and in-flight check. */
export function resetDependencyHealth(): void {
  cache.clear();
  inflight.clear();
}

function check(probe: Probe, env: EnvLike, deps: ProbeDeps): Promise<DependencyStatus> {
  const hit = cache.get(probe.name);
  if (hit && deps.now() - hit.at < DEPENDENCY_CACHE_MS) return Promise.resolve(hit.status);
  const running = inflight.get(probe.name);
  if (running) return running;
  // The in-flight entry is dropped whatever happens, so a judge that throws cannot leave its dependency stuck waiting on a promise nobody replaces.
  const started = judge(probe, env, deps)
    .then((status) => {
      cache.set(probe.name, { at: deps.now(), status });
      return status;
    })
    .finally(() => inflight.delete(probe.name));
  inflight.set(probe.name, started);
  return started;
}

/** Every dependency's verdict, in the fixed order of DEPENDENCY_NAMES. All checks run in parallel; the answer is shared and cached for 30 s. */
export async function readDependencyHealth(env: EnvLike = process.env, overrides: Partial<ProbeDeps> = {}): Promise<DependencyStatus[]> {
  const deps = { ...defaultDeps(), ...overrides };
  const results = await Promise.all(PROBES.map((p) => check(p, env, deps)));
  return DEPENDENCY_NAMES.map((name) => results.find((r) => r.name === name)!);
}
