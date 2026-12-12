import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import {
  MACHINE_JOB_MAX_LIFE_S,
  SetupProgressReply,
  TwinCreateProgressBody,
  machineJobOffered,
  twinCreateProgressPath,
  type MachineJob,
  type TwinCreateFailureCode,
  type TwinCreateStep,
} from "@fulcrumaxe/runner-protocol";
import { RUNNER_ONLINE_SECONDS } from "@fx/runner";
import { markRunnerWork } from "@fx/core/src/pendingWork.js";
import { validateNewRepo } from "@fx/core/src/github/repoName.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { RunnerHttpError, asRunner, parseJsonBody, parseMessage, pgCode, type RunnerCloudDeps, type RunnerHttpRequest, type RunnerHttpResponse, type SessionPrincipal } from "./http.js";
import { requireMemberRole } from "./memberRole.js";
import { offerOf } from "./machineJob.js";
import { RunPullRequestError } from "./runPullRequest.js";
import { readRepoVisibility } from "./repoPrivacy.js";
import { readTip } from "./twinSeed.js";
import { guardTwinVisibility } from "./twinVisibility.js";
import { verifyRunnerRequest, withRunnerSession } from "./verifyRunnerRequest.js";

/**
 * D#845 (private twin, made on the person's machine): the cloud's half of the `twin_create` job. The runner's half is fx-runner's `twinCreate.ts`; the rows are migration 1215.
 *
 *   issueTwinCreate    POST /api/v1/repos/:id/twin-create. An owner or admin on a session picks the machine and the owner and name of the private repository. The machine must be the person's own (registered by them, or signed
 *                      in to GitHub as their own linked account): the job acts with the host's `gh`, so another member's machine is never used. Every refusal below is checked BEFORE anything is signed; the
 *                      definer `twin_create_issue` then holds the signed bytes to the rows again (the account's own repository, the requester's own live machine signed in to GitHub as the account named, no twin, no pairing,
 *                      nothing else waiting or running for the repository). The job carries no token: the machine creates the repository with its own `gh` sign-in.
 *   readTwinCreate     GET /api/v1/repos/:id/twin-create. The newest request of the repository (which machine and GitHub account, the step, the failure with a sentence) and the machines that could take one now.
 *   twinCreateProgressRun  POST /api/runner/machine-job/:job_id/twin-create-progress. One report. On the report that finishes the request the cloud calls the existing `twin_record`, with the new repository's row only when the
 *                      App sees a repository with that GitHub id whose owner and name are the ones asked for and which is private (the machine's reported id is never trusted alone); without the row (the twin waits in
 *                      `not_connected` until the repo sync finds the same repository by name) when the App cannot see it yet, which the read shows as `needs_install`; and not at all (`refused`) when the id belongs to another
 *                      repository or a public one. The twin is recorded with its starting point set to the commit the machine pushed. It is NOT seeded: it becomes ready (`checkTwinCreateReady`) once the App's read of the
 *                      repository's default branch equals that commit.
 *   checkTwinCreateReady   The check that makes the twin ready, called right after the report, by the sweep (the seed step of a twin no seed job made falls through to it) and by the person's read.
 *
 * The state of a request (derived from the request, its job and the twin it made; nothing here is kept up to date by a clock):
 *   waiting       issued, the machine has not taken it; or the twin is recorded and connected and the check has not yet seen the commit on the repository
 *   working       a step was reported
 *   done          the twin is ready
 *   needs_install created and recorded, but the App cannot see the repository yet (the twin is not_connected)
 *   not_recorded  created, but `twin_record` refused (a twin or pairing appeared meanwhile, the id was another repository's, the person lost the role), or the twin was refused or removed since
 *   failed        the machine's code, or `job_expired`, `job_silent`, `job_overran` for a job that never finished, or the check found the commit missing or another one on the repository (`push_failed`, `head_moved`)
 * Exits: the runner reports (every step); the person's next read expires a job past its life (`twin_create_lapse`, 1053's rule) and runs the check; the repo sync connects a `not_connected` twin once the App is on the same
 * repository, and the sweep's seed step then runs the check; the person removes a twin that stays not_connected (a different repository carries the id) and starts again after a failure (a failed request is not live). If nobody does
 * anything, a waiting or needs_install twin stays as it is: nothing is deleted, and a repository made by hand on the machine meanwhile is the next try's `name_taken`.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GH_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NO_STORE = { "cache-control": "no-store" } as const;
const refuse = (status: number, code: string, message: string, extra: Record<string, unknown> = {}): RunnerHttpError => new RunnerHttpError(status, code, message, extra);

/** What a person is told for each way a create stopped: one sentence, the true cause, never GitHub's or git's text. */
export const TWIN_CREATE_FAILURE_WORDS: Record<TwinCreateFailureCode, string> = {
  gh_missing: "GitHub's command-line tool (gh) is not installed on that machine.",
  gh_untrusted: "The gh on that machine is not one this account can trust (it must be owned by you, not writable by others).",
  gh_failed: "That machine could not ask GitHub who is signed in.",
  not_signed_in: "Nobody is signed in to GitHub on that machine.",
  owner_mismatch: "The GitHub account signed in on that machine is not the one you chose.",
  no_org_permission: "GitHub does not let that account create repositories in this organization.",
  name_taken: "A repository with that name already exists there. Nothing was changed; pick another name.",
  create_failed: "GitHub refused to create the repository.",
  clone_failed: "That machine could not copy the public repository.",
  head_moved: "The public repository changed while it was being copied. Nothing was created; try again.",
  too_large: "The public repository is too large to copy in one go.",
  push_failed: "The private repository was created but the copy into it did not finish. It exists on GitHub and was not deleted.",
  kind_unsupported: "That machine's runner is too old to create the repository; update it and try again.",
  job_expired: "That machine did not pick the request up in time.",
  job_silent: "That machine stopped reporting before it finished.",
  job_overran: "That machine took too long and was stopped.",
};

