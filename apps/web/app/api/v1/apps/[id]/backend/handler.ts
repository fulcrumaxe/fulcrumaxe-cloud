import type { NextRequest } from "next/server";
import { issueAppBackendJob, type AppBackendAction } from "@fx/runner-cloud";
import { SESSION_LIMITS } from "@fx/api/src/ratelimit/session.js";
import { handleSessionRequest } from "../../../../../../lib/runnerRoutes";

/** Forge FA-11a: POST /api/v1/apps/:id/backend/{start,stop,delete}. An owner or admin, signed in with a session (no API token), asks for the app backend job; the rules are in `issueAppBackendJob`. A start's body names the machine. */
export const appBackendHandler = (req: NextRequest, appId: string, action: AppBackendAction) =>
  handleSessionRequest(req, (deps, principal, body) => issueAppBackendJob(deps, principal, appId, action, body), { json: action === "start", limit: SESSION_LIMITS.setupHostWrite });
