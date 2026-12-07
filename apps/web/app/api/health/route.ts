import type { NextRequest, NextResponse } from "next/server";
import { healthResponse, isOperator } from "./handler";

/** Read at request time: a static route would judge the build's environment, not the running one. */
export const dynamic = "force-dynamic";

// PH-3.4: every caller gets the dependency verdicts (cached for 30 s and single-flight, see lib/dependencyHealth.ts), so the handler is asynchronous for all of them.
// The operator's request also reads one platform table for `engine_release_unset`, and with `?cron=1` the cron ages as well.
export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = req.headers.get("authorization");
  const dependencies = await import("../../../lib/dependencyHealth").then((m) => m.readDependencyHealth(process.env));
  // CRON-OBS-1: `?cron=1` from the operator adds the per-sweep cron ages (the cache and the database are read only then). D#845 ON-8b: any operator call also names `engine_release_unset`
  // when no engine release is published. Any other caller asking for either gets the ordinary answer.
  if (isOperator(auth, process.env.CRON_SECRET)) {
    const wantCron = req.nextUrl.searchParams.get("cron") === "1";
    const [cron, unset, prices, surfaces] = await Promise.all([wantCron ? import("../../../lib/cronLiveness").then((m) => m.readCronLiveness()) : undefined, import("../../../lib/engineReleaseUnset").then((e) => e.readEngineReleaseUnset()), import("../../../lib/planPriceMismatch").then((m) => m.readPlanPriceMismatch(process.env)), import("../../../lib/surfacesHealth").then((m) => m.readSurfaceFlags())]);
    return healthResponse(process.env, auth, Date.now(), cron, unset, prices.mismatched, prices.unverified, prices.paymentLinks, prices.paymentLinksUnverified, surfaces, dependencies);
  }
  return healthResponse(process.env, auth, Date.now(), undefined, false, [], [], [], false, undefined, dependencies);
}
