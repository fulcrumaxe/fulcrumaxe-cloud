import type { Pool } from "pg";
import { recordVerifyRefusal, resolveVerifySession } from "@fx/core/src/auth/verifyRunSession.js";
import { VERIFY_WRITE_LIMIT, runAsVerify } from "@fx/db/src/verifyMark.js";
import { ForbiddenError } from "@fx/core/src/tenancy/errors.js";
import { ApiError, InsufficientScopeError, SessionRequiredError } from "./errors.js";
import type { Principal } from "./principal.js";
import { effectivePrincipals, ROLE_RANK, type RouteEntry } from "./registry.js";
import { VERIFY_OPERATION_CLASSES, verifyAllowsRequest } from "./verifyClasses.js";
import { verifyTargetAllowed } from "./verifyTargets.js";

/** The one answer to a verification session asking for more than its route classes allow. */
export const verifyRefusedError = (): ApiError => new ApiError(403, "verify_refused", "A verification run may not do this.");
/** The same answer's words for a run that has saved as much as one may: it says nothing about the app. */
const verifyWriteLimitError = (): ApiError => new ApiError(403, "verify_refused", "This check has reached its limit of saved changes. Nothing more is saved. Report the points still open as blocked.");

/**
 * The one route-auth policy every transport applies after it has a principal: principal kind, token scope, token class (an assistant
 * delegation token only where the route lists it), then role. The JSON dispatcher (handler.ts) and the stream open (sse/stream.ts)
 * both call this, so a new transport cannot decide it differently. access.test.ts pins both call sites.
 */
export function assertRouteAccess(
  principal: Principal,
  access: Pick<RouteEntry, "principals" | "scope" | "tokenSelfOnly" | "tokens" | "minRole"> & Partial<Pick<RouteEntry, "operationId" | "method" | "path">>,
): void {
  // D#6: a verification session is limited by the route classes, whatever role its user has. A route not fully named has no class, so it is refused.
  if (principal.verify) {
    const { operationId, method, path } = access;
    if (!operationId || !method || !path || !verifyAllowsRequest(method, { operationId, method, path })) throw verifyRefusedError();
  }
  if (!effectivePrincipals(access).includes(principal.kind)) throw new SessionRequiredError();
  if (principal.kind === "token") {
    // tokenSelfOnly admits any token past this check; the route's own handler enforces the self-only id rule.
    if (!access.tokenSelfOnly && (!access.scope || !principal.scopes.includes(access.scope))) throw new InsufficientScopeError();
    if (!(access.tokens ?? ["api"]).includes(principal.delegation ? "delegation" : "api")) {
      throw principal.delegation ? new InsufficientScopeError() : new SessionRequiredError();
    }
  }
  if (ROLE_RANK[principal.role] < ROLE_RANK[access.minRole]) {
    throw new ForbiddenError(`requires role >= ${access.minRole}, got ${principal.role}`);
  }
}

/** Runs an access check and, when it refuses a verification session, records on its run what was refused. */
export async function recordingVerifyRefusal(
  pools: { pool: Pool; platformOpsPool: Pool },
  principal: Principal,
  refused: { method: string; route: string },
  check: () => void,
): Promise<void> {
  try {
    check();
  } catch (err) {
    if (principal.verify) await recordVerifyRefusal(pools, { accountId: principal.accountId, userId: principal.userId, runId: principal.verify.runId }, refused);
    throw err;
  }
}

/**
 * Runs a request's work. For a verification session every transaction is marked with its run, and a write the database refused
 * is recorded on the run and answered as the refusal it is, whatever the route made of the error.
 */
export async function runningAsVerify<T>(
  pools: { pool: Pool; platformOpsPool: Pool },
  principal: Principal,
  request: { method: string; route: string },
  work: () => Promise<T>,
  /** For a write: the path parameters and body the target check reads (verifyTargets.ts). */
  target?: { params: unknown; body: unknown },
): Promise<T> {
  if (!principal.verify) return work();
  const refused = new Set<string>();
  const record = async (): Promise<never> => {
    await recordVerifyRefusal(pools, { accountId: principal.accountId, userId: principal.userId, runId: principal.verify!.runId }, request);
    throw refused.has(VERIFY_WRITE_LIMIT) ? verifyWriteLimitError() : verifyRefusedError();
  };
  if (target !== undefined && request.method !== "GET" && request.method !== "HEAD" && VERIFY_OPERATION_CLASSES.get(request.route) === "reversible") {
    const allowed = await verifyTargetAllowed(pools.pool, principal.accountId, request.route, {
      runId: principal.verify.runId,
      params: (target.params ?? {}) as Record<string, string | undefined>,
      body: (target.body ?? {}) as Record<string, unknown>,
    });
    if (!allowed) return record();
  }
  let out: T;
  try {
    out = await runAsVerify(principal.verify.runId, work, refused);
  } catch (err) {
    if (refused.size > 0) return record();
    throw err;
  }
  return refused.size > 0 ? record() : out;
}

/** A verification cookie on a request that resolves no principal (an anonymous route, or none at all): recorded on its run, then refused. */
export async function refuseVerifyCookie(pools: { pool: Pool; platformOpsPool: Pool }, token: string, refused: { method: string; route: string }): Promise<never> {
  const identity = await resolveVerifySession(pools, token);
  if (identity) await recordVerifyRefusal(pools, identity, refused);
  throw verifyRefusedError();
}
