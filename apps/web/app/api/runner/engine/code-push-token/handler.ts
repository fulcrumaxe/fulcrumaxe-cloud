import type { NextRequest } from "next/server";
import { engineCodePushTokenRun } from "@fx/runner-cloud";
import { handleRunnerRequest } from "../../../../../lib/runnerRoutes";

/** D#845 TR-3: POST /api/runner/engine/code-push-token. The runner process of a two-repo twin asks for the host-only push token of the twin's public code repository; no session, cookie or token is read. */
export const engineCodePushTokenHandler = (req: NextRequest) => handleRunnerRequest(req, engineCodePushTokenRun);