type Phase = "none" | "waiting" | "working" | "failed" | "needs_install" | "done" | "not_recorded";

export interface TwinCreateMachine {
  runner_id: string;
  name: string;
  github_login: string;
  /** `login`: the machine is signed in as the owner itself. `org`: the owner is another owner the account already uses (the machine's own check decides if it may create there). */
  fits: "login" | "org";
  last_seen_at: string;
}

export interface TwinCreateRead {
  request: null | {
    id: string;
    phase: Exclude<Phase, "none">;
    step: TwinCreateStep | null;
    machine: { runner_id: string; name: string };
    github_account: { login: string; id: number };
    target: { owner: string; name: string };
    failure_code: TwinCreateFailureCode | null;
    failure_message: string | null;
    /** "A repository by this name exists", as the machine reported it. Never ownership: nothing here decides anything from it (the twin is trusted by owner, name, privacy and the commit the App reads). */
    repo_created: boolean;
    private_full_name: string | null;
    twin_id: string | null;
    record_result: string | null;
    created_at: string;
    updated_at: string;
  };
  owner: string;
  machines: TwinCreateMachine[];
}

interface Facts { accountId: string; repoId: string; ghId: number; owner: string; name: string }

async function loadFacts(client: PoolClient, accountId: string, repoId: string): Promise<Facts> {
  const repo = (await client.query<{ gh_repo_id: string; gh_owner: string | null; gh_name: string | null }>("SELECT gh_repo_id, gh_owner, gh_name FROM repos WHERE account_id = $1 AND id = $2", [accountId, repoId])).rows[0];
  if (!repo) throw refuse(404, "not_found", "no such repository");
  if (repo.gh_owner === null || repo.gh_name === null) throw refuse(409, "repo_unnamed", "this repository has no name on record yet");
  return { accountId, repoId, ghId: Number(repo.gh_repo_id), owner: repo.gh_owner, name: repo.gh_name };
}

interface MachineRow { id: string; name: string | null; last_seen_at: Date; login: string | null; github_user_id: string | null; github_state: string | null; registered_by: string }

/** A machine is the requester's own when they registered it, or when it reports the GitHub account the requester linked to their own sign-in. Never another member's. */
const ownMachine = (m: Pick<MachineRow, "registered_by" | "github_user_id">, userId: string, linkedGithubId: string | null): boolean =>
  m.registered_by === userId || (linkedGithubId !== null && m.github_user_id !== null && m.github_user_id === linkedGithubId);

