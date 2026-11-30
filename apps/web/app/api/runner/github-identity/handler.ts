import type { NextRequest } from "next/server";
import { githubIdentityReportRun } from "@fx/runner-cloud";
import { handleRunnerRequest } from "../../../../lib/runnerRoutes";

/** D#845 ON-19b1: POST /api/runner/github-identity. The runner reports the GitHub account signed in on its machine (id, login, scope names); no session, cookie or token is read. */
export const githubIdentityHandler = (req: NextRequest) => handleRunnerRequest(req, githubIdentityReportRun);
