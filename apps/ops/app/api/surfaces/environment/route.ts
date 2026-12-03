import type { NextRequest, NextResponse } from "next/server";
import { handleSurfaceChange } from "../../../../lib/surfaceHandler";

export const dynamic = "force-dynamic";

/** Sets or clears one environment-level surface setting; a reason is required (see lib/surfaceHandler.ts). */
export function POST(req: NextRequest): Promise<NextResponse> {
  return handleSurfaceChange(req, "environment", "/api/surfaces/environment");
}
