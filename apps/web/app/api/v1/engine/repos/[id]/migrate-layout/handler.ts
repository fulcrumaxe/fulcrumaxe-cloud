import type { NextRequest } from "next/server";
import { updateEngine } from "@fx/runner-cloud";
import { SESSION_LIMITS } from "@fx/api/src/ratelimit/session.js";
import { handleSessionRequest } from "../../../../../../../lib/runnerRoutes";

/** D#893 NS-C-B3 (b): POST /api/v1/engine/repos/:id/migrate-layout. An owner or admin, signed in with a session (no API token), asks for the installed project's engine to be moved to the new layout: the update job with the engine's `--migrate-layout`, which ends in one pull request that a person merges. It is only ever that job or a named refusal, never a plain update: 409 `capability_missing`, `layout_unknown`, `layout_current`, `not_behind`, `update_live`, `setup_not_placed`, `setup_changed`; 503 `not_configured`. */
export const moveEngineLayoutHandler = (req: NextRequest, repoId: string) => handleSessionRequest(req, (deps, principal) => updateEngine(deps, principal, repoId, { migrateLayout: true }), { json: false, limit: SESSION_LIMITS.setupHostWrite });
