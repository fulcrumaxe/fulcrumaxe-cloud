import https from "node:https";
import { generateKeyPairSync } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { STRIPE_API_VERSION, reconcileStripeClient } from "@fx/billing";
import { ghError, strictGithubFetch, type GhReply } from "../../../packages/github/test/helpers/strictGithub";
import { startStrictStripe, type StrictStripe } from "../../../packages/billing/test/helpers/strictStripe";
import { healthResponse } from "../app/api/health/handler";
import type { CronLiveness } from "./cronLiveness";
import { DEPENDENCY_TIMEOUT_MS, DEPENDENCY_CACHE_MS, DEPENDENCY_NAMES, DEPENDENCY_REASONS, readDependencyHealth, resetDependencyHealth, type DependencyName, type LapRead, type ProbeDeps, type StripeProbeClient } from "./dependencyHealth";

/**
 * PH-3.4: each dependency, turned off through the real contract it speaks (the strict GitHub rule set, the real Stripe SDK over TLS to the strict
 * Stripe fake, the real signer and verifier, the real driver against a closed port), gives a red verdict under its own name.
 * Not faked faithfully: the database answer of a live Postgres (a fake pool answers `SELECT 1`; the refused-connection case uses the real driver), and the
 * model gateway (a plain reachability fake).
 */

// Built at runtime so the secret scanner does not read these fabricated values as real keys.
const CANARY = ["canary", "7f3a9c1e", "do-not-leak"].join("-");
const SK = `sk_test_${CANARY}`;
const RK = `rk_test_${CANARY}`;
const NOW = 1_800_000_000_000;

const rsa = () => generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const ed = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const TEAM_PEM = rsa();
const READONLY_PEM = rsa();
const SITEKIT_PEM = rsa();
const WEBHOOK = "w".repeat(40);

type Env = Record<string, string | undefined>;
const stagingEnv = (): Env => ({
  FX_DEPLOY_KIND: "staging",
  DATABASE_URL_PLATFORM_OPS: `postgres://ops:${CANARY}@db.example.test:5432/app`,
  STRIPE_SECRET_KEY: SK,
  GITHUB_APP_ID: "101",
  GITHUB_APP_PRIVATE_KEY_PEM: TEAM_PEM,
  GITHUB_WEBHOOK_SECRET: WEBHOOK,
  GITHUB_APP_TEAM_READONLY_ID: "102",
  GITHUB_APP_TEAM_READONLY_PRIVATE_KEY_PEM: READONLY_PEM,
  GITHUB_APP_TEAM_READONLY_WEBHOOK_SECRET: WEBHOOK,
  GITHUB_APP_SITEKIT_ID: "103",
  GITHUB_APP_SITEKIT_PRIVATE_KEY_PEM: SITEKIT_PEM,
  GITHUB_APP_SITEKIT_WEBHOOK_SECRET: WEBHOOK,
  FX_GIT_TICKET_SIGNING_KEY_PEM: ed,
  FX_GIT_TICKET_KEY_ID: "ticket-1",
  CRON_SECRET: `cron-${CANARY}-0123456789abcdef`,
});

const freshCron = (): CronLiveness => ({
  paused: false,
  idle: false,
  cache: true,
  vercel_env: "production",
  sweeps: { "api-sweep": { schedule_ms: 60_000, backstop_ms: 1_800_000, connects_while_paused: true, tick_age_ms: 1_000, connected_age_ms: 5_000 } },
});

let stripe: StrictStripe;
beforeAll(async () => {
  stripe = await startStrictStripe({ pinnedVersion: STRIPE_API_VERSION, keys: { [SK]: "secret", [RK]: "restricted" } });
});
afterAll(async () => {
  await stripe.close();
});
afterEach(() => resetDependencyHealth());

const stripeThroughTls = async (key: string): Promise<StripeProbeClient> =>
  reconcileStripeClient(key, { host: "127.0.0.1", port: stripe.port, protocol: "https", httpAgent: new https.Agent({ ca: stripe.ca }) }) as unknown as StripeProbeClient;

/** The App id a GitHub request was signed for (the JWT's `iss`). */
function issuerOf(init: RequestInit | undefined): string {
  const bearer = new Headers(init?.headers).get("authorization") ?? "";
  return String(JSON.parse(Buffer.from(bearer.split(".")[1]!, "base64url").toString("utf8")).iss);
}

