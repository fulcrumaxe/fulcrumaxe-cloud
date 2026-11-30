import { z } from "zod";
import type { RouteContext, RouteEntry } from "../registry.js";
import { SESSION_LIMITS } from "../ratelimit/session.js";
import { cancelUnpark, requestUnpark, retryUnpark } from "../machines/unpark.js";
import type { ServerCtx } from "../machines/servers.js";
import { mapError } from "./machine-credential.js";

/**
 * D#845 MC-6b1: start a parked managed server again from its snapshot. Session only (an API token gets 403) and owner or admin, like every other server route. The routes only check and record: the start is a queued job that walks the
 * steps, and the server's `status` and `failure_code` (read from the server routes) say where it is.
 */
const idParams = z.object({ id: z.string() });
export const unparkResultSchema = z.object({ id: z.string().uuid(), status: z.literal("starting"), step: z.string() });
const serverCtx = (ctx: RouteContext): ServerCtx => ({ pool: ctx.pool, principal: { accountId: ctx.principal.accountId, userId: ctx.principal.userId, role: ctx.principal.role } });
const route = (path: string, operationId: string, summary: string, description: string, extraResponses: Record<string, string>, f: (ctx: ServerCtx, id: string) => Promise<{ id: string; status: string; step: string }>): RouteEntry => ({
  method: "POST", path: `/api/v1/machine-servers/{id}/${path}`, operationId, summary, description, extraResponses,
  minRole: "admin", idempotency: "never", rateClass: "write", sessionLimit: SESSION_LIMITS.machineServerPark, paramsSchema: idParams, responseSchema: unparkResultSchema, successStatus: 202,
  async handler(ctx, input) {
    try { return (await f(serverCtx(ctx), (input.params as { id: string }).id)) as z.infer<typeof unparkResultSchema>; } catch (err) { throw mapError(err); }
  },
});

export const machineUnparkRoutes: RouteEntry[] = [
  route("start", "startParkedHetznerServer", "Start a stopped Hetzner Cloud server again from its snapshot: a new server is made from it, its runner registers, and the engine comes back",
    "Session only, owner or admin. Answers 202 once the start is recorded; a queued job does the rest, and the server reads `starting` (then `ready` or `needs_claude_login`, or `parked` again with a `failure_code`). Refused with nothing written: 402 " +
    "`plan_required`, `engine_quantity` or `account_held` (the plan does not cover the machine's engine), 409 `server_not_parked`, `unpark_in_progress`, `park_in_progress`, `snapshot_missing`, `server_not_startable`, `credential_changed`. A malformed id is 400; another account's server is 404.",
    { "402": "Error `plan_required`, `engine_quantity` or `account_held`.", "409": "Error `server_not_parked`, `unpark_in_progress`, `park_in_progress`, `snapshot_missing`, `server_not_startable` or `credential_changed`.", "503": "Error `not_configured`: the queued job cannot be started here. Nothing was done." }, requestUnpark),
  route("start/cancel", "cancelParkedHetznerServerStart", "Cancel a start: the new server, its link code and its runner are removed and the machine stays stopped with its snapshot",
    "Session only, owner or admin. Allowed until the start has finished, including after it failed. With no unfinished start, 404 `no_unpark`. The cancel is recorded now and finished by the queued job.", { "404": "Error `no_unpark`, or a server that is not this account's." }, cancelUnpark),
  route("start/retry", "retryParkedHetznerServerStart", "Retry a failed start: a server that never booted or registered is deleted first and a new one is made from the same snapshot",
    "Session only, owner or admin. Only for a start that failed: anything else is 409 `unpark_not_failed`.", { "409": "Error `unpark_not_failed`." }, retryUnpark),
];
