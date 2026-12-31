import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import { createPool } from "@fx/db/src/pool.js";
import { SESSION_COOKIE_NAME, signSession } from "@fx/core/src/auth/session.js";
import { resolveSurfaces, SURFACE_KEYS, type SurfaceKey } from "@fx/features/src/surfaces.js";
import { clearSurfaceMemo, createSurfaceReader, getSurfaces, surfaceFlags } from "@fx/features/src/surfaceRead.js";
import { handleApiRequest } from "../src/handler.js";
import { ApiError } from "../src/errors.js";
import { effectivePrincipals, type RouteEntry } from "../src/registry.js";
import { ROUTES } from "../src/routes/index.js";
import { filterOpenApiBySurfaces, OPERATION_SURFACES, surfaceOfOperation } from "../src/routeSurfaces.js";
import { environmentSurfaceFlags, requireOperationSurface, surfaceGateDeps } from "../src/surfaceGate.js";
import { seedAccountWithMember } from "./helpers/seed.js";

/**
 * D#893 PR-4: the `/api/v1` dispatcher's surface gate, through the real dispatcher, the real classification, the real
 * `getSurfaces` read and real Postgres rows (`surface_settings`, `account_surfaces`). Route handlers are replaced by
 * spies on copies of the real registry entries, so the tests can say "the handler never ran" and still use each route's
 * real method, path, role and principals.
 *
 * `openSurfaceGate.ts` opens the gate for the other suites in this package; this file puts the real one back.
 */
const openApiDocument: unknown = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "openapi.json"), "utf8"));
const SESSION_SECRET = "s".repeat(32);
const REFUSAL_MESSAGE = "This feature is not part of your workspace yet.";

const CLOUD_SURFACES: readonly SurfaceKey[] = SURFACE_KEYS.filter((k) => k !== "engine");
/** Default-on in production (Forge needs it), so an engine-only snapshot still opens its operations. */
const DEFAULT_ON_CLOUD_SURFACE: SurfaceKey = "apps";
/** The other default-on one: Machines, a surface of its own since D#6. */
const DEFAULT_ON: readonly string[] = [DEFAULT_ON_CLOUD_SURFACE, "machines"];
/** Surfaces with no `/api/v1` operation of their own (partner branding and the compute app are web routes and a page; engine_assistant has no route until the Console chat, phase 2; app_market waits for the marketplace). */
const SURFACES_WITHOUT_OPERATIONS: readonly SurfaceKey[] = ["partners", "compute", "engine_assistant", "app_market"];
const SAMPLED_SURFACES = CLOUD_SURFACES.filter((k) => !SURFACES_WITHOUT_OPERATIONS.includes(k) && !DEFAULT_ON.includes(k));

function entry(operationId: string): RouteEntry {
  const found = ROUTES.find((r) => r.operationId === operationId);
  if (!found) throw new Error(`no route ${operationId}`);
  return found;
}

/** A copy of the real entry whose handler is a spy and whose input schemas are dropped (the gate sits before them anyway). */
function spied(operationId: string, spy: ReturnType<typeof vi.fn>, keepBody = false): RouteEntry {
  const real = entry(operationId);
  return {
    ...real,
    ...(keepBody ? {} : { bodySchema: undefined }),
    querySchema: undefined,
    paramsSchema: undefined,
    handler: async () => {
      spy();
      return {};
    },
  } as RouteEntry;
}

/** The first GET operation a session may call, per surface: a realistic cloud sample that needs no body. */
function sampleFor(surface: string): string {
  for (const route of ROUTES) {
    if (OPERATION_SURFACES[route.operationId] !== surface) continue;
    if (route.method === "GET" && !route.anonymous && effectivePrincipals(route).includes("session") && route.minRole === "member") return route.operationId;
  }
  for (const route of ROUTES) {
    if (OPERATION_SURFACES[route.operationId] === surface && !route.anonymous && effectivePrincipals(route).includes("session")) return route.operationId;
  }
  throw new Error(`no member-readable GET sample for ${surface}`);
}

