import { randomUUID } from "node:crypto";
import type { KeyObject } from "node:crypto";
import type { Pool } from "pg";
import {
  CHECK_RUN_ROLE,
  CONTINUES_CROSS_SIDE_MIN_PROTOCOL,
  CHILD_BRANCH_JOB_MIN_PROTOCOL,
  isChildItemBranch,
  MEMORY_JOB_MIN_PROTOCOL,
  EXCLUDES_JOB_MIN_PROTOCOL,
  PINS_JOB_MIN_PROTOCOL,
  BASE_SHA_JOB_MIN_PROTOCOL,
  BASE_SHA_RUN_BRANCH_JOB_MIN_PROTOCOL,
  SPILL_JOB_MIN_PROTOCOL,
  CHECK_JOB_MIN_PROTOCOL,
  CONFLICT_ATTEST_JOB_MIN_PROTOCOL,
  SCOPE_JOB_MIN_PROTOCOL,
  BROWSER_METHOD_JOB_MIN_PROTOCOL,
  FIX_ROUND_KIND_JOB_MIN_PROTOCOL,
  JobConflictRoundSchema,
  CONTEXT_WINDOW_JOB_MIN_PROTOCOL,
  ITEM_PR_BRANCH,
  RESEARCHER_ROLE,
  REVIEW_JOB_ROLES,
  SURVEY_ROLE,
  publicRepoAllowed,
  jobCarriesPinnedCommit,
  CONFINED_READ_ROLES,
  RUNNER_ELIGIBLE_ROLES,
  SESSION_ID_PATTERN,
  JobSchema,
  parseAllowanceSet,
  canonicalJson,
  sha256Text,
  signJob,
  bindJob,
  type BindJobInput,
  signEngineCommand,
  signSandboxCommand,
  signMachineJob,
  signAppBackendJob,
  signMachineCommand,
  HOSTED_CLAIM_REPLY_BUDGET_BYTES,
  worstCaseClaimReplyBytes,
  type AllowanceSet,
  type MachineJob,
  type AppBackendJob,
  type SignedAppBackendJob,
  type MachineCommand,
  type SignedMachineCommand,
  type SignedMachineJob,
  type BrowserMethod,
  DEPLOY_VERIFIER_ROLE,
  CHECK_FIX_SCOPE_EXTRA_MAX,
  MAX_JOB_SCOPE_ENTRIES,
  checkFixScopeExtra,
  type Job,
  type SignedJob,
  type EngineCommand,
  type SignedEngineCommand,
  type SandboxCommand,
  type SignedSandboxCommand,
} from "@fulcrumaxe/runner-protocol";
import { resolveRunContextBudget } from "@fx/core/src/context/contextBudget.js";
import { readItemRules } from "@fx/core/src/context/contextRules.js";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { parseAcceptanceScope } from "@fx/core/src/specs/acceptanceScope.js";
import { resolveBuildIdentity } from "@fx/core/src/work-items/buildIdentity.js";
import { runnerToolsForRole } from "../agentConfig.js";
import { RUNNER_RUN_BRANCH, SPEC_PINNED_RUNNER_ROLES, readRecordedRunnerBranch, recordRunnerDispatchBase, writeRunnerJob } from "../runStatusWriter.js";
import type { ExecutionRun } from "../executionTarget.js";
import { RUNNER_QUEUE_TTL_MS, type JobIssuer, type JobMode, type RepoVisibilityPort, type RunContinues } from "./runnerTarget.js";

/**
 * D#6 R3b (correction C12 sections 2.3, 2.4, 2.8): the real `JobIssuer`. It builds the job for a runner run, has a
 * `JobSigner` sign it, and records the signed job through `agent_run_set_runner_job` (R3a's definer, the only writer of
 * `agent_runs.job_signed`).
 *
 *  - The private key is not here. `JobSigner` is a port; the Ed25519 key behind it is read from the process environment in
 *    the worker's composition root and nowhere else, so this package still reads no `process.env`.
 *  - `repo.private` is the literal `true` and is set only after the `RepoVisibilityPort` has said so again at issue time
 *    (admit asked earlier; the repo may have been made public since). A public repo and one the port cannot read both
 *    throw, and nothing is recorded, so a run is never queued with a job behind it that names a public repo.
 *  - `role_tools_sha256` is the digest of the tool table this package holds for the role (`toolsForRole`). A runner
 *    refuses a job whose value differs from its own table's entry (R4b).
 *  - The task prompt and the role card travel with a digest each. The text of both is whatever the run was started with;
 *    the issuer does not read or rewrite it.
 *  - Every refusal is a `JobIssueError` with a closed code, and nothing is recorded: the run stays `pending` without a
 *    job, and `RunnerTarget.dispatch` rejects, so `startAgentRun` fails the run.
 */

export type JobIssueErrorCode =
  | "public_repo"
  | "repo_visibility_unknown"
  /** D#845 ON-10e2b (Ruling 106.1): a public repo's survey run whose start did not record the person's consent (the repo was private when the start read it). */
  | "public_survey_consent_required"
  | "role_not_runner_eligible"
  | "no_repository"
  | "repository_unreadable"
  | "spec_without_discussion"
  | "continues_without_parent"
  | "continues_session_invalid"
  | "continues_without_branch"
  | "continues_branch_mismatch"
  | "continues_base_unavailable"
  | "continues_base_invalid"
  | "continues_pr_not_open"
  | "continues_pr_mismatch"
  | "continues_identity_refused"
  | "continues_branch_protected"
  | "continues_role_not_executor"
  | "review_without_head"
  | "review_sha_prompt_mismatch"
  | "sandbox_allowances_invalid"
  | "excludes_unreadable"
  | "conflict_round_invalid"
  | "job_invalid"
  /** The reply that would carry the signed job is over what a hosted function can send (`HOSTED_CLAIM_REPLY_BUDGET_BYTES`). Nothing is recorded. */
  | "job_too_large"
  | "job_not_recorded";

