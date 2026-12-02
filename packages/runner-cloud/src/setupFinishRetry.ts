import { withTenant } from "@fx/db/src/withTenant.js";
import { RunnerHttpError, type RunnerCloudDeps, type RunnerHttpResponse, type SessionPrincipal } from "./http.js";
import { requireMemberRole } from "./memberRole.js";

/**
 * D#845 FU-390: the person's "Retry finishing" click. A setup that sits at phase `finish` is finished by a reconcile pass or by the hand-off after the install merge; if that one attempt failed and no tick
 * runs, nothing moves it. This starts the very same pass (`afterInstallMerge`, which is `finishNow` for this setup alone) and answers at once, and the pass takes its own claim under the database lease, so a pass
 * already running makes this one a no-op.
 *
 * The limits live in the database (migration 1148, `setup_finish_make_due`), checked under the setup's row lock before anything is changed, so they hold across instances and a refused click changes nothing:
 * 429 `rate_limited` when the last accepted click was under ten seconds ago, 409 `finish_retry_limit` after twelve clicks in 24 hours that made a failed finish due again. An accepted click makes a failed finish
 * due now (the backoff and the 96-pass cap are skipped for it), and one on a setup left stale for more than 24 hours records it as `retries_exhausted` and makes it due in the same click.
 *
 * An owner or admin only, with a session. 404 for another account's setup (row security plus an explicit account predicate), 409 `not_retryable` unless the setup is at `finish`.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The spacing the database enforces (a literal in the migration); kept here for the tests and the copy. */
export const FINISH_RETRY_SPACING_MS = 10_000;

export async function retryFinish(deps: RunnerCloudDeps, principal: SessionPrincipal, setupId: string): Promise<RunnerHttpResponse> {
  if (!UUID.test(setupId)) throw new RunnerHttpError(404, "not_found", "no such setup");
  const id = setupId.toLowerCase();
  const phase = await withTenant(deps.appUserPool, principal.accountId, principal.userId, async (client) => {
    const role = await requireMemberRole(client);
    if (role !== "owner" && role !== "admin") throw new RunnerHttpError(403, "forbidden", "only an owner or admin can retry the finish step");
    const row = (await client.query<{ phase: string }>("SELECT phase FROM project_setups WHERE account_id = $1 AND id = $2", [principal.accountId, id])).rows[0];
    if (!row) throw new RunnerHttpError(404, "not_found", "no such setup");
    if (row.phase === "finish") {
      // Spacing, cap and the make-due itself are one function under the row lock; a refusal throws here and the transaction changes nothing.
      const r = (await client.query<{ o_result: string; o_wait: number }>("SELECT o_result, o_wait FROM setup_finish_make_due($1::uuid)", [id])).rows[0];
      if (r?.o_result === "too_soon") throw new RunnerHttpError(429, "rate_limited", "the finish step was just asked for; wait a few seconds", { retry_after: Math.max(1, Number(r.o_wait) || FINISH_RETRY_SPACING_MS / 1000) });
      if (r?.o_result === "capped") throw new RunnerHttpError(409, "finish_retry_limit", "the finish step was asked for too many times today");
    }
    return row.phase;
  });
  if (phase !== "finish") throw new RunnerHttpError(409, "not_retryable", "the setup is not at the finish step");
  try {
    deps.afterInstallMerge?.(id);
  } catch {
    // fx-swallow-ok: the hand-off is best effort; the reconcile tick is the backstop. One coded log line.
    (deps.log ?? console.warn)(JSON.stringify({ event: "onboarding.finish_retry_handoff_failed", code: "hook_threw" }));
  }
  return { status: 202, body: { setup_id: id, started: true }, headers: { "cache-control": "no-store" } };
}
