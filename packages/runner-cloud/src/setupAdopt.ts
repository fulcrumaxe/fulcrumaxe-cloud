import type { PoolClient } from "pg";
import { planFilePaths } from "@fulcrumaxe/runner-protocol";
import { withTenant } from "@fx/db/src/withTenant.js";
import { RunnerHttpError, type RunnerCloudDeps, type RunnerHttpResponse, type SessionPrincipal } from "./http.js";
import { requireMemberRole } from "./memberRole.js";
import { loadPlanSource, type PlanSource } from "./setupLayoutState.js";
import { isEngineUpdate } from "./setupLayout.js";
import type { RepoLayout } from "./runPullRequest.js";

/**
 * Bug 7: "Keep the existing engine". `POST /api/v1/setups/:id/adopt-engine`, an owner or admin with a session. It finishes a setup whose repository already holds our engine's install marker without an install job and without
 * writing anything to the repository: the setup moves from `plan` to `done` (state `ok`, `adopted_existing` true), and the `project.engine_adopted` audit row goes in the same transaction. The approved plan is kept but not written.
 *
 * Refusals: 403 `forbidden` (a member below owner or admin); 404 `not_found` (another account's setup, or none); 409 `no_engine_install` (the marker is not a file in the repository NOW); 409 `setup_not_ready` (any phase but `plan`,
 * except one already adopted; or a plan with no approved draft and kept row, checked again under the lock); 503 `repo_tree_unknown` (the tree could not be read: fail closed).
 * Idempotent: a call on a setup already adopted answers 200 with the same body, and writes nothing. The setup row is locked for the check and the change, so two calls at once make one change and one audit row.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const refuse = (status: number, code: string, message: string): RunnerHttpError => new RunnerHttpError(status, code, message);
const NO_STORE = { "cache-control": "no-store" };

const planApproved = (source: PlanSource): boolean => source.plan !== null && source.plan.roadmap.length > 0;

export interface AdoptedSetup { setup_id: string; phase: "done"; adopted_existing: true }

export async function adoptExistingEngine(deps: RunnerCloudDeps, principal: SessionPrincipal, rawSetupId: string): Promise<RunnerHttpResponse> {
  if (!UUID.test(rawSetupId)) throw refuse(404, "not_found", "no such setup");
  const setupId = rawSetupId.toLowerCase();
  const tenant = <T>(fn: (client: PoolClient) => Promise<T>) => withTenant(deps.appUserPool, principal.accountId, principal.userId, fn);
  const done = (): RunnerHttpResponse => ({ status: 200, body: { setup_id: setupId, phase: "done", adopted_existing: true } satisfies AdoptedSetup, headers: NO_STORE });
  // first look, without the lock: who may, what the setup is, and the repository it names
  const first = await tenant(async (client) => {
    const role = await requireMemberRole(client);
    if (role !== "owner" && role !== "admin") throw refuse(403, "forbidden", "only an owner or admin can keep the existing engine");
    const adopted = (await client.query<{ adopted_existing: boolean }>("SELECT adopted_existing FROM project_setups WHERE account_id = $1 AND id = $2", [principal.accountId, setupId])).rows[0];
    return { source: await loadPlanSource(client, principal.accountId, setupId), adopted: adopted?.adopted_existing === true };
  });
  if (first.adopted && first.source.phase === "done") return done();
  if (first.source.phase !== "plan") throw refuse(409, "setup_not_ready", "the setup is not at the plan step");
  // phase `plan` is also the step of an unapproved draft: only an approved plan with a kept row may be kept without an install (the layout route's rule)
  if (!planApproved(first.source)) throw refuse(409, "setup_not_ready", "the plan is not approved");
  const repo = first.source.repo;
  if (repo.owner === "" || repo.name === "") throw refuse(409, "no_engine_install", "the repository has no engine install");
  // the tree is read now (never from a stored answer); a failed read fails closed
  const port = deps.setupInstall;
  if (!port) throw refuse(503, "repo_tree_unknown", "the repository's files could not be read now");
  let layout: RepoLayout;
  try {
    layout = await port.repoLayout({ repo });
  } catch (error) {
    if (error instanceof RunnerHttpError) throw error;
    // fx-swallow-ok: replaced by the closed code; the failure's text can carry a repository name or a token
    throw refuse(503, "repo_tree_unknown", "the repository's files could not be read now");
  }
  if (!isEngineUpdate(layout)) throw refuse(409, "no_engine_install", "the repository has no engine install");
  // the change, under the setup's row lock: a second call finds it adopted and writes nothing
  return tenant(async (client) => {
    const locked = await loadPlanSource(client, principal.accountId, setupId, true);
    const state = (await client.query<{ adopted_existing: boolean }>("SELECT adopted_existing FROM project_setups WHERE account_id = $1 AND id = $2", [principal.accountId, setupId])).rows[0];
    if (state?.adopted_existing === true && locked.phase === "done") return done();
    if (locked.phase !== "plan") throw refuse(409, "setup_not_ready", "the setup is not at the plan step");
    if (!planApproved(locked)) throw refuse(409, "setup_not_ready", "the plan is not approved");
    await client.query(
      "UPDATE project_setups SET phase = 'done', state = 'ok', sub_step = NULL, failure_code = NULL, failure_reason = NULL, failure_at = NULL, adopted_existing = true, updated_at = now() WHERE account_id = $1 AND id = $2",
      [principal.accountId, setupId],
    );
    const paths = locked.plan === null ? [] : planFilePaths(locked.plan);
    await client.query("SELECT audit_write('project.engine_adopted', $1::jsonb)", [JSON.stringify({ actor: principal.userId, setup_id: setupId, repo_id: locked.repo.id, previous_phase: "plan", plan_paths: paths })]);
    return done();
  });
}
