import type { NextRequest } from "next/server";
import { readEngineLayoutOffer } from "@fx/runner-cloud";
import { SESSION_LIMITS } from "@fx/api/src/ratelimit/session.js";
import { handleSessionRequest } from "../../../../../../../lib/runnerRoutes";

/** D#893 NS-C-B3 (b): GET /api/v1/engine/repos/:id/layout. An owner or admin, on a session, reads `{layout: 1 | 2 | null, capable}` for the installed project: what the Team app needs to show or hide the move button. It reads one fixed file of the repository, so it names the same limit as the writes that do. */
export const readEngineLayoutHandler = (req: NextRequest, repoId: string) => handleSessionRequest(req, (deps, principal) => readEngineLayoutOffer(deps, principal, repoId), { json: false, limit: SESSION_LIMITS.setupHostWrite });
