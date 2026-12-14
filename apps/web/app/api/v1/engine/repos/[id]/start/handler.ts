import type { NextRequest } from "next/server";
import { startEngine } from "@fx/runner-cloud";
import { SESSION_LIMITS } from "@fx/api/src/ratelimit/session.js";
import { handleSessionRequest } from "../../../../../../../lib/runnerRoutes";

/** D#845 ON-13a2: POST /api/v1/engine/repos/:id/start. An owner or admin, signed in with a session (no API token), starts the repo's placed engine: refused 402 without a covering plan, 409 `operate_off` while operate is off, and 409 `halted` while the repo is halted (D#587 bug 102). */
export const startEngineHandler = (req: NextRequest, repoId: string) => handleSessionRequest(req, (deps, principal) => startEngine(deps, principal, repoId), { json: false, limit: SESSION_LIMITS.setupHostWrite });
