import type { NextRequest } from "next/server";
import { handleApiRequest } from "@fx/api/src/handler.js";
import { appUserPool, platformOpsPool } from "@fx/api/src/sse/pools.js";

/**
 * D#31 API-3a follow-up: `GET /api/v1/runs/export`. The same dispatcher as the `/api/v1` catch-all (so the
 * session, role and error rules are the registry's own, in packages/api/src/routes/runs.ts), in a route file of
 * its own for one reason: the body is streamed up to 10,000 rows, and the catch-all's 30-second limit is too short.
 * Nothing but GET is exported, so any other method on this path is refused by Next.
 */
export const maxDuration = 300;

export async function GET(req: NextRequest): Promise<Response> {
  return handleApiRequest(req, appUserPool(), platformOpsPool());
}
