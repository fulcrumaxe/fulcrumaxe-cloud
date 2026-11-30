import { z } from "zod";
import type { RouteContext, RouteEntry } from "../registry.js";
import { SESSION_LIMITS } from "../ratelimit/session.js";
import { cancelPark, requestPark, retryPark } from "../machines/park.js";
import type { ServerCtx } from "../machines/servers.js";
import { mapError } from "./machine-credential.js";

/**
 * D#845 MC-6a1: stop a managed server and keep its engine (park). Session only (an API token gets 403) and owner or admin, like every other server route. The three routes only check and record: the stop itself is a
 * queued job that walks the steps, and the server's `status` and `failure_code` (read from the server routes) say where it is.
 */
const idParams = z.object({ id: z.string() });
export const parkResultSchema = z.object({ id: z.string().uuid(), status: z.literal("parking"), step: z.string() });
const serverCtx = (ctx: RouteContext): ServerCtx => ({ pool: ctx.pool, principal: { accountId: ctx.principal.accountId, userId: ctx.principal.userId, role: ctx.principal.role } });
const run = async (f: () => Promise<z.infer<typeof parkResultSchema> | { id: string; status: string; step: string }>): Promise<z.infer<typeof parkResultSchema>> => {
  try { return (await f()) as z.infer<typeof parkResultSchema>; } catch (err) { throw mapError(err); }
};
const COMMON = { minRole: "admin", idempotency: "never", rateClass: "write", sessionLimit: SESSION_LIMITS.machineServerPark, paramsSchema: idParams, responseSchema: parkResultSchema, successStatus: 202 } as const;

export const machineParkRoutes: RouteEntry[] = [
  {
    ...COMMON,
    method: "POST",
    path: "/api/v1/machine-servers/{id}/park",
    operationId: "parkHetznerServer",
    summary: "Stop a Hetzner Cloud server and keep its engine: the engine stops at a safe point, a snapshot is taken and checked, then the server is deleted so Hetzner stops billing for it",
    description:
      "Session only, owner or admin. Answers 202 once the stop is recorded; a queued job does the rest, and the server reads `parking` (then `parked`, or `park_failed` with a `failure_code`). Refused with nothing written: 409 `machine_offline` " +
      "(the machine is out of touch, or is already parked), `park_in_progress` (another stop is running or waiting for Retry), `server_not_parkable`, `credential_changed`. A malformed id is 400; a server that is not this account's is 404.",
    extraResponses: { "409": "Error `machine_offline`, `park_in_progress`, `server_not_parkable` or `credential_changed`.", "503": "Error `not_configured`: the queued job cannot be started here. Nothing was done." },
    async handler(ctx, input) {
      return run(() => requestPark(serverCtx(ctx), (input.params as { id: string }).id));
    },
  },
  {
    ...COMMON,
    method: "POST",
    path: "/api/v1/machine-servers/{id}/park/cancel",
    operationId: "cancelHetznerServerPark",
    summary: "Cancel a stop that has not reached its revoke step: the server is powered back on and the engine is started again",
    description: "Session only, owner or admin. Allowed only before the machine's key is revoked: after that 409 `park_too_late`. With no unfinished stop, 404 `no_park`. The cancel is recorded now and finished by the queued job.",
    extraResponses: { "409": "Error `park_too_late`.", "404": "Error `no_park`, or a server that is not this account's." },
    async handler(ctx, input) {
      return run(() => cancelPark(serverCtx(ctx), (input.params as { id: string }).id));
    },
  },
  {
    ...COMMON,
    method: "POST",
    path: "/api/v1/machine-servers/{id}/park/retry",
    operationId: "retryHetznerServerPark",
    summary: "Retry a failed stop: it resumes at the step that failed and never takes a second snapshot",
    description: "Session only, owner or admin. Only for a stop that failed (`park_failed`): anything else is 409 `park_not_failed`.",
    extraResponses: { "409": "Error `park_not_failed`." },
    async handler(ctx, input) {
      return run(() => retryPark(serverCtx(ctx), (input.params as { id: string }).id));
    },
  },
];
