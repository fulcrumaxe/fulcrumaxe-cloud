import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import { createPool } from "@fx/db/src/pool.js";
import { bumpSessionEpoch } from "@fx/core/src/auth/identity.js";
import { SESSION_COOKIE_NAME, signSession, verifySession } from "@fx/core/src/auth/session.js";
import {
  VERIFY_SESSION_SECONDS, readVerifyRefusals, recordVerifyRefusal, resolveVerifySession, revokeVerifySession, signVerifySession,
} from "@fx/core/src/auth/verifyRunSession.js";
import { handleApiRequest } from "../src/handler.js";
import { principalIdOf, resolvePrincipal } from "../src/principal.js";
import type { RouteEntry } from "../src/registry.js";
import { ROUTES } from "../src/routes/index.js";
import { PgRateLimitStore } from "../src/ratelimit/store.js";
import { handleEventsRequest } from "../src/sse/stream.js";
import { verifyAllowsRequest, verifyClassOfOperation, verifyRefusesTransport, verifyRouteFileOf } from "../src/verifyClasses.js";
import { enforceSessionRateLimits, sessionCharge } from "../src/ratelimit/session.js";
import { acquireLease, recheckSessionMembership, SESSION_STREAMS_PER_USER, VERIFY_STREAMS_PER_ACCOUNT, VERIFY_STREAMS_PER_RUN } from "../src/sse/leases.js";
import { ManualClock } from "./helpers/manual-clock.js";
import { seedAccountWithMember, seedUser } from "./helpers/seed.js";

/**
 * D#6 P3b: the verification session, against real Postgres, the real dispatcher with the real route table (handlers replaced by
 * spies), the real stream open and the real web session guard. Every secret here is made up for the run. Assertions about a
 * token compare booleans, so a failure never prints one.
 */
const SECRET = randomBytes(32).toString("hex");
const BYPASS = randomBytes(24).toString("hex");
const LOGIN = `tester-${randomBytes(4).toString("hex")}`;

/** What the web guard reads of a NextRequest: a Request plus `nextUrl`. */
const webRequest = (url: string, init: RequestInit): Request => Object.assign(new Request(url, init), { nextUrl: new URL(url) });

// The web app's modules are loaded by a path held in a variable: this package's type check has no `next` and must not follow them.
type Guard = (req: Request, deps: { platformOpsPool: Pool; appUserPool: Pool }, options?: { verification?: boolean }) => Promise<{ session: { userId: string }; refreshedToken: string | null; verify?: { runId: string } } | null>;
type ShellHandler = (req: Request, deps: { platformOpsPool: Pool; appUserPool: Pool; readSurfaces: () => Promise<unknown> }) => Promise<Response>;
const webModule = async <T>(path: string): Promise<T> => (await import(/* @vite-ignore */ new URL(`../../../apps/web/lib/shell/${path}.ts`, import.meta.url).pathname)) as T;

