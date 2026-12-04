import type { NextRequest, NextResponse } from "next/server";
import { productionVercelEnvSource } from "../../../../lib/setupRequestEnvSource";
import { getWorker } from "../../../../lib/worker";
import { computeParityForJob } from "../../../../lib/planeParityCompute";
import { computeTwinParityForJob } from "../../../../lib/twinParityCompute";
import { twinSweepPorts } from "../../../../lib/twinSweepPorts";
import { readRepoFileForImport } from "../../../../lib/github/planSource";
import { liveInstallationTokens } from "@fx/github";
import { setupRequestCheckHandler } from "./handler";
import { cronLog } from "../../../../lib/cronLog";
import { cronSurfaceActive } from "../../../../lib/surfaces/cronSurface";

/** A pass starts checks for 40 seconds at most (checkSweep.ts), well under the minute until the cron fires again. */
export const maxDuration = 60; // handler.ts TICK_BUDGET_MS: the parity pass starts no check that cannot finish inside it

/**
 * Not under /api/v1 -- see handler.ts's header for the auth model. The provider source is lib/setupRequestEnvSource.ts: the account's own sealed Vercel token (D#598 P8d-2); an account without a
 * connection gets "unavailable", so a request with an env-var check is told the platform cannot check it and is
 * resumed by Mark done.
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  return setupRequestCheckHandler(req, {
    cronSecret: process.env.CRON_SECRET ?? "",
    getWorker,
    envSource: productionVercelEnvSource,
    planeParity: computeParityForJob,
    twin: { compute: computeTwinParityForJob, ports: twinSweepPorts },
    repoFiles: { read: readRepoFileForImport, liveSecrets: () => liveInstallationTokens() },
    log: cronLog,
    surfaceActive: () => cronSurfaceActive("pipeline"),
  });
}
