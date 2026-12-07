import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetPlanDataCache } from "@fx/plan-data";
import { completeEnv } from "../../../test/support/envFixtures";
import { healthResponse } from "./handler";
import { GET } from "./route";

// PH-3.4: the route's dependency checks reach outside (a database, Stripe, GitHub, the gateway) once the live environment names a deployed kind. These cases are about
// the settings verdict and the identity, so the dependency layer answers a fixed healthy list here; app/api/health/dependencies.test.ts and lib/dependencyHealth.test.ts
// cover the layer itself.
const HEALTHY_DEPENDENCIES = vi.hoisted(() => [{ name: "database", ok: true, reason: "ok" }]);
vi.mock("../../../lib/dependencyHealth", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../../lib/dependencyHealth")>()), readDependencyHealth: async () => HEALTHY_DEPENDENCIES }));

const OPERATOR_SECRET = "operator-secret-0123456789-abcdefghij";
const bearer = (secret: string) => `Bearer ${secret}`;
type Env = Record<string, string | undefined>;

async function call(env: Env, auth: string | null = null) {
  const res = healthResponse(env, auth);
  return { status: res.status, body: (await res.json()) as Record<string, unknown>, cache: res.headers.get("cache-control") };
}

describe("GET /api/health", () => {
  // The shared test setup defaults FX_DEPLOY_ENV to "dev" (surfaces); these cases are about the unset value, so each starts without it.
  const savedDeployEnv = process.env.FX_DEPLOY_ENV;
  beforeEach(() => {
    delete process.env.FX_DEPLOY_ENV;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    if (savedDeployEnv === undefined) delete process.env.FX_DEPLOY_ENV;
    else process.env.FX_DEPLOY_ENV = savedDeployEnv;
  });

  it("answers 200 {ok:true,config:ok} when nothing is required (local)", async () => {
    expect(await call({})).toMatchObject({ status: 200, body: { ok: true, config: "ok" } });
  });

  it("answers 200 for a complete production environment, with no detail for an anonymous caller", async () => {
    const res = await call(completeEnv("production"));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, config: "ok", planData: "ok", outside_meter: "off", partners: "off", deploy_env: null });
    expect(res.cache).toBe("no-store");
  });

  it("reports outside_meter on only for exactly 'on'; unset or anything else is off, and no value is echoed", async () => {
    for (const [v, want] of [["on", "on"], [undefined, "off"], ["", "off"], ["off", "off"], ["ON", "off"], ["1", "off"], ["true", "off"], ["on ", "off"]] as const) {
      const res = await call({ ...completeEnv("production"), FX_OUTSIDE_METER: v });
      expect(res.body.outside_meter, String(v)).toBe(want);
    }
    expect(JSON.stringify((await call({ FX_OUTSIDE_METER: "on" })).body)).not.toContain("FX_OUTSIDE_METER");
  });

  it("reports partners on only for exactly 'on'; unset or anything else is off, and no value is echoed", async () => {
    for (const [v, want] of [["on", "on"], [undefined, "off"], ["", "off"], ["off", "off"], ["ON", "off"], ["1", "off"], ["true", "off"], ["on ", "off"]] as const) {
      const res = await call({ ...completeEnv("production"), FX_PARTNER_LAYER: v });
      expect(res.body.partners, String(v)).toBe(want);
    }
    expect(JSON.stringify((await call({ FX_PARTNER_LAYER: "on" })).body)).not.toContain("FX_PARTNER_LAYER");
  });

  it("reports planData missing, without any value, when FX_PLAN_DATA is unset; the verdict itself is unchanged", async () => {
    const saved = process.env.FX_PLAN_DATA;
    try {
      delete process.env.FX_PLAN_DATA;
      resetPlanDataCache();
      const res = await call(completeEnv("production"));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, config: "ok", planData: "missing", outside_meter: "off", partners: "off", deploy_env: null });
      expect(JSON.stringify(res.body)).not.toContain("FX_PLAN_DATA");
    } finally {
      if (saved !== undefined) process.env.FX_PLAN_DATA = saved;
      resetPlanDataCache();
    }
  });

  it("answers 503 when a required setting is missing, and names nothing to an anonymous caller", async () => {
    const env: Env = completeEnv("staging");
    delete env.FX_CURSOR_KEY_V1;
    const res = await call(env);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ ok: false, config: "incomplete", planData: "ok", outside_meter: "off", partners: "off", deploy_env: null });
    expect(JSON.stringify(res.body)).not.toContain("FX_CURSOR_KEY");
  });

  it("gives an anonymous caller nothing more when the bearer token is wrong, blank, or the wrong scheme", async () => {
    const env: Env = { ...completeEnv("staging"), CRON_SECRET: OPERATOR_SECRET };
    delete env.FX_CURSOR_KEY_V1;
    for (const auth of [bearer("wrong"), bearer(""), OPERATOR_SECRET, `Basic ${OPERATOR_SECRET}`, bearer(`${OPERATOR_SECRET}x`)]) {
      expect((await call(env, auth)).body, auth).toEqual({ ok: false, config: "incomplete", planData: "ok", outside_meter: "off", partners: "off", deploy_env: null });
    }
  });

  it("D#598 P1f-5d: the operator is told, by a fixed code, when the git-ticket key pair that signs the branch cleanup's grants is not set; anonymous callers and the verdict are not", async () => {
    const env: Env = { ...completeEnv("staging"), CRON_SECRET: OPERATOR_SECRET };
    const unset = await call(env, bearer(OPERATOR_SECRET));
    expect(unset.status).toBe(200);
    expect((unset.body as { unconfigured: string[] }).unconfigured).toContain("branch_cleanup_signer_unconfigured");
    const half: Env = { ...env, FX_GIT_TICKET_SIGNING_KEY_PEM: "pem-not-read-here" };
    expect((await call(half, bearer(OPERATOR_SECRET))).body).toMatchObject({ unconfigured: expect.arrayContaining(["branch_cleanup_signer_unconfigured"]) });
    const both: Env = { ...half, FX_GIT_TICKET_KEY_ID: "ticket-key-1" };
    expect((await call(both, bearer(OPERATOR_SECRET))).body).not.toMatchObject({ unconfigured: expect.arrayContaining(["branch_cleanup_signer_unconfigured"]) });
    expect(JSON.stringify((await call(env)).body)).not.toContain("branch_cleanup");
  });

  it("D#483 S5-e1: the operator is told, by a fixed code, when the envelope margin figure is absent; anonymous callers and the verdict are not", async () => {
    const saved = process.env.FX_PLAN_DATA;
    try {
      const env: Env = { ...completeEnv("staging"), CRON_SECRET: OPERATOR_SECRET };
      resetPlanDataCache();
      expect((await call(env, bearer(OPERATOR_SECRET))).body).toMatchObject({ ok: true, unconfigured: ["hosted_sandbox_capacity_unconfigured", "analysis_unconfigured", "vercel_env_source_unconfigured", "branch_cleanup_signer_unconfigured", "machine_kek_unset", "engine_price_unset", "stripe_reconcile_unset"] });
      const data = JSON.parse(process.env.FX_PLAN_DATA!);
      delete data.envelope;
      process.env.FX_PLAN_DATA = JSON.stringify(data);
      resetPlanDataCache();
      const operator = await call(env, bearer(OPERATOR_SECRET));
      expect(operator.status).toBe(200);
      expect(operator.body).toMatchObject({ ok: true, unconfigured: ["envelope_margin_unconfigured", "hosted_sandbox_capacity_unconfigured", "analysis_unconfigured", "vercel_env_source_unconfigured", "branch_cleanup_signer_unconfigured", "machine_kek_unset", "engine_price_unset", "stripe_reconcile_unset"] });
      const anonymous = await call(env);
      expect(anonymous.status).toBe(200);
      expect(JSON.stringify(anonymous.body)).not.toContain("envelope_margin");
      expect(JSON.stringify(anonymous.body)).not.toContain("vercel_env_source");
    } finally {
      if (saved !== undefined) process.env.FX_PLAN_DATA = saved;
      resetPlanDataCache();
    }
  });

  it("D#845 MC-2: the operator is told machine_kek_unset until a valid machine key is set; anonymous callers never see it, and the verdict stays ok", async () => {
    const env: Env = { ...completeEnv("staging"), CRON_SECRET: OPERATOR_SECRET };
    const unset = await call(env, bearer(OPERATOR_SECRET));
    expect(unset.status).toBe(200);
    expect(unset.body).toMatchObject({ unconfigured: expect.arrayContaining(["machine_kek_unset"]) });
    expect(JSON.stringify((await call(env)).body)).not.toContain("machine_kek");
    const set = await call({ ...env, FX_MACHINE_KEK_V1: Buffer.alloc(32, 7).toString("base64") }, bearer(OPERATOR_SECRET));
    expect((set.body as { unconfigured: string[] }).unconfigured).not.toContain("machine_kek_unset");
    const bad = await call({ ...env, FX_MACHINE_KEK_V1: "short" }, bearer(OPERATOR_SECRET));
    expect(bad.body).toMatchObject({ invalid_optional: [{ name: "FX_MACHINE_KEK_V1" }] });
  });

  it("D#483 S4-f3: the operator is told, by a fixed code, when plan data carries no analysis figure; with the figure the code is gone; anonymous callers never see it", async () => {
    const saved = process.env.FX_PLAN_DATA;
    try {
      const env: Env = { ...completeEnv("staging"), CRON_SECRET: OPERATOR_SECRET };
      resetPlanDataCache();
      expect((await call(env, bearer(OPERATOR_SECRET))).body).toMatchObject({ unconfigured: expect.arrayContaining(["analysis_unconfigured"]) });
      expect(JSON.stringify((await call(env)).body)).not.toContain("analysis_unconfigured");
      // Test figures only; the real ones are set by hand in the environment's plan data.
      const discovery = { perRepoDailyUsd: 3.7, verifyPerProposalUsd: 0.29, externalVerifiesPerRepoPerDay: 4 };
      process.env.FX_PLAN_DATA = JSON.stringify({ ...JSON.parse(process.env.FX_PLAN_DATA!), discovery });
      resetPlanDataCache();
      expect((await call(env, bearer(OPERATOR_SECRET))).body).toMatchObject({ unconfigured: expect.arrayContaining(["analysis_unconfigured"]) });
      process.env.FX_PLAN_DATA = JSON.stringify({ ...JSON.parse(process.env.FX_PLAN_DATA!), discovery: { ...discovery, analysisPerRunUsd: 0.37 } });
      resetPlanDataCache();
      expect((await call(env, bearer(OPERATOR_SECRET))).body).not.toMatchObject({ unconfigured: expect.arrayContaining(["analysis_unconfigured"]) });
    } finally {
      if (saved !== undefined) process.env.FX_PLAN_DATA = saved;
      resetPlanDataCache();
    }
  });

  it("D#845 ON-22: the operator is told, by a fixed code, when STRIPE_PRICE_ID_ENGINE is unset; with it set the code is gone; anonymous callers never see it", async () => {
    const env: Env = { ...completeEnv("staging"), CRON_SECRET: OPERATOR_SECRET };
    expect((await call(env, bearer(OPERATOR_SECRET))).body).toMatchObject({ unconfigured: expect.arrayContaining(["engine_price_unset"]) });
    const set = await call({ ...env, STRIPE_PRICE_ID_ENGINE: "price_engine_test" }, bearer(OPERATOR_SECRET));
    expect(set.status).toBe(200);
    expect(JSON.stringify(set.body)).not.toContain("engine_price_unset");
    expect(JSON.stringify((await call(env)).body)).not.toContain("engine_price");
  });

  it("D#845: the operator is told, by a fixed code, when STRIPE_RECONCILE_KEY is unset outside production; with it set the code is gone; anonymous callers never see it", async () => {
    const env: Env = { ...completeEnv("staging"), CRON_SECRET: OPERATOR_SECRET };
    expect(env.STRIPE_RECONCILE_KEY).toBeUndefined();
    expect((await call(env, bearer(OPERATOR_SECRET))).body).toMatchObject({ ok: true, unconfigured: expect.arrayContaining(["stripe_reconcile_unset"]) });
    const set = await call({ ...env, STRIPE_RECONCILE_KEY: "rk_test_read_only_1" }, bearer(OPERATOR_SECRET));
    expect(set.status).toBe(200);
    expect(JSON.stringify(set.body)).not.toContain("stripe_reconcile_unset");
    expect(JSON.stringify((await call(env)).body)).not.toContain("stripe_reconcile");
  });

  it("D#845: a production deployment without STRIPE_RECONCILE_KEY is not healthy, and names the setting as missing", async () => {
    const env: Env = { ...completeEnv("production"), CRON_SECRET: OPERATOR_SECRET };
    expect(env.STRIPE_RECONCILE_KEY).toBeDefined();
    expect((await call(env, bearer(OPERATOR_SECRET))).status).toBe(200);
    const { STRIPE_RECONCILE_KEY: _gone, ...without } = env;
    const res = await call(without, bearer(OPERATOR_SECRET));
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ ok: false, missing: expect.arrayContaining(["STRIPE_RECONCILE_KEY"]) });
  });

  it("D#845 ON-22 (ruling 36.3): the operator is told, by a fixed code, when the plan data has no enginePlan block, even with the Stripe price set; with the block the code is gone; anonymous callers never see it", async () => {
    const saved = process.env.FX_PLAN_DATA;
    try {
      const env: Env = { ...completeEnv("staging"), CRON_SECRET: OPERATOR_SECRET, STRIPE_PRICE_ID_ENGINE: "price_engine_test" };
      resetPlanDataCache();
      expect(JSON.stringify((await call(env, bearer(OPERATOR_SECRET))).body)).not.toContain("engine_plan_unconfigured");
      const data = JSON.parse(process.env.FX_PLAN_DATA!);
      delete data.enginePlan;
      process.env.FX_PLAN_DATA = JSON.stringify(data);
      resetPlanDataCache();
      const operator = await call(env, bearer(OPERATOR_SECRET));
      expect(operator.status).toBe(200);
      expect(operator.body).toMatchObject({ ok: true, unconfigured: expect.arrayContaining(["engine_plan_unconfigured"]) });
      expect(JSON.stringify(operator.body)).not.toContain("engine_price_unset");
      expect(JSON.stringify((await call(env)).body)).not.toContain("engine_plan");
    } finally {
      if (saved !== undefined) process.env.FX_PLAN_DATA = saved;
      resetPlanDataCache();
    }
  });

  it("D#483 S5-k3b-2c (C23-8): the operator is told, by a fixed code, when plan data carries no hosted sandbox slot total; with the figure the code is gone; anonymous callers never see it", async () => {
    const saved = process.env.FX_PLAN_DATA;
    try {
      const env: Env = { ...completeEnv("staging"), CRON_SECRET: OPERATOR_SECRET };
      resetPlanDataCache();
      expect((await call(env, bearer(OPERATOR_SECRET))).body).toMatchObject({ unconfigured: expect.arrayContaining(["hosted_sandbox_capacity_unconfigured"]) });
      // A test figure only; the real one is set by hand in the environment's plan data.
      process.env.FX_PLAN_DATA = JSON.stringify({ ...JSON.parse(process.env.FX_PLAN_DATA!), capacity: { hostedSandboxConcurrency: 7, provisional: true, source: "test" } });
      resetPlanDataCache();
      expect((await call(env, bearer(OPERATOR_SECRET))).body).not.toMatchObject({ unconfigured: expect.arrayContaining(["hosted_sandbox_capacity_unconfigured"]) });
    } finally {
      if (saved !== undefined) process.env.FX_PLAN_DATA = saved;
      resetPlanDataCache();
    }
    expect(JSON.stringify((await call({ ...completeEnv("staging"), CRON_SECRET: OPERATOR_SECRET })).body)).not.toContain("hosted_sandbox");
  });

  it("gives the operator the missing and invalid names, by name and fixed reason", async () => {
    const env: Env = { ...completeEnv("staging"), CRON_SECRET: OPERATOR_SECRET, FX_KEK_V1: "short-and-not-base64" };
    delete env.FX_CURSOR_KEY_V1;
    const res = await call(env, bearer(OPERATOR_SECRET));
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      ok: false,
      config: "incomplete",
      deploy_kind: "staging",
      missing: ["FX_CURSOR_KEY_V1"],
      invalid: [{ name: "FX_KEK_V1", reason: "not_base64_32_bytes" }],
    });
  });

  it("reports a cron secret under 32 characters as invalid, by reason only, to the caller holding it", async () => {
    const shortSecret = "short-cron-secret-20";
    const env: Env = { ...completeEnv("staging"), CRON_SECRET: shortSecret };
    const anonymous = await call(env);
    expect(anonymous).toMatchObject({ status: 503, body: { ok: false, config: "incomplete" } });
    expect(JSON.stringify(anonymous.body)).not.toContain("CRON_SECRET");
    const operator = await call(env, bearer(shortSecret));
    expect(operator.status).toBe(503);
    expect(operator.body).toMatchObject({ invalid: [{ name: "CRON_SECRET", reason: "shorter_than_32_chars" }] });
    expect(JSON.stringify(operator.body)).not.toContain(shortSecret);
    // Exactly 32 is long enough.
    expect(await call({ ...completeEnv("staging"), CRON_SECRET: "x".repeat(32) })).toMatchObject({ status: 200 });
  });

  it("reports optional features as disabled to the operator, with the 200 intact", async () => {
    const env = { ...completeEnv("production"), CRON_SECRET: OPERATOR_SECRET };
    const res = await call(env, bearer(OPERATOR_SECRET));
    expect(res.status).toBe(200);
    expect(res.body.disabled).toEqual(expect.arrayContaining([{ name: "FX_API_TOKENS_ENABLED", feature: "Public API tokens" }]));
    expect(res.body.missing).toEqual([]);
  });

  it("names the decision email settings to the operator while they are unset, and stays 200 (the email is off, nothing else is)", async () => {
    const env = { ...completeEnv("production"), CRON_SECRET: OPERATOR_SECRET };
    const off = await call(env, bearer(OPERATOR_SECRET));
    expect(off.status).toBe(200);
    expect(off.body.disabled).toEqual(expect.arrayContaining([{ name: "RESEND_API_KEY", feature: "Decision email" }, { name: "NOTIFY_FROM", feature: "Decision email" }]));
    const on = await call({ ...env, RESEND_API_KEY: "re_fixed", NOTIFY_FROM: "ask@verified.example" }, bearer(OPERATOR_SECRET));
    expect(JSON.stringify(on.body.disabled)).not.toMatch(/RESEND_API_KEY|NOTIFY_FROM/);
  });

  it("names FX_APP_ORIGIN to the operator when it is missing (the email needs it for its link)", async () => {
    const rest: Env = { ...completeEnv("production"), CRON_SECRET: OPERATOR_SECRET, FX_APP_ORIGIN: undefined };
    const res = await call(rest, bearer(OPERATOR_SECRET));
    expect(res.status).toBe(503);
    expect(res.body.missing).toEqual(expect.arrayContaining(["FX_APP_ORIGIN"]));
  });

  it("never puts a value in the response, for anyone", async () => {
    const wrongKey = "wrong-key-value-should-never-appear-0123456789";
    const env: Env = { ...completeEnv("production"), CRON_SECRET: OPERATOR_SECRET, FX_CURSOR_KEY_V1: wrongKey, FX_SESSION_SECRET: "short-session-value" };
    for (const auth of [null, bearer(OPERATOR_SECRET)]) {
      const text = JSON.stringify((await call(env, auth)).body);
      for (const value of [wrongKey, "short-session-value", OPERATOR_SECRET, completeEnv("production").DATABASE_URL_APP_USER as string]) expect(text).not.toContain(value);
    }
  });

  it("gives nobody detail while CRON_SECRET is unset (fail closed)", async () => {
    const env: Env = completeEnv("staging");
    delete env.CRON_SECRET;
    for (const auth of [null, bearer(""), "Bearer undefined", "Bearer "]) expect((await call(env, auth)).body, String(auth)).not.toHaveProperty("missing");
  });

  it("judges a Vercel Production deployment as production when FX_DEPLOY_KIND is unset", async () => {
    const res = await call({ VERCEL_ENV: "production", CRON_SECRET: OPERATOR_SECRET }, bearer(OPERATOR_SECRET));
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ deploy_kind: "production" });
    expect(res.body.missing).toEqual(expect.arrayContaining(["FX_CURSOR_KEY_V1", "FX_SESSION_SECRET"]));
  });

  describe("deployment identity", () => {
    const ids = { VERCEL_PROJECT_ID: "prj_StagingAbc123", VERCEL_GIT_COMMIT_SHA: "0123456789abcdef0123456789abcdef01234567" };

    it("on staging gives deploy_env, project_id and commit, to an anonymous caller too", async () => {
      const res = await call({ ...completeEnv("staging"), FX_DEPLOY_ENV: "staging", ...ids });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, config: "ok", planData: "ok", outside_meter: "off", partners: "off", deploy_env: "staging", project_id: ids.VERCEL_PROJECT_ID, commit: ids.VERCEL_GIT_COMMIT_SHA });
    });

    it("on staging reports a field Vercel did not set as null, so a reader can fail closed", async () => {
      const res = await call({ ...completeEnv("staging"), FX_DEPLOY_ENV: "staging" });
      expect(res.body).toMatchObject({ deploy_env: "staging", project_id: null, commit: null });
    });

    // D#749 V3a: a deployment made from the command line has no git metadata, so the deploy command stamps the commit it deploys.
    describe("the stamped commit (FX_DEPLOY_COMMIT)", () => {
      const stamp = "fedcba9876543210fedcba9876543210fedcba98";
      const staging = { ...completeEnv("staging"), FX_DEPLOY_ENV: "staging" };

      it("a command-line deploy (no platform commit) reports the stamp", async () => {
        expect((await call({ ...staging, FX_DEPLOY_COMMIT: stamp })).body).toMatchObject({ commit: stamp });
      });

      it("the stamp wins over the platform's commit, in any case and with blanks around it, and a 64-hex id counts", async () => {
        expect((await call({ ...staging, ...ids, FX_DEPLOY_COMMIT: `  ${stamp.toUpperCase()}\n` })).body).toMatchObject({ commit: stamp });
        expect((await call({ ...staging, FX_DEPLOY_COMMIT: "ab".repeat(32) })).body).toMatchObject({ commit: "ab".repeat(32) });
      });

      it("a stamp that is not a commit id is ignored and never echoed: the platform's commit, else null", async () => {
        for (const bad of ["main", "abc123", `${stamp}0`, `${stamp.slice(1)}`, "g".repeat(40), "<script>alert(1)</script>", ""]) {
          expect((await call({ ...staging, ...ids, FX_DEPLOY_COMMIT: bad })).body, bad).toMatchObject({ commit: ids.VERCEL_GIT_COMMIT_SHA });
          const alone = await call({ ...staging, FX_DEPLOY_COMMIT: bad });
          expect(alone.body, bad).toMatchObject({ commit: null });
          expect(JSON.stringify(alone.body), bad).not.toContain("script");
        }
      });

      it("only staging reports it: production and an unknown deployment give no commit even with a stamp", async () => {
        for (const value of ["production", undefined, "local"]) {
          const body = (await call({ ...completeEnv("production"), FX_DEPLOY_ENV: value, FX_DEPLOY_COMMIT: stamp })).body;
          expect(body, String(value)).not.toHaveProperty("commit");
          expect(JSON.stringify(body), String(value)).not.toContain(stamp);
        }
      });

      it("the route reads it from the live environment", async () => {
        for (const [key, value] of Object.entries({ ...staging, FX_DEPLOY_COMMIT: stamp })) vi.stubEnv(key, value);
        expect(await (await GET(new NextRequest("https://example.test/api/health"))).json()).toMatchObject({ deploy_env: "staging", commit: stamp });
      });
    });

    it("on production gives deploy_env only: no project id and no commit, even when the platform sets them", async () => {
      const res = await call({ ...completeEnv("production"), FX_DEPLOY_ENV: "production", ...ids });
      expect(res.body).toEqual({ ok: true, config: "ok", planData: "ok", outside_meter: "off", partners: "off", deploy_env: "production" });
      const text = JSON.stringify(res.body);
      expect(text).not.toContain(ids.VERCEL_PROJECT_ID);
      expect(text).not.toContain(ids.VERCEL_GIT_COMMIT_SHA);
    });

    it("anywhere else (unset, blank, another value, wrong case) gives no project id or commit, and the operator detail does not add them", async () => {
      for (const value of [undefined, "", "local", "Staging", "staging "]) {
        const env: Env = { ...completeEnv("production"), CRON_SECRET: OPERATOR_SECRET, FX_DEPLOY_ENV: value, ...ids };
        for (const auth of [null, bearer(OPERATOR_SECRET)]) {
          const body = (await call(env, auth)).body;
          expect(body, String(value)).not.toHaveProperty("project_id");
          expect(body, String(value)).not.toHaveProperty("commit");
          expect(body.deploy_env, String(value)).toBe(value === undefined || value === "" ? null : value);
        }
      }
    });

    it("the operator on staging gets the identity next to the detail", async () => {
      const res = await call({ ...completeEnv("staging"), CRON_SECRET: OPERATOR_SECRET, FX_DEPLOY_ENV: "staging", ...ids }, bearer(OPERATOR_SECRET));
      expect(res.body).toMatchObject({ deploy_env: "staging", project_id: ids.VERCEL_PROJECT_ID, deploy_kind: "staging" });
    });

    it("the route reads the three variables from the live environment", async () => {
      for (const [key, value] of Object.entries({ ...completeEnv("staging"), FX_DEPLOY_ENV: "staging", ...ids })) vi.stubEnv(key, value);
      expect(await (await GET(new NextRequest("https://example.test/api/health"))).json()).toMatchObject({ deploy_env: "staging", project_id: ids.VERCEL_PROJECT_ID, commit: ids.VERCEL_GIT_COMMIT_SHA });
      vi.stubEnv("FX_DEPLOY_ENV", "production");
      expect(Object.keys((await (await GET(new NextRequest("https://example.test/api/health"))).json()) as Record<string, unknown>).sort()).toEqual(["config", "dependencies", "deploy_env", "ok", "outside_meter", "partners", "planData"]);
    });
  });

  it("the route reads the live environment and the Authorization header", async () => {
    for (const [key, value] of Object.entries({ ...completeEnv("staging"), CRON_SECRET: OPERATOR_SECRET })) vi.stubEnv(key, value);
    vi.stubEnv("FX_CURSOR_KEY_V1", "");
    const anonymous = await GET(new NextRequest("https://example.test/api/health"));
    expect(anonymous.status).toBe(503);
    expect(await anonymous.json()).toEqual({ ok: false, config: "incomplete", dependencies: HEALTHY_DEPENDENCIES, planData: "ok", outside_meter: "off", partners: "off", deploy_env: null });
    const operator = await GET(new NextRequest("https://example.test/api/health", { headers: { authorization: bearer(OPERATOR_SECRET) } }));
    expect(await operator.json()).toMatchObject({ missing: ["FX_CURSOR_KEY_V1"] });
  });
});
