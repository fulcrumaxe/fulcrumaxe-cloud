import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { effectiveSandboxReapMode, RECONCILE_JOBS, type JobContext, type OpsAlertSink, type SandboxReapDbSetting, type SandboxReapSweepInput, type SandboxReapWorker, type TickDeps, type TickSummary } from "@fx/reconcile";
import { reportError } from "@fx/telemetry";
import { setPendingHooks } from "@fx/core/src/pendingWork";
import { makeRegion, storeOf } from "../../../../test/support/runtimeCacheFake";
import { accountPurgeJobFromEnv, defaultReconcileDeps, modelCreditsRevalidateJobFromEnv, modelKeyHealthJobFromEnv, readSandboxReapDbMode, reconcileHandler, startsUnconfigured, stripeSubscriptionsJobFromEnv, type ReconcileHandlerDeps } from "./handler";
import { maxDuration } from "./route";
import { getWorker } from "../../../../lib/worker";

/**
 * Route-layer test only, like the other cron handlers: no real Postgres, a fake tick in its place. The lease, budget,
 * cursor and lap-time behaviour is packages/reconcile's own real-Postgres suite.
 */
const SECRET = "test-cron-secret-that-is-long-enough-0123";

function fakeDeps(overrides: Partial<ReconcileHandlerDeps> = {}): ReconcileHandlerDeps {
  return { cronSecret: SECRET, enabled: true, platformOpsPool: { query: async () => ({ rows: [{ pending: false, due: null }] }) } as never, reportError: () => undefined, ...overrides };
}

function requestWithAuth(authorization: string | null): NextRequest {
  const headers = new Headers();
  if (authorization !== null) headers.set("authorization", authorization);
  return new NextRequest("https://example.test/api/cron/reconcile", { method: "GET", headers });
}

const summary: TickSummary = { enabled: true, results: [{ job: "error_events_prune", result: "ok" }] };

describe("GET /api/cron/reconcile: who may call it", () => {
  it.each([
    ["no Authorization header", null],
    ["a wrong secret", "Bearer wrong-secret"],
    ["a customer API token", "Bearer fxat_notarealcronsecretatall000000000000000"],
  ])("answers 401 and runs nothing with %s", async (_label, header) => {
    const runTickFn = vi.fn();
    const res = await reconcileHandler(requestWithAuth(header), fakeDeps(), runTickFn);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthenticated" });
    expect(runTickFn).not.toHaveBeenCalled();
  });

  it("answers 401 when CRON_SECRET is not configured, even for a header that looks like a match", async () => {
    const runTickFn = vi.fn();
    const res = await reconcileHandler(requestWithAuth("Bearer "), fakeDeps({ cronSecret: "" }), runTickFn);
    expect(res.status).toBe(401);
    expect(runTickFn).not.toHaveBeenCalled();
  });

  it("answers 401 without opening a database pool when no deps are injected and no secret is set", async () => {
    const before = process.env.CRON_SECRET;
    delete process.env.CRON_SECRET;
    try {
      const res = await reconcileHandler(requestWithAuth(`Bearer ${SECRET}`));
      expect(res.status).toBe(401);
    } finally {
      if (before !== undefined) process.env.CRON_SECRET = before;
    }
  });
});