/** An HS256 token made by hand, so the test does not sign with the code it is testing. */
function forgeToken(key: string | Buffer, header: Record<string, unknown>, claims: Record<string, unknown>): string {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${part({ alg: "HS256", ...header })}.${part(claims)}`;
  return `${body}.${createHmac("sha256", key).update(body).digest("base64url")}`;
}
const claimsOf = (token: string): { exp: number } => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { exp: number };
const derivedKey = (): Buffer => createHmac("sha256", SECRET).update("fx-verify-session-key-v1").digest();

interface World {
  accountId: string;
  userId: string;
  repoId: string;
  runId: string;
}

describe("D#6 P3b: verification session", () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let pool: Pool;
  let platformOpsPool: Pool;
  const spy = vi.fn();
  const routes: RouteEntry[] = ROUTES.map((r) => ({ ...r, bodySchema: undefined, querySchema: undefined, paramsSchema: undefined, responseSchema: r.responseSchema, handler: async () => (spy(r.operationId), {}), ...(r.anonymous ? { anonymousHandler: async () => (spy(r.operationId), {}) } : {}) }) as RouteEntry);
  const saved = { ...process.env };

  const pools = () => ({ pool, platformOpsPool });

  async function newRun(accountId: string, repoId: string, patch: { role?: string; status?: string } = {}): Promise<string> {
    const runId = randomUUID();
    await admin.query(`INSERT INTO agent_runs (id, account_id, role, runtime, status, dispatch_repo_id) VALUES ($1, $2, $3, 'production', $4, $5)`, [runId, accountId, patch.role ?? "deploy-verifier", patch.status ?? "running", repoId]);
    return runId;
  }

  /** A fresh owner, repository and running check, with every setting pointed at them. */
  async function world(): Promise<World> {
    const { accountId, userId } = await seedAccountWithMember(admin, { role: "owner" });
    await admin.query(`UPDATE users SET github_login = $2, github_user_id = $3 WHERE id = $1`, [userId, `${LOGIN}-${userId.slice(0, 8)}`, Math.floor(Math.random() * 1e9)]);
    const repoId = (await admin.query<{ id: string }>(`INSERT INTO repos (account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, NULL, $2, 'web', 'acme', 'w') RETURNING id`, [accountId, Math.floor(Math.random() * 1e9)])).rows[0]!.id;
    await admin.query(`INSERT INTO verify_settings (account_id, repo_id, enabled, base_url) VALUES ($1, $2, true, 'https://staging.example')`, [accountId, repoId]);
    const runId = await newRun(accountId, repoId);
    Object.assign(process.env, {
      FX_DEPLOY_KIND: "staging",
      FX_DEPLOY_ENV: "staging",
      FX_SESSION_SECRET: SECRET,
      FX_SIGNIN_ALLOWLIST: `${LOGIN}-${userId.slice(0, 8)}`,
      FX_OPERATOR_ACCOUNT_IDS: accountId,
      FX_VERIFY_SESSION_REPO_IDS: repoId,
      FX_VERIFY_SESSION_USER_ID: userId,
    });
    return { accountId, userId, repoId, runId };
  }

  async function sign(w: World, now?: () => number): Promise<string> {
    const signed = await signVerifySession(pools(), w, process.env, now);
    expect(signed === null).toBe(false);
    return signed!.token;
  }

  const accepted = async (token: string, now?: () => number): Promise<boolean> => (await resolveVerifySession(pools(), token, process.env, now)) !== null;
  const cookie = (token: string): string => `${SESSION_COOKIE_NAME}=${token}`;

  function request(token: string, route: Pick<RouteEntry, "method" | "path">): Request {
    const headers = new Headers({ cookie: cookie(token), "x-vercel-protection-bypass": BYPASS });
    if (route.method !== "GET") headers.set("idempotency-key", randomUUID());
    return new Request(`http://localhost${route.path.replace(/\{[^}]+\}/g, "x")}`, { method: route.method, headers });
  }

  const call = (token: string, route: Pick<RouteEntry, "method" | "path">): Promise<Response> => handleApiRequest(request(token, route), pool, platformOpsPool, routes);
  const op = (operationId: string): RouteEntry => routes.find((r) => r.operationId === operationId)!;

  /** No session cookie is set, and neither the token nor the bypass secret comes back in any header or byte of the answer. */
  async function expectNothingReflected(res: Response, token: string): Promise<string> {
    expect(res.headers.get("set-cookie")).toBeNull();
    const all = `${JSON.stringify([...res.headers])}\n${await res.text()}`;
    expect(all.includes(token)).toBe(false);
    expect(all.includes(BYPASS)).toBe(false);
    return all;
  }

  let resolveActiveSession: Guard;
  let shellSessionHandler: ShellHandler;
  let SHELL_PATH_HEADER: string;

  beforeAll(async () => {
    ({ resolveActiveSession } = await webModule<{ resolveActiveSession: Guard }>("session-guard"));
    ({ shellSessionHandler } = await webModule<{ shellSessionHandler: ShellHandler }>("session-routes"));
    ({ SHELL_PATH_HEADER } = await webModule<{ SHELL_PATH_HEADER: string }>("shell-paths"));
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    pool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    process.env.DATABASE_URL_APP_USER = process.env.API_DATABASE_URL_APP_USER;
  });

  afterAll(async () => {
    process.env = saved;
    admin.release();
    await adminPool.end();
    await pool.end();
    await platformOpsPool.end();
  });

  beforeEach(() => spy.mockClear());
  afterEach(() => vi.restoreAllMocks());

  describe("a different credential with its own key", () => {
    it("the ordinary sign-in check, unchanged by this feature, rejects it, and so does the session secret itself", async () => {
      const w = await world();
      const token = await sign(w);
      expect(await verifySession(token)).toBeNull();
      // The signature is not one the session secret makes, under any key id.
      const [head, body, signature] = token.split(".");
      expect(createHmac("sha256", SECRET).update(`${head}.${body}`).digest("base64url") === signature).toBe(false);
      // Even with every claim an ordinary session has, the derived key is not one the ordinary check knows.
      const at = Math.floor(Date.now() / 1000);
      const lookalike = forgeToken(derivedKey(), {}, { userId: w.userId, accountId: w.accountId, sid: w.runId, epoch: 0, sessionStart: Date.now(), lastSeenAt: Date.now(), iat: at, exp: at + 600 });
      expect(await verifySession(lookalike)).toBeNull();
    });

    it("an ordinary session is not a verification session, and is unaffected", async () => {
      const w = await world();
      const own = await signSession({ userId: w.userId, accountId: w.accountId });
      expect(await accepted(own)).toBe(false);
      const principal = await resolvePrincipal(request(own, op("listRepos")), pool, platformOpsPool, new PgRateLimitStore(pool));
      expect(principal.verify).toBeUndefined();
      const write = await call(own, op("approveWorkItem"));
      expect([write.status, await write.clone().text()]).toEqual([202, "{}"]);
      expect(spy).toHaveBeenCalledWith("approveWorkItem");
    });
  });

  describe("one run, 45 minutes, never renewed", () => {
    it("ends 45 minutes after the run was made, and signing again does not move the end", async () => {
      const w = await world();
      const created = (await admin.query<{ created_at: Date }>(`SELECT created_at FROM agent_runs WHERE id = $1`, [w.runId])).rows[0]!.created_at.getTime();
      const first = await sign(w);
      const later = await sign(w, () => created + 40 * 60_000);
      const end = Math.floor((created + VERIFY_SESSION_SECONDS * 1000) / 1000);
      expect([claimsOf(first).exp, claimsOf(later).exp]).toEqual([end, end]);
      expect(await accepted(first, () => created + 44 * 60_000)).toBe(true);
      expect(await accepted(first, () => created + 45 * 60_000 + 1000)).toBe(false);
      expect(await signVerifySession(pools(), w, process.env, () => created + 45 * 60_000 + 1000)).toBeNull();
    });

    it.each([["behind", -2500], ["ahead of", 2500]])("works when this server's clock is a little %s the database's", async (_, skew) => {
      const w = await world();
      const created = (await admin.query<{ created_at: Date }>(`SELECT created_at FROM agent_runs WHERE id = $1`, [w.runId])).rows[0]!.created_at.getTime();
      const now = (): number => created + skew;
      const token = await sign(w, now);
      expect(await accepted(token, now)).toBe(true);
      const { iat, exp } = claimsOf(token) as unknown as { iat: number; exp: number };
      expect(exp - iat).toBeLessThanOrEqual(VERIFY_SESSION_SECONDS);
      expect(exp).toBeLessThanOrEqual(Math.floor((created + VERIFY_SESSION_SECONDS * 1000) / 1000));
    });

    it("stops when the person is removed from the account", async () => {
      const w = await world();
      const token = await sign(w);
      expect(await accepted(token)).toBe(true);
      // Another owner first: an account keeps at least one.
      const other = randomUUID();
      await seedUser(admin, other);
      await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'owner')`, [w.accountId, other]);
      await admin.query(`DELETE FROM account_members WHERE account_id = $1 AND user_id = $2`, [w.accountId, w.userId]);
      expect(await accepted(token)).toBe(false);
      expect((await call(token, op("listRepos"))).status).toBe(401);
      expect(await signVerifySession(pools(), w)).toBeNull();
    });

    it("a token signed with the right key but a longer life is refused", async () => {
      const w = await world();
      const at = Math.floor(Date.now() / 1000);
      const forge = (seconds: number): string => forgeToken(derivedKey(), { kid: "fx-verify-v1" }, { typ: "fx-verify", run: w.runId, acct: w.accountId, uid: w.userId, ep: 0, iat: at, exp: at + seconds });
      expect(await accepted(forge(600))).toBe(true);
      expect(await accepted(forge(VERIFY_SESSION_SECONDS + 60))).toBe(false);
    });

    it.each(["succeeded", "failed", "cancelled", "timed_out", "paused"])("stops when the run is %s", async (status) => {
      const w = await world();
      const token = await sign(w);
      await admin.query(`UPDATE agent_runs SET status = $2 WHERE id = $1`, [w.runId, status]);
      expect(await accepted(token)).toBe(false);
      expect((await call(token, op("listRepos"))).status).toBe(401);
      expect(await signVerifySession(pools(), w)).toBeNull();
    });

    it("ends at once when the repository's checking is switched off, and nothing is signed for it while it is off", async () => {
      const w = await world();
      const token = await sign(w);
      expect(await accepted(token)).toBe(true);
      await admin.query(`UPDATE verify_settings SET enabled = false WHERE repo_id = $1`, [w.repoId]);
      // The run is still running and the repository is still listed: the switch alone refuses.
      expect(await accepted(token)).toBe(false);
      expect(await signVerifySession(pools(), w)).toBeNull();
    });

    it("stops when revoked, and when the user signs out everywhere; revoking it leaves the user's own session alone", async () => {
      const w = await world();
      const own = await signSession({ userId: w.userId, accountId: w.accountId });
      const token = await sign(w);
      await revokeVerifySession(platformOpsPool, w.userId, w.runId);
      expect(await accepted(token)).toBe(false);
      expect((await call(own, op("listRepos"))).status).toBe(200);
      const second = { ...w, runId: await newRun(w.accountId, w.repoId) };
      const other = await sign(second);
      await bumpSessionEpoch(platformOpsPool, w.userId);
      expect(await accepted(other)).toBe(false);
    });

    it("an open event stream ends at the next re-check after the run ends", async () => {
      const w = await world();
      const token = await sign(w);
      const clock = new ManualClock(Date.now(), 100);
      // A watch lease the user's own browser holds: the check's stream must neither renew it nor release it.
      const lease = (await admin.query<{ id: string }>(`INSERT INTO engine_watch_leases (account_id, repo_id, user_id, browser_id, hard_expires_at, idle_limit_s, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 hour', 600, now() + interval '30 seconds') RETURNING id`, [w.accountId, w.repoId, w.userId, randomUUID()])).rows[0]!.id;
      const leaseRow = async (): Promise<string> => JSON.stringify((await admin.query(`SELECT expires_at, last_input_at FROM engine_watch_leases WHERE id = $1`, [lease])).rows);
      const before = await leaseRow();
      const res = await handleEventsRequest(new Request(`http://localhost/api/v1/events?watch=${lease}`, { headers: { cookie: cookie(token) } }), { kind: "account" }, { pool, platformOpsPool, clock, env: { ...process.env, FX_CURSOR_KEY_V1: randomBytes(32).toString("base64") } });
      expect(res.status).toBe(200);
      expect(res.headers.get("set-cookie")).toBeNull();
      const reader = res.body!.getReader();
      let done = false;
      const drain = (async () => {
        while (!(await reader.read()).done);
        done = true;
      })();
      await clock.advance(61_000);
      expect(done).toBe(false);
      await admin.query(`UPDATE agent_runs SET status = 'succeeded' WHERE id = $1`, [w.runId]);
      await clock.advance(61_000);
      await Promise.race([drain, new Promise((resolve) => setTimeout(resolve, 3000))]);
      expect(done).toBe(true);
      expect(await leaseRow()).toBe(before);
    });
  });

  describe("off by default, and never on production", () => {
    it.each([
      ["FX_DEPLOY_KIND", undefined], ["FX_DEPLOY_KIND", "production"], ["FX_DEPLOY_KIND", "local"],
      ["FX_DEPLOY_ENV", undefined], ["FX_DEPLOY_ENV", "production"], ["FX_DEPLOY_ENV", "dev"],
      ["FX_VERIFY_SESSION_REPO_IDS", undefined], ["FX_VERIFY_SESSION_REPO_IDS", "not-an-id"],
      ["FX_VERIFY_SESSION_USER_ID", undefined], ["FX_VERIFY_SESSION_USER_ID", "not-an-id"],
      ["FX_VERIFY_SESSION_REPO_IDS", "00000000-0000-4000-8000-000000000000"], ["FX_VERIFY_SESSION_USER_ID", "00000000-0000-4000-8000-000000000000"],
      ["FX_OPERATOR_ACCOUNT_IDS", undefined], ["FX_OPERATOR_ACCOUNT_IDS", "00000000-0000-4000-8000-000000000000"],
      ["FX_SIGNIN_ALLOWLIST", undefined], ["FX_SIGNIN_ALLOWLIST", "somebody-else"],
    ])("with %s = %s nothing is signed and nothing already signed is accepted", async (name, value) => {
      const w = await world();
      const token = await sign(w);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
      expect(await signVerifySession(pools(), w)).toBeNull();
      expect(await accepted(token)).toBe(false);
      expect((await call(token, op("listRepos"))).status).toBe(401);
    });

    it("only for the deploy-verifier role", async () => {
      const w = await world();
      expect(await signVerifySession(pools(), { ...w, runId: await newRun(w.accountId, w.repoId, { role: "executor" }) })).toBeNull();
      expect(await signVerifySession(pools(), { ...w, runId: randomUUID() })).toBeNull();
    });
  });

  describe("on /api/v1, with the user an owner", () => {
    it("every route that is not an allowed read is refused with 403 and no handler runs", async () => {
      const w = await world();
      const token = await sign(w);
      const refused = routes.filter((r) => verifyClassOfOperation(r) !== "allow_read");
      expect(refused.length).toBeGreaterThan(200);
      for (const route of refused) {
        const res = await call(token, route);
        expect(res.status, `${route.method} ${route.path}`).toBe(403);
        expect(((await res.json()) as { error: { code: string } }).error.code, route.operationId).toBe("verify_refused");
      }
      expect(spy).not.toHaveBeenCalled();
    }, 120_000);

    it("a check can no more answer a point left to a person than approve: both are 403 and no handler runs", async () => {
      const w = await world();
      const token = await sign(w);
      for (const id of ["approveWorkItem", "judgeVerifyPointWorkItem", "fileVerifyJudgementBugWorkItem"]) {
        expect(verifyClassOfOperation(op(id)), id).toBe("refuse");
        const res = await call(token, op(id));
        expect(res.status, id).toBe(403);
        expect(((await res.json()) as { error: { code: string } }).error.code, id).toBe("verify_refused");
      }
      expect(spy).not.toHaveBeenCalled();
    });

    it("an allowed read reaches its handler, sets no cookie and reflects nothing", async () => {
      const w = await world();
      const token = await sign(w);
      const res = await call(token, op("listRepos"));
      expect(res.status).toBe(200);
      await expectNothingReflected(res, token);
      expect(spy).toHaveBeenCalledWith("listRepos");
    });

    it("an unclassified route is refused", async () => {
      const w = await world();
      const token = await sign(w);
      const unlisted = { ...op("listRepos"), operationId: "somethingNobodyClassified" };
      const res = await handleApiRequest(request(token, unlisted), pool, platformOpsPool, [unlisted]);
      expect(res.status).toBe(403);
      expect(spy).not.toHaveBeenCalled();
    });

    it("repeat-request keys belong to the run, not the user", async () => {
      const w = await world();
      const principal = await resolvePrincipal(request(await sign(w), op("listRepos")), pool, platformOpsPool, new PgRateLimitStore(pool));
      expect(principalIdOf(principal)).toBe(`verify:${w.runId}`);
    });
  });

  describe("it cannot use up what the person it signs in as draws from", () => {
    it("has its own stream slots: two per run and four per account, none counted against the person", async () => {
      const w = await world();
      const lease = (subject: { principalKey: string; verifyUserId?: string }) => acquireLease(pool, { kind: "session", accountId: w.accountId, ...subject }, Date.now());
      const full = (p: Promise<string>): Promise<string> => p.then(() => "taken", () => "refused");
      const runs = [w.runId, await newRun(w.accountId, w.repoId), await newRun(w.accountId, w.repoId)];
      for (const run of runs.slice(0, 2)) for (let i = 0; i < VERIFY_STREAMS_PER_RUN; i++) expect(await full(lease({ principalKey: run, verifyUserId: w.userId }))).toBe("taken");
      expect(await full(lease({ principalKey: runs[0]!, verifyUserId: w.userId }))).toBe("refused");
      expect(VERIFY_STREAMS_PER_ACCOUNT).toBe(2 * VERIFY_STREAMS_PER_RUN);
      expect(await full(lease({ principalKey: runs[2]!, verifyUserId: w.userId }))).toBe("refused");
      // The person still has every one of their own.
      for (let i = 0; i < SESSION_STREAMS_PER_USER; i++) expect(await full(lease({ principalKey: w.userId }))).toBe("taken");
      expect(await full(lease({ principalKey: w.userId }))).toBe("refused");
    });

    it("its re-check renews the run's lease and reads the person's membership", async () => {
      const w = await world();
      const subject = { kind: "session" as const, accountId: w.accountId, principalKey: w.runId, verifyUserId: w.userId };
      const leaseId = await acquireLease(pool, subject, Date.now());
      expect(await recheckSessionMembership(pool, subject, leaseId, Date.now())).toEqual({ status: "ok", renewed: true, role: "owner" });
    });

    it("is charged to rate-limit buckets of its own, for the account as well as the user", async () => {
      const w = await world();
      const rule = { name: "t", account: [{ limit: 1, seconds: 60 as const }] };
      const store = new PgRateLimitStore(pool);
      await enforceSessionRateLimits(store, pool, ...sessionCharge(w, w.runId, rule));
      await expect(enforceSessionRateLimits(store, pool, ...sessionCharge(w, w.runId, rule))).rejects.toThrow();
      await enforceSessionRateLimits(store, pool, ...sessionCharge(w, undefined, rule));
    });
  });

  describe("what only the request shows", () => {
    it("refuses OPTIONS, a protocol upgrade and the workflow endpoints; a HEAD only goes where its GET is an allowed read", () => {
      expect(verifyRefusesTransport("GET", "/api/v1/events", "websocket")).toBe("(upgrade)");
      expect(verifyRefusesTransport("OPTIONS", "/api/runners", null)).toBe("(options)");
      for (const path of ["/.well-known/workflow/v1/flow", "/.well-known/workflow/v1/webhook/x", "/.WELL-KNOWN/Workflow"]) expect(verifyRefusesTransport("POST", path, null)).toBe("(workflow)");
      expect(verifyRefusesTransport("GET", "/.well-known/jwks.json", null)).toBeNull();
      const head = (key: string): boolean => verifyAllowsRequest("HEAD", { fileKey: key });
      expect([head("GET /api/runners"), head("GET /link"), head("POST /api/rum")]).toEqual([true, false, false]);
      expect(verifyAllowsRequest("OPTIONS", { fileKey: "GET /api/runners" })).toBe(false);
      expect(verifyAllowsRequest("GET", { fileKey: undefined })).toBe(false);
    });

    it("an anonymous /api/v1 route and an unknown one refuse the cookie", async () => {
      const w = await world();
      const token = await sign(w);
      const anonymous = routes.find((r) => r.anonymous)!;
      expect((await call(token, anonymous)).status).toBe(403);
      expect(await readVerifyRefusals(pool, w)).toEqual([{ method: anonymous.method, route: anonymous.operationId }]);
    });
  });

  describe("what the middleware refused", () => {
    it("is written on the run by the route it was sent to, and answered 403 with no cookie", async () => {
      const w = await world();
      const token = await sign(w);
      const { verifyRefusedHandler } = await webModule<{ verifyRefusedHandler: (req: Request, deps: { pool: Pool; platformOpsPool: Pool }) => Promise<Response> }>("verify-refused");
      const headers = { cookie: cookie(token), "x-fx-verify-refused": JSON.stringify({ method: "GET", route: "/api/auth/github" }) };
      const res = await verifyRefusedHandler(new Request("http://localhost/api/shell/verify-refused", { headers }), pools());
      expect(res.status).toBe(403);
      await expectNothingReflected(res, token);
      expect(await readVerifyRefusals(pool, w)).toEqual([{ method: "GET", route: "/api/auth/github" }]);
      expect((await verifyRefusedHandler(new Request("http://localhost/api/shell/verify-refused", { headers: { cookie: cookie(token) } }), pools())).status).toBe(404);
    });
  });

  describe("refusals are recorded on the run", () => {
    it("by route name, once each, with no token, cookie or request value", async () => {
      const w = await world();
      const token = await sign(w);
      await call(token, op("approveWorkItem"));
      await call(token, op("approveWorkItem"));
      await call(token, op("listTokens"));
      await call(token, op("listRepos"));
      expect(await readVerifyRefusals(pool, w)).toEqual([{ method: "POST", route: "approveWorkItem" }, { method: "GET", route: "listTokens" }]);
      const stored = JSON.stringify((await admin.query(`SELECT kind, payload FROM run_events WHERE run_id = $1`, [w.runId])).rows);
      expect(stored.includes(token) || stored.includes(BYPASS)).toBe(false);
    });

    it("if the record cannot be written the session is ended and the call fails", async () => {
      const w = await world();
      const missing = { ...w, runId: randomUUID() };
      await expect(recordVerifyRefusal(pools(), missing, { method: "POST", route: "approveWorkItem" })).rejects.toThrow();
      expect((await admin.query(`SELECT 1 FROM revoked_sessions WHERE session_id = $1`, [missing.runId])).rowCount).toBe(1);
    });

    it("takes the same per-run lock as the other writers of run events", () => {
      // Read as text: a test of this package may not import the runner.
      const source = (file: string): string => readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../..", file), "utf8");
      const [writer, mine] = [source("runner/src/runStatusWriter.ts"), source("core/src/auth/verifyRunSession.ts")];
      for (const shared of ["SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))", "`run_events_seq:${runId}`"]) {
        expect(writer).toContain(shared);
        expect(mine).toContain(shared);
      }
    });
  });

  describe("outside /api/v1", () => {
    const guard = (token: string, method: string, path: string) => resolveActiveSession(webRequest(`http://localhost${path}`, { method, headers: { cookie: cookie(token) } }), { platformOpsPool, appUserPool: pool }, { verification: true });

    it("a caller that did not ask for one gets no session, and an allowed route records nothing", async () => {
      const w = await world();
      const request = webRequest("http://localhost/api/runners", { headers: { cookie: cookie(await sign(w)) } });
      expect(await resolveActiveSession(request, { platformOpsPool, appUserPool: pool })).toBeNull();
      expect(await readVerifyRefusals(pool, w)).toEqual([]);
    });

    it("an allowed read resolves and is never re-signed; a write and a refused read do not resolve and are recorded", async () => {
      const w = await world();
      const token = await sign(w);
      const read = await guard(token, "GET", "/api/runners");
      expect(read?.session.userId).toBe(w.userId);
      expect(read?.refreshedToken).toBeNull();
      expect(read?.verify).toEqual({ runId: w.runId });
      for (const [method, path] of [["POST", `/api/runners/runs/${w.runId}/approve`], ["POST", "/api/auth/signout"], ["GET", `/api/runners/${w.runId}/claude-login`], ["GET", "/api/github/install/team/callback"], ["GET", "/api/nothing-here"]] as const) {
        expect(await guard(token, method, path), path).toBeNull();
      }
      expect(await readVerifyRefusals(pool, w)).toEqual([
        { method: "POST", route: "/api/runners/runs/[id]/approve" }, { method: "POST", route: "/api/auth/signout" }, { method: "GET", route: "/api/runners/[id]/claude-login" },
        { method: "GET", route: "/api/github/install/[kind]/callback" }, { method: "GET", route: "(unlisted)" },
      ]);
    });

    it("the workspace calls answer without the email, and no answer sets a cookie", async () => {
      const w = await world();
      const token = await sign(w);
      const shell = (value: string, path: string, method = "GET"): Promise<Response> =>
        shellSessionHandler(webRequest("http://localhost/api/shell/session", { method, headers: { cookie: cookie(value), [SHELL_PATH_HEADER]: path, "x-vercel-protection-bypass": BYPASS } }), { platformOpsPool, appUserPool: pool, readSurfaces: async () => ({ surfaces: {}, fallback: true }) });
      const me = await shell(token, "/api/profile");
      expect(me.status).toBe(200);
      expect((JSON.parse(await expectNothingReflected(me, token).then((all) => all.slice(all.indexOf("\n") + 1))) as { email: string }).email).toBe("");
      const preferences = await shell(token, "/api/preferences", "POST");
      expect(preferences.status).toBe(204);
      await expectNothingReflected(preferences, token);
      // The control: a person's own session is slid forward by the same handler.
      const own = await shell(await signSession({ userId: w.userId, accountId: w.accountId }), "/api/profile");
      expect(own.headers.get("set-cookie")).toContain(SESSION_COOKIE_NAME);
      expect(((await own.json()) as { email: string }).email).not.toBe("");
    });

    it("finds the route file of a path, a literal folder before a parameter, and none for an unknown path", () => {
      expect(verifyRouteFileOf("GET", "/api/runners/repos/picker")).toBe("GET /api/runners/repos/picker");
      expect(verifyRouteFileOf("POST", "/api/runners/abc/drain")).toBe("POST /api/runners/[id]/drain");
      expect(verifyRouteFileOf("GET", "/usercontent/a/b")).toBe("GET /usercontent/[[...path]]");
      expect(verifyRouteFileOf("GET", "/api/openapiXjson")).toBeUndefined();
      expect(verifyRouteFileOf("GET", "/api/v1/openapiXjson")).toBeUndefined();
    });
  });
});

