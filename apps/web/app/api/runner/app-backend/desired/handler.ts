import type { NextRequest } from "next/server";
import { appBackendDesiredRun } from "@fx/runner-cloud";
import { handleRunnerRequest } from "../../../../../lib/runnerRoutes";

/** Forge FA-11b: POST /api/runner/app-backend/desired. A runner that lists `app_backend_v1` fetches the list of app backends it is to run, and its digest. No session, cookie or token is read. */
export const appBackendDesiredHandler = (req: NextRequest) => handleRunnerRequest(req, appBackendDesiredRun);
