import type { Pool, PoolClient } from "pg";
import { writeEngineAudit } from "@fx/db/src/engineAudit.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { RunnerHttpError, type RunnerCloudDeps, type RunnerHttpResponse, type SessionPrincipal } from "./http.js";
import { requireMemberRole } from "./memberRole.js";
import type { SetupInstallPort } from "./runPullRequest.js";
import { readAwaitingEngineUpdate, runEngineUpdateMerge, type EngineMergeReason } from "./engineUpdateMerge.js";

/**
 * D#587: "Apply engine updates automatically", a per-project setting that is off until an owner or admin turns it on.
 *
 * `readEngineUpdateAuto` / `setEngineUpdateAuto` (GET and PUT /api/v1/engine/repos/:id/update/auto) are the Team settings' switch. A change is audited in the person's own transaction
 * ('engine_bridge.settings_changed', kind auto_update_on or auto_update_off) and rolls back with it.
 *
 * `runAutoEngineUpdateMerge` is what a GitHub delivery wakes (a finished green check or a success status for the update pull request's head commit). It is the person's button without the person: it reads
 * the setting, then goes through `runEngineUpdateMerge`, the one merge path of the button, so every rule is the same (the pull request still the one this cloud opened, the recorded head commit, GitHub clean,
 * checks passed, never a bypass of branch protection, the head commit named to GitHub). Differences, all on the side of refusing:
 *   - the setting is read again immediately before the GitHub call (turning it off mid-update stops a merge that has not been sent);
 *   - the person who last set it must still be an owner or admin of the account, else nothing merges (and the setting stays as it is, for the Team page to show);
 *   - a head commit with no checks is never merged from here, young or old (the button's "no checks" confirmation is a person's click; this path cannot carry it);
 *   - the audit rows are written as that person (kind auto_update_merge): "attempted", committed before the call, then the outcome; no transaction is open while GitHub is called.
 * Nothing here moves the update on: the merge is a pull request event and the webhook's watch advances it, as it does for a person's merge.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_STORE = { "cache-control": "no-store" };
const refuse = (status: number, code: string, message: string): RunnerHttpError => new RunnerHttpError(status, code, message);

/** The setting of one project: `{enabled, set_by}`. No row is off. Runs on a tenant transaction. */
export async function readAutoApply(client: Pick<PoolClient, "query">, accountId: string, repoId: string): Promise<{ enabled: boolean; setBy: string | null }> {
  const { rows } = await client.query<{ enabled: boolean; set_by: string | null }>(`SELECT enabled, set_by FROM engine_update_auto_apply WHERE account_id = $1 AND repo_id = $2`, [accountId, repoId]);
  return { enabled: rows[0]?.enabled === true, setBy: rows[0]?.set_by ?? null };
}

export interface EngineUpdateAutoRead { enabled: boolean; can_edit: boolean }

/** GET /api/v1/engine/repos/:id/update/auto: `{enabled, can_edit}`, for any member of the account. */
export async function readEngineUpdateAuto(deps: RunnerCloudDeps, principal: SessionPrincipal, repoId: string): Promise<RunnerHttpResponse> {
  if (!UUID.test(repoId)) throw refuse(404, "not_found", "no such repository");
  const id = repoId.toLowerCase();
  const body = await withTenant(deps.appUserPool, principal.accountId, principal.userId, async (client): Promise<EngineUpdateAutoRead> => {
    if (!(await repoExists(client, principal.accountId, id))) throw refuse(404, "not_found", "no such repository");
    const role = await requireMemberRole(client);
    return { enabled: (await readAutoApply(client, principal.accountId, id)).enabled, can_edit: role === "owner" || role === "admin" };
  });
  return { status: 200, body, headers: NO_STORE };
}

async function repoExists(client: Pick<PoolClient, "query">, accountId: string, repoId: string): Promise<boolean> {
  const { rows } = await client.query(`SELECT 1 FROM repos WHERE account_id = $1 AND id = $2`, [accountId, repoId]);
  return rows.length === 1;
}

/** PUT /api/v1/engine/repos/:id/update/auto `{enabled: boolean}`. An owner or admin, on a session. Setting the value it already has changes nothing and writes no audit row. */
export async function setEngineUpdateAuto(deps: RunnerCloudDeps, principal: SessionPrincipal, repoId: string, body: unknown): Promise<RunnerHttpResponse> {
  if (!UUID.test(repoId)) throw refuse(404, "not_found", "no such repository");
  const enabled = typeof body === "object" && body !== null && !Array.isArray(body) && Object.keys(body).length === 1 ? (body as { enabled?: unknown }).enabled : undefined;
  if (typeof enabled !== "boolean") throw refuse(400, "invalid_body", "the body must be {enabled: true or false}");
  const id = repoId.toLowerCase();
  const out = await withTenant(deps.appUserPool, principal.accountId, principal.userId, async (client) => {
    const role = await requireMemberRole(client);
    if (role !== "owner" && role !== "admin") throw refuse(403, "forbidden", "only an owner or admin can change this setting");
    if (!(await repoExists(client, principal.accountId, id))) throw refuse(404, "not_found", "no such repository");
    const before = await readAutoApply(client, principal.accountId, id);
    if (before.enabled !== enabled) {
      await client.query(
        `INSERT INTO engine_update_auto_apply (account_id, repo_id, enabled, set_by) VALUES ($1, $2, $3, $4)
         ON CONFLICT (account_id, repo_id) DO UPDATE SET enabled = EXCLUDED.enabled, set_by = EXCLUDED.set_by, updated_at = now()`,
        [principal.accountId, id, enabled, principal.userId],
      );
      await writeEngineAudit(client, "engine_bridge.settings_changed", { kind: enabled ? "auto_update_on" : "auto_update_off", repo_id: id });
    }
    return { enabled, can_edit: true } satisfies EngineUpdateAutoRead;
  });
  return { status: 200, body: out, headers: NO_STORE };
}

