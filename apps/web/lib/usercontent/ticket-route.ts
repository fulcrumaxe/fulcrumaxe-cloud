import type { Pool } from "pg";
import { NextResponse, type NextRequest } from "next/server";
import { getSurfaces, surfaceFlags, type SurfaceSnapshot } from "@fx/features/src/surfaceRead";
import type { SurfaceKey } from "@fx/features/src/surfaces";
import { SURFACE_OFF_MESSAGE } from "../surfaces/routeGates";
import { applyNoStore, applySecurityHeaders } from "../shell/headers";
import { applyRefreshedSessionCookie, resolveActiveSession } from "../shell/session-guard";
import { usercontentConfig } from "./config";
import { mintTicket } from "./ticket";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface TicketRouteDeps {
  platformOpsPool: Pool;
  appUserPool: Pool;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** The surface this route belongs to; the route file names it. With it off for the signed-in account the answer is 404 `surface_off` before anything is signed. */
  surface: SurfaceKey;
  /** The surface read for one account; defaults to the fallback-safe `getSurfaces` (never "all on"). Tests pass a stub. */
  readSurfaces?: (pool: Pool, accountId: string) => Promise<SurfaceSnapshot>;
}

const reply = (status: number, body: unknown = null): NextResponse =>
  applySecurityHeaders(applyNoStore(body === null ? new NextResponse(null, { status }) : NextResponse.json(body, { status })));

/**
 * POST /api/shell/app-ticket {install_id}: with the apps surface off for the account, 404 `surface_off` and nothing is signed; otherwise a load ticket for one install of the SIGNED-IN account (session cookie only; no token principal). The install's
 * account comes from the same resolver the usercontent host uses, and is compared here, never returned. An install that is not this account's, does not exist,
 * is uninstalled, or has no approved version answers the same 404 (a guessed id learns nothing); a signed-out caller gets the empty 401 of the other shell routes.
 */
export async function appTicketHandler(req: NextRequest, deps: TicketRouteDeps): Promise<NextResponse> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const resolved = await resolveActiveSession(req, { platformOpsPool: deps.platformOpsPool }, { env, now });
  if (!resolved) return reply(401);
  const respond = (status: number, body?: unknown) => applyRefreshedSessionCookie(reply(status, body), resolved.refreshedToken);
  const snapshot = await (deps.readSurfaces ?? getSurfaces)(deps.appUserPool, resolved.session.accountId);
  if (surfaceFlags(snapshot)[deps.surface] !== true) return respond(404, { error: { code: "surface_off", message: SURFACE_OFF_MESSAGE } });
  const secret = env.FX_SESSION_SECRET;
  if (!usercontentConfig(env) || !secret) return respond(404);
  const text = await req.text();
  let install: unknown;
  try {
    install = text.length <= 200 ? (JSON.parse(text) as { install_id?: unknown }).install_id : undefined;
  } catch {
    // fx-swallow-ok: a body that is not JSON is the same refusal as a missing install id
    install = undefined;
  }
  if (typeof install !== "string" || !UUID.test(install)) return respond(404);
  const id = install.toLowerCase();
  const { rows } = await deps.appUserPool.query<{ account_id: string; bundle_sha256: string }>(`SELECT account_id, bundle_sha256 FROM app_usercontent_resolve($1::uuid) LIMIT 1`, [id]);
  const row = rows[0];
  if (!row || row.account_id !== resolved.session.accountId) return respond(404);
  const { ticket, expiresAt } = mintTicket(secret, id, row.bundle_sha256, now());
  return respond(200, { ticket, expires_at: expiresAt, bundle_sha256: row.bundle_sha256 });
}
