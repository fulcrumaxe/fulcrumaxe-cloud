import type { NextRequest } from "next/server";
import { appBackendMachines, appBackendStatus, appInstallSecretStatus, issueAppBackendJob, setAppInstallSecret, type AppBackendAction } from "@fx/runner-cloud";
import { SESSION_LIMITS } from "@fx/api/src/ratelimit/session.js";
import { handleSessionRequest } from "../../../../../../lib/runnerRoutes";

/** Forge FA-11a: POST /api/v1/apps/:id/backend/{start,stop,delete}. An owner or admin, signed in with a session (no API token), asks for the app backend job; the rules are in `issueAppBackendJob`. A start's body names the machine. */
export const appBackendHandler = (req: NextRequest, appId: string, action: AppBackendAction) =>
  handleSessionRequest(req, (deps, principal, body) => issueAppBackendJob(deps, principal, appId, action, body), { json: action === "start", limit: SESSION_LIMITS.setupHostWrite });

/** Forge FA-16a: the person's side of an install. Secrets are written with a POST body (never a URL), the status and the machine list are reads; all are owner or admin sessions. */
export const appSecretSetHandler = (req: NextRequest, appId: string) =>
  handleSessionRequest(req, (deps, principal, body) => setAppInstallSecret(deps, principal, appId, body), { json: true, limit: SESSION_LIMITS.setupHostWrite });
export const appSecretStatusHandler = (req: NextRequest, appId: string) => handleSessionRequest(req, (deps, principal) => appInstallSecretStatus(deps, principal, appId));
export const appMachinesHandler = (req: NextRequest, appId: string) => handleSessionRequest(req, (deps, principal) => appBackendMachines(deps, principal, appId));
export const appBackendStatusHandler = (req: NextRequest, appId: string) => handleSessionRequest(req, (deps, principal) => appBackendStatus(deps, principal, appId));
