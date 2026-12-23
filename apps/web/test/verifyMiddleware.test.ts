import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SESSION_COOKIE_NAME, signSession } from "@fx/core/src/auth/session";
import { POST as cspReport } from "../app/api/csp-report/route";
import { middleware } from "../middleware";
import { VERIFY_REFUSED_HEADER, VERIFY_REFUSED_PATH } from "../lib/shell/verify-step";

/**
 * D#6 P3b: what a request carrying a verification cookie meets before any route: the middleware step, the CSP report route, and
 * the deployments that serve none of this app's sessions (the ops console's own test is in apps/ops). The token here is made by hand with a made-up secret; only its shape matters to the middleware.
 */
const SECRET = randomBytes(32).toString("hex");

function verifyToken(): string {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  const at = Math.floor(Date.now() / 1000);
  const body = `${part({ alg: "HS256", kid: "fx-verify-v1" })}.${part({ typ: "fx-verify", run: randomUUID(), acct: randomUUID(), uid: randomUUID(), aud: "fx-ops", ep: 0, iat: at, exp: at + 600 })}`;
  const key = createHmac("sha256", SECRET).update("fx-verify-session-key-v1").digest();
  return `${body}.${createHmac("sha256", key).update(body).digest("base64url")}`;
}

const token = verifyToken();
const request = (path: string, init: { method?: string; headers?: Record<string, string>; body?: string; cookie?: string } = {}): NextRequest =>
  new NextRequest(`http://localhost${path}`, { method: init.method ?? "GET", body: init.body, headers: { cookie: `${SESSION_COOKIE_NAME}=${init.cookie ?? token}`, ...init.headers } });

/** Where the middleware sent the request, and the refusal it wrote for the record route. */
async function send(req: NextRequest): Promise<{ to: string | null; refused: string | null; res: Response }> {
  const res = await middleware(req);
  const to = res.headers.get("x-middleware-rewrite");
  return { to: to === null ? null : new URL(to).pathname, refused: res.headers.get(`x-middleware-request-${VERIFY_REFUSED_HEADER}`), res };
}

afterEach(() => vi.restoreAllMocks());

describe("D#6 P3b: the middleware step", () => {
  it.each([
    ["GET", "/api/auth/github", "/api/auth/github"],
    ["GET", "/api/auth/github/callback", "/api/auth/github/callback"],
    ["POST", "/api/auth/signout", "/api/auth/signout"],
    ["GET", "/link", "/link"],
    ["GET", "/api/cron/reconcile", "/api/cron/reconcile"],
    ["POST", "/api/stripe/webhook", "/api/stripe/webhook"],
    ["POST", "/api/runners/abc/drain", "/api/runners/[id]/drain"],
    ["POST", "/api/v1/engine/repos/abc/start", "/api/v1/engine/repos/[id]/start"],
    ["GET", "/api/v1/engine/repos/abc/update/merge", "/api/v1/engine/repos/[id]/update/merge"],
    ["GET", "/api/plans", "/api/plans"],
    ["GET", "/api/nothing-here", "(unlisted)"],
    ["POST", "/some-page", "(unlisted)"],
    ["OPTIONS", "/api/runners", "(options)"],
    ["POST", "/.well-known/workflow/v1/flow", "(workflow)"],
  ])("%s %s is rewritten to the route that records it, under the route's name", async (method, path, route) => {
    const { to, refused, res } = await send(request(path, { method }));
    expect(to).toBe(VERIFY_REFUSED_PATH);
    expect(JSON.parse(refused!)).toEqual({ method, route });
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("refuses a protocol upgrade on any path", async () => {
    const { to } = await send(request("/api/v1/events", { headers: { upgrade: "websocket" } }));
    expect(to).toBe(VERIFY_REFUSED_PATH);
  });

  it.each(["/api/runners", "/api/v1/repos", "/api/v1/work-items/abc/approve", "/workspace/index.html", "/", "/terms"])("lets GET %s go on to the checks behind it", async (path) => {
    const { to, res } = await send(request(path));
    expect([to, res.headers.get("set-cookie")]).toEqual([null, null]);
  });

  it("sends the rewritten workspace paths where they always go", async () => {
    expect((await send(request("/api/profile"))).to).toBe("/api/shell/session");
  });

  it("drops a refusal header a client sends itself, and leaves an ordinary session alone", async () => {
    process.env.FX_SESSION_SECRET = SECRET;
    const own = await signSession({ userId: randomUUID(), accountId: randomUUID() });
    const { to, refused } = await send(request("/api/auth/github", { cookie: own, headers: { [VERIFY_REFUSED_HEADER]: '{"method":"GET","route":"x"}' } }));
    expect([to, refused]).toEqual([null, null]);
  });
});

describe("D#6 P3b: a CSP report from a verification run", () => {
  const report = (cookie: string): Promise<Response> =>
    cspReport(request("/api/csp-report", { method: "POST", cookie, headers: { "content-type": "application/reports+json" }, body: JSON.stringify([{ marker: "page-text" }]) }));

  it("is neither read nor logged, while anyone else's still is", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect((await report(token)).status).toBe(204);
    expect((await report(`${token}; ${SESSION_COOKIE_NAME}=second`)).status).toBe(204);
    expect(log).not.toHaveBeenCalled();
    expect((await report("not-a-token")).status).toBe(204);
    expect(log).toHaveBeenCalledTimes(1);
  });
});

describe("D#6 P3b: the other deployments", () => {
  it("the GitHub proxy and the live sink read no session cookie at all", () => {
    const apps = join(dirname(fileURLToPath(import.meta.url)), "../..");
    const sources = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (["node_modules", ".next", "test"].includes(e.name) ? [] : sources(join(dir, e.name))) : /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []));
    // The proxy's deployment serves a route it re-exports from the web app, so that folder is read too.
    expect(readFileSync(join(apps, "gh-proxy/app/api/gh-proxy/[...path]/route.ts"), "utf8")).toContain('from "../../../../../web/app/api/gh-proxy/[...path]/route"');
    const readsSession = /headers\.get\(\s*["']cookie["']|\bcookies\(\)|\.cookies\b|verifySession|resolveActiveSession|resolvePrincipal/;
    // The pattern finds the places that do read one, so finding none below means something.
    expect(readsSession.test(readFileSync(join(apps, "web/lib/shell/session-guard.ts"), "utf8"))).toBe(true);
    for (const app of ["gh-proxy", "live-sink", "web/app/api/gh-proxy"]) {
      const files = sources(join(apps, app));
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) expect(readsSession.test(readFileSync(file, "utf8")), file).toBe(false);
    }
  });
});
