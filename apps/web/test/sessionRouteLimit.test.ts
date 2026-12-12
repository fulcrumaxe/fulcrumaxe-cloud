import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { Pool } from "pg";
import type { RunnerCloudDeps } from "@fx/runner-cloud";
import { RateLimitedError } from "@fx/api/src/errors.js";
import { DEFAULT_SESSION_WRITE_LIMIT, SESSION_LIMITS } from "@fx/api/src/ratelimit/session.js";

const ACCOUNT = "00000000-0000-4000-8000-0000000000a1";
const USER = "00000000-0000-4000-8000-0000000000b1";

// The cookie check and the database epoch read are not what is under test: a fixed signed-in session stands in, and an unsigned one is a null.
let signedIn = true;
vi.mock("../lib/shell/session-guard", () => ({
  resolveActiveSession: async () => (signedIn ? { session: { accountId: ACCOUNT, userId: USER }, refreshedToken: null } : null),
  applyRefreshedSessionCookie: (res: unknown) => res,
}));

const { handleSessionRequest } = await import("../lib/runnerRoutes");

const pool = { tag: "pool" } as unknown as Pool;
const deps = { appUserPool: pool } as unknown as RunnerCloudDeps;
const ok = { status: 200, body: { ok: true } };

function call(method: string, options: Record<string, unknown> = {}, limiter = vi.fn(async () => undefined)) {
  const run = vi.fn(async () => ok);
  const req = new NextRequest("https://example.test/api/runners/x", { method, ...(method === "GET" ? {} : { body: "{}", headers: { "content-type": "application/json" } }) });
  const jsonSpy = vi.spyOn(req, "json");
  const res = handleSessionRequest(req, run, { json: false, deps: () => deps, sessionPool: () => pool, limiter, ...options });
  return { res, run, limiter, jsonSpy };
}

