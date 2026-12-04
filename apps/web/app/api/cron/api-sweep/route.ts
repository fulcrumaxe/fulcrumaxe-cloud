import { after } from "next/server";
import type { NextRequest, NextResponse } from "next/server";
import { apiSweepHandler, apiSweepKickHandler, gatedApiSweepDeps } from "./handler";

/** Not under /api/v1 -- see handler.ts's own header for the auth model. D#893: both entry points run with the `developer_api` gate (handler.ts `gatedApiSweepDeps`). */
export async function GET(req: NextRequest): Promise<NextResponse> {
  return apiSweepHandler(req, gatedApiSweepDeps());
}

/** The signed kick sent right after an event is enqueued (packages/webhooks kick.ts); see handler.ts. */
export async function POST(req: NextRequest): Promise<Response> {
  return apiSweepKickHandler(req, {
    cronSecret: process.env.CRON_SECRET ?? "",
    schedule: (work) => after(() => work),
    sweepDeps: gatedApiSweepDeps,
  });
}
