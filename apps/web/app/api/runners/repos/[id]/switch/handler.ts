import type { NextRequest } from "next/server";
import { switchProjectRoute } from "@fx/runner-cloud";
import { handleSessionRequest } from "../../../../../../lib/runnerRoutes";

/** D#845 FU-427: POST /api/runners/repos/:id/switch with { runner_id, to_repo_id }. Owner or admin only; the rules live in `switchProjectRoute`. */
export const switchProjectHandler = (req: NextRequest, repoId: string) => handleSessionRequest(req, (deps, principal, body) => switchProjectRoute(deps, principal, repoId, body), { json: true });
