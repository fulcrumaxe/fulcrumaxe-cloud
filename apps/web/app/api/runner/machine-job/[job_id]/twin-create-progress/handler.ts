import type { NextRequest } from "next/server";
import { twinCreateProgressRun } from "@fx/runner-cloud";
import { handleRunnerRequest } from "../../../../../../lib/runnerRoutes";

/** D#845: POST /api/runner/machine-job/:job_id/twin-create-progress. The runner making a private twin reports one step of it. No session, cookie or token is read. */
export const twinCreateProgressHandler = (req: NextRequest, jobId: string) => handleRunnerRequest(req, (deps, request) => twinCreateProgressRun(deps, request, jobId));