/** The GitHub account (numeric id) the requester linked to their own sign-in, or null. */
async function linkedGithubId(client: PoolClient, userId: string): Promise<string | null> {
  return (await client.query<{ github_user_id: string | null }>("SELECT github_user_id::text AS github_user_id FROM users WHERE id = $1", [userId])).rows[0]?.github_user_id ?? null;
}

/** The account's machines that are heard from now, not paused or draining, and not removed, with what each said about its GitHub sign-in. Online is the one rule (`RUNNER_ONLINE_SECONDS`). */
async function liveMachines(client: PoolClient, accountId: string, at: Date): Promise<MachineRow[]> {
  return (await client.query<MachineRow>(
    `SELECT r.id, s.name, r.last_seen_at, f.github_login AS login, f.github_user_id::text AS github_user_id, f.github_state, r.registered_by
       FROM runners r
       LEFT JOIN runner_facts f ON f.account_id = r.account_id AND f.runner_id = r.id
       LEFT JOIN runner_settings s ON s.account_id = r.account_id AND s.runner_id = r.id
      WHERE r.account_id = $1 AND r.revoked_at IS NULL AND r.last_seen_at >= $2::timestamptz - make_interval(secs => $3)
        AND COALESCE(s.paused_at IS NULL AND NOT s.draining, true)
      ORDER BY r.last_seen_at DESC, r.id`,
    [accountId, at, RUNNER_ONLINE_SECONDS],
  )).rows;
}

/** The owners the account's repositories already live under (lower case): where the App is installed, so someone there can create repositories. */
async function knownOwners(client: PoolClient, accountId: string): Promise<Set<string>> {
  const rows = (await client.query<{ o: string }>("SELECT DISTINCT lower(gh_owner) AS o FROM repos WHERE account_id = $1 AND gh_owner IS NOT NULL", [accountId])).rows;
  return new Set(rows.map((r) => r.o));
}

const fitsOwner = (login: string, owner: string, known: Set<string>): "login" | "org" | null =>
  login.toLowerCase() === owner.toLowerCase() ? "login" : known.has(owner.toLowerCase()) ? "org" : null;

/** The machines that could take a create under `owner` right now: the requester's own, online, listing `twin_v1`, signed in to GitHub, and as the owner or under an owner the account already uses. Machines signed in as the owner come first. */
export async function eligibleTwinMachines(client: PoolClient, accountId: string, userId: string, owner: string, at: Date): Promise<TwinCreateMachine[]> {
  const known = await knownOwners(client, accountId);
  const linked = await linkedGithubId(client, userId);
  const out: TwinCreateMachine[] = [];
  for (const m of await liveMachines(client, accountId, at)) {
    if (!ownMachine(m, userId, linked)) continue;
    if (m.github_state !== "ok" || m.login === null) continue;
    if (!machineJobOffered("twin_create", "any", await offerOf(client, { accountId, runnerId: m.id }))) continue;
    const fits = fitsOwner(m.login, owner, known);
    if (fits === null) continue;
    out.push({ runner_id: m.id, name: m.name ?? "Unnamed machine", github_login: m.login, fits, last_seen_at: m.last_seen_at.toISOString() });
  }
  return out.sort((x, y) => (x.fits === y.fits ? 0 : x.fits === "login" ? -1 : 1));
}

export interface TwinCreateInput { runner_id: string; owner: string; name: string }
export interface IssuedTwinCreate { request_id: string; job_id: string }

