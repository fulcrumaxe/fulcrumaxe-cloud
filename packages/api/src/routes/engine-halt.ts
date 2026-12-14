import type { PoolClient } from "pg";
import { z } from "zod";
import { clearEngineHalt, EngineHaltForbidden, EngineHaltRepoNotFound, setEngineHalt } from "@fx/db/src/engineHalt.js";
import { writeEngineAudit } from "@fx/db/src/engineAudit.js";
import { markRunnerWork } from "@fx/core/src/pendingWork.js";
import { reportError } from "@fx/telemetry";
import { assertRepoIdShape } from "@fx/core/src/repos/read.js";
import { ForbiddenError, NotFoundError } from "@fx/core/src/tenancy/errors.js";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { ReauthRequiredError } from "../errors.js";
import type { RouteEntry } from "../registry.js";

/**
 * Engine bridge EB-11a: halt and un-halt one repo's engine.
 *
 * Who: a PERSON, as an owner or admin, on a session. The routes name `principals: ["session"]`, so a token is refused (`session_required`) before the
 * handler runs; the runner channel is a different surface and has no way here at all. The database checks the same thing again inside the
 * definer functions of migration 1031 (a verified owner or admin member of an active account), so a path that skipped this file still could not
 * write the marker. A repo of another account answers 404, never 403.
 *
 * A halt answers `applied: false`: the runner applies it on its next pull (EB-11b) and reports `halt_applied`; the repo list shows `halt_pending`
 * until it does. A repeat while halted, or a clear when not halted, changes nothing and writes no audit row.
 *
 * D#587 bug 102: an engine SESSION (the standard or microVM tier) has no host for the pull's kill path, so the halt also issues the session an `engine_session_stop` with the reason `halt`, in the
 * same transaction as the marker (`engineHaltDeps.sessionHaltStop`, wired by the web app). The repo list counts the halt applied once that stop (or any later stop) is done and nothing started
 * since. A stop that cannot be issued never undoes the halt: it is rolled back to a savepoint, reported, and the marker still commits.
 */

/** The halt's stop for an engine session, run inside the halt's transaction; null from the getter when the cloud cannot sign one now. Absent (tests, an app that never wired it): no stop is issued. */
export type SessionHaltStop = (client: PoolClient, accountId: string, repoId: string, opts: { repeat: boolean }) => Promise<unknown>;
export const engineHaltDeps: { sessionHaltStop?: () => Promise<SessionHaltStop | null> } = {};

const idParamsSchema = z.object({ id: z.string() });
const emptyBodySchema = z.object({}).strict();

const haltReplySchema = z.object({
  halt_epoch: z.number().int(),
  halted: z.literal(true),
  /** Always false here: whether the runner has applied it is derived from the session's `halt_applied` events when the repo list is read. */
  applied: z.literal(false),
});
const clearReplySchema = z.object({
  /** Unchanged by the clear. */
  halt_epoch: z.number().int(),
  halted: z.literal(false),
});

/** Clearing a halt needs a sign-in no older than this. The check reads the cookie's own `sessionStart` (fixed at sign-in, never moved by a refresh), so a long-lived tab cannot keep it fresh. */
const CLEAR_HALT_MAX_SESSION_AGE_MS = 10 * 60 * 1000;

/** Maps the halt module's refusals to the API's. Everything else is rethrown as it is. */
function mapHaltError(error: unknown): unknown {
  if (error instanceof EngineHaltRepoNotFound) return new NotFoundError("repo not found");
  if (error instanceof EngineHaltForbidden) return new ForbiddenError("only an owner or admin can change the engine halt");
  return error;
}

