import type { NextRequest } from "next/server";
import { appPublishRun } from "@fx/runner-cloud";
import { handleRunnerRequest, withSurface } from "../../../../lib/runnerRoutes";

/** D#473 FA-10b2: POST /api/runner/app-publish. A runner publishes an app folder of a connected repository at an exact commit as a pending version. No session, cookie or token is read. */
export const appPublishHandler = (req: NextRequest) => handleRunnerRequest(req, appPublishRun, withSurface("apps"));
