import { after } from "next/server";
import type { NextRequest, NextResponse } from "next/server";
import { getWorker } from "../../../../lib/worker";
import { stageResumeSweepHandler, stageResumeSweepKickHandler } from "./handler";
import { cronLog } from "../../../../lib/cronLog";
import { cronSurfaceActive } from "../../../../lib/surfaces/cronSurface";

/** A pass reads a list and starts workflows; it opens no run itself. Well under the 15 minutes between passes. */
export const maxDuration = 60;

/** Not under /api/v1 -- see handler.ts's header for the auth model. */
export async function GET(req: NextRequest): Promise<NextResponse> {
  return stageResumeSweepHandler(req, {
    cronSecret: process.env.CRON_SECRET ?? "",
    getWorker,
    log: cronLog,
    surfaceActive: () => cronSurfaceActive("pipeline"),
  });
}

/** The signed kick sent when something a parked item waited for changes; see handler.ts. */
export async function POST(req: NextRequest): Promise<Response> {
  return stageResumeSweepKickHandler(req, {
    cronSecret: process.env.CRON_SECRET ?? "",
    getWorker,
    log: cronLog,
    surfaceActive: () => cronSurfaceActive("pipeline"),
    schedule: (work) => after(() => work),
  });
}
