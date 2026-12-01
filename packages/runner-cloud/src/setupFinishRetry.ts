import { withTenant } from "@fx/db/src/withTenant.js";
import { RunnerHttpError, type RunnerCloudDeps, type RunnerHttpResponse, type SessionPrincipal } from "./http.js";
import { requireMemberRole } from "./memberRole.js";

/**
 * D#845 FU-390: the person's "Retry finishing" click. A setup that sits at phase `finish` is finished by a reconcile pass or by the hand-off after the install merge; if that one attempt failed and no tick
 * runs, nothing moves it. This starts the very same pass (`afterInstallMerge`, which is `finishNow` for this setup alone) and answers at once. It makes a failed finish due now (`setup_finish_make_due`, migration 1145: the fifteen minute backoff and the 96-pass cap are skipped for this click) and starts the pass, which takes its own claim under the
 * database lease, so a pass already running makes this one a no-op.
 *
 * An owner or admin only, with a session. 404 for another account's setup (row security plus an explicit account predicate), 409 `not_retryable` unless the setup is at `finish`, 429 when the same setup was
 * asked for less than ten seconds ago on this instance (a best-effort limit; the lease is the real bound on work).
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const FINISH_RETRY_SPACING_MS = 10_000;
const lastAsked = new Map<string, number>();

export async function retryFinish(deps: RunnerCloudDeps, principal: SessionPrincipal, setupId: string, now: () => number = Date.now): Promise<RunnerHttpResponse> {
  if (!UUID.test(setupId)) throw new RunnerHttpError(404, "not_found", "no such setup");
  const id = setupId.toLowerCase();
  const phase = await withTenant(deps.appUserPool, principal.accountId, principal.userId, async (client) => {
    const role = await requireMemberRole(client);
    if (role !== "owner" && role !== "admin") throw new RunnerHttpError(403, "forbidden", "only an owner or admin can retry the finish step");
    const row = (await client.query<{ phase: string }>("SELECT phase FROM project_setups WHERE account_id = $1 AND id = $2", [principal.accountId, id])).rows[0];
    if (!row) throw new RunnerHttpError(404, "not_found", "no such setup");
    // A failed finish is taken again only after a backoff and a cap; this click makes it due now (only a failed `seed_failed` finish of this account; any other setup is untouched). The pass starts below.
    if (row.phase === "finish") await client.query("SELECT setup_finish_make_due($1::uuid)", [id]);
    return row.phase;
  });
  if (phase !== "finish") throw new RunnerHttpError(409, "not_retryable", "the setup is not at the finish step");
  const key = `${principal.accountId}:${id}`;
  const t = now();
  const prev = lastAsked.get(key);
  if (prev !== undefined && t - prev < FINISH_RETRY_SPACING_MS) throw new RunnerHttpError(429, "rate_limited", "the finish step was just asked for; wait a few seconds", { retry_after: Math.ceil((FINISH_RETRY_SPACING_MS - (t - prev)) / 1000) });
  if (lastAsked.size > 500) lastAsked.clear();
  lastAsked.set(key, t);
  try {
    deps.afterInstallMerge?.(id);
  } catch {
    // fx-swallow-ok: the hand-off is best effort; the reconcile tick is the backstop. One coded log line.
    (deps.log ?? console.warn)(JSON.stringify({ event: "onboarding.finish_retry_handoff_failed", code: "hook_threw" }));
  }
  return { status: 202, body: { setup_id: id, started: true }, headers: { "cache-control": "no-store" } };
}

/** Test seam: forget the per-setup spacing. */
export function resetFinishRetrySpacing(): void {
  lastAsked.clear();
}
