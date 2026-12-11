import type { NextRequest } from "next/server";
import { setupLayoutStateRun } from "@fx/runner-cloud";
import { SESSION_LIMITS } from "@fx/api/src/ratelimit/session.js";
import { handleSessionRequest } from "../../../../../../lib/runnerRoutes";

/** Bug 7: GET /api/v1/setups/:id/layout. An owner or admin, signed in with a session (no API token, no runner signature): what the repository holds of the plan's files and the engine's install marker, read fresh from GitHub. */
export const layoutStateHandler = (req: NextRequest, setupId: string) => handleSessionRequest(req, (deps, principal) => setupLayoutStateRun(deps, principal, setupId), { json: false, limit: SESSION_LIMITS.setupInstallSummaryRead });
