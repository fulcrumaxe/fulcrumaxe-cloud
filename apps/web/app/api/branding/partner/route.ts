import type { NextRequest, NextResponse } from "next/server";
import { lazyHostResolver } from "../../../../lib/partners/hostResolver";
import { partnerBrandingResponse } from "./handler";
import { refuseEnvWithoutSurface } from "../../../../lib/surfaces/routeGates";

/**
 * Dynamic on purpose: the answer depends on the request's Host. The static `../route.ts` is unchanged and serves our own hosts.
 * D#893: while the `partners` surface is off for the environment (nobody signs in here, so there is no account to ask), no host is a partner host and the route answers 404 `surface_off`.
 */
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest): Promise<NextResponse> {
  return (await refuseEnvWithoutSurface({ surface: "partners" })) ?? partnerBrandingResponse(req.headers.get("host"), process.env, lazyHostResolver);
}