describe("GET /api/cron/reconcile: the tick", () => {
  it("runs every registered job once with the secret and returns the tick summary", async () => {
    const runTickFn = vi.fn(async (_deps: TickDeps) => summary);
    const deps = fakeDeps();
    const res = await reconcileHandler(requestWithAuth(`Bearer ${SECRET}`), deps, runTickFn);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(summary);
    const tick = runTickFn.mock.calls[0]![0];
    expect(tick).toMatchObject({ pool: deps.platformOpsPool, enabled: true, reportError: deps.reportError });
    // The fixed jobs first, then the sandbox reaper's (built over the worker), then the GitHub, Stripe and model-key jobs, which the route builds from its environment.
    expect(tick.jobs.map((job) => job.name)).toEqual([
      ...RECONCILE_JOBS.map((job) => job.name),
      "sandbox_reap_terminal",
      "sandbox_reap_ephemeral",
      "sandbox_reap_idle",
      "sandbox_inventory",
      "machine_server_sweep",
      "machine_checkout_check",
      "engine_session_stops",
      "setup_install_pr",
      "setup_finish",
      "engine_session_starts",
      "github_installations",
      "github_repos",
      "stripe_subscriptions",
      "model_key_health",
      "model_credits_revalidate",
      "account_purge",
    ]);
  });

  it("builds the stop job over the injected pass: not_configured while none is wired, and the pass is handed the job's own time budget", async () => {
    const run = async (deps: ReconcileHandlerDeps) => {
      const runTickFn = vi.fn(async (_deps: TickDeps) => summary);
      await reconcileHandler(requestWithAuth(`Bearer ${SECRET}`), deps, runTickFn);
      return runTickFn.mock.calls[0]![0].jobs.find((job) => job.name === "engine_session_stops")!;
    };
    const ctx = (): JobContext => ({ pool: { query: vi.fn() } as never, cursor: null, signal: new AbortController().signal, calls: { limit: 0, used: 0, take: () => false }, msLeft: () => 4242, checkpoint: () => undefined });
    expect(await (await run(fakeDeps())).run(ctx())).toEqual({ cursor: null, wrapped: false, code: "not_configured" });
    const seen: number[] = [];
    const pass = vi.fn(async (scope: { msLeft: () => number }) => {
      seen.push(scope.msLeft());
      return { not_configured: false, issued: 0, results: [] };
    });
    expect(await (await run(fakeDeps({ engineSystemStops: pass }))).run(ctx())).toEqual({ cursor: null, wrapped: true });
    expect(seen).toEqual([4242]);
  });

  it("the default deps wire the stop pass, so a tick can run it", () => {
    vi.stubEnv("DATABASE_URL_PLATFORM_OPS", "postgres://unused.invalid/none");
    try {
      expect(typeof defaultReconcileDeps().engineSystemStops).toBe("function");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("builds the start job over the injected pass: not_configured while none is wired, and the default deps wire it", async () => {
    const run = async (deps: ReconcileHandlerDeps) => {
      const runTickFn = vi.fn(async (_deps: TickDeps) => summary);
      await reconcileHandler(requestWithAuth(`Bearer ${SECRET}`), deps, runTickFn);
      return runTickFn.mock.calls[0]![0].jobs.find((job) => job.name === "engine_session_starts")!;
    };
    const ctx = (): JobContext => ({ pool: { query: vi.fn() } as never, cursor: null, signal: new AbortController().signal, calls: { limit: 0, used: 0, take: () => false }, msLeft: () => 4242, checkpoint: () => undefined });
    expect(await (await run(fakeDeps())).run(ctx())).toEqual({ cursor: null, wrapped: false, code: "not_configured" });
    const pass = vi.fn(async (_scope: { msLeft: () => number }) => ({ not_configured: false, issued: 0, results: [] }));
    expect(await (await run(fakeDeps({ engineSystemStarts: pass }))).run(ctx())).toEqual({ cursor: null, wrapped: true });
    expect(pass).toHaveBeenCalledTimes(1);
    vi.stubEnv("DATABASE_URL_PLATFORM_OPS", "postgres://unused.invalid/none");
    try {
      expect(typeof defaultReconcileDeps().engineSystemStarts).toBe("function");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("passes the kill switch through: a switched-off run is still answered 200 with the disabled summary", async () => {
    const off: TickSummary = { enabled: false, results: [{ job: "error_events_prune", result: "disabled" }] };
    const runTickFn = vi.fn(async (_deps: TickDeps) => off);
    const res = await reconcileHandler(requestWithAuth(`Bearer ${SECRET}`), fakeDeps({ enabled: false }), runTickFn);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(off);
    expect(runTickFn.mock.calls[0]![0]).toMatchObject({ enabled: false });
  });
});

describe("D#483 S5-k3b-2c: the capacity queue's backstop on the 15-minute tick", () => {
  it("runs one claim pass per enabled tick, reports a failure without failing the tick, and runs none when the reconciler is switched off", async () => {
    const runTickFn = vi.fn(async (_deps: TickDeps) => summary);
    const capacityPass = vi.fn(async () => 1);
    await reconcileHandler(requestWithAuth(`Bearer ${SECRET}`), fakeDeps({ capacityPass }), runTickFn);
    expect(capacityPass).toHaveBeenCalledTimes(1);

    const reported = vi.fn();
    const failing = vi.fn(async () => {
      throw new Error("db down");
    });
    const res = await reconcileHandler(requestWithAuth(`Bearer ${SECRET}`), fakeDeps({ capacityPass: failing, reportError: reported }), runTickFn);
    expect(res.status).toBe(200);
    expect(reported).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ stage: "reconcile.capacity_pass" }));

    const off = vi.fn(async () => 0);
    await reconcileHandler(requestWithAuth(`Bearer ${SECRET}`), fakeDeps({ enabled: false, capacityPass: off }), async () => ({ enabled: false, results: [] }));
    expect(off).not.toHaveBeenCalled();
  });
});

describe("the real dependencies", () => {
  it("report failures through the shared reportError, and the kill switch reads FX_RECONCILE_ENABLED", () => {
    const saved = { url: process.env.DATABASE_URL_PLATFORM_OPS, on: process.env.FX_RECONCILE_ENABLED };
    process.env.DATABASE_URL_PLATFORM_OPS = "postgres://platform_ops@127.0.0.1:1/none";
    try {
      process.env.FX_RECONCILE_ENABLED = "0";
      expect(defaultReconcileDeps().enabled).toBe(false);
      delete process.env.FX_RECONCILE_ENABLED;
      const deps = defaultReconcileDeps();
      expect(deps.enabled).toBe(true);
      expect(deps.reportError).toBe(reportError);
      expect(deps.getWorker).toBe(getWorker);
    } finally {
      if (saved.url === undefined) delete process.env.DATABASE_URL_PLATFORM_OPS; else process.env.DATABASE_URL_PLATFORM_OPS = saved.url;
      if (saved.on === undefined) delete process.env.FX_RECONCILE_ENABLED; else process.env.FX_RECONCILE_ENABLED = saved.on;
    }
  });
});

describe("what may end up `disabled` or `not_configured`", () => {
  it.each([undefined, "", "1", "00", " 0", "false", "off", "O"])("FX_RECONCILE_ENABLED=%j leaves the jobs on: only the exact value 0 disables them", (value) => {
    const saved = { url: process.env.DATABASE_URL_PLATFORM_OPS, on: process.env.FX_RECONCILE_ENABLED };
    process.env.DATABASE_URL_PLATFORM_OPS = "postgres://platform_ops@127.0.0.1:1/none";
    try {
      if (value === undefined) delete process.env.FX_RECONCILE_ENABLED;
      else process.env.FX_RECONCILE_ENABLED = value;
      expect(defaultReconcileDeps().enabled).toBe(true);
    } finally {
      if (saved.url === undefined) delete process.env.DATABASE_URL_PLATFORM_OPS; else process.env.DATABASE_URL_PLATFORM_OPS = saved.url;
      if (saved.on === undefined) delete process.env.FX_RECONCILE_ENABLED; else process.env.FX_RECONCILE_ENABLED = saved.on;
    }
  });

  it("an empty FX_SANDBOX_REAP_MODE is dry_run, and only the exact value off is off and valid", () => {
    expect(effectiveSandboxReapMode("", null)).toEqual({ mode: "dry_run", valid: true });
    for (const bad of ["OFF", " off", "of", "false"]) expect(effectiveSandboxReapMode(bad, null)).toMatchObject({ mode: "off", valid: false });
  });

  it("the start job is not_configured when nothing can sign and something waits, though the operate queue was empty", async () => {
    const cannot = [{ not_configured: true }, { not_configured: true }];
    expect(await startsUnconfigured({ not_configured: false }, cannot, async () => true)).toBe(true);
    expect(await startsUnconfigured({ not_configured: false }, cannot, async () => false)).toBe(false);
    expect(await startsUnconfigured({ not_configured: true }, cannot, async () => false)).toBe(true);
    expect(await startsUnconfigured({ not_configured: false }, [{ not_configured: false }], async () => true)).toBe(false);
  });
});

describe("the Stripe job's key", () => {
  const withKey = async (key: string | undefined, secret: string | undefined, fn: () => Promise<void>) => {
    const saved = { key: process.env.STRIPE_RECONCILE_KEY, secret: process.env.STRIPE_SECRET_KEY };
    const set = (name: string, value: string | undefined) => (value === undefined ? delete process.env[name] : (process.env[name] = value));
    set("STRIPE_RECONCILE_KEY", key);
    set("STRIPE_SECRET_KEY", secret);
    try {
      await fn();
    } finally {
      set("STRIPE_RECONCILE_KEY", saved.key);
      set("STRIPE_SECRET_KEY", saved.secret);
    }
  };
  const ctx = (query: ReturnType<typeof vi.fn>): JobContext =>
    ({ pool: { query } as never, cursor: null, signal: new AbortController().signal, calls: { limit: 50, used: 0, take: () => true }, msLeft: () => 60_000, checkpoint: () => undefined });

  it.each([
    ["no STRIPE_RECONCILE_KEY", undefined, "sk_test_secret_is_never_a_fallback"],
    ["a secret key in STRIPE_RECONCILE_KEY", "sk_test_not_restricted", "sk_test_secret_is_never_a_fallback"],
  ])("records not_configured and touches neither the database nor Stripe with %s", async (_label, key, secret) => {
    await withKey(key, secret, async () => {
      const query = vi.fn();
      const job = stripeSubscriptionsJobFromEnv({ query } as never, () => undefined);
      expect(job.name).toBe("stripe_subscriptions");
      expect(await job.run(ctx(query))).toEqual({ cursor: null, wrapped: false, code: "not_configured" });
      expect(query).not.toHaveBeenCalled();
    });
  });

  it("with a restricted key the job reads accounts (and would call Stripe)", async () => {
    await withKey("rk_test_restricted_read_only", "sk_test_unused", async () => {
      const query = vi.fn(async () => ({ rows: [] }));
      const job = stripeSubscriptionsJobFromEnv({ query } as never, () => undefined);
      expect(await job.run(ctx(query))).toEqual({ cursor: null, wrapped: true });
      expect(query).toHaveBeenCalledTimes(1);
    });
  });
});

describe("the model-key health job's environment", () => {
  const ctx = (query: ReturnType<typeof vi.fn>): JobContext =>
    ({ pool: { query } as never, cursor: null, signal: new AbortController().signal, calls: { limit: 50, used: 0, take: () => true }, msLeft: () => 60_000, checkpoint: () => undefined });
  const withEnv = async (env: Record<string, string | undefined>, fn: () => Promise<void>) => {
    const saved = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
    const set = (name: string, value: string | undefined) => (value === undefined ? delete process.env[name] : (process.env[name] = value));
    for (const [name, value] of Object.entries(env)) set(name, value);
    try {
      await fn();
    } finally {
      for (const [name, value] of Object.entries(saved)) set(name, value);
    }
  };

  it.each([
    ["no app database URL", { DATABASE_URL_APP_USER: undefined, FX_KEK_CURRENT_VERSION: undefined, FX_KEK_V1: "A".repeat(43) + "=" }],
    ["no key-encryption key", { DATABASE_URL_APP_USER: "postgres://app_user@127.0.0.1:1/none", FX_KEK_CURRENT_VERSION: undefined, FX_KEK_V1: undefined }],
    ["a current version below 1 (envKekSource throws on it)", { DATABASE_URL_APP_USER: "postgres://app_user@127.0.0.1:1/none", FX_KEK_CURRENT_VERSION: "0", FX_KEK_V0: "A".repeat(43) + "=", FX_KEK_V1: "A".repeat(43) + "=" }],
  ])("records not_configured and reads nothing with %s", async (_label, env) => {
    await withEnv(env, async () => {
      const query = vi.fn();
      const job = modelKeyHealthJobFromEnv({ query } as never, () => undefined);
      expect(job.name).toBe("model_key_health");
      expect(await job.run(ctx(query))).toEqual({ cursor: null, wrapped: false, code: "not_configured" });
      expect(query).not.toHaveBeenCalled();
    });
  });

  it("when configured it lists the connections (and opens no pool when there are none)", async () => {
    await withEnv({ DATABASE_URL_APP_USER: "postgres://app_user@127.0.0.1:1/none", FX_KEK_CURRENT_VERSION: undefined, FX_KEK_V1: "A".repeat(43) + "=" }, async () => {
      const query = vi.fn(async () => ({ rows: [] }));
      const job = modelKeyHealthJobFromEnv({ query } as never, () => undefined);
      expect(await job.run(ctx(query))).toEqual({ cursor: null, wrapped: true });
      expect(query).toHaveBeenCalledTimes(1);
    });
  });
});

describe("the model-credits re-validation job's environment (D#483 S5-k2)", () => {
  const ctx = (query: ReturnType<typeof vi.fn>): JobContext =>
    ({ pool: { query } as never, cursor: null, signal: new AbortController().signal, calls: { limit: 50, used: 0, take: () => true }, msLeft: () => 60_000, checkpoint: () => undefined });
  const withEnv = async (env: Record<string, string | undefined>, fn: () => Promise<void>) => {
    const saved = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
    const set = (name: string, value: string | undefined) => (value === undefined ? delete process.env[name] : (process.env[name] = value));
    for (const [name, value] of Object.entries(env)) set(name, value);
    try {
      await fn();
    } finally {
      for (const [name, value] of Object.entries(saved)) set(name, value);
    }
  };

  it.each([
    ["no app database URL", { DATABASE_URL_APP_USER: undefined, FX_KEK_CURRENT_VERSION: undefined, FX_KEK_V1: "A".repeat(43) + "=" }],
    ["no key-encryption key", { DATABASE_URL_APP_USER: "postgres://app_user@127.0.0.1:1/none", FX_KEK_CURRENT_VERSION: undefined, FX_KEK_V1: undefined }],
  ])("records not_configured and reads nothing with %s", async (_label, env) => {
    await withEnv(env, async () => {
      const query = vi.fn();
      const job = modelCreditsRevalidateJobFromEnv({ query } as never, () => undefined);
      expect(job.name).toBe("model_credits_revalidate");
      expect(await job.run(ctx(query))).toEqual({ cursor: null, wrapped: false, code: "not_configured" });
      expect(query).not.toHaveBeenCalled();
    });
  });

  it("when configured it lists only the connections broken for credits (and opens no pool when there are none)", async () => {
    await withEnv({ DATABASE_URL_APP_USER: "postgres://app_user@127.0.0.1:1/none", FX_KEK_CURRENT_VERSION: undefined, FX_KEK_V1: "A".repeat(43) + "=" }, async () => {
      const query = vi.fn(async () => ({ rows: [] }));
      const job = modelCreditsRevalidateJobFromEnv({ query } as never, () => undefined);
      expect(await job.run(ctx(query))).toEqual({ cursor: null, wrapped: true });
      expect(query).toHaveBeenCalledTimes(1);
      expect(String((query.mock.calls[0] as unknown[])[0])).toContain("last_error_code = 'credits_exhausted'");
    });
  });

  it("the tick runs it after the key health job", async () => {
    let jobs: readonly { name: string }[] = [];
    const runTickFn = vi.fn(async (deps: TickDeps) => {
      jobs = deps.jobs;
      return { enabled: true, results: [] } as unknown as TickSummary;
    });
    await reconcileHandler(requestWithAuth(`Bearer ${SECRET}`), fakeDeps(), runTickFn);
    const names = jobs.map((j) => j.name);
    expect(names.indexOf("model_credits_revalidate")).toBeGreaterThan(names.indexOf("model_key_health"));
    expect(names.indexOf("model_key_health")).toBeGreaterThanOrEqual(0);
  });
});

describe("the account purge job's Stripe client", () => {
  it("is the secret-key client, built only when STRIPE_SECRET_KEY is set (an account with no subscription is purged without it)", async () => {
    const saved = process.env.STRIPE_SECRET_KEY;
    try {
      delete process.env.STRIPE_SECRET_KEY;
      const query = vi.fn(async () => ({ rows: [{ id: "a", stripe_customer_id: "cus_1", stripe_subscription_id: "sub_1", requested_ms: "1", blocked: false }] }));
      const reported: unknown[] = [];
      const job = accountPurgeJobFromEnv((err) => reported.push(err));
      expect(job.name).toBe("account_purge");
      const ctx = { pool: { query } as never, cursor: null, signal: new AbortController().signal, calls: { limit: 50, used: 0, take: () => true }, msLeft: () => 60_000, checkpoint: () => undefined } as JobContext;
      // The pass moves past the account it could not handle and completes; it is reported, and the next daily pass tries again.
      expect(await job.run(ctx)).toEqual({ cursor: null, wrapped: true });
      // The account with a subscription was left alone: only the candidate read ran, no purge call.
      expect(query).toHaveBeenCalledTimes(1);
      expect(reported).toHaveLength(1);
    } finally {
      if (saved === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = saved;
    }
  });
});

describe("the schedule", () => {
  it("vercel.json has the reconcile cron every 15 minutes (7,22,37,52) next to the sweeps at their gated cadence (see vercel-schedules.test.ts)", () => {
    const config = JSON.parse(readFileSync(path.join(__dirname, "../../../../vercel.json"), "utf8")) as { schedules: Record<string, { path: string; schedule: string; requestMethod: string }> };
    expect(config.schedules.reconcile).toEqual({ schedule: "7,22,37,52 * * * *", path: "/api/cron/reconcile", requestMethod: "GET" });
    expect(Object.keys(config.schedules)).toHaveLength(12); // the full list is pinned in test/vercel-schedules.test.ts
  });

  it("the route allows 300 s, above the tick's 240 s budget", () => {
    expect(maxDuration).toBe(300);
  });
});

describe("the sandbox reaper's wiring (C82 sections 2 and 3)", () => {
  const SANDBOX_JOBS = ["sandbox_reap_terminal", "sandbox_reap_ephemeral", "sandbox_reap_idle", "sandbox_inventory"];
  const ctx = (): JobContext => ({ pool: {} as never, cursor: null, signal: new AbortController().signal, calls: { limit: 60, used: 0, take: () => true }, msLeft: () => 60_000, checkpoint: () => undefined });

  function worker() {
    const sweeps: SandboxReapSweepInput[] = [];
    const inventories: { now: number }[] = [];
    const w: SandboxReapWorker = {
      sweepSandboxReap: async (input) => (sweeps.push(input), { cursor: null, wrapped: true, callsUsed: 0, deleted: 0, stopped: 0, skipped: 0, candidates: [], alerts: [], orphans: 0 }),
      sandboxInventory: async (input) => (inventories.push(input), { accounts: 0, live: 0, stoppedExecutor: 0, stoppedEphemeral: 0, orphans: 0, alerts: [], callsUsed: 0 }),
    };
    return { w, sweeps, inventories };
  }
  /** Runs the handler once with a captured tick, then runs each sandbox job the handler built. */
  async function drive(over: Partial<ReconcileHandlerDeps>, reports: { code?: string }[] = []) {
    const runTickFn = vi.fn(async (_deps: TickDeps) => summary);
    const deps = fakeDeps({ reportError: (_err, c) => void reports.push({ code: c.code }), ...over });
    const res = await reconcileHandler(requestWithAuth(`Bearer ${SECRET}`), deps, runTickFn);
    expect(res.status).toBe(200);
    const jobs = runTickFn.mock.calls[0]![0].jobs.filter((j) => SANDBOX_JOBS.includes(j.name));
    const results = [];
    for (const job of jobs) results.push([job.name, (await job.run(ctx())).code ?? "ran"]);
    return results;
  }

  it.each([
    ["unset", undefined, "dry_run"],
    ["dry_run", "dry_run", "dry_run"],
    ["on", "on", "on"],
  ])("FX_SANDBOX_REAP_MODE %s: the worker is asked for once and the passes run with mode %s", async (_label, raw, mode) => {
    const { w, sweeps, inventories } = worker();
    const getWorkerSpy = vi.fn(async () => w);
    expect(await drive({ sandboxReapMode: raw, getWorker: getWorkerSpy })).toEqual(SANDBOX_JOBS.map((n) => [n, "ran"]));
    expect(getWorkerSpy).toHaveBeenCalledTimes(1);
    expect(sweeps.map((s) => [s.pass, s.mode])).toEqual([["terminal", mode], ["ephemeral", mode], ["idle", mode]]);
    expect(inventories).toHaveLength(1);
  });

  it.each([
    ["off", "off"],
    ["an invalid value", "ON"],
    ["a typo", "dry-run"],
  ])("%s: the worker is never even asked for, off answers disabled, an invalid value answers error and is reported", async (_label, raw) => {
    const { w, sweeps, inventories } = worker();
    const getWorkerSpy = vi.fn(async () => w);
    const reports: { code?: string }[] = [];
    expect(await drive({ sandboxReapMode: raw, getWorker: getWorkerSpy }, reports)).toEqual(SANDBOX_JOBS.map((n) => [n, raw === "off" ? "disabled" : "error"]));
    expect(getWorkerSpy).not.toHaveBeenCalled();
    expect(sweeps).toEqual([]);
    expect(inventories).toEqual([]);
    expect(reports.filter((r) => r.code === "sandbox_reap_mode_invalid")).toHaveLength(raw === "off" ? 0 : SANDBOX_JOBS.length);
  });

  it("FX_RECONCILE_ENABLED=0: the worker is not asked for either", async () => {
    const getWorkerSpy = vi.fn(async () => worker().w);
    await drive({ enabled: false, sandboxReapMode: "on", getWorker: getWorkerSpy });
    expect(getWorkerSpy).not.toHaveBeenCalled();
  });

  it("a null worker (not configured): each sandbox job reports sandbox_reap_unconfigured, and the tick still runs", async () => {
    const reports: { code?: string }[] = [];
    expect(await drive({ sandboxReapMode: "on", getWorker: async () => null }, reports)).toEqual(SANDBOX_JOBS.map((n) => [n, "not_configured"]));
    expect(reports.filter((r) => r.code === "sandbox_reap_unconfigured")).toHaveLength(SANDBOX_JOBS.length);
  });

  it("a worker that fails to build costs the sandbox jobs their run and nothing else: the tick still runs, the failure is reported", async () => {
    const stages: string[] = [];
    const runTickFn = vi.fn(async (_deps: TickDeps) => summary);
    const deps = fakeDeps({ sandboxReapMode: "on", getWorker: async () => { throw new Error("pools guard refused"); }, reportError: (_e, c) => void stages.push(c.stage) });
    const res = await reconcileHandler(requestWithAuth(`Bearer ${SECRET}`), deps, runTickFn);
    expect(res.status).toBe(200);
    expect(runTickFn).toHaveBeenCalledTimes(1);
    expect(stages).toContain("reconcile.sandbox_worker");
  });

  it("a worker that fails to build ends the sandbox jobs error, so health does not excuse them as not configured", async () => {
    const results = await drive({ sandboxReapMode: "on", getWorker: async () => Promise.reject(new Error("boom")) });
    expect(results).toEqual(SANDBOX_JOBS.map((n) => [n, "error"]));
  });

  it("no worker dependency given at all (a test double) behaves as unconfigured", async () => {
    expect(await drive({ sandboxReapMode: "on" })).toEqual(SANDBOX_JOBS.map((n) => [n, "not_configured"]));
  });

  it("an unauthenticated call never builds the worker", async () => {
    const getWorkerSpy = vi.fn(async () => worker().w);
    const res = await reconcileHandler(requestWithAuth("Bearer wrong"), fakeDeps({ getWorker: getWorkerSpy }), vi.fn());
    expect(res.status).toBe(401);
    expect(getWorkerSpy).not.toHaveBeenCalled();
  });
});

describe("the reaper's kill switch also reads a database setting (C85)", () => {
  const SANDBOX_JOBS = ["sandbox_reap_terminal", "sandbox_reap_ephemeral", "sandbox_reap_idle", "sandbox_inventory"];
  const REAP_JOBS = SANDBOX_JOBS.slice(0, 3);
  const ctx = (): JobContext => ({ pool: {} as never, cursor: null, signal: new AbortController().signal, calls: { limit: 60, used: 0, take: () => true }, msLeft: () => 60_000, checkpoint: () => undefined });
  const sweeps = (): { w: SandboxReapWorker; seen: string[]; inventories: number[] } => {
    const seen: string[] = [];
    const inventories: number[] = [];
    const w: SandboxReapWorker = {
      sweepSandboxReap: async (input) => (seen.push(`${input.pass}:${input.mode}`), { cursor: null, wrapped: true, callsUsed: 0, deleted: 0, stopped: 0, skipped: 0, candidates: [], alerts: [], orphans: 0 }),
      sandboxInventory: async () => (inventories.push(1), { accounts: 0, live: 0, stoppedExecutor: 0, stoppedEphemeral: 0, orphans: 0, alerts: [], callsUsed: 0 }),
    };
    return { w, seen, inventories };
  };
  /** One request to the handler, then each sandbox job it built, in order. */
  async function pass(deps: ReconcileHandlerDeps): Promise<Record<string, string>> {
    const runTickFn = vi.fn(async (_deps: TickDeps) => summary);
    const res = await reconcileHandler(requestWithAuth(`Bearer ${SECRET}`), deps, runTickFn);
    expect(res.status).toBe(200);
    const out: Record<string, string> = {};
    for (const job of runTickFn.mock.calls[0]![0].jobs.filter((j) => SANDBOX_JOBS.includes(j.name))) out[job.name] = (await job.run(ctx())).code ?? "ran";
    return out;
  }

  // Written out by hand, not computed: the stricter of the two, off < dry_run < on; a database NULL leaves the environment alone.
  const ENVS: [string, string | undefined][] = [["unset", undefined], ["off", "off"], ["dry_run", "dry_run"], ["on", "on"], ["invalid", "ON"]];
  const DBS: SandboxReapDbSetting[] = [null, "off", "dry_run", "on"];
  const EXPECTED: Record<string, ("off" | "dry_run" | "on")[]> = {
    unset: ["dry_run", "off", "dry_run", "dry_run"],
    off: ["off", "off", "off", "off"],
    dry_run: ["dry_run", "off", "dry_run", "dry_run"],
    on: ["on", "off", "dry_run", "on"],
    invalid: ["off", "off", "off", "off"],
  };
  const CELLS = ENVS.flatMap(([label, raw]) => DBS.map((db, i) => [label, raw, db, EXPECTED[label]![i]!] as const));

  it("the full matrix: 5 environment values times 4 database values is the stricter one in all 20 cells", () => {
    expect(CELLS).toHaveLength(20);
    for (const [label, raw, db, want] of CELLS) expect(effectiveSandboxReapMode(raw, db).mode, `${label} x ${String(db)}`).toBe(want);
  });

  it.each(CELLS)("through the handler, env %s (%s) with database %s: the passes run as %s", async (_label, raw, db, want) => {
    const { w, seen, inventories } = sweeps();
    const out = await pass(fakeDeps({ sandboxReapMode: raw, getWorker: async () => w, readSandboxReapDbMode: async () => db }));
    if (want === "off") {
      for (const name of REAP_JOBS) expect(out[name]).toBe(_label === "invalid" ? "error" : "disabled");
      expect(seen).toEqual([]);
    } else {
      expect(seen).toEqual([`terminal:${want}`, `ephemeral:${want}`, `idle:${want}`]);
    }
    // The inventory deletes nothing and is not gated by the database setting: it goes by the environment alone.
    const envOff = raw !== undefined && raw !== "dry_run" && raw !== "on";
    expect(inventories).toHaveLength(envOff ? 0 : 1);
  });

  it("no redeploy: in one handler instance with the environment fixed at on, a database off stops the next pass at zero worker calls, and a NULL lets it delete again", async () => {
    const { w, seen } = sweeps();
    let db: SandboxReapDbSetting = null;
    const reports: string[] = [];
    const deps = fakeDeps({ sandboxReapMode: "on", getWorker: async () => w, readSandboxReapDbMode: async () => db, reportError: (_e, c) => void reports.push(c.code ?? "") });
    expect(await pass(deps)).toMatchObject({ sandbox_reap_terminal: "ran" });
    expect(seen).toEqual(["terminal:on", "ephemeral:on", "idle:on"]);
    db = "off";
    seen.length = 0;
    const second = await pass(deps);
    expect(REAP_JOBS.map((n) => second[n])).toEqual(["disabled", "disabled", "disabled"]);
    expect(seen).toEqual([]);
    db = null;
    expect(await pass(deps)).toMatchObject({ sandbox_reap_terminal: "ran" });
    expect(seen).toEqual(["terminal:on", "ephemeral:on", "idle:on"]);
    expect(reports).toEqual([]);
  });

  it("the setting is read before each pass, not once per tick: a change between two jobs of one tick reaches the second", async () => {
    const { w, seen } = sweeps();
    let reads = 0;
    const runTickFn = vi.fn(async (_deps: TickDeps) => summary);
    const deps = fakeDeps({ sandboxReapMode: "on", getWorker: async () => w, readSandboxReapDbMode: async () => (++reads === 1 ? null : "off") });
    await reconcileHandler(requestWithAuth(`Bearer ${SECRET}`), deps, runTickFn);
    const jobs = runTickFn.mock.calls[0]![0].jobs.filter((j) => REAP_JOBS.includes(j.name));
    expect((await jobs[0]!.run(ctx())).code).toBeUndefined();
    expect((await jobs[1]!.run(ctx())).code).toBe("disabled");
    expect(seen).toEqual(["terminal:on"]);
    expect(reads).toBe(2);
  });

  it("a failed read is off: zero worker calls and one sandbox_reap_mode_unreadable report for each reap pass", async () => {
    const { w, seen } = sweeps();
    const reports: string[] = [];
    const out = await pass(fakeDeps({ sandboxReapMode: "on", getWorker: async () => w, readSandboxReapDbMode: async () => "unreadable", reportError: (_e, c) => void reports.push(c.code ?? "") }));
    expect(REAP_JOBS.map((n) => out[n])).toEqual(["error", "error", "error"]);
    expect(seen).toEqual([]);
    expect(reports.filter((c) => c === "sandbox_reap_mode_unreadable")).toHaveLength(3);
  });

  it("a reader that throws is read as unreadable too", async () => {
    const { w, seen } = sweeps();
    const reports: string[] = [];
    const out = await pass(fakeDeps({ sandboxReapMode: "on", getWorker: async () => w, readSandboxReapDbMode: async () => { throw new Error("boom"); }, reportError: (_e, c) => void reports.push(c.code ?? "") }));
    expect(out.sandbox_reap_terminal).toBe("error");
    expect(seen).toEqual([]);
    expect(reports.filter((c) => c === "sandbox_reap_mode_unreadable")).toHaveLength(3);
  });

  describe("readSandboxReapDbMode", () => {
    const poolOf = (rows: { mode: string | null }[] | Error) => ({ query: async () => { if (rows instanceof Error) throw rows; return { rows }; } }) as never;
    it.each([
      [[{ mode: null }], null],
      [[{ mode: "off" }], "off"],
      [[{ mode: "dry_run" }], "dry_run"],
      [[{ mode: "on" }], "on"],
      [[], "unreadable"],
      [[{ mode: "on" }, { mode: "off" }], "unreadable"],
      [[{ mode: "ON" }], "unreadable"],
      [new Error("permission denied"), "unreadable"],
    ])("%j reads as %s", async (rows, want) => {
      expect(await readSandboxReapDbMode(poolOf(rows as never))).toBe(want);
    });
  });
});

describe("GET /api/cron/reconcile: stall alerts (D#6)", () => {
  /** A pool where model_credits_revalidate has work and its lap is 75 minutes; nothing alerted yet. */
  const stalledPool = () =>
    ({
      query: async (sql: string) => {
        if (sql.includes("FROM model_connections")) return { rows: [{ broken: true, age: 0 }] };
        if (sql.includes("last_result_code = 'budget'")) return { rows: [] };
        if (sql.includes("stall_alerted_at IS NOT NULL")) return { rows: [] };
        if (sql.includes("RETURNING name")) return { rows: [{ name: "model_credits_revalidate" }] };
        if (sql.includes("FROM reconcile_jobs ORDER BY")) return { rows: [{ name: "model_credits_revalidate", interval_seconds: 900, lap: 4500, never: false, last_result_code: "ok", last_ok_at: null }] };
        return { rows: [] };
      },
    }) as never;

  it("a sink that throws neither fails the tick nor reaches reportError (which writes error_events)", async () => {
    const reportErrorSpy = vi.fn();
    const send = vi.fn(async () => {
      throw new Error("sink down");
    });
    const res = await reconcileHandler(requestWithAuth(`Bearer ${SECRET}`), fakeDeps({ platformOpsPool: stalledPool(), reportError: reportErrorSpy, opsAlertSink: { send } }), vi.fn(async () => summary));
    expect(res.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
    expect(reportErrorSpy).not.toHaveBeenCalled();
  });

  it("a stalled job with a working sink sends one alert", async () => {
    const send = vi.fn(async () => undefined);
    const res = await reconcileHandler(requestWithAuth(`Bearer ${SECRET}`), fakeDeps({ platformOpsPool: stalledPool(), opsAlertSink: { send } }), vi.fn(async () => summary));
    expect(res.status).toBe(200);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ kind: "stalled" }));
  });

  /** The due time the tick left behind, read from the no-database store the gate uses (null: nothing pending). */
  const clock = { value: Date.parse("2026-10-23T12:00:00Z") };
  async function dueLeftBy(pool: never, sink: OpsAlertSink | null, summaryOver: TickSummary = summary): Promise<number | null> {
    const region = makeRegion(clock);
    setPendingHooks({ store: storeOf(region) });
    try {
      const res = await reconcileHandler(requestWithAuth(`Bearer ${SECRET}`), fakeDeps({ platformOpsPool: pool, opsAlertSink: sink }), vi.fn(async () => summaryOver));
      expect(res.status).toBe(200);
      const e = region.entries.get("pending:reconcile");
      return e ? (JSON.parse(e.json) as number) : null;
    } finally {
      setPendingHooks(null);
    }
  }
  const poolWith = (opts: { broken: boolean; backedOff?: boolean; alerted: boolean; lap: number }) =>
    ({
      query: async (sql: string) => {
        if (sql.includes("FROM model_connections")) return { rows: [{ broken: opts.broken, age: opts.broken ? (opts.backedOff ? 3 * 3600 : 0) : null }] };
        if (sql.includes("last_result_code = 'budget'")) return { rows: [] };
        if (sql.includes("stall_alerted_at IS NOT NULL")) return { rows: opts.alerted ? [{ name: "model_credits_revalidate", age: 60, at: "t" }] : [] };
        if (sql.includes("RETURNING name")) return { rows: [{ name: "model_credits_revalidate" }] };
        if (sql.includes("FROM reconcile_jobs ORDER BY")) return { rows: [{ name: "model_credits_revalidate", interval_seconds: 900, lap: opts.lap, never: false, last_result_code: "ok", last_ok_at: null }] };
        if (sql.includes("next_due_at")) return { rows: [{ name: "model_credits_revalidate", due: clock.value + 10 * 60_000 }] };
        return { rows: [] };
      },
    }) as never;
  const failing: OpsAlertSink = { send: async () => { throw new Error("401"); } };

  it("a failing recovery post with no work left schedules nothing: the due time stays null", async () => {
    expect(await dueLeftBy(poolWith({ broken: false, alerted: true, lap: 100 }), failing)).toBeNull();
  });

  it("a stall with work and no due time of its own gets the 15 minute look", async () => {
    const due = await dueLeftBy(poolWith({ broken: true, alerted: false, lap: 4500 }), { send: async () => undefined });
    expect(due).not.toBeNull();
  });

  it("a stalled credits job on its hourly back-off keeps the hourly due time (never shortened)", async () => {
    const due = await dueLeftBy(poolWith({ broken: true, backedOff: true, alerted: true, lap: 4 * 3600 }), { send: async () => undefined });
    expect(due).not.toBeNull();
    expect(due! - clock.value).toBeGreaterThanOrEqual(55 * 60_000);
  });

  it("no sink configured: the tick answers as before", async () => {
    const res = await reconcileHandler(requestWithAuth(`Bearer ${SECRET}`), fakeDeps({ opsAlertSink: null }), vi.fn(async () => summary));
    expect(res.status).toBe(200);
  });
});