describe("D#6: the app does not hand request credentials back to a page", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      if (name === "node_modules" || name === ".next" || name === "test") return [];
      const full = join(dir, name);
      return statSync(full).isDirectory() ? sources(full) : /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
    });
  const served = [...sources(join(root, "apps/web/app")), ...sources(join(root, "apps/web/lib")), join(root, "apps/web/middleware.ts"), ...sources(join(root, "packages/api/src"))];
  const matching = (pattern: RegExp): string[] => served.filter((f) => pattern.test(readFileSync(f, "utf8"))).map((f) => f.slice(root.length + 1)).sort();

  it("the Cookie header is read only in these files; a new reader is looked at before it is added here", () => {
    expect(matching(/headers(\.get\(\s*["']cookie["']\)|\.cookie\b|\[["']cookie["']\])|\bcookies\(\)/i)).toEqual([
      "apps/web/lib/runnerRoutes.ts", "apps/web/lib/shell/csrf.ts", "apps/web/lib/shell/session-guard.ts", "apps/web/middleware.ts", "packages/api/src/principal.ts",
      "apps/web/app/api/auth/signout/handler.ts", "apps/web/app/api/rum/handler.ts",
      "apps/web/app/api/csp-report/route.ts", "apps/web/lib/shell/verify-step.ts", "apps/web/lib/shell/verify-refused.ts",
    ].sort());
  });

  it("nothing reads the protection bypass header from an incoming request", () => {
    expect(matching(/headers\.get\(\s*(BYPASS_HEADER|["']x-vercel-protection-bypass["'])/i)).toEqual([]);
  });
});