export type AutoMergeOutcome = { done: "merged"; number: number } | { done: "off" } | { done: "other_head" } | { done: "refused"; reason: EngineMergeReason };

/** The most the waits for GitHub's "still working out mergeability" may add up to in one delivery, so a webhook never sits long (GitHub gives a delivery 10 seconds). */
const RETRY_BUDGET_MS = 3000;

/**
 * One wake for one project: merges the waiting update's pull request when the setting is on and the button's own checks pass. `pool` is the app_user pool. A throw is the caller's to log (the delivery has
 * already committed). `headSha`, when given, is the commit a check event was about: an event for any other commit starts nothing (no GitHub call). `sleep` is a test seam for the one short retry GitHub's
 * "still working out mergeability" answer gets. This path never carries the person's no-checks confirmation: a head with no checks is never merged from here, young or old.
 */
export async function runAutoEngineUpdateMerge(
  deps: { pool: Pool; /** Built only when a merge is about to be tried: a project with the setting off never builds it. */ port: () => SetupInstallPort; sleep?: (ms: number) => Promise<void>; retryMs?: number },
  accountId: string,
  repoId: string,
  headSha: string | null = null,
): Promise<AutoMergeOutcome> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const retryMs = deps.retryMs ?? 1500;
  let waited = 0;
  for (;;) {
    const out = await once(deps, accountId, repoId, headSha);
    if (out.done === "refused" && out.reason === "computing" && waited + retryMs <= RETRY_BUDGET_MS) {
      waited += retryMs;
      await sleep(retryMs);
      continue;
    }
    return out;
  }
}

async function once(deps: { pool: Pool; port: () => SetupInstallPort }, accountId: string, repoId: string, headSha: string | null): Promise<AutoMergeOutcome> {
  // First look, in one short transaction and with no GitHub call: is it on, by whom (still an owner or admin), and what is waiting.
  const first = await withTenant(deps.pool, accountId, async (client) => ({ setting: await readAutoApply(client, accountId, repoId), facts: await readAwaitingEngineUpdate(client, accountId, repoId) }));
  if (!first.setting.enabled || first.setting.setBy === null) return { done: "off" };
  const setBy = first.setting.setBy;
  const f = first.facts;
  const may = await withTenant(deps.pool, accountId, setBy, async (client) => {
    const role = await requireMemberRole(client).catch(() => null);
    return role === "owner" || role === "admin";
  });
  if (!may) return { done: "off" };
  if (f === null) return { done: "refused", reason: "not_waiting" };
  if (headSha !== null && headSha !== f.head) return { done: "other_head" };
  // No transaction is open while GitHub is called. Immediately before the call, in its own committed transaction: the setting once more (still on, still by the same person who is still an owner or admin), then the
  // attempt row as that person. After the call a second row names the outcome. A throw in between (the answer lost) leaves "attempted" as the record.
  const audit = (outcome: string) => withTenant(deps.pool, accountId, setBy, (client) => writeEngineAudit(client, "engine_command.issued", { repo_id: repoId, kind: "auto_update_merge", head_sha: f.head, pr_number: f.number, outcome }));
  let attempted = false;
  const out = await runEngineUpdateMerge(deps.port(), f, async () => {
    await withTenant(deps.pool, accountId, setBy, async (client) => {
      const now = await readAutoApply(client, accountId, repoId);
      const role = await requireMemberRole(client).catch(() => null);
      if (!now.enabled || now.setBy !== setBy || (role !== "owner" && role !== "admin")) throw new AutoOff();
      await writeEngineAudit(client, "engine_command.issued", { repo_id: repoId, kind: "auto_update_merge", head_sha: f.head, pr_number: f.number, outcome: "attempted" });
    });
    attempted = true;
  }).catch((err: unknown) => {
    if (err instanceof AutoOff) return null;
    throw err;
  });
  if (out === null) return { done: "off" };
  if (attempted) await audit(out.merged ? "merged" : out.reason).catch(() => undefined); // fx-swallow-ok: the merge call has been answered and the attempt row is committed; the wake must report what happened
  return out.merged ? { done: "merged", number: out.number } : { done: "refused", reason: out.reason };
}

class AutoOff extends Error {
  constructor() {
    super("auto-apply turned off");
  }
}
