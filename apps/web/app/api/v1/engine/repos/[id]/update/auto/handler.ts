import type { NextRequest } from "next/server";
import { readEngineUpdateAuto, setEngineUpdateAuto } from "@fx/runner-cloud";
import { SESSION_LIMITS } from "@fx/api/src/ratelimit/session.js";
import { handleSessionRequest } from "../../../../../../../../lib/runnerRoutes";

/** D#587: GET /api/v1/engine/repos/:id/update/auto. A member, on a session, reads the "Apply engine updates automatically" setting of the project: `{enabled, can_edit}`. */
export const readEngineUpdateAutoHandler = (req: NextRequest, repoId: string) => handleSessionRequest(req, (deps, principal) => readEngineUpdateAuto(deps, principal, repoId), { json: false });

/** D#587: PUT /api/v1/engine/repos/:id/update/auto `{enabled}`. An owner or admin, signed in with a session (no API token), turns the setting on or off. Off by default. */
export const setEngineUpdateAutoHandler = (req: NextRequest, repoId: string) => handleSessionRequest(req, (deps, principal, body) => setEngineUpdateAuto(deps, principal, repoId, body), { json: true, limit: SESSION_LIMITS.setupHostWrite });
