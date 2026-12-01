import type { NextRequest } from "next/server";
import { retryFinish } from "@fx/runner-cloud";
import { handleSessionRequest } from "../../../../../../../lib/runnerRoutes";

/** D#845 FU-390: POST /api/v1/setups/:id/finish/retry. An owner or admin, signed in with a session (no API token), starts the finish pass again for a setup stuck at the finish step. */
export const retryFinishHandler = (req: NextRequest, setupId: string) => handleSessionRequest(req, (deps, principal) => retryFinish(deps, principal, setupId));
