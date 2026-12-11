import type { PoolClient } from "pg";
import { withTenant } from "@fx/db/src/withTenant.js";
import { RunnerHttpError, type RunnerCloudDeps, type RunnerHttpResponse, type SessionPrincipal } from "./http.js";
import { requireMemberRole } from "./memberRole.js";
import { githubFailure } from "./setupJobs.js";
import { readLayoutState, type LayoutClashes } from "./setupLayout.js";
import type { PullRequestRepo } from "./runPullRequest.js";

/**
 * Bug 7: what the setup screen shows beside the Start button, read from the repository on every call (never stored). `GET /api/v1/setups/:id/layout`, an owner or admin with a session.
 *
 * The state is derived from the same check Start runs (`readLayoutState`): `s1` a clean repository with no engine install; `s2` our install, every plan path replaceable (a notice, not a refusal); `s3` a plan file edited after we wrote it;
 * `s4` a file we did not write; `s5` more than one of those kinds; `s6` an old marker that recorded no ids. The paths are repo paths only (at most `LAYOUT_PATHS_MAX`), never content, an id or a hash.
 * Refusals: 403 `forbidden`; 404 `not_found`; 409 `setup_phase` (not at the plan step), `plan_not_approved`; 503 `repo_tree_unknown`; 502 `github_refused`.
 */
export type LayoutStateName = "s1" | "s2" | "s3" | "s4" | "s5" | "s6";
export interface SetupLayoutState {
  state: LayoutStateName;
  /** True when the engine's install marker is in the repository: "Keep the existing engine" is offered then (never in `s1`). */
  skip_offered: boolean;
  /** The plan files of our own install that Start would replace (`s2`). */
  replaced: string[];
  groups: LayoutClashes["groups"];
  /** How many paths clash before the list is cut. */
  all: number;
}

export const stateOf = (clash: LayoutClashes): LayoutStateName => {
  const kinds = [clash.groups.ours_edited, clash.groups.no_hash, clash.groups.foreign].filter((g) => g.length > 0).length;
  if (clash.all === 0) return clash.marker ? "s2" : "s1";
  if (kinds > 1) return "s5";
  if (clash.groups.ours_edited.length > 0) return "s3";
  if (clash.groups.no_hash.length > 0) return "s6";
  return "s4";
};

/** What a setup at the plan step reads from: its repository and the plan its approved draft holds. */
export interface PlanSource { setupId: string; phase: string; repo: PullRequestRepo; plan: { roadmap: Array<{ row_key: string }>; prd_md: string } | null }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Reads one setup of the account, with its repository and approved plan. Every query names the account on top of row security. 404 for a setup of another account. */
export async function loadPlanSource(client: PoolClient, accountId: string, setupId: string, lock = false): Promise<PlanSource> {
  const s = (
    await client.query<{ id: string; repo_id: string; phase: string; gh_owner: string | null; gh_name: string | null }>(
      `SELECT s.id, s.repo_id, s.phase, r.gh_owner, r.gh_name FROM project_setups s JOIN repos r ON r.account_id = s.account_id AND r.id = s.repo_id
        WHERE s.account_id = $1 AND s.id = $2${lock ? " FOR UPDATE OF s" : ""}`,
      [accountId, setupId],
    )
  ).rows[0];
  if (!s) throw new RunnerHttpError(404, "not_found", "no such setup");
  const draft = (await client.query<{ prd_md: string; roadmap: unknown }>(
    "SELECT prd_md, roadmap FROM project_drafts WHERE account_id = $1 AND repo_id = $2 AND setup_id = $3 AND status = 'approved' ORDER BY version DESC LIMIT 1",
    [accountId, s.repo_id, s.id],
  )).rows[0];
  const rows = draft !== undefined && Array.isArray(draft.roadmap) ? (draft.roadmap as Array<Record<string, unknown>>).filter((row) => row["keep"] === true && typeof row["row_key"] === "string") : [];
  return {
    setupId: s.id, phase: s.phase,
    repo: { id: s.repo_id, owner: s.gh_owner ?? "", name: s.gh_name ?? "" },
    plan: draft === undefined ? null : { roadmap: rows.map((row) => ({ row_key: row["row_key"] as string })), prd_md: draft.prd_md },
  };
}

/** Reads the repository for a plan, mapping a failed read to the fixed statuses. */
export async function readRepoFor(deps: RunnerCloudDeps, source: PlanSource & { plan: NonNullable<PlanSource["plan"]> }): Promise<LayoutClashes> {
  if (source.repo.owner === "" || source.repo.name === "") throw new RunnerHttpError(409, "plan_invalid", "the repository has no name on record");
  try {
    return await readLayoutState(deps.setupInstall, source.repo, source.plan);
  } catch (error) {
    if (error instanceof RunnerHttpError) throw error;
    return githubFailure(error);
  }
}

export async function setupLayoutStateRun(deps: RunnerCloudDeps, principal: SessionPrincipal, setupId: string): Promise<RunnerHttpResponse> {
  if (!UUID.test(setupId)) throw new RunnerHttpError(404, "not_found", "no such setup");
  const source = await withTenant(deps.appUserPool, principal.accountId, principal.userId, async (client) => {
    const role = await requireMemberRole(client);
    if (role !== "owner" && role !== "admin") throw new RunnerHttpError(403, "forbidden", "only an owner or admin can read the repository's state for the install");
    return loadPlanSource(client, principal.accountId, setupId.toLowerCase());
  });
  if (source.phase !== "plan") throw new RunnerHttpError(409, "setup_phase", "the setup is not at the plan step");
  if (source.plan === null || source.plan.roadmap.length === 0) throw new RunnerHttpError(409, "plan_not_approved", "no approved plan for this setup");
  const clash = await readRepoFor(deps, { ...source, plan: source.plan });
  const body: SetupLayoutState = { state: stateOf(clash), skip_offered: clash.marker, replaced: clash.replaced, groups: clash.groups, all: clash.all };
  return { status: 200, body, headers: { "cache-control": "no-store" } };
}
