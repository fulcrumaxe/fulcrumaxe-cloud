import type { NextRequest } from "next/server";
import { appBackendStateRun } from "@fx/runner-cloud";
import { handleRunnerRequest } from "../../../../../../../lib/runnerRoutes";

/** Forge FA-11b: POST /api/runner/app-backend/installs/:id/state. The runner an install is assigned to reports its state (a closed state and a closed code). No session, cookie or token is read. */
export const appBackendStateHandler = (req: NextRequest, installId: string) => handleRunnerRequest(req, (deps, request) => appBackendStateRun(deps, request, installId));
