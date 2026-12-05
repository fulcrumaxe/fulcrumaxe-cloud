import type { NextRequest } from "next/server";
import { appBackendSecretsRun } from "@fx/runner-cloud";
import { handleRunnerRequest } from "../../../../../../../lib/runnerRoutes";

/** Forge FA-11b: POST /api/runner/app-backend/jobs/:job_id/secrets. The runner holding a delivered app backend start job pulls the values of the secrets it names. No session, cookie or token is read. */
export const appBackendSecretsHandler = (req: NextRequest, jobId: string) => handleRunnerRequest(req, (deps, request) => appBackendSecretsRun(deps, request, jobId));
