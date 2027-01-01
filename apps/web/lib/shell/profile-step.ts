import { NextRequest, NextResponse } from "next/server";
import { CRONS } from "@fx/features/src/surfaceClassification";
import { deployProfile } from "@fx/features/src/surfaces";
import { machinesAllowsRequest } from "@fx/features/src/machinesProfile";
import { machinesErrorPage, wantsPage } from "./error-page";

/**
 * D#6: the first middleware step. In the machines profile every request that is not on the closed list (`machinesProfile.ts`) is answered here, the
 * way a switched-off surface answers: 404 `surface_off`, and for a scheduled cron a 200 that says it was skipped. Nothing behind it runs. With the
 * profile unset it does nothing.
 */
export function profileStep(req: NextRequest): NextResponse | void {
  if (deployProfile() !== "machines") return;
  const { pathname } = req.nextUrl;
  if (machinesAllowsRequest(req.method, pathname)) return;
  const cron = /^\/api\/cron\/([^/]+)$/.exec(pathname)?.[1];
  if (cron !== undefined && Object.hasOwn(CRONS, cron)) return NextResponse.json({ skipped: true, reason: "surface_off" }, { status: 200 });
  if (!pathname.startsWith("/api/") && wantsPage(req)) return machinesErrorPage(404, "There is no page at this address.");
  return NextResponse.json({ error: { code: "surface_off",message: "This feature is not part of your workspace yet." } }, { status: 404, headers: { "cache-control": "no-store" } });
}
