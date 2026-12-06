import type { NextRequest, NextResponse } from "next/server";
import { appTicketHandler } from "../../../../lib/usercontent/ticket-route";
import { defaultAuthDeps } from "../../auth/_lib/deps";

export const dynamic = "force-dynamic";

/** Forge FA-04: a short-lived load ticket for one of the signed-in account's installs (see lib/usercontent/ticket-route.ts). POST only. */
export async function POST(req: NextRequest): Promise<NextResponse> {
  return appTicketHandler(req, { ...defaultAuthDeps(), surface: "apps" });
}