interface Rig {
  deps: Partial<ProbeDeps>;
  counts: { query: number; github: number; gateway: number };
  /** Per-run switches. */
  github: (appId: string) => GhReply | null;
  gateway: { status: number; throws: boolean };
  query: () => Promise<unknown>;
  cron: CronLiveness;
  laps: LapRead[];
}

/** Everything answers ok until a test turns one thing off. */
function rig(): Rig {
  const r: Rig = {
    deps: {},
    counts: { query: 0, github: 0, gateway: 0 },
    github: () => null,
    gateway: { status: 200, throws: false },
    query: async () => ({ rows: [{ "?column?": 1 }] }),
    cron: freshCron(),
    laps: [{ breach: false, neverCompleted: false }],
  };
  const github = strictGithubFetch(async (input, init) => {
    r.counts.github++;
    const appId = issuerOf(init);
    const refusal = r.github(appId);
    if (refusal) return new Response(refusal.body, { status: refusal.status, headers: refusal.headers });
    return new Response(JSON.stringify({ id: Number(appId), slug: `app-${appId}` }), { status: 200, headers: { "content-type": "application/json" } });
  }, { now: () => NOW, explicitUserAgent: true });
  r.deps = {
    now: () => NOW,
    timeoutMs: 1_000,
    pool: () => ({
      query: (async () => {
        r.counts.query++;
        return r.query();
      }) as never,
    }),
    stripeClient: stripeThroughTls,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).startsWith("https://api.github.com/")) return github(input, init);
      r.counts.gateway++;
      if (r.gateway.throws) throw new Error(`connect ECONNREFUSED https://gateway.example.test/${CANARY}`);
      return new Response("{}", { status: r.gateway.status });
    }) as typeof fetch,
    readCron: async () => r.cron,
    readLaps: async () => r.laps,
  };
  return r;
}

const byName = (list: Awaited<ReturnType<typeof readDependencyHealth>>) => Object.fromEntries(list.map((d) => [d.name, d])) as Record<DependencyName, (typeof list)[number]>;

