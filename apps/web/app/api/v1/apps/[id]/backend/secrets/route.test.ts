import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import * as secrets from "./route";
import * as machines from "../machines/route";
import * as status from "../route";

const ORIGIN = "https://app.example.test";
const APP = "0f8a4c2e-9d1b-4e7a-8c35-6a1f2b3c4d5e";

/** Forge FA-16a: the edge of the install routes. Secrets: POST and GET; machines: GET; a session is required for each (no cookie, a bearer token and a runner signature are all 401). The statuses past the session are in the runner-cloud pg suite. */
describe("/api/v1/apps/:id/backend/{secrets,machines}", () => {
  const KEYS = ["DATABASE_URL_PLATFORM_OPS", "DATABASE_URL_APP_USER", "FX_APP_ORIGIN"] as const;
  const saved = KEYS.map((key) => [key, process.env[key]] as const);
  beforeAll(() => {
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
  const req = (path: string, method: string, headers: Record<string, string> = {}) => new NextRequest(`${ORIGIN}/api/v1/apps/${APP}/backend${path === "" ? "" : "/" + path}`, { method, headers, ...(method === "POST" ? { body: JSON.stringify({ name: "X", value: "y" }) } : {}) });
  const ctx = { params: Promise.resolve({ id: APP }) };

  it("exports the right methods, on the node runtime, never cached", () => {
    expect(Object.keys(secrets).sort()).toEqual(["GET", "POST", "dynamic", "runtime"]);
    expect(Object.keys(machines).sort()).toEqual(["GET", "dynamic", "runtime"]);
    expect(Object.keys(status).sort()).toEqual(["GET", "dynamic", "runtime"]);
    for (const r of [secrets, machines, status]) {
      expect(r.runtime).toBe("nodejs");
      expect(r.dynamic).toBe("force-dynamic");
    }
  });

  it("answers 401 without a session, even with an API token or a runner signature", async () => {
    for (const headers of [{} as Record<string, string>, { authorization: "Bearer fxat_notarealtoken" }, { "signature-input": 'sig1=();keyid="x"', signature: "sig1=:AAAA:" }]) {
      expect((await secrets.POST(req("secrets", "POST", headers), ctx)).status).toBe(401);
      expect((await secrets.GET(req("secrets", "GET", headers), ctx)).status).toBe(401);
      expect((await machines.GET(req("machines", "GET", headers), ctx)).status).toBe(401);
      expect((await status.GET(req("", "GET", headers), ctx)).status).toBe(401);
    }
  });
});
