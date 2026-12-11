import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { MEMORY_SYNC_PATH } from "@fulcrumaxe/runner-protocol";
import { MAX_BODY_BYTES } from "@fx/runner-cloud";
import { runnerDeps } from "../../../../lib/runnerRoutes";
import { memorySyncHandler } from "./handler";
import * as route from "./route";
import "../../../../test/helpers/allowRunnerGuard";

const ORIGIN = "https://runner.example.test";

/**
 * D#601 memory sync: the edge of POST and GET /api/runner/memory-sync. The decisions (signature, capability, the five-minute limit, the intake) are in packages/runner-cloud and packages/worker with their own
 * suites; what is pinned here is that the route is wired to them and nothing else: GET and POST only, the runner door, the 256 KiB cap and the worker methods.
 */
describe("/api/runner/memory-sync", () => {
  const KEYS = ["DATABASE_URL_PLATFORM_OPS", "DATABASE_URL_APP_USER", "FX_APP_ORIGIN"] as const;
  const saved = KEYS.map((key) => [key, process.env[key]] as const);
  beforeAll(() => {
    // Pools connect lazily; none of these requests reaches a query.
    process.env.DATABASE_URL_PLATFORM_OPS = "postgres://unused:unused@127.0.0.1:1/unused";
    process.env.DATABASE_URL_APP_USER = "postgres://unused:unused@127.0.0.1:1/unused";
    process.env.FX_APP_ORIGIN = ORIGIN;
  });
  afterAll(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const req = (method: "GET" | "POST", body?: string | Blob, headers: Record<string, string> = {}) =>
    new NextRequest(`${ORIGIN}${MEMORY_SYNC_PATH}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body }) });

  it("exports GET and POST, on the node runtime, never cached", () => {
    expect(Object.keys(route).sort()).toEqual(["GET", "POST", "dynamic", "runtime"]);
    expect(route.GET).toBe(memorySyncHandler);
    expect(route.POST).toBe(memorySyncHandler);
    expect(route.runtime).toBe("nodejs");
    expect(route.dynamic).toBe("force-dynamic");
  });

  it("answers an unsigned request 401 without a query, whichever method, even with a session cookie or a bearer token", async () => {
    expect((await memorySyncHandler(req("GET"))).status).toBe(401);
    expect((await memorySyncHandler(req("POST", JSON.stringify({ files: [], unsynced: 0 })))).status).toBe(401);
    const res = await memorySyncHandler(req("GET", undefined, { cookie: "fx_session=abc", authorization: "Bearer fxat_notarealtoken" }));
    expect(res.status).toBe(401);
    expect(JSON.stringify(await res.json())).not.toMatch(/eyJ/);
  });

  it("answers a body over 256 KiB 413 before anything else", async () => {
    expect((await memorySyncHandler(req("POST", new Blob([Buffer.alloc(MAX_BODY_BYTES + 10)])))).status).toBe(413);
  });

  it("the runner deps hand the worker's two methods to the route", () => {
    const leases = runnerDeps().leases!;
    expect(typeof leases.memorySync).toBe("function");
    expect(typeof leases.memorySyncDown).toBe("function");
  });
});