describe("D#893 PR-4: the /api/v1 surface gate", () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  let staff: string;
  const savedEnv = { deploy: process.env.FX_DEPLOY_ENV, secret: process.env.FX_SESSION_SECRET };
  const savedDeps = { surfaceOf: surfaceGateDeps.surfaceOf, read: surfaceGateDeps.read };

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    process.env.FX_SESSION_SECRET = SESSION_SECRET;
    staff = randomUUID();
    await admin.query(`INSERT INTO platform_staff (id, email, display_name, active) VALUES ($1, $2, 'Test Person', true)`, [staff, `${staff}@example.test`]);
  });

  afterAll(async () => {
    if (savedEnv.deploy === undefined) delete process.env.FX_DEPLOY_ENV;
    else process.env.FX_DEPLOY_ENV = savedEnv.deploy;
    if (savedEnv.secret === undefined) delete process.env.FX_SESSION_SECRET;
    else process.env.FX_SESSION_SECRET = savedEnv.secret;
    admin.release();
    await adminPool.end();
    await appUserPool.end();
    await platformOpsPool.end();
  });

  beforeEach(() => {
    // The real gate: the real classification and the real, memoised read of the stored rows. Production defaults: engine only.
    surfaceGateDeps.surfaceOf = surfaceOfOperation;
    surfaceGateDeps.read = getSurfaces;
    process.env.FX_DEPLOY_ENV = "production";
    clearSurfaceMemo();
  });

  afterEach(() => {
    surfaceGateDeps.surfaceOf = savedDeps.surfaceOf;
    surfaceGateDeps.read = savedDeps.read;
    clearSurfaceMemo();
  });

  async function newAccount(on: readonly SurfaceKey[] = []): Promise<{ accountId: string; userId: string }> {
    const seeded = await seedAccountWithMember(admin, { role: "owner" });
    for (const key of on) {
      await admin.query(`INSERT INTO account_surfaces (account_id, surface_key, state, changed_by_staff, reason) VALUES ($1, $2, 'on', $3, 'test')`, [seeded.accountId, key, staff]);
    }
    return seeded;
  }

  async function call(routes: RouteEntry[], who: { accountId: string; userId: string }, operationId: string, init: RequestInit = {}, path?: string): Promise<Response> {
    const route = routes.find((r) => r.operationId === operationId)!;
    const token = await signSession({ userId: who.userId, accountId: who.accountId });
    const headers = new Headers(init.headers);
    headers.set("cookie", `${SESSION_COOKIE_NAME}=${token}`);
    headers.set("x-fx-user-id", who.userId);
    headers.set("x-fx-account-id", who.accountId);
    if (route.idempotency !== "never" && route.method !== "GET" && !headers.has("idempotency-key")) headers.set("idempotency-key", randomUUID());
    const url = `http://localhost${path ?? route.path.replace(/\{[^}]+\}/g, "x")}`;
    return handleApiRequest(new Request(url, { method: route.method, ...init, headers }), appUserPool, platformOpsPool, routes);
  }

  async function refusalBody(res: Response): Promise<{ error: { code: string; message: string; request_id: string } }> {
    return (await res.json()) as { error: { code: string; message: string; request_id: string } };
  }

  describe("an engine-only account", () => {
    it("the surfaces without a sample really have no operation", () => {
      for (const surface of SURFACES_WITHOUT_OPERATIONS) expect(Object.values(OPERATION_SURFACES)).not.toContain(surface);
      for (const surface of SAMPLED_SURFACES) expect(Object.values(OPERATION_SURFACES)).toContain(surface);
      expect(Object.values(OPERATION_SURFACES)).toContain(DEFAULT_ON_CLOUD_SURFACE);
    });

    it("gets 404 surface_off, with nothing else in the answer, on a sample of every cloud surface, and no handler runs", async () => {
      const who = await newAccount();
      const spy = vi.fn();
      for (const surface of SAMPLED_SURFACES) {
        const op = sampleFor(surface);
        const res = await call([spied(op, spy)], who, op);
        expect(res.status, `${surface}:${op}`).toBe(404);
        const body = await refusalBody(res);
        expect(Object.keys(body)).toEqual(["error"]);
        expect(Object.keys(body.error).sort()).toEqual(["code", "message", "request_id"]);
        expect(body.error.code).toBe("surface_off");
        expect(body.error.message).toBe(REFUSAL_MESSAGE);
        expect(body.error.request_id).toBe(res.headers.get("X-Request-Id"));
        expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      }
      expect(spy).not.toHaveBeenCalled();
    });

    it("reaches engine and plumbing operations", async () => {
      const who = await newAccount();
      for (const op of [sampleFor("engine"), sampleFor("always"), sampleFor(DEFAULT_ON_CLOUD_SURFACE)]) {
        const spy = vi.fn();
        const res = await call([spied(op, spy)], who, op);
        expect(res.status, op).toBe(200);
        expect(spy, op).toHaveBeenCalledTimes(1);
      }
    });

    it("an operation missing from the map is refused, never allowed", async () => {
      const who = await newAccount();
      const spy = vi.fn();
      const unmapped = { ...spied("getAccount", spy), operationId: "somethingNobodyClassified" } as RouteEntry;
      const res = await call([unmapped], who, "somethingNobodyClassified");
      expect(res.status).toBe(404);
      expect((await refusalBody(res)).error.code).toBe("surface_off");
      expect(spy).not.toHaveBeenCalled();
    });

    it("a refused call writes nothing: no idempotency record, and the handler is not reached", async () => {
      const who = await newAccount();
      const spy = vi.fn();
      const op = "approveProposal";
      const route = spied(op, spy, true);
      const before = await admin.query(`SELECT count(*)::int AS n FROM idempotency_keys WHERE account_id = $1`, [who.accountId]);
      const res = await call([route], who, op, { headers: { "content-type": "application/json", "idempotency-key": randomUUID() }, body: JSON.stringify({}) });
      expect(res.status).toBe(404);
      expect((await refusalBody(res)).error.code).toBe("surface_off");
      const after = await admin.query(`SELECT count(*)::int AS n FROM idempotency_keys WHERE account_id = $1`, [who.accountId]);
      expect(after.rows[0].n).toBe(before.rows[0].n);
      expect(spy).not.toHaveBeenCalled();
    });

    it("is refused before the body is read: an invalid or oversized body on a cloud route still answers surface_off", async () => {
      const who = await newAccount();
      const spy = vi.fn();
      const op = "approveProposal";
      const route = spied(op, spy, true);
      const res = await call([route], who, op, { headers: { "content-type": "application/json", "idempotency-key": randomUUID() }, body: "{not json" });
      expect(res.status).toBe(404);
      expect((await refusalBody(res)).error.code).toBe("surface_off");
      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe("an account with every cloud surface on", () => {
    it("is unaffected: the same samples reach their handlers", async () => {
      const who = await newAccount(CLOUD_SURFACES);
      for (const surface of [...SAMPLED_SURFACES, DEFAULT_ON_CLOUD_SURFACE, "engine", "always"]) {
        const op = sampleFor(surface);
        const spy = vi.fn();
        const res = await call([spied(op, spy)], who, op);
        expect(res.status, `${surface}:${op}`).toBe(200);
        expect(spy, op).toHaveBeenCalledTimes(1);
      }
    });

    it("an environment where everything is on (dev) is unaffected without any rows", async () => {
      process.env.FX_DEPLOY_ENV = "dev";
      clearSurfaceMemo();
      const who = await newAccount();
      const op = sampleFor("pipeline");
      const spy = vi.fn();
      const res = await call([spied(op, spy)], who, op);
      expect(res.status).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  describe("one surface on", () => {
    it("opens that surface only, and an account override beats the environment default", async () => {
      const who = await newAccount(["memory"]);
      const memoryOp = sampleFor("memory");
      const pipelineOp = sampleFor("pipeline");
      const spyOn = vi.fn();
      const spyOff = vi.fn();
      expect((await call([spied(memoryOp, spyOn)], who, memoryOp)).status).toBe(200);
      const refused = await call([spied(pipelineOp, spyOff)], who, pipelineOp);
      expect(refused.status).toBe(404);
      expect(spyOn).toHaveBeenCalledTimes(1);
      expect(spyOff).not.toHaveBeenCalled();
    });

    it("another account's override does not open the surface for this account", async () => {
      const other = await newAccount(["pipeline"]);
      const mine = await newAccount();
      const op = sampleFor("pipeline");
      const spy = vi.fn();
      expect((await call([spied(op, spy)], other, op)).status).toBe(200);
      expect((await call([spied(op, spy)], mine, op)).status).toBe(404);
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  describe("checks that depend on the request body", () => {
    const checkout = (plan: string): RequestInit => ({
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ plan, success_path: "/ok", cancel_path: "/no" }),
    });

    it("checkout: the engine plan passes for an engine-only account; a hosted plan is 404 surface_off and the handler never runs", async () => {
      const who = await newAccount();
      const okSpy = vi.fn();
      const ok = await call([spied("createCheckoutSession", okSpy, true)], who, "createCheckoutSession", checkout("engine"));
      expect(ok.status, JSON.stringify(await ok.clone().json())).toBe(200);
      expect(okSpy).toHaveBeenCalledTimes(1);

      for (const plan of ["starter", "team", "scale", "anything-else"]) {
        const spy = vi.fn();
        const res = await call([spied("createCheckoutSession", spy, true)], who, "createCheckoutSession", checkout(plan));
        expect(res.status, plan).toBe(404);
        expect((await refusalBody(res)).error.code).toBe("surface_off");
        expect(spy, plan).not.toHaveBeenCalled();
      }
    });

    it("checkout: a hosted plan passes once hosted_plans is on for the account", async () => {
      const who = await newAccount(["hosted_plans"]);
      const spy = vi.fn();
      const res = await call([spied("createCheckoutSession", spy, true)], who, "createCheckoutSession", checkout("team"));
      expect(res.status).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it("onboarding track: engine passes; pipeline is 404 surface_off unless the pipeline surface is on", async () => {
      const engineOnly = await newAccount();
      const track = (value: string): RequestInit => ({ headers: { "content-type": "application/json" }, body: JSON.stringify({ track: value }) });
      const okSpy = vi.fn();
      expect((await call([spied("putOnboardingTrack", okSpy, true)], engineOnly, "putOnboardingTrack", track("engine"))).status).toBe(200);
      expect(okSpy).toHaveBeenCalledTimes(1);

      const spy = vi.fn();
      const refused = await call([spied("putOnboardingTrack", spy, true)], engineOnly, "putOnboardingTrack", track("pipeline"));
      expect(refused.status).toBe(404);
      expect((await refusalBody(refused)).error.code).toBe("surface_off");
      expect(spy).not.toHaveBeenCalled();

      const withPipeline = await newAccount(["pipeline"]);
      expect((await call([spied("putOnboardingTrack", spy, true)], withPipeline, "putOnboardingTrack", track("pipeline"))).status).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it("the preview operations are pipeline: refused for an engine-only account", async () => {
      const who = await newAccount();
      const spy = vi.fn();
      const res = await call([spied("getOnboardingPreview", spy)], who, "getOnboardingPreview");
      expect(res.status).toBe(404);
      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe("a caller with no account (anonymous routes)", () => {
    const anonymousOps = ROUTES.filter((r) => r.anonymous === true).map((r) => r.operationId);

    it("there are anonymous routes, and each is classified", () => {
      expect(anonymousOps.length).toBeGreaterThan(0);
      for (const op of anonymousOps) expect(surfaceOfOperation(op)).toBeDefined();
    });

    it("an anonymous cloud route is 404 surface_off at the environment level and its handler does not run", async () => {
      const cloudAnon = anonymousOps.filter((op) => surfaceOfOperation(op) !== "engine" && surfaceOfOperation(op) !== "always");
      expect(cloudAnon.length).toBeGreaterThan(0);
      for (const op of cloudAnon) {
        const real = entry(op);
        const spy = vi.fn();
        const route = { ...real, anonymousHandler: async () => (spy(), {}) } as RouteEntry;
        const res = await handleApiRequest(new Request(`http://localhost${real.path}`, { method: real.method, headers: { "content-type": "application/json" }, body: "{}" }), appUserPool, platformOpsPool, [route]);
        expect(res.status, op).toBe(404);
        expect((await refusalBody(res)).error.code).toBe("surface_off");
        expect(spy, op).not.toHaveBeenCalled();
      }
    });
  });

  describe("engine_assistant: a route mapped to it is refused while it is off", () => {
    it("refuses in production, runs on an account override, and runs by default in staging and dev", async () => {
      const op = sampleFor("engine");
      surfaceGateDeps.surfaceOf = (id) => (id === op ? "engine_assistant" : surfaceOfOperation(id));
      const refusedSpy = vi.fn();
      const plain = await newAccount();
      const refused = await call([spied(op, refusedSpy)], plain, op);
      expect(refused.status).toBe(404);
      expect((await refusalBody(refused)).error.code).toBe("surface_off");
      expect(refusedSpy).not.toHaveBeenCalled();

      const overridden = await newAccount(["engine_assistant"]);
      const spy = vi.fn();
      expect((await call([spied(op, spy)], overridden, op)).status).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);

      for (const env of ["staging", "dev"]) {
        process.env.FX_DEPLOY_ENV = env;
        clearSurfaceMemo();
        const envSpy = vi.fn();
        expect((await call([spied(op, envSpy)], await newAccount(), op)).status, env).toBe(200);
      }
    });
  });

  describe("when the stored state cannot be read", () => {
    it("falls back to the catalogue defaults: engine only in production, never all on", async () => {
      const failing = createSurfaceReader({
        deployEnv: () => "production",
        readRows: async () => {
          throw new Error("database unavailable");
        },
        onFallback: () => undefined,
      });
      surfaceGateDeps.read = (pool, accountId) => failing.get(pool, accountId);
      const who = await newAccount(CLOUD_SURFACES);
      const cloudSpy = vi.fn();
      const cloud = await call([spied(sampleFor("pipeline"), cloudSpy)], who, sampleFor("pipeline"));
      expect(cloud.status).toBe(404);
      expect((await refusalBody(cloud)).error.code).toBe("surface_off");
      expect(cloudSpy).not.toHaveBeenCalled();
      const engineSpy = vi.fn();
      expect((await call([spied(sampleFor("engine"), engineSpy)], who, sampleFor("engine"))).status).toBe(200);
      expect(engineSpy).toHaveBeenCalledTimes(1);
    });

    it("engine and plumbing operations never read the stored state at all", async () => {
      const read = vi.fn(async () => {
        throw new Error("must not be called");
      });
      surfaceGateDeps.read = read as unknown as typeof getSurfaces;
      await requireOperationSurface(appUserPool, randomUUID(), sampleFor("engine"));
      await requireOperationSurface(appUserPool, randomUUID(), sampleFor("always"));
      expect(read).not.toHaveBeenCalled();
    });
  });

  describe("every operation in the registry, through the gate", () => {
    const stub = {} as Pool;
    const accountId = randomUUID();
    const snapshotOf = (deployEnv: string, on: readonly SurfaceKey[] = []) => ({
      surfaces: resolveSurfaces({ deployEnv, accountRows: on.map((surfaceKey) => ({ surfaceKey, state: "on" })) }),
      fallback: false,
    });

    it("engine-only: every cloud operation is refused with surface_off, every engine and plumbing operation is reachable", async () => {
      surfaceGateDeps.read = async () => snapshotOf("production");
      let refused = 0;
      let reachable = 0;
      for (const route of ROUTES) {
        const surface = surfaceOfOperation(route.operationId);
        const cloud = surface !== undefined && surface !== "engine" && surface !== "always" && !DEFAULT_ON.includes(surface);
        const outcome = await requireOperationSurface(stub, accountId, route.operationId).then(
          () => "allowed",
          (err: unknown) => (err instanceof ApiError && err.status === 404 && err.code === "surface_off" ? "refused" : `wrong error ${String(err)}`),
        );
        expect(outcome, route.operationId).toBe(cloud ? "refused" : "allowed");
        if (cloud) refused += 1;
        else reachable += 1;
      }
      expect(refused).toBeGreaterThan(150);
      expect(reachable).toBeGreaterThan(60);
      expect(refused + reachable).toBe(ROUTES.length);
    });

    it("all on: no operation is refused", async () => {
      surfaceGateDeps.read = async () => snapshotOf("production", CLOUD_SURFACES);
      for (const route of ROUTES) await expect(requireOperationSurface(stub, accountId, route.operationId), route.operationId).resolves.toBeUndefined();
    });

    it("a surface is opened only by its own key: turning one on opens exactly its operations", async () => {
      for (const surface of CLOUD_SURFACES) {
        surfaceGateDeps.read = async () => snapshotOf("production", [surface]);
        for (const route of ROUTES) {
          const own = surfaceOfOperation(route.operationId);
          const allowed = await requireOperationSurface(stub, accountId, route.operationId).then(() => true, () => false);
          expect(allowed, `${surface} on, ${route.operationId} (${String(own)})`).toBe(own === "engine" || own === "always" || DEFAULT_ON.includes(String(own)) || own === surface);
        }
      }
    });
  });

  describe("the served API reference", () => {
    const doc = openApiDocument as unknown as { paths: Record<string, Record<string, { operationId?: string }>>; components?: unknown; info: unknown };
    const idsOf = (d: { paths: Record<string, Record<string, { operationId?: string }>> }): string[] =>
      Object.values(d.paths).flatMap((item) => Object.values(item).flatMap((op) => (op.operationId ? [op.operationId] : [])));
    const flagsFor = (deployEnv: string, on: readonly SurfaceKey[] = []) => surfaceFlags({ surfaces: resolveSurfaces({ deployEnv, environmentRows: on.map((surfaceKey) => ({ surfaceKey, state: "on" })) }), fallback: false });

    it("the committed document lists every registry operation, so the filter has something to hide", () => {
      expect(idsOf(doc).sort()).toEqual(ROUTES.map((r) => r.operationId).sort());
    });

    it("engine-only: only engine and plumbing operations are listed; the rest of the document is unchanged", () => {
      const filtered = filterOpenApiBySurfaces(doc, flagsFor("production"));
      const listed = idsOf(filtered);
      expect(listed.length).toBeGreaterThan(60);
      for (const id of listed) expect(["engine", "always", ...DEFAULT_ON], id).toContain(surfaceOfOperation(id));
      const hidden = ROUTES.map((r) => r.operationId).filter((id) => !listed.includes(id));
      for (const id of hidden) expect(["engine", "always", ...DEFAULT_ON], id).not.toContain(surfaceOfOperation(id));
      expect(filtered.components).toEqual(doc.components);
      expect(filtered.info).toEqual(doc.info);
      for (const [path, item] of Object.entries(filtered.paths)) expect(Object.keys(item).length, path).toBeGreaterThan(0);
    });

    it("all on: the document is served whole", () => {
      expect(filterOpenApiBySurfaces(doc, flagsFor("production", CLOUD_SURFACES))).toEqual(doc);
    });

    it("one surface on lists its operations too", () => {
      const listed = idsOf(filterOpenApiBySurfaces(doc, flagsFor("production", ["memory"])));
      expect(listed.filter((id) => surfaceOfOperation(id) === "memory").length).toBeGreaterThan(0);
      expect(listed.filter((id) => surfaceOfOperation(id) === "pipeline")).toEqual([]);
    });

    it("an unclassified operation is hidden, and a path with no operation left is dropped", () => {
      const synthetic = { paths: { "/api/v1/ghost": { get: { operationId: "ghostOperation" } }, "/api/v1/account": { get: { operationId: "getAccount" }, parameters: [] } } };
      const filtered = filterOpenApiBySurfaces(synthetic, flagsFor("production", CLOUD_SURFACES));
      expect(Object.keys(filtered.paths)).toEqual(["/api/v1/account"]);
      expect(filtered.paths["/api/v1/account"]).toEqual(synthetic.paths["/api/v1/account"]);
    });

    it("when no pool can be built, the environment flags are the catalogue defaults (engine and apps in production)", async () => {
      surfaceGateDeps.read = getSurfaces;
      const flags = await environmentSurfaceFlags(() => {
        throw new Error("no database configured");
      });
      expect(Object.entries(flags).filter(([, on]) => on).map(([k]) => k)).toEqual(["engine", "apps", "machines"]);
    });

    it("the environment flags follow the stored environment rows", async () => {
      await admin.query(`INSERT INTO surface_settings (surface_key, state, changed_by_staff, reason) VALUES ('memory', 'on', $1, 'test')`, [staff]);
      try {
        clearSurfaceMemo();
        const flags = await environmentSurfaceFlags(() => appUserPool);
        expect(flags.memory).toBe(true);
        expect(flags.pipeline).toBe(false);
      } finally {
        await admin.query(`DELETE FROM surface_settings WHERE surface_key = 'memory'`);
      }
    });
  });
});
