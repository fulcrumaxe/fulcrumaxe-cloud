import type { NextRequest } from "next/server";
import { mergeEngineUpdate, readEngineUpdateMerge } from "@fx/runner-cloud";
import { SESSION_LIMITS } from "@fx/api/src/ratelimit/session.js";
import { handleSessionRequest } from "../../../../../../../../lib/runnerRoutes";

/** D#587: GET /api/v1/engine/repos/:id/update/merge. An owner or admin, on a session, reads whether the update's pull request can be merged from the Team card now: `{pr, can_merge, reason}`, the reason one of a closed list. It reads, and settles the update from what GitHub (or the placed machine) reports when its webhook was lost: a merged or closed pull request moves the update on and may issue the restart, so the answer can carry `advanced`. */
export const readEngineUpdateMergeHandler = (req: NextRequest, repoId: string) => handleSessionRequest(req, (deps, principal) => readEngineUpdateMerge(deps, principal, repoId), { json: false, limit: SESSION_LIMITS.setupHostWrite });

/** D#587: POST /api/v1/engine/repos/:id/update/merge. An owner or admin, signed in with a session (no API token), merges the engine update's pull request; 409 with the closed reason as the code when it cannot be merged now. */
export const mergeEngineUpdateHandler = (req: NextRequest, repoId: string) => handleSessionRequest(req, (deps, principal, body) => mergeEngineUpdate(deps, principal, repoId, body), { json: true, limit: SESSION_LIMITS.setupHostWrite });