export class JobIssueError extends Error {
  readonly code: JobIssueErrorCode;
  /**
   * True only when the refusal came from a failure that may pass (GitHub could not be reached to read a continuation's branch head). The
   * follow-up dispatch leaves such a child pending for the sweeper's retry instead of failing it. Every other refusal is final.
   */
  readonly retryable: boolean;
  constructor(code: JobIssueErrorCode, options: { retryable?: boolean } = {}) {
    super(`job issuer: ${code}`);
    this.name = "JobIssueError";
    this.code = code;
    this.retryable = options.retryable === true;
  }
}

/** Signs a job. The only holder of the private key; the implementation is built in the worker's composition root. */
export interface JobSigner {
  /** The `key_id` a runner uses to find the public key. */
  readonly keyId: string;
  sign(job: Job): SignedJob;
  /** Signs an engine bridge command (`purpose: engine_command_v1`) with the same key and `key_id`; the runner trusts both for jobs and for commands. */
  signEngineCommand(command: EngineCommand): SignedEngineCommand;
  /** D#587 B-7b: signs a sandbox command (`purpose: sandbox_command_v1`) with the same key and `key_id`. */
  signSandboxCommand(command: SandboxCommand): SignedSandboxCommand;
  /** D#845 ON-8b: signs a machine job with the same key and `key_id`. */
  signMachineJob(job: MachineJob): SignedMachineJob;
  /** Forge FA-11a: signs an app backend job with the same key and `key_id`. */
  signAppBackendJob(job: AppBackendJob): SignedAppBackendJob;
  /** D#845 MC-8a: signs a machine command (`purpose: machine_command_v1`) with the same key and `key_id`. */
  signMachineCommand(command: MachineCommand): SignedMachineCommand;
  /** PH-4.10x: binds an already signed job to the runner that claimed it (purpose `job_claim_v1`, short life), with the same key and `key_id`. Called at claim time by the worker. */
  bindClaim(signed: SignedJob, input: BindJobInput): SignedJob;
}

/** A signer over an Ed25519 key the caller already holds. The key never leaves this closure. */
export function createJobSigner(input: { keyId: string; privateKey: KeyObject }): JobSigner {
  if (input.privateKey.type !== "private" || input.privateKey.asymmetricKeyType !== "ed25519") {
    throw new TypeError("createJobSigner: the key must be an Ed25519 private key");
  }
  const { keyId, privateKey } = input;
  return { keyId, sign: (job) => signJob({ ...job, key_id: keyId }, privateKey), signEngineCommand: (command) => signEngineCommand(command, keyId, privateKey), signSandboxCommand: (command) => signSandboxCommand(command, keyId, privateKey), signMachineJob: (job) => signMachineJob(job, keyId, privateKey), signAppBackendJob: (job) => signAppBackendJob(job, keyId, privateKey), signMachineCommand: (command) => signMachineCommand(command, keyId, privateKey), bindClaim: (signed, input) => bindJob(signed, input, privateKey) };
}

/** The branch prefix of every run branch the executor works on. */
export const RUNNER_BRANCH_PREFIX = "fx/";

/** The SHA-256 of the role's tool allow list, as the runner must compute it from its own table: sorted, canonical JSON (`runnerToolsForRole`). */
export function roleToolsDigest(role: string, browserMethod?: BrowserMethod): string {
  return sha256Text(canonicalJson([...runnerToolsForRole(role, browserMethod)].sort()));
}

/** What the job needs that the run itself does not carry. */
export interface JobContext {
  repo: { owner: string; name: string };
  spec: { discussion: number; version: number; sha256: string; text: string } | null;
  /**
   * The run branch that `done` recorded for the run named by `load`'s `parentRunId` (C25 section 1.2), or null when there is none. This is where a
   * fix round's branch comes from: it is never derived from the issue.
   */
  parentBranch: string | null;
  /**
   * D#599 PL-2b / D#483 S5-b2c-3 (R7): the work item's own pull request branch from its build identity (`fx/issue-<n>`, or a planned PR child's `fx/<parent#>-<key>`), the only item branch a
   * continuation may carry; null/absent when the identity has none. Read for a continuation with the launch checks of a start (`load` option `start`), else without.
   */
  itemBranch?: string | null;
  /** The build identity's refusal when it has one (a planned PR child whose parent was deleted, a Spec not approved again): a continuation on the item branch is then refused. */
  identityRefusal?: string | null;
  /**
   * D#6 R7a (C35): the repo's approved sandbox allowances as stored (the newest approval, unless it was set aside), or null/absent when there
   * are none. Read from the database only: nothing here comes from the repository's contents.
   */
  sandboxAllowances?: AllowanceSet | null;
  /**
   * D#6 SCOPE-IN-JOB: the file patterns (`AcceptanceScope.entries`, braces expanded) of the Spec version the run is pinned to, read from our own database, or null/absent when the run has no pin or the
   * pinned Spec has no list the parser reads. Only the run's own pin counts, never the newest version: it is the same list `done` holds the pull request to.
   */
  scope?: readonly string[] | null;
}

export interface JobContextPort {
  /**
   * Throws `JobIssueError` when the repository is unknown. `parentRunId` names the run whose recorded branch to read into `parentBranch`;
   * without it, `parentBranch` is null.
   */
  load(run: ExecutionRun, options?: { parentRunId?: string | null; start?: boolean }): Promise<JobContext>;
}