export async function issueTwinCreate(deps: RunnerCloudDeps, principal: SessionPrincipal, repoId: string, input: TwinCreateInput): Promise<IssuedTwinCreate> {
  const signer = (await deps.engineCommandSigner?.()) ?? null;
  const port = deps.pullRequests ?? null;
  if (signer?.signMachineJob === undefined || port === null) throw refuse(503, "not_configured", "the cloud cannot issue a twin create now");
  if (!UUID.test(repoId)) throw refuse(404, "not_found", "no such repository");
  if (!UUID.test(input.runner_id)) throw refuse(404, "runner_not_found", "no such machine");
  if (!GH_OWNER.test(input.owner) || !validateNewRepo({ name: input.name, visibility: "private", autoInit: false }).ok) throw refuse(422, "validation_failed", "the owner or the name is not one GitHub accepts");
  const at = (deps.now ?? (() => new Date()))();
  const tenant = <T>(fn: (client: PoolClient) => Promise<T>) => withTenant(deps.appUserPool, principal.accountId, principal.userId, fn);
  const picked = await tenant(async (client) => {
    const role = await requireMemberRole(client);
    if (role !== "owner" && role !== "admin") throw refuse(403, "forbidden", "only an owner or admin can make a private twin");
    const facts = await loadFacts(client, principal.accountId, repoId.toLowerCase());
    const runnerId = input.runner_id.toLowerCase();
    const owned = (await client.query<{ registered_by: string }>("SELECT registered_by FROM runners WHERE account_id = $1 AND id = $2 AND revoked_at IS NULL", [principal.accountId, runnerId])).rows[0];
    if (!owned) throw refuse(404, "runner_not_found", "no such machine");
    const live = (await liveMachines(client, principal.accountId, at)).find((m) => m.id === runnerId);
    // The person's own machine only, said before anything about it (online, signed in) is: the job acts with that host's own GitHub sign-in.
    if (!ownMachine({ registered_by: owned.registered_by, github_user_id: live?.github_user_id ?? null }, principal.userId, await linkedGithubId(client, principal.userId))) throw refuse(403, "runner_not_yours", "that machine belongs to another member; choose one of your own");
    if (!live) throw refuse(409, "runner_offline", "that machine is not online or is paused");
    if (!machineJobOffered("twin_create", "any", await offerOf(client, { accountId: principal.accountId, runnerId }))) throw refuse(409, "runner_cannot_create", "that machine's runner is too old to create the repository; update it first");
    if (live.github_state !== "ok" || live.login === null || live.github_user_id === null) throw refuse(409, "github_account_unknown", "that machine is not signed in to GitHub");
    if (fitsOwner(live.login, input.owner, await knownOwners(client, principal.accountId)) === null) throw refuse(409, "github_account_mismatch", "the GitHub account signed in on that machine is not the owner you chose and has no repository there");
    return { facts, runnerId, login: live.login, ghUserId: Number(live.github_user_id) };
  });
  if (input.owner.toLowerCase() === picked.facts.owner.toLowerCase() && input.name.toLowerCase() === picked.facts.name.toLowerCase()) throw refuse(422, "validation_failed", "the private repository must be a different repository from the public one");
  let seen: { branch: string; tip: string | null };
  try {
    seen = await readTip(port, { id: repoId.toLowerCase(), owner: picked.facts.owner, name: picked.facts.name });
  } catch (error) {
    if (error instanceof RunPullRequestError) throw refuse(503, "github_unavailable", "GitHub could not be asked");
    throw error;
  }
  if (seen.tip === null) throw refuse(409, "default_branch_empty", "the public repository has no commit on its default branch");
  const requestId = randomUUID();
  const jobId = randomUUID();
  const expires = new Date(at.getTime() + MACHINE_JOB_MAX_LIFE_S * 1000);
  const signed = signer.signMachineJob({
    v: 1, job_id: jobId, runner_id: picked.runnerId, repo_gh_id: picked.facts.ghId, requires_engine: "any", issued_at: at.toISOString(), expires_at: expires.toISOString(), kind: "twin_create",
    args: {
      twin_request_id: requestId,
      public: { owner: picked.facts.owner, name: picked.facts.name, gh_id: picked.facts.ghId, default_branch: seen.branch, head_sha: seen.tip },
      private: { owner: input.owner, name: input.name },
      account: { login: picked.login, github_user_id: picked.ghUserId },
    },
  } as MachineJob);
  const result = await asPerson(() =>
    tenant(async (client) => {
      // One issuer per repository at a time, and a job past its life is expired first, so a request that went quiet does not hold the next one.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`twin_create:${principal.accountId}:${picked.facts.repoId}`]);
      await client.query("SELECT twin_create_lapse($1::uuid)", [picked.facts.repoId]);
      return (await client.query<{ o_result: string }>("SELECT o_result FROM twin_create_issue($1::uuid, $2::uuid, $3::uuid, $4::jsonb, $5, $6)", [requestId, jobId, picked.facts.repoId, JSON.stringify(signed), at, expires])).rows[0]!.o_result;
    }),
  );
  const refusals: Record<string, [number, string, string]> = {
    not_found: [404, "not_found", "no such repository"],
    runner_gone: [404, "runner_not_found", "no such machine"],
    not_yours: [403, "runner_not_yours", "that machine belongs to another member; choose one of your own"],
    account_mismatch: [409, "github_account_mismatch", "that machine is no longer signed in to GitHub as the account it reported"],
    pairing_exists: [409, "pairing_exists", "this repository is paired with a public code repository; remove the pairing first"],
    twin_exists: [409, "twin_exists", "this repository already has a private twin"],
    job_live: [409, "twin_create_live", "a private repository is already being created for this repository"],
  };
  if (result !== "ok") {
    const [status, code, message] = refusals[result] ?? [409, "twin_state", "the private twin cannot be created now"];
    throw refuse(status, code, message);
  }
  // Push, not poll: a hint written after the commit; the machine's next claim finds the job whatever happens to the hint.
  void markRunnerWork(principal.accountId);
  return { request_id: requestId, job_id: jobId };
}

