import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const resolveActiveSession = vi.fn();
vi.mock("../lib/shell/session-guard", () => ({ resolveActiveSession: (...a: unknown[]) => resolveActiveSession(...a), applyRefreshedSessionCookie: (r: unknown) => r }));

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
const run = (body: string, owner: string | null, env = ENV) => {
  resolveActiveSession.mockResolvedValue({ session: { accountId: ME }, refreshedToken: null });
  const query = vi.fn(async () => ({ rows: owner ? [{ account_id: owner, bundle_sha256: HASH }] : [] }));
  return appTicketHandler(post(body), { platformOpsPool: {} as never, appUserPool: { query } as never, env, now: () => NOW });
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
    for (const r of refused) expect([r.status, await r.text()]).toEqual([404, ""]);
    resolveActiveSession.mockResolvedValue(null);
    const none = await appTicketHandler(post("{}"), { platformOpsPool: {} as never, appUserPool: {} as never, env: ENV });
    expect([none.status, await none.text()]).toEqual([401, ""]);
  });

  it("is off, with the same 404, when the apps domain or the secret is not set", async () => {
    for (const env of [{ ...ENV, FX_USERCONTENT_DOMAIN: "" }, { ...ENV, FX_SESSION_SECRET: "" }] as NodeJS.ProcessEnv[]) expect((await run(JSON.stringify({ install_id: INSTALL }), ME, env)).status).toBe(404);
  });
});
