import { NextRequest, NextResponse } from "next/server";
import type { Pool } from "pg";
import { sessionTokenFromCookieHeader } from "@fx/core/src/auth/sessionCookie";
import { recordVerifyRefusal, resolveVerifySession } from "@fx/core/src/auth/verifyRunSession.js";
import { appUserPool, platformOpsPool } from "@fx/api/src/sse/pools.js";
import { applySecurityHeaders } from "./headers";
import { VERIFY_REFUSED_HEADER } from "./verify-step";

/** D#6: where `verifyStep` sends what it refused. Writes it on the run (route names only, never the request's own path) and answers 403. */
export async function verifyRefusedHandler(req: NextRequest, deps?: { pool: Pool; platformOpsPool: Pool }): Promise<NextResponse> {
  const reply = (status: number, code: string, message: string) => applySecurityHeaders(NextResponse.json({ error: { code, message } }, { status }));
  const token = sessionTokenFromCookieHeader(req.headers.get("cookie"));
  const named = req.headers.get(VERIFY_REFUSED_HEADER);
  // Reached only through the middleware's rewrite; on its own this path has nothing to say.
  if (!token || !named) return reply(404, "not_found", "not found");
  const pools = deps ?? { pool: appUserPool(), platformOpsPool: platformOpsPool() };
  const identity = await resolveVerifySession(pools, token);
  if (identity) await recordVerifyRefusal(pools, identity, JSON.parse(named) as { method: string; route: string });
  return reply(403, "verify_refused", "A verification run may not do this.");
}
