import type { NextRequest } from "next/server";
import { APP_RELAY_ANSWER_BODY_BYTES, appRelayAnswerRun } from "@fx/runner-cloud";
import { handleRunnerRequest, runnerDeps } from "../../../../../../../lib/runnerRoutes";

/** Forge FA-15: POST /api/runner/app-relay/calls/:id/answer. The runner that took a call answers it. The one runner route besides the state-carry chunk that takes a large body (the relay's own 4 MiB answer cap, in base64). */
export const appRelayAnswerHandler = (req: NextRequest, callId: string) => handleRunnerRequest(req, (deps, request) => appRelayAnswerRun(deps, request, callId), runnerDeps, undefined, APP_RELAY_ANSWER_BODY_BYTES);
