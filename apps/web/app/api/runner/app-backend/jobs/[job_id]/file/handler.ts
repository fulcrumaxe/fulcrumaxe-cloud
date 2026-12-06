import type { NextRequest } from "next/server";
import { appBackendFileRun } from "@fx/runner-cloud";
import { handleRunnerRequest } from "../../../../../../../lib/runnerRoutes";

/** Forge FA-11b: POST /api/runner/app-backend/jobs/:job_id/file. The runner holding a delivered app backend start job reads one of the files it lists, as raw bytes. No session, cookie or token is read. */
export const appBackendFileHandler = (req: NextRequest, jobId: string) => handleRunnerRequest(req, (deps, request) => appBackendFileRun(deps, request, jobId));
