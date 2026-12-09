import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { NextRequest } from "next/server";
import { SESSION_COOKIE_NAME, signSession } from "@fx/core/src/auth/session";
import { setPendingHooks } from "@fx/core/src/pendingWork";
import { VercelConnectionError, type KekSource, type VercelOAuthExchange } from "@fx/model-connection";
import { vercelCallbackHandler, type VercelCallbackDeps } from "./handler";

const complete = vi.hoisted(() => vi.fn());
vi.mock("@fx/model-connection", async (importOriginal) => ({ ...(await importOriginal<typeof import("@fx/model-connection")>()), completeVercelOAuth: complete }));

/** AR-06: the route layer only. The state, PKCE and sealing rules are in packages/model-connection's tests, against Postgres. */
const SESSION_ENV = { FX_SESSION_SECRET: "s".repeat(32) } as unknown as NodeJS.ProcessEnv;
const accountId = randomUUID();
const userId = randomUUID();
const sessionPool = {
  connect: async () => ({
    query: async (sql: string) => (/session_epoch/.test(sql) || sql === "BEGIN" || sql === "COMMIT" ? { rows: sql.startsWith("SELECT") ? [{ session_epoch: 0, revoked: false }] : [] } : { rows: [] }),
    release() {},
  }),
} as unknown as Pool;
const exchange = {} as VercelOAuthExchange;
const deps = (over: Partial<VercelCallbackDeps> = {}): VercelCallbackDeps => ({ platformOpsPool: sessionPool, appUserPool: {} as Pool, kek: {} as KekSource, exchange, ...over });

async function call(query: Record<string, string>, opts: { session?: boolean } = {}, d = deps()) {
  const url = new URL("https://example.test/api/vercel-connection/callback");
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const headers: Record<string, string> = {};
  if (opts.session !== false) headers.cookie = `${SESSION_COOKIE_NAME}=${await signSession({ userId, accountId }, SESSION_ENV)}`;
  return vercelCallbackHandler(new NextRequest(url, { headers }), d);
}

beforeEach(() => {
  process.env.FX_SESSION_SECRET = SESSION_ENV.FX_SESSION_SECRET;
  complete.mockReset();
  setPendingHooks({ store: { get: async () => null, set: async () => undefined, delete: async () => undefined } });
});
afterEach(() => {
  delete process.env.FX_SESSION_SECRET;
  setPendingHooks(null);
  vi.restoreAllMocks();
});

describe("GET /api/vercel-connection/callback", () => {
  it("connects for the signed-in person and answers a 302 to a fixed path, echoing nothing from the query", async () => {
    complete.mockResolvedValue({});
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const res = await call({ code: "SECRETCODE", state: "SECRETSTATE" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/?vercel=connected");
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0]![0]).toMatchObject({ principal: { accountId, userId }, exchange });
    expect(complete.mock.calls[0]![1]).toEqual({ state: "SECRETSTATE", code: "SECRETCODE" });
    expect(info.mock.calls.flat().join(" ")).toBe("vercel sign-in callback: outcome=connected");
  });

  it("no session: nothing is exchanged", async () => {
    const res = await call({ code: "c", state: "s" }, { session: false });
    expect(res.headers.get("location")).toBe("/?vercel=failed");
    expect(complete).not.toHaveBeenCalled();
  });

  it("the sign-in client not set up: not_set_up, nothing is exchanged", async () => {
    const res = await call({ code: "c", state: "s" }, {}, deps({ exchange: null }));
    expect(res.headers.get("location")).toBe("/?vercel=not_set_up");
    expect(complete).not.toHaveBeenCalled();
  });

  it("Vercel answering with an error (cancelled), or a callback without a code or state: nothing is exchanged", async () => {
    expect((await call({ error: "access_denied", state: "s" })).headers.get("location")).toBe("/?vercel=denied");
    expect((await call({ state: "s" })).headers.get("location")).toBe("/?vercel=failed");
    expect((await call({ code: "c" })).headers.get("location")).toBe("/?vercel=failed");
    expect(complete).not.toHaveBeenCalled();
  });

  it.each([
    ["oauth_state_invalid", "failed"],
    ["oauth_exchange_failed", "failed"],
    ["provider_unreachable", "unreachable"],
  ] as const)("a %s refusal answers %s", async (code, outcome) => {
    complete.mockRejectedValue(new VercelConnectionError(code));
    const res = await call({ code: "c", state: "s" });
    expect(res.headers.get("location")).toBe(`/?vercel=${outcome}`);
  });

  it("an unexpected failure is reported without its text and answers failed", async () => {
    complete.mockRejectedValue(new Error("boom with vcp_secretvalue inside"));
    const lines: string[] = [];
    vi.spyOn(console, "info").mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
    const res = await call({ code: "c", state: "s" });
    expect(res.headers.get("location")).toBe("/?vercel=failed");
    expect(lines.join("\n")).not.toContain("vcp_secretvalue");
  });
});
