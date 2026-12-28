import type { PoolClient } from "pg";
import { markRunnerWork } from "@fx/core/src/pendingWork.js";
import { emitSetupChanged } from "@fx/core/src/onboarding/engineTrack.js";
import { lockEngineQuantity } from "@fx/core/src/onboarding/liveEngines.js";
import { writeEngineAudit } from "@fx/db/src/engineAudit.js";
import { lockEngineBridge, readEngineBridgeSettings, setEngineBridgeSettings } from "@fx/db/src/engineBridge.js";
import { assertMayAddReposToRunner, PlanHolderOnlyError } from "@fx/db/src/runnerPlanLoosen.js";
import { GithubIdentityForbidden, readRepoGithubIdentity, setRepoGithubIdentity } from "@fx/db/src/repoGithubIdentity.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { hadSession } from "./engineSession.js";
import { RunnerHttpError, pgCode, type RunnerCloudDeps, type RunnerHttpResponse, type SessionPrincipal } from "./http.js";
import { cleanupOpen } from "./machineCleanups.js";
import { requireMemberRole } from "./memberRole.js";
import { lockRunners } from "./placement.js";
import { placementCoverage, publicPending, requireSetupAllowed, startSurveyAfterConfirm } from "./projectConfirm.js";
import { readRepoVisibility } from "./repoPrivacy.js";

/**
 * D#845 FU-427: a machine that runs one project switches to another repo, and nothing is deleted. `POST /api/runners/repos/:id/switch` with `{ runner_id, to_repo_id }` (`:id` is the repo
 * that stops running there). An owner or admin, on a session. One tenant transaction:
 *   - the old repo's placement and its place on the machine's repository list go; its engine bridge tick goes (the way a removal stops the tick) and, when the machine ever ran its engine, a
 *     `machine_cleanups` request that STOPS the session and keeps the sandbox (`delete_sandbox = false`);
 *   - the old repo's setup row, its approved plan and every queued item are not touched: "not placed on a machine" is derived from there being no placement row, never a stamp. The repo is
 *     placed again through the ordinary place route (a finished setup keeps its plan; a new switch back to this repo attaches that same setup);
 *   - the new repo takes the placement, the list entry, the tick and a setup: its newest setup that is not removed is attached to the machine, else a new `existing` setup starts at `survey`
 *     (and its survey starts after the commit, as a first placement's does).
 * Locks, in the global order every placement writer takes: engine_session (both repos, in id order), engine_bridge, engine_quantity, the placement row, runner_repos, runner_register.
 * Audit: `engine_bridge.settings_changed` (the old tick) and `project.setup_started` (the new repo on the machine, naming the repo it replaced). A dedicated action would need a migration.
 * Refusals, before any write: 400 `invalid_message`; 403 `forbidden`; 404 `not_found` (a repo or machine that is not the account's); 409 `project_not_placed` (the old repo is not on this
 * machine), `project_already_placed` (the new one is on a machine), `project_job_running` (the old repo has a job `issued` or `delivered`), `removal_pending`, `repo_visibility_unknown`,
 * `account_not_active`, `operate_public_pending`, `placement_busy`; 402 `engine_quantity`.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const refuse = (status: number, code: string, message: string): RunnerHttpError => new RunnerHttpError(status, code, message);
const invalid = (): RunnerHttpError => refuse(400, "invalid_message", "the request does not match what this route takes");
const NO_STORE = { "cache-control": "no-store" };

export interface SwitchInput { runnerId: string; fromRepoId: string; toRepoId: string }

export interface SwitchedProject {
  from_repo_id: string;
  to_repo_id: string;
  runner_id: string;
  setup_id: string;
  /** `queued`: the machine has a stop to run when it claims. `none`: it never ran the old engine. */
  old_copy: "queued" | "none";
  /** True when a new setup was started for the new repo (its survey follows); false when its earlier setup was attached again. */
  new_setup: boolean;
}

const name = (r: { gh_owner: string | null; gh_name: string | null }): string => (r.gh_owner && r.gh_name ? `${r.gh_owner}/${r.gh_name}` : "this repository");