async function asPerson<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (pgCode(error) === "42501") throw refuse(403, "forbidden", "only an owner or admin can make a private twin");
    throw error;
  }
}

interface RequestRow {
  id: string; runner_id: string; gh_login: string; gh_user_id: string; target_owner: string; target_name: string; state: "issued" | "working" | "failed" | "created"; step: TwinCreateStep | null;
  failure_code: TwinCreateFailureCode | null; repo_created: boolean; private_gh_id: string | null; private_full_name: string | null; record_result: string | null; created_at: Date; updated_at: Date;
  job_state: string; job_failure: string | null; machine_name: string | null; twin_id: string | null; twin_state: string | null; twin_failure: string | null;
}

/** The request's phase, from the request row, its job and the twin it made (its real state, not the request's own record of the call). Pure. */
export function twinCreatePhase(r: Pick<RequestRow, "state" | "job_state" | "job_failure" | "failure_code" | "record_result" | "twin_state"> & { twin_failure?: string | null }): { phase: Exclude<Phase, "none">; code: TwinCreateFailureCode | null } {
  if (r.state === "failed") return { phase: "failed", code: r.failure_code };
  if ((r.state === "issued" || r.state === "working") && ["expired", "superseded", "failed"].includes(r.job_state)) {
    const code = (["job_expired", "job_silent", "job_overran"] as const).find((c) => c === r.job_failure) ?? "job_expired";
    return { phase: "failed", code };
  }
  if (r.state === "issued") return { phase: "waiting", code: null };
  if (r.state === "working" || r.record_result === null) return { phase: "working", code: null };
  if (r.record_result !== "ok") return { phase: "not_recorded", code: null };
  // Recorded: what the twin itself is now. Ready is the only `done`.
  switch (r.twin_state) {
    case "ready": case "paused": case "conflict": return { phase: "done", code: null };
    case "not_connected": return { phase: "needs_install", code: null };
    case "seeding": return { phase: "waiting", code: null };
    case "failed": return { phase: "failed", code: r.twin_failure === "twin_head_moved" ? "head_moved" : "push_failed" };
    default: return { phase: "not_recorded", code: null };
  }
}

/** The twin of the newest recorded request of a repository that is still seeding: the one the check can make ready. */
async function pendingTwin(client: PoolClient, accountId: string, repoId: string): Promise<string | null> {
  return (await client.query<{ id: string }>(
    `SELECT t.id FROM repo_twins t
      WHERE t.account_id = $1 AND t.public_repo_id = $2 AND t.state = 'seeding'
        AND EXISTS (SELECT 1 FROM twin_create_requests q WHERE q.account_id = t.account_id AND q.public_repo_id = t.public_repo_id AND q.private_gh_id = t.private_gh_repo_id AND q.state = 'created' AND q.record_result = 'ok')`,
    [accountId, repoId],
  )).rows[0]?.id ?? null;
}

