import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { resolveSurfaces, type SurfaceKey } from "@fx/features/src/surfaces";
import type { SurfaceSnapshot } from "@fx/features/src/surfaceRead";

const resolveActiveSession = vi.fn();
vi.mock("../lib/shell/session-guard", () => ({ resolveActiveSession: (...a: unknown[]) => resolveActiveSession(...a), applyRefreshedSessionCookie: (r: unknown) => r }));

const mintSpy = vi.fn();
vi.mock("../lib/usercontent/ticket", async (orig) => {
  const real = await orig<typeof import("../lib/usercontent/ticket")>();
  return { ...real, mintTicket: (...a: Parameters<typeof real.mintTicket>) => (mintSpy(...a), real.mintTicket(...a)) };
});

const { appTicketHandler } = await import("../lib/usercontent/ticket-route");
const { verifyTicket } = await import("../lib/usercontent/ticket");

/** Forge FA-04: the route the shell asks for a load ticket. */
const ENV = { FX_SESSION_SECRET: "s".repeat(32), FX_USERCONTENT_DOMAIN: "apps.usercontent-fake.test", FX_APP_ORIGIN: "https://cloud.example.test" } as unknown as NodeJS.ProcessEnv;
const ME = "c1c1c1c1-2222-4333-8444-555566667777";
const OTHER = "e1e1e1e1-2222-4333-8444-555566667777";
const INSTALL = "0b6a1c5e-1111-4222-8333-444455556666";
const HASH = "a".repeat(64);
const NOW = 1_700_000_000_000;

const post = (body: string) => new NextRequest("https://cloud.example.test/api/shell/app-ticket", { method: "POST", body });
const snapshotWith = (on: SurfaceKey[]) => async (): Promise<SurfaceSnapshot> => ({ surfaces: resolveSurfaces({ deployEnv: "production", environmentRows: (["apps"] as SurfaceKey[]).map((surfaceKey) => ({ surfaceKey, state: on.includes(surfaceKey) ? ("on" as const) : ("off" as const) })) }), fallback: false });
const run = (body: string, owner: string | null, env = ENV, on: SurfaceKey[] = ["apps"]) => {
  resolveActiveSession.mockResolvedValue({ session: { accountId: ME }, refreshedToken: null });
  const query = vi.fn(async () => ({ rows: owner ? [{ account_id: owner, bundle_sha256: HASH }] : [] }));
  return appTicketHandler(post(body), { platformOpsPool: {} as never, appUserPool: { query } as never, env, now: () => NOW, surface: "apps", readSurfaces: snapshotWith(on) });
};

describe("FA-04: POST /api/shell/app-ticket", () => {
  it("mints a ticket for the signed-in account's own install, and the host accepts it for that install and hash only", async () => {
    const res = await run(JSON.stringify({ install_id: INSTALL }), ME);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ticket: string };
    expect(Object.keys(body).sort()).toEqual(["bundle_sha256", "expires_at", "ticket"]);
    expect(JSON.stringify(body)).not.toContain(ME);
    expect(verifyTicket(ENV.FX_SESSION_SECRET, body.ticket, INSTALL, HASH, NOW)).toBe(true);
    expect(verifyTicket(ENV.FX_SESSION_SECRET, body.ticket, OTHER, HASH, NOW)).toBe(false);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("answers one 404 for another account's install, an unknown or uninstalled one, a bad id and a bad body, and an empty 401 with no session", async () => {
    const refused = [await run(JSON.stringify({ install_id: INSTALL }), OTHER), await run(JSON.stringify({ install_id: INSTALL }), null), await run(JSON.stringify({ install_id: "nope" }), ME), await run("not json", ME), await run("{}", ME), await run("x".repeat(500), ME)];
    for (const r of refused) expect([r.status, await r.json()]).toEqual([404, { error: { code: "app_not_installed", message: "This app is not installed." } }]);
    resolveActiveSession.mockResolvedValue(null);
    const none = await appTicketHandler(post("{}"), { platformOpsPool: {} as never, appUserPool: {} as never, env: ENV, surface: "apps", readSurfaces: snapshotWith(["apps"]) });
    expect([none.status, await none.text()]).toEqual([401, ""]);
  });

  it("is off, as 409 app_not_configured, when the apps domain or the secret is not set", async () => {
    for (const env of [{ ...ENV, FX_USERCONTENT_DOMAIN: "" }, { ...ENV, FX_SESSION_SECRET: "" }] as NodeJS.ProcessEnv[]) {
      const res = await run(JSON.stringify({ install_id: INSTALL }), ME, env);
      expect([res.status, ((await res.json()) as { error: { code: string } }).error.code]).toEqual([409, "app_not_configured"]);
    }
  });

  it("a taken-down install answers 410 app_taken_down and signs nothing; with the flag clear it mints (the path is tested by injection until FA-18 sets the flag)", async () => {
    mintSpy.mockClear();
    const call = (down: boolean) => {
      resolveActiveSession.mockResolvedValue({ session: { accountId: ME }, refreshedToken: null });
      const query = vi.fn(async () => ({ rows: [{ account_id: ME, bundle_sha256: HASH }] }));
      return appTicketHandler(post(JSON.stringify({ install_id: INSTALL })), { platformOpsPool: {} as never, appUserPool: { query } as never, env: ENV, now: () => NOW, surface: "apps", readSurfaces: snapshotWith(["apps"]), isTakenDown: async (id, acct) => down && id === INSTALL && acct === ME });
    };
    const res = await call(true);
    expect([res.status, await res.json()]).toEqual([410, { error: { code: "app_taken_down", message: "This app was taken down." } }]);
    expect(mintSpy).not.toHaveBeenCalled();
    expect((await call(false)).status).toBe(200);
  });

  it("with the apps surface off the answer is 404 surface_off and nothing is signed; with it on the route mints as before", async () => {
    mintSpy.mockClear();
    const off = await run(JSON.stringify({ install_id: INSTALL }), ME, ENV, []);
    expect(off.status).toBe(404);
    expect(await off.json()).toEqual({ error: { code: "surface_off", message: "This feature is not part of your workspace yet." } });
    expect(mintSpy).not.toHaveBeenCalled();
    expect((await run(JSON.stringify({ install_id: INSTALL }), ME, ENV, ["apps"])).status).toBe(200);
    expect(mintSpy).toHaveBeenCalledTimes(1);
  });

  it("a signed-out caller still gets the empty 401, whatever the surface", async () => {
    resolveActiveSession.mockResolvedValue(null);
    const none = await appTicketHandler(post("{}"), { platformOpsPool: {} as never, appUserPool: {} as never, env: ENV, surface: "apps", readSurfaces: snapshotWith([]) });
    expect([none.status, await none.text()]).toEqual([401, ""]);
  });
});