export const engineHaltRoutes: RouteEntry[] = [
  {
    method: "POST",
    path: "/api/v1/engine/repos/{id}/halt",
    operationId: "haltEngineRepo",
    summary: "Halt one repo's engine: it is stopped on the runner, every decide is refused, and only a person can clear it",
    description:
      "Sets the repo's halt marker and adds one to its `halt_epoch`, under a row lock, so a decide or start-like command in flight either committed before it or is refused after it. " +
      "For an engine session on its placed machine it also issues that session a stop with the reason `halt` in the same transaction. " +
      "Writes `engine_halt.set` in the same transaction and wakes the account's runners. A repeat while halted answers 200 with the same epoch and writes no audit row; while the halt is not applied yet it issues the session's stop again if none is waiting (a stop that failed is retried this way). Owner or admin, session only.",
    principals: ["session"],
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    paramsSchema: idParamsSchema,
    bodySchema: emptyBodySchema,
    responseSchema: haltReplySchema,
    async handler(ctx, input) {
      const repoId = input.params.id!;
      assertRepoIdShape(repoId);
      const { accountId, userId } = ctx.principal;
      try {
        // Looked up before the transaction opens (the signer may take a moment); a failed lookup is reported and the halt goes on without the session stop.
        const stopSession = await (engineHaltDeps.sessionHaltStop?.() ?? Promise.resolve(null)).catch((error: unknown) => {
          reportError(error, { stage: "engine_halt.session_stop_signer", route: "/api/v1/engine/repos/{id}/halt" });
          return null;
        });
        const result = await withTenant(ctx.pool, accountId, userId, async (client) => {
          const r = await setEngineHalt(client, repoId);
          if (r.newly_halted) await writeEngineAudit(client, "engine_halt.set", { repo_id: repoId, halt_epoch: r.halt_epoch });
          // The repo's session lock, ALWAYS, right after the marker (the same order the person and system start issuers take: marker, then this lock). A system issuer reads the marker with a plain read under
          // this lock, so a start either committed before this halt (and the stop below follows it) or reads the halt and answers `halted`. Taken even when no stop is issued (no signer, a machine host).
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`engine_session:${accountId}:${repoId}`]);
          // A repeat halt runs the stopper again while the halt is not yet applied, so a stop that failed or could not be signed is retried by pressing Halt again (no clear and fresh sign-in needed).
          // The stopper returns a stop that is already waiting instead of issuing a second, and issues nothing once the halt's stop is done.
          let issued = false;
          if (stopSession !== null) {
            await client.query("SAVEPOINT engine_halt_session_stop");
            try {
              const stop = (await stopSession(client, accountId, repoId, { repeat: !r.newly_halted })) as { already_issued?: boolean } | null;
              issued = stop !== null && stop !== undefined && stop.already_issued === false;
              await client.query("RELEASE SAVEPOINT engine_halt_session_stop");
            } catch (error) {
              await client.query("ROLLBACK TO SAVEPOINT engine_halt_session_stop");
              reportError(error, { stage: "engine_halt.session_stop", route: "/api/v1/engine/repos/{id}/halt" });
            }
          }
          return { ...r, issued };
        });
        // After the commit: the runner's pull reads the committed marker. A lost hint is covered by the runner's own slow pull. A repeat halt wakes the runner only when it issued a fresh stop.
        if (result.newly_halted || result.issued) void markRunnerWork(accountId);
        return { halt_epoch: result.halt_epoch, halted: true as const, applied: false as const };
      } catch (error) {
        throw mapHaltError(error);
      }
    },
  },
  {
    method: "POST",
    path: "/api/v1/engine/repos/{id}/halt/clear",
    operationId: "clearEngineRepoHalt",
    summary: "Lift one repo's engine halt. Only a person can; the epoch stays",
    description:
      "Clears the marker and writes `engine_halt.cleared` in the same transaction. The `halt_epoch` does not change. The engine is not restarted: a person starts it again. " +
      "A clear when the repo is not halted answers 200 and writes nothing. Owner or admin, session only: no API token, runner or engine command can clear a halt. " +
      "The session must have signed in within the last 10 minutes; an older one is refused with 403 `reauth_required` and nothing changes, and the person signs in again and retries.",
    principals: ["session"],
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    paramsSchema: idParamsSchema,
    bodySchema: emptyBodySchema,
    responseSchema: clearReplySchema,
    async handler(ctx, input) {
      const repoId = input.params.id!;
      assertRepoIdShape(repoId);
      const { accountId, userId, sessionStartMs } = ctx.principal;
      // After the shape check, before any read or write. A session with no start time (not expected on a session route) is treated as too old: it fails closed.
      if (sessionStartMs === undefined || Date.now() - sessionStartMs > CLEAR_HALT_MAX_SESSION_AGE_MS) throw new ReauthRequiredError("sign in again to clear the halt");
      try {
        const result = await withTenant(ctx.pool, accountId, userId, async (client) => {
          const r = await clearEngineHalt(client, repoId);
          if (r.newly_cleared) await writeEngineAudit(client, "engine_halt.cleared", { repo_id: repoId, halt_epoch: r.halt_epoch });
          return r;
        });
        // The runner learns of the clear on its next pull (`halted: false` at the same epoch), so it is woken like a halt.
        if (result.newly_cleared) void markRunnerWork(accountId);
        return { halt_epoch: result.halt_epoch, halted: false as const };
      } catch (error) {
        throw mapHaltError(error);
      }
    },
  },
];