/** Reads the job context from the database, under the run's tenant. */
export function createPgJobContext(pool: Pool): JobContextPort {
  return {
    async load(run, options = {}) {
      if (!run.repoId) throw new JobIssueError("no_repository");
      return withTenant(pool, run.accountId, async (client) => {
        const { rows } = await client.query<{
          gh_owner: string | null;
          gh_name: string | null;
          version: number | null;
          body: string | null;
          body_sha256: string | null;
          discussion_number: string | null;
          work_item_id: string | null;
        }>(
          `SELECT r.gh_owner, r.gh_name, sv.version, sv.body, sv.body_sha256, COALESCE(d.number, anc.number) AS discussion_number, ar.work_item_id
             FROM agent_runs ar
             LEFT JOIN repos r ON r.account_id = ar.account_id AND r.id = $3
             LEFT JOIN work_items w ON w.account_id = ar.account_id AND w.id = ar.work_item_id
             LEFT JOIN discussions d ON d.account_id = ar.account_id AND d.id = w.discussion_id
             -- A follow-up child has its own Spec and no discussion of its own (0961 makes it with no discussion_id): the job names the discussion of the nearest
             -- item above it that has one (the item the follow-up was filed on, or the root that item descends from). Only a follow-up child reads this; the depth is bounded.
             LEFT JOIN LATERAL (
               WITH RECURSIVE up(parent_id, discussion_id, depth) AS (
                 SELECT p.parent_id, p.discussion_id, 1 FROM work_items p WHERE p.account_id = ar.account_id AND p.id = w.parent_id
                 UNION ALL
                 SELECT g.parent_id, g.discussion_id, up.depth + 1 FROM up JOIN work_items g ON g.account_id = ar.account_id AND g.id = up.parent_id WHERE up.discussion_id IS NULL AND up.depth < 8
               )
               SELECT u.number FROM up JOIN discussions u ON u.account_id = ar.account_id AND u.id = up.discussion_id ORDER BY up.depth LIMIT 1
             ) anc ON w.discussion_id IS NULL AND w.follow_up_id IS NOT NULL
             LEFT JOIN LATERAL (
               SELECT s.version, s.body, s.body_sha256 FROM spec_versions s
                WHERE s.account_id = ar.account_id AND s.work_item_id = ar.work_item_id AND s.erased_at IS NULL
                  AND (ar.spec_version_id IS NULL OR s.id = ar.spec_version_id)
                ORDER BY s.version DESC LIMIT 1
             ) sv ON true
            WHERE ar.account_id = $1 AND ar.id = $2`,
          [run.accountId, run.id, run.repoId],
        );
        const row = rows[0];
        if (!row || !row.gh_owner || !row.gh_name) throw new JobIssueError("repository_unreadable");
        let spec: JobContext["spec"] = null;
        if (row.version !== null && row.body !== null && row.body_sha256 !== null) {
          const discussion = row.discussion_number === null ? Number.NaN : Number(row.discussion_number);
          if (!Number.isSafeInteger(discussion) || discussion < 1) throw new JobIssueError("spec_without_discussion");
          spec = { discussion, version: Number(row.version), sha256: row.body_sha256, text: row.body };
        }
        const parentBranch = options.parentRunId ? await readRecordedRunnerBranch(client, { accountId: run.accountId, runId: options.parentRunId }) : null;
        // The newest approval wins; one that was set aside (the repo left runner_local) signs nothing until an admin approves again.
        const { rows: approved } = await client.query<{ entries: unknown; command_timeout_s: number | null; set_aside: boolean; check_argv: string[] | null; check_dev_shell: boolean | null; check_timeout_s: number | null }>(
          `SELECT entries, command_timeout_s, set_aside, check_argv, check_dev_shell, check_timeout_s FROM repo_runner_sandbox_allowances WHERE account_id = $1 AND repo_id = $2 ORDER BY version DESC LIMIT 1`,
          [run.accountId, run.repoId],
        );
        const latest = approved[0];
        // The approved check is part of the same row, so it is set aside with it (D#6 R-CHK-1). The three columns are all null or all set (a database CHECK).
        const check = latest?.check_argv ? { argv: latest.check_argv, dev_shell: latest.check_dev_shell, timeout_s: latest.check_timeout_s } : null;
        const sandboxAllowances = latest && !latest.set_aside ? ({ entries: latest.entries as AllowanceSet["entries"], ...(latest.command_timeout_s === null ? {} : { command_timeout_s: latest.command_timeout_s }), ...(check ? { check } : {}) } as AllowanceSet) : null;
        // D#6 SCOPE-IN-JOB: the pinned version's list, parsed by the same parser `done` uses; anything it does not read as known carries no scope (the cloud's `done` then decides alone, as before).
        const { rows: scopeRows } = await client.query<{ acceptance_files: unknown }>(
          `SELECT sv.frontmatter -> 'acceptance_files' AS acceptance_files FROM agent_runs ar
             JOIN spec_versions sv ON sv.account_id = ar.account_id AND sv.id = ar.spec_version_id AND sv.erased_at IS NULL
            WHERE ar.account_id = $1 AND ar.id = $2`,
          [run.accountId, run.id],
        );
        const parsedScope = scopeRows.length === 1 ? parseAcceptanceScope(scopeRows[0]!.acceptance_files) : null;
        const scope = parsedScope !== null && parsedScope.kind === "known" ? parsedScope.entries : null;
        // The item's branch is the build identity's. A continuation (`start`) re-runs a planned PR child's launch checks now; every other job only reads what exists.
        const identity = row.work_item_id === null ? null : await resolveBuildIdentity(client, run.accountId, row.work_item_id, options.start === true ? "start" : "observe");
        return { repo: { owner: row.gh_owner, name: row.gh_name }, spec, parentBranch, itemBranch: identity?.ok ? identity.identity.branch : null, identityRefusal: identity !== null && !identity.ok && (identity.isChild || identity.reason !== "no_issue_link") ? identity.reason : null, sandboxAllowances, scope };
      });
    },
  };
}

/**
 * D#6 R2b-3f (C21 section 5.3, C22 section 2): reads the head of a continuation's branch from GitHub at the run's own dispatch, so `done` can
 * require that the run added a commit of its own. The live implementation is the runner-cloud GitHub port (a `RunBranchState` read, which
 * is allowlist entry A1); this package cannot import it, so it is a port here.
 */
