import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { APP_PUBLISH_PATH } from "@fulcrumaxe/runner-protocol";
import { MAX_BODY_BYTES } from "@fx/runner-cloud";
import { runnerDeps } from "../../../../lib/runnerRoutes";
import { appPublishHandler } from "./handler";
import * as route from "./route";
import "../../../../test/helpers/allowRunnerGuard";

const ORIGIN = "https://runner.example.test";

/**
 * D#473 FA-10b2: the edge of POST /api/runner/app-publish. The decisions (signature, capability, budget, the lease) are in packages/runner-cloud and
 * packages/worker with their own suites; what is pinned here is that this route is wired to them and nothing else: POST only, the runner door, the 256 KiB cap and the worker method.
 */
describe("POST /api/runner/app-publish", () => {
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

  const post = (body: string | Blob = JSON.stringify({ repo_id: "0f8a4c2e-9d1b-4e7a-8c35-6a1f2b3c4d5e", commit_sha: "a".repeat(40), app_path: "apps/demo" }), headers: Record<string, string> = {}) =>
    new NextRequest(`${ORIGIN}${APP_PUBLISH_PATH}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

  it("exports POST only, on the node runtime, never cached", () => {
    expect(Object.keys(route).sort()).toEqual(["POST", "dynamic", "runtime"]);
    expect(route.POST).toBe(appPublishHandler);
    expect(route.runtime).toBe("nodejs");
    expect(route.dynamic).toBe("force-dynamic");
  });

  it("answers an unsigned request 401 without a query, even with a session cookie or a bearer token", async () => {
    expect((await appPublishHandler(post())).status).toBe(401);
    const res = await appPublishHandler(post(undefined, { cookie: "fx_session=abc", authorization: "Bearer fxat_notarealtoken" }));
    expect(res.status).toBe(401);
    expect(JSON.stringify(await res.json())).not.toMatch(/eyJ/);
  });

  it("answers a body over 256 KiB 413 before anything else", async () => {
    expect((await appPublishHandler(post(new Blob([Buffer.alloc(MAX_BODY_BYTES + 10)])))).status).toBe(413);
  });

  it("the runner deps hand the worker's method to the route", () => {
    expect(typeof runnerDeps().leases!.appPublish).toBe("function");
  });
});