export async function readTwinCreate(deps: RunnerCloudDeps, principal: SessionPrincipal, repoId: string, owner?: string): Promise<TwinCreateRead> {
  if (!UUID.test(repoId)) throw refuse(404, "not_found", "no such repository");
  if (owner !== undefined && !GH_OWNER.test(owner)) throw refuse(422, "validation_failed", "the owner is not one GitHub accepts");
  const at = (deps.now ?? (() => new Date()))();
  // A twin a create made that is waiting for the check gets it now, so the read shows the twin's true state and not a stale one. No GitHub call runs inside a transaction; a check that cannot know leaves the twin as it is.
  const waiting = await asPerson(() => withTenant(deps.appUserPool, principal.accountId, principal.userId, async (client) => {
    const role = await requireMemberRole(client);
    return role === "owner" || role === "admin" ? pendingTwin(client, principal.accountId, repoId.toLowerCase()) : null;
  }));
  if (waiting !== null) await checkTwinCreateReady(deps, principal, waiting);
  return asPerson(() =>
    withTenant(deps.appUserPool, principal.accountId, principal.userId, async (client) => {
      const role = await requireMemberRole(client);
      if (role !== "owner" && role !== "admin") throw refuse(403, "forbidden", "only an owner or admin can make a private twin");
      const facts = await loadFacts(client, principal.accountId, repoId.toLowerCase());
      await client.query("SELECT twin_create_lapse($1::uuid)", [facts.repoId]);
      const row = (await client.query<RequestRow>(
        `SELECT q.id, q.runner_id, q.gh_login, q.gh_user_id::text, q.target_owner, q.target_name, q.state, q.step, q.failure_code, q.repo_created, q.private_gh_id::text, q.private_full_name, q.record_result, q.created_at, q.updated_at,
                j.state AS job_state, j.failure_code AS job_failure, s.name AS machine_name, t.id AS twin_id, t.state AS twin_state, t.failure_code AS twin_failure
           FROM twin_create_requests q
           JOIN machine_jobs j ON j.account_id = q.account_id AND j.id = q.job_id
           LEFT JOIN runner_settings s ON s.account_id = q.account_id AND s.runner_id = q.runner_id
           LEFT JOIN repo_twins t ON t.account_id = q.account_id AND t.public_repo_id = q.public_repo_id AND t.private_gh_repo_id = q.private_gh_id AND t.state <> 'removed'
          WHERE q.account_id = $1 AND q.public_repo_id = $2 ORDER BY q.created_at DESC, q.id DESC LIMIT 1`,
        [principal.accountId, facts.repoId],
      )).rows[0];
      const wanted = owner ?? row?.target_owner ?? facts.owner;
      const machines = await eligibleTwinMachines(client, principal.accountId, principal.userId, wanted, at);
      if (!row) return { request: null, owner: wanted, machines };
      const { phase, code } = twinCreatePhase(row);
      return {
        request: {
          id: row.id, phase, step: row.step, machine: { runner_id: row.runner_id, name: row.machine_name ?? "Unnamed machine" }, github_account: { login: row.gh_login, id: Number(row.gh_user_id) },
          target: { owner: row.target_owner, name: row.target_name }, failure_code: code, failure_message: code === null ? null : TWIN_CREATE_FAILURE_WORDS[code], repo_created: row.repo_created,
          private_full_name: row.private_full_name, twin_id: row.twin_id, record_result: row.record_result, created_at: row.created_at.toISOString(), updated_at: row.updated_at.toISOString(),
        },
        owner: wanted,
        machines,
      };
    }),
  );
}

/**
 * POST /api/runner/machine-job/:job_id/twin-create-progress. Same door as the session job report: the signature with a single-use nonce, then `twin_create_progress_record` (the fence and the write). 200 `{recorded: true}`,
 * 404 `not_found` (not this runner's job, or not a twin create), 409 `job_not_active`, 409 `seq_not_increasing`, 400 `invalid_message` for a body outside the protocol or one the definer refuses. The report that finishes
 * the request records the twin in its own transaction, as the person who asked (their owner or admin role is checked again by `twin_record`; a person who has left since gets `refused`, and the repository stays).
 */