describe("PH-4.9 F1: handleSessionRequest limits a signed-in caller", () => {
  it.each(["POST", "PUT", "PATCH", "DELETE"])("%s with no named limit takes the default write limit, charged to the caller", async (method) => {
    signedIn = true;
    const { res, run, limiter } = call(method);
    expect((await res).status).toBe(200);
    expect(limiter).toHaveBeenCalledWith(pool, { accountId: ACCOUNT, userId: USER }, DEFAULT_SESSION_WRITE_LIMIT);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("a plain GET with no named limit is not charged", async () => {
    signedIn = true;
    const { res, limiter } = call("GET");
    expect((await res).status).toBe(200);
    expect(limiter).not.toHaveBeenCalled();
  });

  it("a named limit wins over the default, for a read and for a write", async () => {
    signedIn = true;
    for (const method of ["GET", "POST"]) {
      const { res, limiter } = call(method, { limit: SESSION_LIMITS.setupHostWrite });
      await res;
      expect(limiter).toHaveBeenCalledWith(pool, { accountId: ACCOUNT, userId: USER }, SESSION_LIMITS.setupHostWrite);
    }
  });

  it("over the cap: 429 with the closed code, retry_after and the header, and the body is never read nor the route run", async () => {
    signedIn = true;
    const limiter = vi.fn(async () => {
      throw new RateLimitedError(41.2);
    });
    const { res, run, jsonSpy } = call("POST", { json: true }, limiter);
    const out = await res;
    expect(out.status).toBe(429);
    expect(out.headers.get("retry-after")).toBe("42");
    expect(await out.json()).toMatchObject({ error: { code: "rate_limited" }, retry_after: 42 });
    expect(run).not.toHaveBeenCalled();
    expect(jsonSpy).not.toHaveBeenCalled();
  });

  it("a limiter that cannot run is an error, never an unlimited call", async () => {
    signedIn = true;
    const limiter = vi.fn(async () => {
      throw new Error("store down");
    });
    const { res, run } = call("POST", {}, limiter);
    await expect(res).rejects.toThrow("store down");
    expect(run).not.toHaveBeenCalled();
  });

  it("an unsigned caller gets 401 and costs nothing", async () => {
    signedIn = false;
    const { res, run, limiter } = call("POST");
    expect((await res).status).toBe(401);
    expect(limiter).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    signedIn = true;
  });
});

/**
 * Inventory: every GET route that goes through `handleSessionRequest` is either a database-only read (named here) or carries a limit. A write needs no entry: the
 * default above covers it by method. A new GET handler fails this test until someone classifies it.
 */
const DB_ONLY_GET_HANDLERS = new Set([
  "draftHandler",
  "getPlanApprovalDialHandler",
  "getRepoModeHandler",
  "readEngineUpdateAutoHandler",
  "getSandboxAllowancesHandler",
  "listApprovalsHandler",
  "listMachinesHandler",
  "listRunnersHandler",
  "listTokensHandler",
  "claudeLoginReadHandler",
  "ghLoginReadHandler",
  "appSecretStatusHandler",
  "appMachinesHandler",
  "appBackendStatusHandler",
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

describe("PH-4.9 F1: every GET route behind handleSessionRequest is limited or named database-only", () => {
  const apiDir = path.join(__dirname, "../app/api");
  const files = walk(apiDir).filter((f) => !/\.test\.tsx?$/.test(f));
  const sessionFiles = files.filter((f) => readFileSync(f, "utf8").includes("handleSessionRequest("));
  const sources = new Map(sessionFiles.map((f) => [f, readFileSync(f, "utf8")]));

  const gets: Array<{ route: string; ident: string }> = [];
  for (const f of files.filter((x) => path.basename(x) === "route.ts")) {
    for (const line of readFileSync(f, "utf8").split("\n")) {
      if (!/^export (const GET\b|async function GET\b)/.test(line)) continue;
      const ident = /\b([A-Za-z]+Handler)\b/.exec(line)?.[1];
      if (ident && [...sources.values()].some((s) => s.includes(`export const ${ident} =`))) gets.push({ route: path.relative(apiDir, f), ident });
    }
  }

  it("finds the session GET routes (the scan is not empty)", () => {
    expect(gets.length).toBeGreaterThanOrEqual(10);
    expect(gets.map((g) => g.ident)).toEqual(expect.arrayContaining(["installSummaryHandler", "listPickerReposHandler", "listMachinesHandler"]));
  });

  it.each(gets.map((g) => [g.route, g.ident]))("%s (%s)", (_route, ident) => {
    const source = [...sources.values()].find((s) => s.includes(`export const ${ident} =`))!;
    const start = source.indexOf(`export const ${ident} =`);
    const next = source.indexOf("\nexport ", start + 10);
    const statement = source.slice(start, next === -1 ? undefined : next);
    const limited = /\blimit: SESSION_LIMITS\./.test(statement) || /\bpickerRun\(/.test(statement);
    expect(limited || DB_ONLY_GET_HANDLERS.has(ident!), `${ident} reads through a session and names no limit`).toBe(true);
  });

  it("the GitHub-reading GETs carry the limits named for them", () => {
    const summary = [...sources.entries()].find(([, s]) => s.includes("export const installSummaryHandler ="))![1];
    expect(summary).toContain("limit: SESSION_LIMITS.setupInstallSummaryRead");
    const picker = [...sources.entries()].find(([, s]) => s.includes("export const listPickerReposHandler ="))![1];
    expect(picker).toContain("SESSION_LIMITS.runnerRepoPicker");
  });

  it("the setup and engine POSTs that read GitHub name the setup limit", () => {
    for (const ident of ["startSurveyHandler", "retrySurveyHandler", "mergeInstallHandler", "retryInstallHandler", "startEngineHandler", "updateEngineHandler", "moveEngineLayoutHandler"]) {
      const source = [...sources.values()].find((s) => s.includes(`export const ${ident} =`));
      expect(source, ident).toBeDefined();
      expect(source).toContain("limit: SESSION_LIMITS.setupHostWrite");
    }
  });
});
