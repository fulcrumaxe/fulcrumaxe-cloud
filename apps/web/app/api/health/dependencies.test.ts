import net, { type AddressInfo } from "node:net";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEPENDENCY_NAMES, resetDependencyHealth } from "../../../lib/dependencyHealth";
import { GET } from "./route";

/** PH-3.4 at the route: what an anonymous caller and the operator see, through the real driver and the real fetch against local ports. */

// Built at runtime so the secret scanner does not read these fabricated values as real keys.
const CANARY = ["canary", "5b1d77", "route-do-not-leak"].join("-");
const OPERATOR_SECRET = `operator-${CANARY}-0123456789abcdef`;
const bearer = `Bearer ${OPERATOR_SECRET}`;

type Body = { ok: boolean; config: string; dependencies: Array<{ name: string; ok: boolean; reason: string }> } & Record<string, unknown>;
const call = async (auth?: string): Promise<{ status: number; body: Body; text: string }> => {
  const res = await GET(new NextRequest("http://localhost/api/health", auth ? { headers: { authorization: auth } } : {}));
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text) as Body, text };
};

describe("GET /api/health dependencies", () => {
  beforeEach(() => {
    resetDependencyHealth();
    vi.stubEnv("FX_DEPLOY_ENV", "");
    vi.stubEnv("FX_DEPLOY_KIND", "");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("CRON_SECRET", OPERATOR_SECRET);
    vi.stubEnv("DATABASE_URL_PLATFORM_OPS", "");
    vi.stubEnv("STRIPE_SECRET_KEY", "");
    vi.stubEnv("STRIPE_RECONCILE_KEY", "");
    vi.stubEnv("FX_GATEWAY_HEALTH_URL", "");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("gives an anonymous caller and the operator the same dependency list, and the operator the detail on top", async () => {
    const anonymous = await call();
    const operator = await call(bearer);
    expect(anonymous.status).toBe(200);
    expect(operator.status).toBe(200);
    expect(anonymous.body.dependencies.map((d) => d.name)).toEqual([...DEPENDENCY_NAMES]);
    expect(anonymous.body.dependencies.every((d) => d.ok && d.reason === "unconfigured")).toBe(true);
    expect(operator.body.dependencies).toEqual(anonymous.body.dependencies);
    expect(anonymous.body).not.toHaveProperty("missing");
    expect(anonymous.body).not.toHaveProperty("deploy_kind");
    expect(operator.body).toHaveProperty("missing");
    expect(operator.body).toHaveProperty("deploy_kind");
    expect(anonymous.text).not.toContain(OPERATOR_SECRET);
    expect(operator.text).not.toContain(OPERATOR_SECRET);
  });

  it("a wrong bearer gets the anonymous body", async () => {
    const wrong = await call("Bearer not-the-secret");
    expect(wrong.body).not.toHaveProperty("deploy_kind");
    expect(wrong.body.dependencies).toHaveLength(DEPENDENCY_NAMES.length);
  });

  it("the drill: a dead FX_GATEWAY_HEALTH_URL turns health red under model_gateway_reachable", async () => {
    vi.stubEnv("FX_GATEWAY_HEALTH_URL", "https://127.0.0.1:1/v1/models");
    const res = await call();
    expect(res.status).toBe(503);
    expect(res.body.ok).toBe(false);
    expect(res.body.dependencies.filter((d) => !d.ok)).toEqual([{ name: "model_gateway_reachable", ok: false, reason: "unreachable" }]);
    expect(res.text).not.toContain("127.0.0.1");
  });

  it("50 concurrent anonymous requests with the database down make one connection attempt, answer 503, and name the database", async () => {
    let connections = 0;
    const server = net.createServer((socket) => {
      connections++;
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      vi.stubEnv("DATABASE_URL_PLATFORM_OPS", `postgres://ops:${CANARY}@127.0.0.1:${(server.address() as AddressInfo).port}/app`);
      const results = await Promise.all(Array.from({ length: 50 }, () => call()));
      for (const r of results) {
        expect(r.status).toBe(503);
        expect(r.body.dependencies.find((d) => d.name === "database")).toEqual({ name: "database", ok: false, reason: "unreachable" });
        expect(r.text).not.toContain(CANARY);
        expect(r.text).not.toContain("postgres://");
      }
      expect(connections).toBe(1);
      // Within the 30 s window the answer is reused: still one attempt.
      await call();
      expect(connections).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