export interface ContinuationBasePort {
  /** The branch's head object id, or null when the branch does not exist yet. A throw is a failure to find out; one carrying `retryable: true` (GitHub unreachable) may pass, any other is final. */
  headOid(input: { repo: { id: string; owner: string; name: string }; branch: string }): Promise<string | null>;
}

/** A pull request as GitHub lists it, reduced to the fields the binding reads: structured values only, never a title, body or comment. */
export interface BoundPullRequestView {
  number: number;
  state: "open" | "closed";
  /** `head.repo.id`; null when the head repository is gone (a deleted fork). */
  headRepoId: number | null;
  /** The id of THIS repository: the live adapter reports OUR stored GitHub repository id here, never what GitHub says about the base. The head must equal it. */
  baseRepoId: number | null;
  headRef: string;
}

/** The repository a binding read is about. `local` is true for a `runner_local` run, whose reads go through the local-only fence (the run's own mode, never the repository's). */
export interface BindingRepo {
  id: string;
  owner: string;
  name: string;
  local: boolean;
}

/**
 * D#599 PL-2b: the GitHub reads that bind a cross-side continuation to the item's own pull request. The live implementation goes through the same fenced
 * client the pipeline uses: the pulls-by-head list (allowlist A3, every state), the repository read (A2) and the branch-protection read (A8), so a
 * `runner_local` repo needs nothing the fence does not already allow. A port, because this package cannot import the GitHub clients.
 */
export interface ContinuationBindingPort {
  /** Pull requests whose head is `branch` in this repository's owner (state `all`), as listed. A non-200 answer is a `status` and no list. */
  pullRequestsByHead(input: { repo: BindingRepo; branch: string }): Promise<{ status: number; pulls?: readonly BoundPullRequestView[] }>;
  /** The repository's `default_branch`; null when it could not be read. */
  defaultBranch(input: { repo: BindingRepo }): Promise<string | null>;
  /** The HTTP status of the branch's protection read: 200 means protected, 404 means not. Any other status is "could not tell". */
  branchProtection(input: { repo: BindingRepo; branch: string }): Promise<{ status: number }>;
}

export interface JobIssuerDeps {
  /** The runner login's pool: it records the signed job through the definer. */
  pool: Pool;
  signer: JobSigner;
  visibility: RepoVisibilityPort;
  context: JobContextPort;
  /**
   * Required to issue a continuation (a fix round, or a follow-up of one): without it, or when it cannot answer, the continuation is
   * refused (`continues_base_unavailable`) and nothing is recorded, so no continuation is ever queued whose `done` could not be judged.
   */
  continuationBase?: ContinuationBasePort;
  /**
   * Required to issue a continuation on the item's pull request branch (`fx/issue-<n>`): without it that continuation is refused
   * (`continues_base_unavailable`). A continuation on a run branch does not use it.
   */
  continuationBinding?: ContinuationBindingPort;
  /**
   * D#600 CX-6b: the model's context window in tokens from the price table, or undefined when it has none. Wired where `@fx/spend` may be imported (this module may not). Absent:
   * no job carries a window.
   */
  contextWindowTokensFor?: (model: string) => number | undefined;
  /** The most bytes of claim reply a job may need; a job over it is not issued (`job_too_large`). Absent: the hosted budget. Tests lower it to hit the boundary exactly. */
  claimReplyBudgetBytes?: number;
  /** Tests pass a fixed clock and id source. */
  now?: () => Date;
  newId?: () => string;
}

/** The same pattern as the review prompt's own check and the job schema's `review.head_sha`. */
const REVIEW_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const MODEL_HINT = /^[A-Za-z0-9._:-]{1,100}$/;

/**
 * D#599 PL-2b security model 2 and 4: binds an item pull request branch to the item's open pull request in THIS repository, on GitHub, now, and
 * refuses the repository's default branch and any protected branch. Returns the pull request number to sign. Every refusal is a closed code and nothing is recorded.
 * `expected` is the number the caller recorded for the item, when it has one: GitHub must say the same.
 */
export async function bindItemPullRequest(
  binding: ContinuationBindingPort | undefined,
  repo: BindingRepo,
  branch: string,
  expected: number | undefined,
): Promise<number> {
  // The caller always names the pull request number it recorded (D#599 R-599-PL2b-1-c): a continuation with none is refused, not guessed from GitHub.
  if (expected === undefined) throw new JobIssueError("continues_pr_mismatch");
  if (!binding) throw new JobIssueError("continues_base_unavailable");
  const unavailable = (): JobIssueError => new JobIssueError("continues_base_unavailable", { retryable: true });
  let listed: Awaited<ReturnType<ContinuationBindingPort["pullRequestsByHead"]>>;
  try {
    listed = await binding.pullRequestsByHead({ repo, branch });
  } catch {
    // fx-swallow-ok: the cause can carry a name or a token; only the closed code survives
    throw unavailable();
  }
  if (listed.status !== 200 || !Array.isArray(listed.pulls)) throw unavailable();
  const pulls = listed.pulls;
  if (pulls.length === 0) throw new JobIssueError("continues_pr_not_open");
  // The head repository must be this repository (a fork's branch of the same name is not the item's branch).
  const mine = pulls.filter((p) => p.headRepoId !== null && p.headRepoId === p.baseRepoId);
  if (mine.length === 0) throw new JobIssueError("continues_pr_mismatch");
  const open = mine.filter((p) => p.state === "open");
  if (open.length === 0) throw new JobIssueError("continues_pr_not_open");
  const pr = open[0]!;
  if (open.length > 1 || pr.headRef !== branch || !Number.isSafeInteger(pr.number) || pr.number < 1 || pr.number !== expected) throw new JobIssueError("continues_pr_mismatch");

  let protection: { status: number };
  try {
    const defaultBranch = await binding.defaultBranch({ repo });
    if (defaultBranch === null) throw unavailable();
    // A default branch is never a continuation's branch; checked before the protection read so a protected default is named for what it is.
    if (defaultBranch === branch) throw new JobIssueError("continues_branch_protected");
    protection = await binding.branchProtection({ repo, branch });
  } catch (error) {
    if (error instanceof JobIssueError) throw error;
    // fx-swallow-ok: the cause can carry a name or a token; only the closed code survives
    throw unavailable();
  }
  if (protection.status === 200) throw new JobIssueError("continues_branch_protected");
  if (protection.status !== 404) throw unavailable();
  return pr.number;
}