export async function twinCreateProgressRun(deps: RunnerCloudDeps, req: RunnerHttpRequest, jobId: string): Promise<RunnerHttpResponse> {
  const runner = await verifyRunnerRequest(deps, twinCreateProgressPath(jobId), req, { replay: "once" });
  // After the signature, not before: an unsigned caller must not learn from a 404 which ids are well formed.
  if (!UUID.test(jobId)) throw refuse(404, "not_found", "no such job");
  const body = parseMessage(TwinCreateProgressBody, parseJsonBody(req));
  const finished: { publicRepo: string; userId: string; ghId: number; owner: string; name: string }[] = [];
  const result = await asRunner(async () => {
    try {
      return await withRunnerSession(deps.appUserPool, runner, async (client) => {
        const { rows } = await client.query<{ o_result: string; o_public_repo: string | null; o_requested_by: string | null; o_private_gh_id: string | null; o_target_owner: string | null; o_target_name: string | null; o_done: boolean }>(
          "SELECT o_result, o_public_repo, o_requested_by, o_private_gh_id, o_target_owner, o_target_name, o_done FROM twin_create_progress_record($1::uuid, $2, $3, $4, $5, $6, $7, $8)",
          [jobId.toLowerCase(), body.seq, body.step, body.state, body.failure_code ?? null, body.repo_created ?? null, body.private_gh_id ?? null, body.head_sha ?? null],
        );
        const row = rows[0];
        if (row?.o_result === "ok" && row.o_done) finished.push({ publicRepo: row.o_public_repo!, userId: row.o_requested_by!, ghId: Number(row.o_private_gh_id), owner: row.o_target_owner!, name: row.o_target_name! });
        return row?.o_result ?? "not_found";
      });
    } catch (error) {
      // A shape the schema allows but the definer does not (a step that goes back, a code that is not the protocol's): a bad report, not a server fault.
      if (pgCode(error) === "23514" || pgCode(error) === "22023") throw refuse(400, "invalid_message", "the message does not match the protocol");
      throw error;
    }
  });
  // The report is committed. What the cloud does with the finished repository comes after it (GitHub is asked outside any transaction), and its failure never undoes or fails the report.
  for (const f of finished) await recordTwin(deps, runner, jobId.toLowerCase(), f);
  if (result === "ok") return { status: 200, body: SetupProgressReply.parse({ recorded: true }), headers: NO_STORE };
  if (result === "not_active") throw refuse(409, "job_not_active", "this job is not running");
  if (result === "seq") throw refuse(409, "seq_not_increasing", "the sequence number is not above the last one");
  throw refuse(404, "not_found", "no such job");
}

/**
 * `twin_record` for a created repository. The machine's reported GitHub id picks nothing by itself: the twin is attached to the App's row only when that row, found by the id, carries the owner and name that were asked for and
 * the App reads the repository as private. A row with that id under another name, or a public one, is `refused` (nothing attached, and no fallback to waiting for the id to appear: it is not the repository asked for). With no
 * row the twin is recorded `not_connected` and the repo sync connects it by the same owner-and-name rule (1215's `twin_connect_seen`). The twin is recorded as the person who asked (`twin_record` checks their owner or admin role
 * again); the outcome is kept once on the request, and the twin's starting point is set with it.
 */
async function recordTwin(deps: RunnerCloudDeps, runner: Parameters<typeof withRunnerSession>[1], jobId: string, r: { publicRepo: string; userId: string; ghId: number; owner: string; name: string }): Promise<void> {
  const accountId = runner.accountId;
  const rows = (await withRunnerSession(deps.appUserPool, runner, (client) =>
    client.query<{ id: string; gh_owner: string | null; gh_name: string | null }>(
      "SELECT id, gh_owner, gh_name FROM repos WHERE account_id = $1 AND gh_repo_id = $2 AND product = 'team' AND installation_id IS NOT NULL AND id <> $3",
      [accountId, r.ghId, r.publicRepo],
    ),
  )).rows;
  const asked = rows.find((x) => x.gh_owner?.toLowerCase() === r.owner.toLowerCase() && x.gh_name?.toLowerCase() === r.name.toLowerCase());
  // Another repository carries the id (a forged or mistaken report), or the one asked for is not private: never attached.
  let verdict: "attach" | "wait" | "refuse" = rows.length > 0 && asked === undefined ? "refuse" : asked === undefined ? "wait" : "attach";
  if (asked !== undefined) {
    const seen = await readRepoVisibility(deps, accountId, asked.id);
    verdict = seen === "private" ? "attach" : seen === "public" ? "refuse" : "wait";
  }
  const twinId = await withRunnerSession(deps.appUserPool, runner, async (client) => {
    if (verdict === "refuse") {
      await client.query("SELECT twin_create_recorded($1::uuid, 'refused')", [jobId]);
      return null;
    }
    await client.query("SAVEPOINT twin_create_record");
    let outcome: string;
    let id: string | null = null;
    try {
      // twin_record is a person's: the one who asked, owner or admin, which it checks again.
      await client.query("SELECT set_config('app.user_id', $1, true)", [r.userId]);
      const row = (await client.query<{ o_result: string; o_id: string | null }>("SELECT o_result, o_id FROM twin_record($1::uuid, $2::uuid, $3, $4)", [r.publicRepo, verdict === "attach" ? asked!.id : null, r.ghId, r.name])).rows[0];
      outcome = row?.o_result ?? "refused";
      id = row?.o_id ?? null;
      await client.query("RELEASE SAVEPOINT twin_create_record");
    } catch (error) {
      if (pgCode(error) !== "42501" && pgCode(error) !== "22023") throw error;
      await client.query("ROLLBACK TO SAVEPOINT twin_create_record");
      outcome = "refused";
    }
    await client.query("SELECT set_config('app.user_id', '', true)");
    await client.query("SELECT twin_create_recorded($1::uuid, $2)", [jobId, ["ok", "not_found", "pairing_exists", "twin_exists"].includes(outcome) ? outcome : "refused"]);
    return outcome === "ok" && verdict === "attach" ? id : null;
  });
  if (twinId === null) return;
  try {
    await checkTwinCreateReady(deps, { accountId, userId: null }, twinId);
  } catch (error) {
    // fx-swallow-ok: the check is retried by the sweep and by the person's read; the finished report and the recorded twin stay
    console.warn(`twin create: readiness check deferred (${error instanceof RunnerHttpError ? error.code : "error"})`);
  }
}