/** The switch itself, in the caller's tenant transaction. Exported so a test can drive it with a fault injected before the commit. */
export async function switchMachineProject(deps: RunnerCloudDeps, principal: SessionPrincipal, input: SwitchInput, o: { seen: "public" | "private"; beforeCommit?: () => Promise<void> }): Promise<SwitchedProject> {
  const { accountId, userId } = principal;
  const { runnerId, fromRepoId, toRepoId } = input;
  return withTenant(deps.appUserPool, accountId, userId, async (client: PoolClient) => {
    if ((await requireMemberRole(client)) === "member") throw refuse(403, "forbidden", "only an owner or admin can switch a machine's project");
    const status = (await client.query<{ status: string }>("SELECT status FROM accounts WHERE id = $1 AND deleted_at IS NULL", [accountId])).rows[0]?.status;
    if (status !== "active") throw refuse(409, "account_not_active", "this account is not active");
    // Both repositories and the machine are the account's own rows, matched on the account on top of row security.
    const repos = (await client.query<{ id: string; gh_owner: string | null; gh_name: string | null; execution_mode: string }>(
      "SELECT id, gh_owner, gh_name, execution_mode FROM repos WHERE account_id = $1 AND id = ANY ($2::uuid[]) ORDER BY id FOR UPDATE", [accountId, [fromRepoId, toRepoId]],
    )).rows;
    const oldRepo = repos.find((r) => r.id === fromRepoId);
    const newRepo = repos.find((r) => r.id === toRepoId);
    if (!oldRepo || !newRepo) throw refuse(404, "not_found", "no such repository");
    const runner = (await client.query<{ revoked: boolean; allowed: string[] }>("SELECT (revoked_at IS NOT NULL) AS revoked, allowed_repo_ids AS allowed FROM runners WHERE account_id = $1 AND id = $2", [accountId, runnerId])).rows[0];
    if (!runner || runner.revoked) throw refuse(404, "not_found", "no such machine");

    // The global order of every placement writer: engine_session, engine_bridge, engine_quantity, the placement row, runner_repos, runner_register.
    for (const id of [fromRepoId, toRepoId].sort()) await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`engine_session:${accountId}:${id}`]);
    await lockEngineBridge(client);
    await lockEngineQuantity(client, accountId);
    const placed = (await client.query<{ repo_id: string; runner_id: string }>("SELECT repo_id, runner_id FROM project_placements WHERE account_id = $1 AND repo_id = ANY ($2::uuid[]) ORDER BY repo_id FOR UPDATE", [accountId, [fromRepoId, toRepoId]])).rows;
    const here = placed.find((p) => p.repo_id === fromRepoId);
    if (!here || here.runner_id !== runnerId) throw refuse(409, "project_not_placed", "this project is not placed on that machine");
    if (placed.some((p) => p.repo_id === toRepoId)) throw refuse(409, "project_already_placed", "that project already has a machine");
    await lockRunners(client, [runnerId]);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`runner_register:${accountId}`]);

    // A job in flight for the old repo is the machine's own: switching under it would strand it. Named by the account, on top of row security.
    const running = await client.query("SELECT 1 FROM machine_jobs WHERE account_id = $1 AND repo_id = $2 AND state IN ('issued', 'delivered') LIMIT 1", [accountId, fromRepoId]);
    if (running.rows.length > 0) throw refuse(409, "project_job_running", `A job for ${name(oldRepo)} is running. Try again when it finishes.`);
    // The machine still has to finish removing the new repo (a stop it was asked for): its delete would wipe the new session.
    if (await cleanupOpen(client, accountId, toRepoId, runnerId)) throw refuse(409, "removal_pending", "This machine still has to finish removing that project; it will when it comes back");

    // Switching to a repository can start its first set-up: asked here, before anything is written.
    await requireSetupAllowed(client, accountId, toRepoId);

    // The old repo leaves the machine. Whether the machine has anything to stop is read before the placement goes.
    const ghRepoId = Number((await client.query<{ gh_repo_id: string }>("SELECT gh_repo_id FROM repos WHERE account_id = $1 AND id = $2", [accountId, fromRepoId])).rows[0]!.gh_repo_id);
    const ran = await hadSession(client, accountId, { accountId, repoId: fromRepoId, ghRepoId, owner: null, name: null, runnerId });
    await client.query("DELETE FROM project_placements WHERE account_id = $1 AND repo_id = $2", [accountId, fromRepoId]);
    // The coverage the first placement checks, after the old engine is gone: a switch is one engine out and one in, so a full plan is not refused for it.
    await placementCoverage(client, { accountId, repoId: toRepoId });
    try {
      await assertMayAddReposToRunner(client, userId, runnerId, [toRepoId]);
    } catch (error) {
      if (error instanceof PlanHolderOnlyError) throw refuse(403, error.code, error.message);
      throw error;
    }
    await client.query("INSERT INTO project_placements (account_id, repo_id, runner_id, placed_by) VALUES ($1, $2, $3, 'person')", [accountId, toRepoId, runnerId]);
    const next = [...new Set([...runner.allowed.filter((id) => id !== fromRepoId), toRepoId])];
    await client.query("SELECT runner_repos_set($1, $2::uuid[])", [runnerId, next]);

    // Stop the old engine's session and keep everything else: no delete of the sandbox, no removed setup, no queue row touched.
    let oldCopy: SwitchedProject["old_copy"] = "none";
    if (ran) {
      await client.query("SELECT machine_cleanup_request($1, $2, false)", [fromRepoId, runnerId]);
      oldCopy = "queued";
    }
    const before = await readEngineBridgeSettings(client);
    if (before.repo_ids.includes(fromRepoId)) {
      await client.query("DELETE FROM engine_bridge_repos WHERE account_id = $1 AND repo_id = $2", [accountId, fromRepoId]);
      await writeEngineAudit(client, "engine_bridge.settings_changed", { kind: "repo_removed", repo_id: fromRepoId });
    }
    // A personal GitHub identity was agreed for the old project on this machine: it goes back to the app, as a removal does.
    if ((await readRepoGithubIdentity(client, accountId, fromRepoId)) === "personal") {
      await setRepoGithubIdentity(client, fromRepoId, "app");
      await writeEngineAudit(client, "project.github_identity_changed", { repo_id: fromRepoId, github_identity: "app" });
    }

    // The new repo: a repo moves onto a runner from the sandbox only; the one already on a runner mode keeps its mode.
    if (newRepo.execution_mode === "sandbox") {
      await client.query("UPDATE repos SET execution_mode = 'runner_local', verified_copy_sha256 = NULL, updated_at = now() WHERE account_id = $1 AND id = $2", [accountId, toRepoId]);
      await client.query("SELECT repo_execution_mode_switch_audit($1, 'sandbox', 'runner_local', false, 0)", [toRepoId]);
    }
    // Attach its newest setup that is not removed (a repo switched away earlier keeps its plan), else start one.
    const earlier = (await client.query<{ id: string }>("SELECT id FROM project_setups WHERE account_id = $1 AND repo_id = $2 AND phase <> 'removed' ORDER BY created_at DESC, id DESC LIMIT 1", [accountId, toRepoId])).rows[0];
    let setupId: string;
    if (earlier) {
      setupId = earlier.id;
      await client.query("UPDATE project_setups SET runner_id = $3, updated_at = now() WHERE account_id = $1 AND id = $2", [accountId, setupId, runnerId]);
    } else {
      // The app role may insert only these columns; the machine is written by the update, as a first placement does.
      setupId = (await client.query<{ id: string }>("INSERT INTO project_setups (account_id, repo_id, kind, phase, created_by) VALUES ($1, $2, 'existing', 'survey', $3) RETURNING id", [accountId, toRepoId, userId])).rows[0]!.id;
      await client.query("UPDATE project_setups SET runner_id = $3, updated_at = now() WHERE account_id = $1 AND id = $2", [accountId, setupId, runnerId]);
    }
    if (!before.repo_ids.includes(toRepoId)) {
      await client.query("INSERT INTO engine_bridge_repos (account_id, repo_id, enabled_by) VALUES ($1, $2, $3)", [accountId, toRepoId, userId]);
      await writeEngineAudit(client, "engine_bridge.settings_changed", { kind: "repo_added", repo_id: toRepoId });
    }
    // Operate is the account's one switch: with it on, the new repo is operated too, which a public repo cannot be yet.
    if (before.operate_enabled && o.seen === "public") throw publicPending();
    if (!before.watch_enabled) await setEngineBridgeSettings(client, userId, { watch_enabled: true, operate_enabled: before.operate_enabled }, new Map([[toRepoId, o.seen]]));
    await client.query("SELECT audit_write('project.setup_started', $1::jsonb)", [JSON.stringify({ setup_id: setupId, repo_id: toRepoId, runner_id: runnerId, kind: "existing", from_repo_id: fromRepoId })]);
    await emitSetupChanged(client, { accountId, setupId, repoId: toRepoId });
    await o.beforeCommit?.();
    return { from_repo_id: fromRepoId, to_repo_id: toRepoId, runner_id: runnerId, setup_id: setupId, old_copy: oldCopy, new_setup: earlier === undefined };
  });
}