function taskKind(role: string, continues: boolean): Job["task"]["kind"] {
  if (role === "executor") return continues ? "fix" : "implement";
  if ((REVIEW_JOB_ROLES as readonly string[]).includes(role)) return "review";
  if (role === SURVEY_ROLE) return "survey";
  return "advise";
}

/**
 * FIXROUND-BASE-SYNC (R2-b, R2-c0): the diff base is the base tip the cloud brought the branch up to date with, handed down by the code that did it. A value that is not a full commit id is refused, never
 * trimmed or guessed, and so is one that was synced on a different branch than the one this job continues (or that names no branch at all).
 */
function continuationBase(c: RunContinues, branch: string): string | undefined {
  if (c.baseSha === undefined) return undefined;
  if (!/^[0-9a-f]{40}$/.test(c.baseSha) || c.baseBranch !== branch) throw new JobIssueError("continues_base_invalid");
  return c.baseSha;
}

/** True when the repo is the private side of a twin (any state): its files came from a public repo (PH-4.10e). Account and repo both in the predicate. */
async function isTwinPrivateSide(pool: Pool, accountId: string, repoId: string): Promise<boolean> {
  return withTenant(pool, accountId, async (client) => {
    const { rows } = await client.query("SELECT 1 FROM repo_twins WHERE account_id = $1 AND private_repo_id = $2 LIMIT 1", [accountId, repoId]);
    return rows.length > 0;
  });
}

/** True only when the run's start recorded `public_survey_consent: true` (set by the cloud's start from the person's consent, never by a runner). Account and run both in the predicate. */
async function publicSurveyConsented(pool: Pool, accountId: string, runId: string): Promise<boolean> {
  return withTenant(pool, accountId, async (client) => {
    const { rows } = await client.query<{ ok: boolean }>(
      "SELECT payload #>> '{meta,public_survey_consent}' = 'true' AS ok FROM run_events WHERE account_id = $1 AND run_id = $2 AND kind = 'run.input' ORDER BY seq LIMIT 1",
      [accountId, runId],
    );
    return rows[0]?.ok === true;
  });
}