describe("dependency health", () => {
  it("answers one verdict per dependency, in the fixed order, all ok when nothing is off", async () => {
    const r = rig();
    const list = await readDependencyHealth(stagingEnv(), r.deps);
    expect(list.map((d) => d.name)).toEqual([...DEPENDENCY_NAMES]);
    expect(list.filter((d) => !d.ok)).toEqual([]);
    expect(list.every((d) => d.reason === "ok")).toBe(true);
    // The one real GitHub call per kind went through the strict rule set with the App's own id; the Stripe SDK spoke TLS to the strict fake.
    expect(r.counts.github).toBe(3);
    expect(stripe.seen.some((s) => s.path === "/v1/account")).toBe(true);
  });

  it("uses only names and reasons from the two closed lists", async () => {
    const r = rig();
    r.query = async () => {
      throw new Error(CANARY);
    };
    for (const d of await readDependencyHealth(stagingEnv(), r.deps)) {
      expect(DEPENDENCY_NAMES).toContain(d.name);
      expect(DEPENDENCY_REASONS).toContain(d.reason);
      expect(Object.keys(d).sort()).toEqual(["name", "ok", "reason"]);
    }
  });

  const cases: Array<{ name: DependencyName; reason: string; off: (r: Rig, env: Env) => void }> = [
    { name: "database", reason: "unreachable", off: (r) => void (r.query = async () => Promise.reject(new Error(`terminating connection ${CANARY}`))) },
    { name: "stripe", reason: "auth_failed", off: (_r, env) => void (env.STRIPE_SECRET_KEY = `sk_test_revoked_${CANARY}`) },
    { name: "github_app_team", reason: "auth_failed", off: (r) => void (r.github = (id) => (id === "101" ? ghError(401, "Bad credentials") : null)) },
    { name: "github_app_team_readonly", reason: "auth_failed", off: (r) => void (r.github = (id) => (id === "102" ? ghError(401, "A JSON web token could not be decoded") : null)) },
    { name: "github_app_sitekit", reason: "unreachable", off: (r) => void (r.github = (id) => (id === "103" ? ghError(502, "Server Error") : null)) },
    { name: "runner_signer", reason: "invalid_config", off: (_r, env) => void (env.FX_GIT_TICKET_SIGNING_KEY_PEM = TEAM_PEM) },
    { name: "cron", reason: "stale", off: (r) => void (r.cron.sweeps["api-sweep"] = { ...r.cron.sweeps["api-sweep"]!, tick_age_ms: null, connected_age_ms: null }) },
    { name: "reconciler", reason: "lap_breach", off: (r) => void (r.laps = [{ breach: true, neverCompleted: false }]) },
    { name: "model_gateway_reachable", reason: "unreachable", off: (r) => void (r.gateway.status = 503) },
  ];

  it.each(cases)("$name turned off is red, and named", async ({ name, reason, off }) => {
    const r = rig();
    const env = stagingEnv();
    off(r, env);
    const list = await readDependencyHealth(env, r.deps);
    expect(byName(list)[name]).toEqual({ name, ok: false, reason });
    expect(list.filter((d) => !d.ok).map((d) => d.name)).toEqual([name]);
    // The route's verdict: 503, and the name is in the body for an anonymous caller.
    const res = healthResponse(env, null, NOW, undefined, false, [], [], [], false, undefined, list);
    expect(res.status).toBe(503);
    const body = (await res.json()) as { dependencies: Array<{ name: string; ok: boolean }> };
    expect(body.dependencies.find((d) => d.name === name)?.ok).toBe(false);
  });

  it("a restricted key the account read is refused to still proves Stripe is reachable and the key known, so it is ok", async () => {
    const env = { ...stagingEnv(), STRIPE_RECONCILE_KEY: RK };
    const r = rig();
    expect(byName(await readDependencyHealth(env, r.deps)).stripe).toEqual({ name: "stripe", ok: true, reason: "ok" });
    // It really was refused, by the fake's permission rule, over the real SDK.
    expect(stripe.seen.filter((s) => s.path === "/v1/account" && s.headers["authorization"] === `Bearer ${RK}`)).toHaveLength(1);
  });

  it("a signer key id that is not a key id is red as invalid_config", async () => {
    const env = stagingEnv();
    env.FX_GIT_TICKET_KEY_ID = "not a key id";
    expect(byName(await readDependencyHealth(env, rig().deps)).runner_signer).toEqual({ name: "runner_signer", ok: false, reason: "invalid_config" });
  });

  it("a reconciler job that never finished a pass is never_completed, and no job rows at all is the same", async () => {
    const r = rig();
    r.laps = [{ breach: true, neverCompleted: true }];
    expect(byName(await readDependencyHealth(stagingEnv(), r.deps)).reconciler.reason).toBe("never_completed");
    resetDependencyHealth();
    r.laps = [];
    expect(byName(await readDependencyHealth(stagingEnv(), r.deps)).reconciler.reason).toBe("never_completed");
    resetDependencyHealth();
    // A job that has not finished yet but is inside its limit is not a breach.
    r.laps = [{ breach: false, neverCompleted: true }];
    expect(byName(await readDependencyHealth(stagingEnv(), r.deps)).reconciler.ok).toBe(true);
  });

  describe("the reconciler names its jobs", () => {
    const lap = (name: string, over: Partial<LapRead> = {}): LapRead => ({ name, breach: false, neverCompleted: false, off: false, lastResultCode: "ok", ...over });
    const reconciler = async (laps: LapRead[]) => {
      const r = rig();
      r.laps = laps;
      resetDependencyHealth();
      return byName(await readDependencyHealth(stagingEnv(), r.deps)).reconciler;
    };

    it("a job that fails every time is failing, not never_completed, and only the red jobs are named", async () => {
      const got = await reconciler([lap("github_repos", { breach: true, neverCompleted: true, lastResultCode: "error" }), lap("memory_sweep")]);
      expect(got).toEqual({ name: "reconciler", ok: false, reason: "failing", jobs: ["github_repos"] });
    });

    it.each(["breaker_tripped", "retry"])("a last result of %s is failing", async (lastResultCode) => {
      expect((await reconciler([lap("setup_finish", { breach: true, lastResultCode })])).reason).toBe("failing");
    });

    it.each([
      ["setting_lost", { lostSetting: true }],
      ["unconfigured_required", { neverCompleted: true }],
    ])("a not-configured job that is red reads %s", async (reason, over) => {
      expect(await reconciler([lap("engine_session_stops", { breach: true, lastResultCode: "not_configured", ...over })])).toEqual({ name: "reconciler", ok: false, reason, jobs: ["engine_session_stops"] });
    });

    it("a failed read of waiting work is waiting_unknown, never unconfigured_required, and the log names the job and the code", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      try {
        const got = await reconciler([lap("engine_session_stops", { breach: true, neverCompleted: true, lastResultCode: "not_configured", waitingUnknown: "42501" })]);
        expect(got).toEqual({ name: "reconciler", ok: false, reason: "waiting_unknown", jobs: ["engine_session_stops"] });
        const line = log.mock.calls.map((c) => String(c[0])).find((l) => l.includes("health.reconciler"))!;
        expect(JSON.parse(line)).toMatchObject({ reason: "waiting_unknown", waiting_unknown: ["engine_session_stops:42501"] });
      } finally {
        log.mockRestore();
      }
    });

    it("a read of waiting work that never answers is cut inside the probe's limit, so health names it and does not time out", async () => {
      const r = rig();
      delete (r.deps as Partial<ProbeDeps>).readLaps;
      r.deps.timeoutMs = DEPENDENCY_TIMEOUT_MS;
      r.deps.pool = () => ({
        query: (async (sql: string) => {
          if (sql.includes("setup_finish_pending")) return new Promise(() => undefined);
          if (sql.includes("model_connections")) return { rows: [{ broken: false, age: null }] };
          if (sql.includes("ORDER BY name")) return { rows: [{ name: "setup_finish", interval_seconds: 900, lap: 1, never: false, last_result_code: "ok", last_ok_at: null }] };
          return { rows: [] };
        }) as never,
      });
      resetDependencyHealth();
      expect(byName(await readDependencyHealth(stagingEnv(), r.deps)).reconciler).toEqual({ name: "reconciler", ok: false, reason: "waiting_unknown", jobs: ["setup_finish"] });
    });

    it("an off job is listed as off and leaves the reconciler green", async () => {
      expect(await reconciler([lap("memory_sweep"), lap("stripe_subscriptions", { off: true, neverCompleted: true, lastResultCode: "not_configured" })])).toEqual({ name: "reconciler", ok: true, reason: "ok", off: ["stripe_subscriptions"] });
    });

    it("every job switched off is red as switched_off", async () => {
      const off = { off: true, lastResultCode: "disabled" };
      expect(await reconciler([lap("memory_sweep", off), lap("github_repos", off)])).toEqual({ name: "reconciler", ok: false, reason: "switched_off", off: ["memory_sweep", "github_repos"] });
    });

    it("names are bounded, a name that is not a job name is dropped, and an anonymous caller and the log get names and codes only", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      try {
        const many = Array.from({ length: 50 }, (_, i) => lap(`job_${i}`, { breach: true, neverCompleted: true, lastResultCode: "budget" }));
        const r = rig();
        r.laps = [lap(`Bad ${CANARY}`, { breach: true }), ...many];
        const list = await readDependencyHealth(stagingEnv(), r.deps);
        const res = healthResponse(stagingEnv(), null, NOW, undefined, false, [], [], [], false, undefined, list);
        const body = (await res.json()) as { dependencies: Array<{ name: string; jobs?: string[] }> };
        const jobs = body.dependencies.find((d) => d.name === "reconciler")!.jobs!;
        expect(res.status).toBe(503);
        expect(jobs).toHaveLength(32);
        expect(JSON.stringify(body)).not.toContain(CANARY);
        const line = log.mock.calls.map((c) => String(c[0])).find((l) => l.includes("health.reconciler"))!;
        expect(JSON.parse(line)).toMatchObject({ event: "health.reconciler", reason: "never_completed", jobs });
        expect(line).not.toContain(CANARY);
      } finally {
        log.mockRestore();
      }
    });
  });

  it("a cache miss alone is not a dead cron (another region), and a paused staging is judged by the database half", async () => {
    const r = rig();
    r.cron.sweeps["api-sweep"] = { ...r.cron.sweeps["api-sweep"]!, tick_age_ms: null, connected_age_ms: 5_000 };
    expect(byName(await readDependencyHealth(stagingEnv(), r.deps)).cron.ok).toBe(true);
    resetDependencyHealth();
    r.cron.paused = true;
    r.cron.sweeps["api-sweep"] = { ...r.cron.sweeps["api-sweep"]!, tick_age_ms: 1_000, connected_age_ms: null };
    expect(byName(await readDependencyHealth(stagingEnv(), r.deps)).cron.reason).toBe("stale");
  });

  it("the real driver against a closed port is red as unreachable, and the connection string never shows", async () => {
    const { createPool } = await import("@fx/db/src/pool");
    const pool = createPool(`postgres://ops:${CANARY}@127.0.0.1:1/app`, { connectionTimeoutMillis: 1_000 });
    try {
      const r = rig();
      const list = await readDependencyHealth(stagingEnv(), { ...r.deps, pool: () => pool });
      expect(byName(list).database).toEqual({ name: "database", ok: false, reason: "unreachable" });
      expect(JSON.stringify(list)).not.toContain(CANARY);
      expect(JSON.stringify(list)).not.toContain("127.0.0.1");
    } finally {
      await pool.end();
    }
  });

  it("a check that outlasts its limit is red as timeout, and the request is aborted", async () => {
    const r = rig();
    let aborted = false;
    r.deps.timeoutMs = 50;
    r.deps.fetch = ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error(`aborted ${CANARY}`));
        });
      })) as typeof fetch;
    r.query = () => new Promise(() => undefined);
    const list = await readDependencyHealth({ ...stagingEnv(), FX_GATEWAY_HEALTH_URL: "https://gateway.example.test/models" }, r.deps);
    expect(byName(list).model_gateway_reachable).toEqual({ name: "model_gateway_reachable", ok: false, reason: "timeout" });
    expect(byName(list).database).toEqual({ name: "database", ok: false, reason: "timeout" });
    expect(aborted).toBe(true);
    expect(JSON.stringify(list)).not.toContain(CANARY);
  });

  describe("unconfigured, and unconfigured but required", () => {
    it("an empty local environment is all unconfigured and healthy, with no outbound call", async () => {
      const r = rig();
      const list = await readDependencyHealth({}, r.deps);
      expect(list.every((d) => d.ok && d.reason === "unconfigured")).toBe(true);
      expect(r.counts).toEqual({ query: 0, github: 0, gateway: 0 });
    });

    it("on staging, a dependency whose setting the manifest requires is red as unconfigured_required, and one it does not require is not", async () => {
      const r = rig();
      const list = byName(await readDependencyHealth({ FX_DEPLOY_KIND: "staging" }, r.deps));
      for (const name of ["database", "stripe", "github_app_team", "cron", "reconciler"] as const) expect(list[name], name).toEqual({ name, ok: false, reason: "unconfigured_required" });
      for (const name of ["github_app_team_readonly", "github_app_sitekit", "runner_signer"] as const) expect(list[name], name).toEqual({ name, ok: true, reason: "unconfigured" });
    });

    it("a setting that is optional for the kind keeps its dependency healthy when unset", async () => {
      const env = stagingEnv();
      delete env.FX_GIT_TICKET_SIGNING_KEY_PEM;
      delete env.FX_GIT_TICKET_KEY_ID;
      delete env.GITHUB_APP_SITEKIT_ID;
      delete env.GITHUB_APP_SITEKIT_PRIVATE_KEY_PEM;
      delete env.GITHUB_APP_SITEKIT_WEBHOOK_SECRET;
      const list = byName(await readDependencyHealth(env, rig().deps));
      expect(list.runner_signer).toEqual({ name: "runner_signer", ok: true, reason: "unconfigured" });
      expect(list.github_app_sitekit).toEqual({ name: "github_app_sitekit", ok: true, reason: "unconfigured" });
    });

    it("an App with only part of its settings is red as invalid_config, not quietly unconfigured", async () => {
      const env = stagingEnv();
      delete env.GITHUB_APP_SITEKIT_PRIVATE_KEY_PEM;
      expect(byName(await readDependencyHealth(env, rig().deps)).github_app_sitekit).toEqual({ name: "github_app_sitekit", ok: false, reason: "invalid_config" });
    });

    it("the gateway is asked on a deployed kind by default, and on any kind once FX_GATEWAY_HEALTH_URL is set", async () => {
      const r = rig();
      await readDependencyHealth({ FX_DEPLOY_KIND: "production" }, r.deps);
      expect(r.counts.gateway).toBe(1);
      resetDependencyHealth();
      const r2 = rig();
      await readDependencyHealth({ FX_GATEWAY_HEALTH_URL: "https://gateway.example.test/models" }, r2.deps);
      expect(r2.counts.gateway).toBe(1);
    });
  });

  it("never lets a secret, a URL or a raw error reach the verdict", async () => {
    const r = rig();
    r.query = async () => {
      throw new Error(`password authentication failed for ${CANARY}`);
    };
    r.gateway.throws = true;
    r.github = () => ghError(401, `Bad credentials ${CANARY}`);
    r.cron = { ...freshCron(), sweeps: {} };
    const env = { ...stagingEnv(), STRIPE_SECRET_KEY: SK.replace("canary", "canarY") };
    const text = JSON.stringify(await readDependencyHealth(env, r.deps));
    for (const leak of [CANARY, "sk_test", "postgres://", "https://", "ECONNREFUSED", "BEGIN", "gateway.example"]) expect(text, leak).not.toContain(leak);
  });

  describe("cache and single flight", () => {
    it("reuses a verdict for 30 s and checks again after", async () => {
      const r = rig();
      let now = NOW;
      r.deps.now = () => now;
      await readDependencyHealth(stagingEnv(), r.deps);
      await readDependencyHealth(stagingEnv(), r.deps);
      expect(r.counts.query).toBe(1);
      expect(r.counts.github).toBe(3);
      expect(r.counts.gateway).toBe(1);
      now += DEPENDENCY_CACHE_MS - 1;
      await readDependencyHealth(stagingEnv(), r.deps);
      expect(r.counts.query).toBe(1);
      now += 1;
      await readDependencyHealth(stagingEnv(), r.deps);
      expect(r.counts.query).toBe(2);
      expect(r.counts.github).toBe(6);
    });

    it("50 concurrent callers cost one outbound check per dependency", async () => {
      const r = rig();
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      r.query = async () => {
        await gate;
        return { rows: [] };
      };
      const calls = Array.from({ length: 50 }, () => readDependencyHealth(stagingEnv(), r.deps));
      // Let every caller reach the shared check before the first one finishes.
      await new Promise((resolve) => setTimeout(resolve, 20));
      release();
      const results = await Promise.all(calls);
      expect(r.counts.query).toBe(1);
      expect(r.counts.github).toBe(3);
      expect(r.counts.gateway).toBe(1);
      expect(stripe.seen.filter((s) => s.path === "/v1/account").length).toBeGreaterThanOrEqual(1);
      for (const list of results) expect(list).toEqual(results[0]);
    });

    it("a check that throws outright does not leave its dependency stuck: the next call checks again", async () => {
      const r = rig();
      const broken = new Proxy(stagingEnv(), {
        get(target, key) {
          if (key === "DATABASE_URL_PLATFORM_OPS") throw new Error("unreadable");
          return Reflect.get(target, key);
        },
      });
      await expect(readDependencyHealth(broken, r.deps)).rejects.toThrow("unreadable");
      const again = await readDependencyHealth(stagingEnv(), r.deps);
      expect(byName(again).database).toEqual({ name: "database", ok: true, reason: "ok" });
    });

    it("a red verdict is cached too, so a failing dependency is not hammered", async () => {
      const r = rig();
      r.query = async () => Promise.reject(new Error("down"));
      for (let i = 0; i < 5; i++) await readDependencyHealth(stagingEnv(), r.deps);
      expect(r.counts.query).toBe(1);
    });
  });

  it("the env manifest rows a dependency leans on are the ones it names (no dangling requiredBy)", async () => {
    const { ENV_MANIFEST } = await import("../env-manifest");
    const known = new Set(ENV_MANIFEST.map((e) => e.name));
    const names = ["DATABASE_URL_PLATFORM_OPS", "STRIPE_SECRET_KEY", "STRIPE_RECONCILE_KEY", "GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY_PEM", "GITHUB_APP_TEAM_READONLY_ID", "GITHUB_APP_TEAM_READONLY_PRIVATE_KEY_PEM", "GITHUB_APP_SITEKIT_ID", "GITHUB_APP_SITEKIT_PRIVATE_KEY_PEM", "FX_GIT_TICKET_SIGNING_KEY_PEM", "FX_GIT_TICKET_KEY_ID", "CRON_SECRET", "FX_GATEWAY_HEALTH_URL"];
    expect(names.filter((n) => !known.has(n))).toEqual([]);
  });
});
