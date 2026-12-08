import type { NextRequest } from "next/server";
import { appRelayClaimRun } from "@fx/runner-cloud";
import { handleRunnerRequest } from "../../../../../lib/runnerRoutes";

/** Forge FA-15: POST /api/runner/app-relay/claim. A runner that lists `app_backend_v1` takes the relay calls queued for its own backends, each once. No session, cookie or token is read. */
export const appRelayClaimHandler = (req: NextRequest) => handleRunnerRequest(req, appRelayClaimRun);