export function createJobIssuer(deps: JobIssuerDeps): JobIssuer {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  return {
    async issue(input: { run: ExecutionRun; continues?: RunContinues; jobMode?: JobMode }): Promise<void> {
      const { run } = input;
      // A check-only run is stored under its own role and signed as the executor fix job it is; neither name may be used without the other.
      if ((run.role === CHECK_RUN_ROLE) !== (run.checkOnly !== undefined)) throw new JobIssueError("job_invalid");
      // A check-only job runs no model and reviews nothing, so it never asks for a VM engine either.
      if (run.checkOnly !== undefined && run.requiresEngine !== undefined) throw new JobIssueError("job_invalid");
      const role = run.role === CHECK_RUN_ROLE ? "executor" : run.role;
      if (!(RUNNER_ELIGIBLE_ROLES as readonly string[]).includes(role)) throw new JobIssueError("role_not_runner_eligible");
      if (!run.repoId) throw new JobIssueError("no_repository");
      // Only the executor continues a run (C25 section 3.2): no other role has a branch of its own to continue, and none pushes to one.
      if (input.continues && role !== "executor") throw new JobIssueError("continues_role_not_executor");

      // Asked again here: admit read it earlier, and a repo can be made public in between. Anything but "private" stops.
      const seen = await deps.visibility.visibility({ accountId: run.accountId, repoId: run.repoId }).catch(() => "unknown" as const);
      // D#845 ON-10e1: the survey alone may name a public repo; the signed `repo.private` stays truthful.
      if (seen === "public" && !publicRepoAllowed(role, taskKind(role, input.continues !== undefined))) throw new JobIssueError("public_repo");
      if (seen !== "private" && seen !== "public") throw new JobIssueError("repo_visibility_unknown");
      // D#845 ON-10e2b (Ruling 106.1): a public survey is issued only for a run whose start recorded the consent, in the run's own `run.input` row. A repo flipped from private to public after the start's
      // visibility read has no such flag, so the person is asked again. Read after the visibility, and only when the repo is public.
      if (seen === "public" && !(await publicSurveyConsented(deps.pool, run.accountId, run.id))) throw new JobIssueError("public_survey_consent_required");
      // PH-4.10e: a survey of a twin's private side reads files copied from a public repo, so it takes the same consent, whatever the twin's own visibility says.
      if (seen === "private" && role === SURVEY_ROLE && (await isTwinPrivateSide(deps.pool, run.accountId, run.repoId)) && !(await publicSurveyConsented(deps.pool, run.accountId, run.id))) throw new JobIssueError("public_survey_consent_required");

      // D#6 R4d-4 (C33 section 1.2): a review job names the commit to review, from the run's stored head (`agent_runs.head_sha`), never parsed out
      // of the prompt. A review with no valid head, or whose prompt names a different commit, is refused and nothing is recorded.
      // D#483 S4-b2c: the claim verifier's job names its pinned commit the same way (the commit its cites are re-read at), under the same checks.
      let review: Job["review"];
      if (jobCarriesPinnedCommit(role)) {
        const head = run.headSha;
        if (typeof head !== "string" || !REVIEW_SHA.test(head)) throw new JobIssueError("review_without_head");
        if (!run.prompt.includes(head)) throw new JobIssueError("review_sha_prompt_mismatch");
        review = { head_sha: head };
      }

      // A fix round the pipeline started has no branch of its own to carry: it continues the branch recorded for the run it fixes (C25 section 1.2).
      const needsRecordedBranch = input.continues !== undefined && input.continues.branch === undefined;
      const context = await deps.context.load(run, { parentRunId: needsRecordedBranch ? (input.continues?.parentRunId ?? null) : null, ...(input.continues ? { start: true } : {}) });

      let continues: Job["continues"] = null;
      let continuationHead: { oid: string | null } | null = null;
      let boundPullRequest: { prNumber: number; branch: string } | null = null;
      if (input.continues) {
        if (!deps.continuationBase) throw new JobIssueError("continues_base_unavailable");
        if (!input.continues.parentRunId) throw new JobIssueError("continues_without_parent");
        const sessionId = input.continues.sessionId;
        if (sessionId !== null && !SESSION_ID_PATTERN.test(sessionId)) throw new JobIssueError("continues_session_invalid");
        // A follow-up of a fix round carries the branch the lost round was on, unchanged; a fix round the pipeline started continues the branch
        // recorded at `done` for the run it fixes. Never derived from the issue. Either way it is ONE of two shapes, never a third: a run branch
        // (as always), or the item's own pull request branch `fx/issue-<n>` for the item's own issue number (D#599 PL-2b), bound below.
        const branch = input.continues.branch ?? context.parentBranch;
        if (branch === null) throw new JobIssueError("continues_without_branch");
        // A foreign session is never claimed on the item's pull request branch: with a session id that name is not a continuation branch at all.
        const itemBranch = sessionId === null && ITEM_PR_BRANCH.test(branch);
        if (!itemBranch && !RUNNER_RUN_BRANCH.test(branch)) throw new JobIssueError("continues_branch_mismatch");
        if (itemBranch) {
          // The branch must be this item's own, from its build identity (`fx/issue-<n>`, or a planned PR child's `fx/<parent#>-<key>`): never the parent's, never a sibling's, never another number.
          if (context.identityRefusal) throw new JobIssueError("continues_identity_refused");
          if (context.itemBranch === undefined || context.itemBranch === null || branch !== context.itemBranch) throw new JobIssueError("continues_pr_mismatch");
          const repoRef: BindingRepo = { id: run.repoId, owner: context.repo.owner, name: context.repo.name, local: input.jobMode !== "verified" };
          const prNumber = await bindItemPullRequest(deps.continuationBinding, repoRef, branch, input.continues.prNumber);
          boundPullRequest = { prNumber, branch };
          const baseSha = continuationBase(input.continues, branch);
          continues = { parent_run_id: input.continues.parentRunId, session_id: null, branch, pr_number: prNumber, ...(baseSha === undefined ? {} : { base_sha: baseSha }) };
        } else {
          if (input.continues.prNumber !== undefined) throw new JobIssueError("continues_pr_mismatch");
          const baseSha = continuationBase(input.continues, branch);
          continues = { parent_run_id: input.continues.parentRunId, session_id: sessionId, branch, ...(baseSha === undefined ? {} : { base_sha: baseSha }) };
        }
        // The branch head NOW, at this run's own dispatch: never the parent's recorded value (a lost parent may have pushed since).
        try {
          continuationHead = { oid: await deps.continuationBase.headOid({ repo: { id: run.repoId, owner: context.repo.owner, name: context.repo.name }, branch }) };
        } catch (error) {
          // fx-swallow-ok: a failure to read the branch is a refusal to issue; the cause can carry a name or a token, so only the code survives.
          // Only an error that says it may pass (`retryable: true`, as the GitHub port's "unreachable" does) is marked so.
          throw new JobIssueError("continues_base_unavailable", { retryable: typeof error === "object" && error !== null && (error as { retryable?: unknown }).retryable === true });
        }
      }

      // D#6 R7a (C35): the approved allowances ride in the job only when the set has entries, and only after they clear the floor again here (the
      // constant may have tightened since the approval). A set that does not is refused and nothing is recorded: never signed without it.
      // The approved check (R-CHK-1) rides in its own key, read from the same stored row and held to the same schema; a check that no longer parses refuses the job too.
      // D#483 S4-b2c: the claim verifier runs no command, so its job carries neither (it holds no Bash, and nothing runs after it).
      let sandboxAllowances: Job["sandbox_allowances"];
      let check: Job["check"];
      // D#483 S4-f4: nor does the discovery analyst (a confined read-only role).
      if (context.sandboxAllowances && !CONFINED_READ_ROLES.has(role)) {
        const set = parseAllowanceSet(context.sandboxAllowances);
        if (!set.ok) throw new JobIssueError("sandbox_allowances_invalid");
        if (set.set.entries.length > 0) sandboxAllowances = { entries: set.set.entries, command_timeout_s: set.set.command_timeout_s as number };
        // The check runs after the agent ends, on whatever it left in the work tree. A role that cannot push (classify, spec and panel seats, reviewers, advisers) leaves nothing to check, so its job
        // carries none and the runner does not spend a full suite after a turn that changes no code. The pushing roles are the ones the git policy lets push (`SPEC_PINNED_RUNNER_ROLES`).
        if (SPEC_PINNED_RUNNER_ROLES.has(role)) check = set.set.check;
      }

      if (run.checkOnly !== undefined && check === undefined) throw new JobIssueError("job_invalid");

      // D#6 SCOPE-IN-JOB: the Spec's file patterns ride next to the check, for the same roles: the ones that push (a build, a check-fix round). A review or a read-only role changes nothing, so it carries none.
      const specScope = SPEC_PINNED_RUNNER_ROLES.has(role) && context.scope && context.scope.length > 0 ? [...context.scope] : undefined;

      // D#600 CX-5c: the item's excludes as they stand now (its own rules over the repository's), read when the job is issued, so a fix round gets the rules of its own issue and not those of the
      // first start. Paths and globs only. A read that fails refuses the job (nothing is recorded): a job never goes out without the list it should have carried (fail closed).
      let excludes: string[] = [];
      let pinPaths: string[] = [];
      if (run.workItemId !== undefined && run.workItemId !== null) {
        const workItemId = run.workItemId;
        try {
          const rules = await withTenant(deps.pool, run.accountId, (client) => readItemRules(client, run.accountId, workItemId));
          excludes = [...new Set(rules.filter((r) => r.kind === "exclude").map((r) => r.path))].sort();
          // D#600 CX-5c2: the pins of an executor's first run (as on the sandbox path, a fix round or a review gets none). Paths only, all of them: the runner applies the exclude-wins rule itself, so it can count the
          // pins an exclude covers (`pin_excluded`) and never opens them.
          if (role === "executor" && input.continues === undefined) pinPaths = [...new Set(rules.filter((r) => r.kind === "pin").map((r) => r.path))].sort();
        } catch {
          // fx-swallow-ok: the cause can carry a name or a path; only the closed code survives
          throw new JobIssueError("excludes_unreadable");
        }
      }

      let pinBudget: number | undefined;
      // The repository's prompt budget now (item, role, repository, else the executor default), which the runner compares the pins with to record `pins_over_budget`. A read that fails leaves it out; a pin is never refused for it.
      if (pinPaths.length > 0) {
        try {
          pinBudget = (await resolveRunContextBudget(deps.pool, run.accountId, run.repoId, run.workItemId ?? null, "executor")).bytes;
        } catch {
          // fx-swallow-ok: the budget only drives the overage note in the ledger; without it the job carries none
        }
      }

      // D#600 CX-6b: the model's window from the price table, for the local runner's context note. A model with no figure, a name that is not a model hint, or a price table that cannot be read
      // carries none, and that run gets no note (no default window): advisory only, so it never fails the job.
      let contextWindowTokens: number | undefined;
      if (deps.contextWindowTokensFor !== undefined && MODEL_HINT.test(run.model)) {
        try {
          contextWindowTokens = deps.contextWindowTokensFor(run.model);
        } catch {
          // fx-swallow-ok: the window only drives an advisory note; without it the job simply carries none
        }
      }

      // D#519 MQ4-e2-c1 (C19): the conflict round's anchors were carried in by the start that holds the round row; nothing is read here. Only an executor's continuing fix round carries them,
      // and a value that is not the schema's shape refuses the job (nothing is recorded): never signed with a half-formed marker.
      let conflictRound: Job["conflict_round"];
      if (run.conflictRound !== undefined) {
        const marker = JobConflictRoundSchema.safeParse({ from_sha: run.conflictRound.fromSha, base_sha: run.conflictRound.baseSha, base_ref: run.conflictRound.baseRef });
        if (!marker.success || role !== "executor" || continues === null) throw new JobIssueError("conflict_round_invalid");
        conflictRound = marker.data;
      }

      // D#6 RUNNER-CHECK-SKIP-NO-COMMIT: the round kind rides only on an executor's continuing job that is not a conflict round; anything else is no job (never signed with a marker the schema would refuse).
      // A start that sets it where the job cannot carry it (no continued branch) is signed without it: no marker never skips a check, so this fails toward running it.
      // Only a job that carries a check can have one skipped, so only such a job names its kind: a round with no check is not gated to the newer protocol for nothing.
      const fixRoundKind = run.fixRoundKind !== undefined && role === "executor" && continues !== null && conflictRound === undefined && check !== undefined ? run.fixRoundKind : undefined;

      // D#6 CHECK-FIX-SCOPE: a check-fix round's job may carry, beside the Spec's patterns, the failed test files the cloud counted as inside the change (from the failed run's stored check summary). Only
      // for a job that is itself a `check_fix` round (so the check can be skipped for nothing else), only on top of a Spec scope that was read (no scope: nothing added), only plain test-shaped file paths (each
      // re-tested here), at most the check's own failed-files cap, nothing already listed twice. Anything else is dropped, never a refusal: the job then carries the Spec's list alone, as before.
      let scope = specScope;
      if (specScope && fixRoundKind === "check_fix" && run.scopeExtra && run.scopeExtra.length > 0) {
        const extra = checkFixScopeExtra(run.scopeExtra, specScope, Math.max(0, Math.min(CHECK_FIX_SCOPE_EXTRA_MAX, MAX_JOB_SCOPE_ENTRIES - specScope.length)));
        if (extra.length > 0) scope = [...specScope, ...extra];
      }

      // D#749 V2c-1: a deploy verifier job is issued with the method the starting code chose (the cloud's own pipeline, never a runner or model text), and no other job has one. Anything else is no job.
      if ((role === DEPLOY_VERIFIER_ROLE) !== (run.browserMethod !== undefined)) throw new JobIssueError("job_invalid");

      const issuedAt = now();
      const candidate: Job = {
        schema_version: 1,
        job_id: newId(),
        run_id: run.id,
        repo: { id: run.repoId, owner: context.repo.owner, name: context.repo.name, private: seen === "private" },
        role: role as Job["role"],
        mode: input.jobMode === "verified" ? "verified" : "local",
        spec: context.spec,
        task: { kind: taskKind(role, continues !== null), prompt: run.prompt, prompt_sha256: sha256Text(run.prompt) },
        role_card: { text: run.roleCard, sha256: sha256Text(run.roleCard) },
        role_tools_sha256: roleToolsDigest(role, run.browserMethod),
        continues,
        ...(review ? { review } : {}),
        ...(sandboxAllowances ? { sandbox_allowances: sandboxAllowances } : {}),
        ...(check ? { check } : {}),
        // D#6 SCOPE-IN-JOB: omitted (never null, never empty) when the role pushes nothing or the pinned Spec has no readable list, so such a job's signed bytes are unchanged.
        ...(scope ? { scope } : {}),
        // D#601 MEM-3b: the memory the pipeline recalled, as it split it. Omitted when the run has none (never null, never an empty pair), so such a job's signed bytes are unchanged.
        ...(role !== RESEARCHER_ROLE && run.jobMemory && (run.jobMemory.person !== "" || run.jobMemory.fenced !== "") ? { memory: { person: run.jobMemory.person, fenced: run.jobMemory.fenced } } : {}),
        // D#600 CX-5c: omitted when the item has none (never null, never empty), so such a job's signed bytes are unchanged.
        ...(excludes.length > 0 ? { excludes } : {}),
        // D#600 CX-5c2: omitted when the run has no pins (never null, never empty). Paths and one figure, never file text.
        ...(pinPaths.length > 0 ? { pins: { paths: pinPaths, ...(pinBudget !== undefined ? { budget_bytes: pinBudget } : {}) } } : {}),
        // D#600 CX-4b: the full text the prompt cut, in the run's own spill files (closed codes and text, nothing else). Omitted when the prompt cut nothing. The prompt already carries the marker.
        ...(run.contextSpill && run.contextSpill.files.length > 0 ? { spill: run.contextSpill.files.map((f) => ({ code: f.code, text: f.text })) } : {}),
        // D#600 CX-6b: omitted when the model has no window figure (never null), so such a job's signed bytes are unchanged.
        ...(contextWindowTokens !== undefined ? { context_window: contextWindowTokens } : {}),
        // D#519 MQ4-e2-c1: omitted (never null) when this is not a conflict round, so such a job's signed bytes are unchanged.
        ...(conflictRound !== undefined ? { conflict_round: conflictRound } : {}),
        // D#749 V2c-1: omitted (never null) on every job but the deploy verifier's, so their signed bytes are unchanged.
        ...(run.browserMethod !== undefined ? { browser_method: run.browserMethod } : {}),
        // D#845 ON-10b1: omitted (never null) unless the start asked for a microVM, so every other job's signed bytes are unchanged.
        ...(run.requiresEngine === "microvm" ? { requires_engine: "microvm" as const } : {}),
        ...(fixRoundKind !== undefined ? { fix_round_kind: fixRoundKind } : {}),
        ...(run.checkOnly !== undefined ? { check_only: { head_sha: run.checkOnly.headSha } } : {}),
        branch_prefix: RUNNER_BRANCH_PREFIX,
        model_hint: MODEL_HINT.test(run.model) ? run.model : null,
        issued_at: issuedAt.toISOString(),
        expires_at: new Date(issuedAt.getTime() + RUNNER_QUEUE_TTL_MS).toISOString(),
        key_id: deps.signer.keyId,
      };
      if (!JobSchema.safeParse(candidate).success) throw new JobIssueError("job_invalid");

      let signed: SignedJob;
      try {
        signed = deps.signer.sign(candidate);
      } catch {
        throw new JobIssueError("job_invalid");
      }

      // The reply that carries this job must fit a hosted function's response. Measured with the serializer the claim route uses, so the figure is the bytes that would be
      // sent. Over the budget: nothing is recorded and no job exists to claim; the Spec's file list or context has to shrink.
      if (worstCaseClaimReplyBytes(signed, candidate.run_id) > (deps.claimReplyBudgetBytes ?? HOSTED_CLAIM_REPLY_BUDGET_BYTES)) throw new JobIssueError("job_too_large");

      // Recorded before the job, so a continuation's job never exists without its base; a base recorded for a job that then fails to write is harmless.
      if (continuationHead) await recordRunnerDispatchBase(deps.pool, { accountId: run.accountId, runId: run.id, headOid: continuationHead.oid });

      // The definer writes once, to a pending runner run (either runner mode); `false` means nothing was written.
      // The job's lowest runner protocol and the binding event go in the same transaction as the job (D#599 PL-2b): a job in the cross-side shape (a null
      // session id or a pull request number) is never offered to a runner whose parse predates it, and the event is the only thing that lets the branch be pushed.
      const crossSide = continues !== null && (continues.session_id === null || continues.pr_number !== undefined);
      const recorded = await writeRunnerJob(deps.pool, {
        accountId: run.accountId,
        runId: run.id,
        job: signed as unknown as Record<string, unknown>,
        // A job that carries memory is also gated: an older runner's strict parse would refuse the `memory` key, so it waits for an updated runner instead. The same holds for excludes (CX-5c): a runner that ignored them would run the agent with nothing denied. And for pins (CX-5c2): the strict parse again. And for a spill (CX-4b): a cut prompt is never sent uncut to an older runner, it waits for an updated one. And for a window figure (CX-6b): the same strict-parse reason. And for a continuation's `base_sha` (R2-b): the strict parse again, and a runner that ignored it would pick its own diff base.
        minProtocolVersion: Math.max(crossSide ? CONTINUES_CROSS_SIDE_MIN_PROTOCOL : 0, continues !== null && isChildItemBranch(continues.branch) ? CHILD_BRANCH_JOB_MIN_PROTOCOL : 0, candidate.memory ? MEMORY_JOB_MIN_PROTOCOL : 0, candidate.excludes ? EXCLUDES_JOB_MIN_PROTOCOL : 0, candidate.pins ? PINS_JOB_MIN_PROTOCOL : 0, candidate.spill ? SPILL_JOB_MIN_PROTOCOL : 0, candidate.context_window !== undefined ? CONTEXT_WINDOW_JOB_MIN_PROTOCOL : 0, candidate.check ? CHECK_JOB_MIN_PROTOCOL : 0, candidate.conflict_round ? CONFLICT_ATTEST_JOB_MIN_PROTOCOL : 0, candidate.scope ? SCOPE_JOB_MIN_PROTOCOL : 0, run.browserMethod !== undefined ? BROWSER_METHOD_JOB_MIN_PROTOCOL : 0, fixRoundKind !== undefined ? FIX_ROUND_KIND_JOB_MIN_PROTOCOL : 0, continues?.base_sha === undefined ? 0 : continues.pr_number === undefined ? BASE_SHA_RUN_BRANCH_JOB_MIN_PROTOCOL : BASE_SHA_JOB_MIN_PROTOCOL) || null,
        ...(boundPullRequest ? { continuesBound: boundPullRequest } : {}),
      });
      if (!recorded) throw new JobIssueError("job_not_recorded");
    },
  };
}