function parse(body: unknown): { runnerId: string; toRepoId: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw invalid();
  const b = body as Record<string, unknown>;
  const keys = Object.keys(b);
  if (keys.length !== 2 || typeof b.runner_id !== "string" || typeof b.to_repo_id !== "string" || !UUID.test(b.runner_id) || !UUID.test(b.to_repo_id)) throw invalid();
  return { runnerId: b.runner_id.toLowerCase(), toRepoId: b.to_repo_id.toLowerCase() };
}

/** A test seam: runs inside the switch's transaction right before it commits. Never set in production. */
export interface SwitchHooks { beforeCommit?: () => Promise<void> }

/** POST /api/runners/repos/:id/switch. See the header. 200 `{ from_repo_id, to_repo_id, runner_id, setup_id, old_copy, survey }`. */
export async function switchProjectRoute(deps: RunnerCloudDeps, principal: SessionPrincipal, fromRepoId: string, body: unknown, hooks: SwitchHooks = {}): Promise<RunnerHttpResponse> {
  if (!UUID.test(fromRepoId)) throw refuse(404, "not_found", "no such repository");
  fromRepoId = fromRepoId.toLowerCase();
  const input = parse(body);
  if (input.toRepoId === fromRepoId) throw invalid();
  const { accountId, userId } = principal;
  // Before any GitHub read: who may ask, and that both repositories are the account's own.
  const full = await withTenant(deps.appUserPool, accountId, userId, async (client) => {
    if ((await requireMemberRole(client)) === "member") throw refuse(403, "forbidden", "only an owner or admin can switch a machine's project");
    const { rows } = await client.query<{ id: string; gh_owner: string | null; gh_name: string | null }>("SELECT id, gh_owner, gh_name FROM repos WHERE account_id = $1 AND id = ANY ($2::uuid[])", [accountId, [fromRepoId, input.toRepoId]]);
    if (rows.length !== 2) throw refuse(404, "not_found", "no such repository");
    return name(rows.find((r) => r.id === input.toRepoId)!);
  });
  // Asked of GitHub every time and never remembered, as a first placement does; both public and private are accepted, anything else is refused.
  const seen = await readRepoVisibility(deps, accountId, input.toRepoId);
  if (seen === "unknown") throw refuse(409, "repo_visibility_unknown", `GitHub didn't say whether ${full} is public or private. Try again in a minute`);
  let done: SwitchedProject;
  try {
    done = await switchMachineProject(deps, principal, { runnerId: input.runnerId, fromRepoId, toRepoId: input.toRepoId }, { seen, beforeCommit: hooks.beforeCommit });
  } catch (error) {
    if (error instanceof RunnerHttpError) throw error;
    if (error instanceof GithubIdentityForbidden || pgCode(error) === "42501") throw refuse(403, "forbidden", "only an owner or admin can switch a machine's project");
    // 40P01: two changes to one machine waited on each other and Postgres ended this one, which wrote nothing. Retrying is safe.
    if (pgCode(error) === "40P01") throw refuse(409, "placement_busy", "Another change to this machine is in progress. Try again.");
    throw error;
  }
  void markRunnerWork(accountId);
  // A new setup starts its survey after the commit (a public repo's survey waits for the person's consent); the switch stands whatever the survey says.
  const survey = !done.new_setup ? null : seen === "public" ? { started: false as const, code: "public_survey_consent_required" } : await startSurveyAfterConfirm(deps, principal, done.setup_id);
  return { status: 200, body: { ...done, ...(survey === null ? {} : { survey }) }, headers: NO_STORE };
}
