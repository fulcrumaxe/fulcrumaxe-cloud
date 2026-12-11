import type { NextRequest } from "next/server";
import { memorySyncRun } from "@fx/runner-cloud";
import { handleRunnerRequest, withSurface } from "../../../../lib/runnerRoutes";

/** D#601 memory sync: POST sends the memory files a runner found on its machine, GET answers the approved memories of its placed project. No session, cookie or token is read. */
export const memorySyncHandler = (req: NextRequest) => handleRunnerRequest(req, memorySyncRun, withSurface("memory"));
