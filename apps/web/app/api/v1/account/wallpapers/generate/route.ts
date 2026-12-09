import type { NextRequest } from "next/server";
import { handleApiRequest } from "@fx/api/src/handler.js";
import { appUserPool, platformOpsPool } from "@fx/api/src/sse/pools.js";

/**
 * D#955: `POST /api/v1/account/wallpapers/generate`. The same dispatcher as the `/api/v1` catch-all (so the session, role, limit and error rules are the registry's own,
 * in packages/api/src/routes/wallpapers.ts), in a route file of its own for one reason: one call waits up to 90 seconds on the image model, and the catch-all's
 * 30-second limit is too short. Nothing but POST is exported, so any other method on this path is refused by Next.
 */
export const maxDuration = 120;

export async function POST(req: NextRequest): Promise<Response> {
  return handleApiRequest(req, appUserPool(), platformOpsPool());
}
