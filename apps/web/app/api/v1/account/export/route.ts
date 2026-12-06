import type { NextRequest } from "next/server";
import { handleApiRequest } from "@fx/api/src/handler.js";
import { appUserPool, platformOpsPool } from "@fx/api/src/sse/pools.js";

/**
 * PH-3.13 H6a: `POST /api/v1/account/export`. The same dispatcher as the `/api/v1` catch-all (so the session, role and error rules are the
 * registry's own, in packages/api/src/routes/accountExport.ts), in a route file of its own for one reason: the file is streamed, and the
 * catch-all's 30-second limit is too short for a large account. Nothing but POST is exported, so any other method on this path is refused by Next.
 */
export const maxDuration = 300;

export async function POST(req: NextRequest): Promise<Response> {
  return handleApiRequest(req, appUserPool(), platformOpsPool());
}
