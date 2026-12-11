import type { NextRequest } from "next/server";
import { adoptExistingEngine } from "@fx/runner-cloud";
import { SESSION_LIMITS } from "@fx/api/src/ratelimit/session.js";
import { handleSessionRequest } from "../../../../../../lib/runnerRoutes";

/** Bug 7: POST /api/v1/setups/:id/adopt-engine. An owner or admin, signed in with a session (no API token): finishes the setup with the engine already in the repository. No install job, no pull request, nothing written to the repository. */
export const adoptEngineHandler = (req: NextRequest, setupId: string) => handleSessionRequest(req, (deps, principal) => adoptExistingEngine(deps, principal, setupId), { json: false, limit: SESSION_LIMITS.setupHostWrite });
