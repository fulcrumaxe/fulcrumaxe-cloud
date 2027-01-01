// D#893 PR-7: the session routes learn about surfaces.
//   - GET /api/entitlements/me returns the account's surfaces and one Deny per app of an off surface;
//   - GET /api/plans answers no hosted plans while hosted_plans is off;
//   - GET /api/branding names the product from the environment-level profile.
// The surface read is injected (the real reader's rows are covered by packages/features); the
// fallback case drives the REAL reader with a failing database read.

import { describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { NextRequest } from "next/server";
import { SESSION_COOKIE_NAME, signSession } from "@fx/core/src/auth/session";
import { listPlans } from "@fx/billing";
import { brandBody, PRODUCT_NAME_CLOUD } from "@fx/design";
import { createSurfaceReader, type SurfaceSnapshot } from "@fx/features/src/surfaceRead";
import { DESKTOP_APPS } from "@fx/features/src/surfaceClassification";
import { resolveSurfaces, SURFACE_KEYS, type SurfaceRow } from "@fx/features/src/surfaces";
import { shellSessionHandler, type SessionRouteDeps } from "../lib/shell/session-routes";
import { SHELL_PATH_HEADER } from "../lib/shell/shell-paths";
import { brandingResponse } from "../lib/brandingResponse";
import { GET as brandingGET, dynamic as brandingDynamic } from "../app/api/branding/route";
import { fakePlatformOpsPool } from "../app/api/auth/_lib/testFakes";

const env = { FX_SESSION_SECRET: "c".repeat(32) } as unknown as NodeJS.ProcessEnv;
const USER_ID = "11111111-aaaa-4aaa-8aaa-111111111111";
const ACCOUNT_ID = "22222222-bbbb-4bbb-8bbb-222222222222";

function fakeAppUserPool(): Pool {
  const client = {
    async query(sql: string) {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" || sql === "RESET app.account_id; RESET app.user_id" || sql.startsWith("SELECT set_config(")) return { rows: [] };
      if (/SELECT role FROM account_members WHERE account_id/.test(sql)) return { rows: [{ role: "owner" }] };
      if (/^SELECT \(partner_id IS NOT NULL\) AS partner_billed FROM accounts WHERE id = \$1$/.test(sql)) return { rows: [{ partner_billed: false }] };
      throw new Error(`fakeAppUserPool: unexpected query: ${sql}`);
    },
    release() {},
  };
  return { connect: async () => client } as unknown as Pool;
}

function snapshot(deployEnv: string, accountRows: SurfaceRow[] = []): SurfaceSnapshot {
  return { surfaces: resolveSurfaces({ deployEnv, accountRows }), fallback: false };
}

function deps(readSurfaces: SessionRouteDeps["readSurfaces"]): SessionRouteDeps {
  return {
    platformOpsPool: fakePlatformOpsPool({
      existingUser: { id: USER_ID, email: "s@example.test", name: null, githubLogin: "s-gh" },
      accountStatus: { accountId: ACCOUNT_ID, status: "active" },
    }),
    appUserPool: fakeAppUserPool(),
    readSurfaces,
  };
}

async function get(path: "/api/entitlements/me" | "/api/plans", readSurfaces: SessionRouteDeps["readSurfaces"]): Promise<Response> {
  process.env.FX_SESSION_SECRET = env.FX_SESSION_SECRET;
  try {
    const token = await signSession({ userId: USER_ID, accountId: ACCOUNT_ID }, env, { epoch: 0 });
    const req = new NextRequest("https://example.test/api/shell/session", { headers: { [SHELL_PATH_HEADER]: path } });
    req.cookies.set(SESSION_COOKIE_NAME, token);
    return await shellSessionHandler(req, deps(readSurfaces));
  } finally {
    delete process.env.FX_SESSION_SECRET;
  }
}

interface EntBody {
  entitlements: Record<string, { type: string; reason: string; surface?: string }>;
  default: string;
  surfaces: Record<string, boolean>;
}

const ALL_KEYS = [...SURFACE_KEYS];
const PRODUCTION_ON = ["engine", "apps", "machines"];
const PRODUCTION_OFF = ALL_KEYS.filter((k) => !PRODUCTION_ON.includes(k));
const appsOf = (surface: string): string[] => Object.entries(DESKTOP_APPS).filter(([, c]) => c.surface === surface).map(([id]) => `app.${id}`);

describe("D#893 PR-7 criterion 1: /api/entitlements/me returns the surfaces and the app denials", () => {
  it("an engine-only account: every flag but engine and apps is false, and every app of an off surface is denied with surface_off", async () => {
    const body = (await (await get("/api/entitlements/me", async () => snapshot("production"))).json()) as EntBody;
    expect(Object.keys(body.surfaces).sort()).toEqual([...ALL_KEYS].sort());
    expect(body.surfaces.engine).toBe(true);
    for (const key of PRODUCTION_OFF) expect(body.surfaces[key]).toBe(false);
    expect(body.surfaces.apps).toBe(true);
    const denied = Object.keys(body.entitlements).sort();
    const expected = PRODUCTION_OFF.flatMap(appsOf).sort();
    expect(expected.length).toBeGreaterThan(8);
    expect(denied).toEqual(expected);
    for (const decision of Object.values(body.entitlements)) expect(decision).toMatchObject({ type: "Deny", reason: "surface_off" });
    expect(body.default).toBe("allow");
  });

  it("an engine-only account keeps its engine apps and the always-on apps: no entry for them", async () => {
    const body = (await (await get("/api/entitlements/me", async () => snapshot("production"))).json()) as EntBody;
    for (const id of [...appsOf("engine"), ...appsOf("always")]) expect(body.entitlements).not.toHaveProperty(id);
    expect(appsOf("always")).toContain("app.onboarding");
  });

  it("an all-on account: every flag true and no denials, the same empty map as before", async () => {
    const res = await get("/api/entitlements/me", async () => snapshot("staging"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const body = (await res.json()) as EntBody;
    expect(body.entitlements).toEqual({});
    expect(Object.values(body.surfaces).every((v) => v === true)).toBe(true);
    expect(body.default).toBe("allow");
  });

  it("a per-account override: turning pipeline on for one account lifts exactly its apps' denials", async () => {
    const rows: SurfaceRow[] = [{ surfaceKey: "pipeline", state: "on" }];
    const body = (await (await get("/api/entitlements/me", async () => snapshot("production", rows))).json()) as EntBody;
    expect(body.surfaces.pipeline).toBe(true);
    expect(body.surfaces.memory).toBe(false);
    for (const id of appsOf("pipeline")) expect(body.entitlements).not.toHaveProperty(id);
    for (const id of appsOf("memory")) expect(body.entitlements[id]).toMatchObject({ type: "Deny", reason: "surface_off" });
  });

  it("an override can also turn a surface off on an otherwise all-on environment", async () => {
    const rows: SurfaceRow[] = [{ surfaceKey: "developer_api", state: "off" }];
    const body = (await (await get("/api/entitlements/me", async () => snapshot("staging", rows))).json()) as EntBody;
    expect(body.surfaces.developer_api).toBe(false);
    expect(Object.keys(body.entitlements)).toEqual(appsOf("developer_api"));
  });

  it("the database read fails: the REAL reader falls back to the catalogue defaults (engine and apps), never all on", async () => {
    const reader = createSurfaceReader({
      deployEnv: () => "production",
      onFallback: () => {},
      readRows: async () => {
        throw new Error("connection refused");
      },
    });
    const body = (await (await get("/api/entitlements/me", (pool, accountId) => reader.get(pool, accountId))).json()) as EntBody;
    expect(body.surfaces.engine).toBe(true);
    for (const key of PRODUCTION_OFF) expect(body.surfaces[key]).toBe(false);
    expect(body.surfaces.apps).toBe(true);
    expect(Object.keys(body.entitlements).sort()).toEqual(PRODUCTION_OFF.flatMap(appsOf).sort());
  });

  it("the account read is the session's own account, never a request value", async () => {
    const seen: string[] = [];
    await get("/api/entitlements/me", async (_pool, accountId) => {
      seen.push(accountId);
      return snapshot("production");
    });
    expect(seen).toEqual([ACCOUNT_ID]);
  });

  it("no session: still 401 with an empty body, and the surfaces are never read", async () => {
    let reads = 0;
    const req = new NextRequest("https://example.test/api/shell/session", { headers: { [SHELL_PATH_HEADER]: "/api/entitlements/me" } });
    const res = await shellSessionHandler(req, deps(async () => (reads++, snapshot("staging"))));
    expect(res.status).toBe(401);
    expect(await res.text()).toBe("");
    expect(reads).toBe(0);
  });
});

describe("D#893 PR-7 criterion 2: /api/plans hides the hosted plans while hosted_plans is off", () => {
  interface PlansBody {
    plans: { id: string }[];
    engine_plan: { price_usd_month: number } | null;
    viewer: { is_owner: boolean; partner_billed: boolean };
  }

  it("engine-only: plans is empty, the engine plan and the viewer are still returned", async () => {
    const res = await get("/api/plans", async () => snapshot("production"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as PlansBody;
    expect(body.plans).toEqual([]);
    expect(body.engine_plan).not.toBeUndefined();
    expect(body.viewer).toEqual({ is_owner: true, partner_billed: false });
  });

  it("all-on: the full list, same ids in the same order as the plan data", async () => {
    const body = (await (await get("/api/plans", async () => snapshot("staging"))).json()) as PlansBody;
    expect(body.plans.map((p) => p.id)).toEqual(listPlans().map((p) => p.id));
    expect(body.plans.length).toBeGreaterThan(0);
  });

  it("a per-account override on hosted_plans shows the list in an engine-only environment; pipeline alone does not", async () => {
    const withPlans = (await (await get("/api/plans", async () => snapshot("production", [{ surfaceKey: "hosted_plans", state: "on" }]))).json()) as PlansBody;
    expect(withPlans.plans.length).toBe(listPlans().length);
    const pipelineOnly = (await (await get("/api/plans", async () => snapshot("production", [{ surfaceKey: "pipeline", state: "on" }]))).json()) as PlansBody;
    expect(pipelineOnly.plans).toEqual([]);
  });

  it("an override can hide the plans on an all-on environment", async () => {
    const body = (await (await get("/api/plans", async () => snapshot("staging", [{ surfaceKey: "hosted_plans", state: "off" }]))).json()) as PlansBody;
    expect(body.plans).toEqual([]);
  });

  it("the database read fails: the real reader's fallback hides the hosted plans", async () => {
    const reader = createSurfaceReader({
      deployEnv: () => "production",
      onFallback: () => {},
      readRows: async () => {
        throw new Error("connection refused");
      },
    });
    const body = (await (await get("/api/plans", (pool, accountId) => reader.get(pool, accountId))).json()) as PlansBody;
    expect(body.plans).toEqual([]);
  });
});

describe("D#893 PR-7 criterion 3: /api/branding is dynamic and names the product once", () => {
  it("is no longer static", () => {
    expect(brandingDynamic).toBe("force-dynamic");
  });

  it("one name, all six keys built from it", async () => {
    const body = await brandingResponse().json();
    expect(body).toEqual({ ...brandBody(PRODUCT_NAME_CLOUD), support_url: "https://help.formalhosting.com" });
    expect(body).toMatchObject({ product_name: "fulcrumaxe cloud", welcome_message: "Welcome to fulcrumaxe cloud." });
  });

  it("the route answers the same name with no database login and in another environment", async () => {
    const saved = { url: process.env.DATABASE_URL_PLATFORM_OPS, env: process.env.FX_DEPLOY_ENV };
    try {
      delete process.env.DATABASE_URL_PLATFORM_OPS;
      for (const deployEnv of [undefined, "staging"]) {
        if (deployEnv === undefined) delete process.env.FX_DEPLOY_ENV;
        else process.env.FX_DEPLOY_ENV = deployEnv;
        expect(await brandingGET().json()).toEqual({ ...brandBody(PRODUCT_NAME_CLOUD), support_url: "https://help.formalhosting.com" });
      }
    } finally {
      if (saved.url !== undefined) process.env.DATABASE_URL_PLATFORM_OPS = saved.url;
      if (saved.env === undefined) delete process.env.FX_DEPLOY_ENV;
      else process.env.FX_DEPLOY_ENV = saved.env;
    }
  });
});

describe("D#6: the machines-only deployment's session answers", () => {
  async function withProfile<T>(run: () => Promise<T>): Promise<T> {
    process.env.FX_DEPLOY_PROFILE = "machines";
    try {
      return await run();
    } finally {
      delete process.env.FX_DEPLOY_PROFILE;
    }
  }

  async function me(status: "unsubscribed" | "active"): Promise<Record<string, unknown>> {
    process.env.FX_SESSION_SECRET = env.FX_SESSION_SECRET;
    try {
      const req = new NextRequest("https://example.test/api/shell/session", { headers: { [SHELL_PATH_HEADER]: "/api/cloud/auth/me" } });
      req.cookies.set(SESSION_COOKIE_NAME, await signSession({ userId: USER_ID, accountId: ACCOUNT_ID }, env, { epoch: 0 }));
      const platformOpsPool = fakePlatformOpsPool({ existingUser: { id: USER_ID, email: "s@example.test", name: null, githubLogin: "s-gh" }, accountStatus: { accountId: ACCOUNT_ID, status } });
      const res = await shellSessionHandler(req, { platformOpsPool, appUserPool: fakeAppUserPool() });
      return (await res.json()) as Record<string, unknown>;
    } finally {
      delete process.env.FX_SESSION_SECRET;
    }
  }

  it("says which deployment it is and asks for no subscription; unset, the answer has no new field and the gate is unchanged", async () => {
    expect(await withProfile(() => me("unsubscribed"))).toMatchObject({ deploy_profile: "machines", workspace_access: "open" });
    const full = await me("unsubscribed");
    expect(full).not.toHaveProperty("deploy_profile");
    expect(full.workspace_access).toBe("no_subscription");
  });

  it("names the product, the tab title included, before anyone signs in", async () => {
    const body = await withProfile(async () => brandingResponse().json());
    expect(body).toMatchObject({ product_name: "Fulcrumaxe Workspaces", page_title: "Fulcrumaxe Workspaces", welcome_message: "Welcome to Fulcrumaxe Workspaces.", only_app: "machines" });
    expect(await brandingResponse().json()).not.toHaveProperty("only_app");
  });
});
