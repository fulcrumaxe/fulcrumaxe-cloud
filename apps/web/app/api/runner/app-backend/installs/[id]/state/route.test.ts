import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { APP_BACKEND_STATE_PATH } from "@fulcrumaxe/runner-protocol";
import { MAX_BODY_BYTES } from "@fx/runner-cloud";
import { appBackendStateHandler } from "./handler";
import * as route from "./route";
import "../../../../../../../test/helpers/allowRunnerGuard";

const ORIGIN = "https://runner.example.test";
const INSTALL = "5a1c3e7f-2b4d-4a6c-9e8f-0a1b2c3d4e5f";

/** Forge FA-11b: the edge of POST /api/runner/app-backend/installs/:id/state. POST only, the runner door (a signature, no session, cookie or token), and the 256 KiB cap; the decisions are in packages/runner-cloud. */
describe("POST /api/runner/app-backend/installs/:id/state", () => {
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

  const post = (payload: string | Blob = JSON.stringify({ state: "running", code: "none" }), headers: Record<string, string> = {}) =>
    new NextRequest(`${ORIGIN}${APP_BACKEND_STATE_PATH(INSTALL)}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: payload });

  it("exports POST only, on the node runtime, never cached", async () => {
    expect(Object.keys(route).sort()).toEqual(["POST", "dynamic", "runtime"]);
    expect(route.runtime).toBe("nodejs");
    expect(route.dynamic).toBe("force-dynamic");
    expect((await route.POST(post(), { params: Promise.resolve({ id: INSTALL }) })).status).toBe(401);
  });

  it("answers an unsigned request 401 without a query, even with a session cookie or a bearer token, and whatever the id", async () => {
    expect((await appBackendStateHandler(post(), INSTALL)).status).toBe(401);
    expect((await appBackendStateHandler(post(), "not-an-id")).status).toBe(401);
    expect((await appBackendStateHandler(post(undefined, { cookie: "fx_session=abc", authorization: "Bearer fxat_notarealtoken" }), INSTALL)).status).toBe(401);
  });

  it("answers a body over 256 KiB 413 before anything else", async () => {
    expect((await appBackendStateHandler(post(new Blob([Buffer.alloc(MAX_BODY_BYTES + 10)])), INSTALL)).status).toBe(413);
  });
});