export type TwinCreateReady = "ready" | "failed" | "refused" | "not_ready" | "not_found" | "github_unavailable";

/**
 * The check that makes the twin of a finished create ready (migration 1215's `twin_create_ready`): only a twin that is `seeding` with its repository connected and that a created and recorded request made is read. It reads the
 * repository's visibility (a public one refuses the twin, an unreadable one leaves it) and its default branch's tip through the App; the twin becomes ready only when the tip equals the commit the machine reported, and fails
 * when the branch has none or another. A GitHub that cannot be asked leaves the twin as it is. `userId` is null for the sweep's own session (no person); a person must be an owner or admin (the definer re-checks).
 */
export async function checkTwinCreateReady(deps: Pick<RunnerCloudDeps, "appUserPool" | "pullRequests" | "repoVisibility" | "repoVisibilityTimeoutMs">, principal: { accountId: string; userId: string | null }, twinId: string): Promise<TwinCreateReady> {
  const port = deps.pullRequests ?? null;
  if (port === null) return "github_unavailable";
  const tenant = <T>(fn: (client: PoolClient) => Promise<T>) => (principal.userId === null ? withTenant(deps.appUserPool, principal.accountId, fn) : withTenant(deps.appUserPool, principal.accountId, principal.userId, fn));
  const target = await tenant(async (client) =>
    (await client.query<{ gh_owner: string | null; gh_name: string | null; repo_id: string }>(
      `SELECT r.gh_owner, r.gh_name, r.id AS repo_id FROM repo_twins t JOIN repos r ON r.account_id = t.account_id AND r.id = t.private_repo_id
        WHERE t.account_id = $1 AND t.id = $2 AND t.state = 'seeding'
          AND EXISTS (SELECT 1 FROM twin_create_requests q WHERE q.account_id = t.account_id AND q.public_repo_id = t.public_repo_id AND q.private_gh_id = t.private_gh_repo_id AND q.state = 'created' AND q.record_result = 'ok')`,
      [principal.accountId, twinId.toLowerCase()],
    )).rows[0] ?? null,
  );
  if (target === null || target.gh_owner === null || target.gh_name === null) return "not_ready";
  const visible = await guardTwinVisibility(deps, principal, twinId);
  if (visible !== "ok") return visible === "refused" ? "refused" : "github_unavailable";
  let tip: string | null;
  try {
    tip = (await readTip(port, { id: target.repo_id, owner: target.gh_owner, name: target.gh_name })).tip;
  } catch (error) {
    if (error instanceof RunPullRequestError) return "github_unavailable";
    throw error;
  }
  return tenant(async (client) => (await client.query<{ o_result: TwinCreateReady }>("SELECT o_result FROM twin_create_ready($1::uuid, $2)", [twinId.toLowerCase(), tip])).rows[0]!.o_result);
}
