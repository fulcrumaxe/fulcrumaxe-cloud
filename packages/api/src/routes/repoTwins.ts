import { FORGE_CLOSED_CODE, FORGE_CLOSED_SENTENCE, forgeIntake } from "@fx/db/src/forgeIntake.js";
import { z } from "zod";
import { reportError } from "@fx/telemetry";
import type { Pool } from "pg";
import { assertRepoIdShape } from "@fx/core/src/repos/read.js";
import { approveTwinRules, changeRepoTwin, checkRepoTwinAgain, getRepoTwin, TWIN_ENABLED, TwinRuleChangedError, TwinStateError, type RepoTwin, type TwinAction } from "@fx/core/src/repos/twins.js";
import { setTwinMode, TWO_REPO_ENABLED, TwoRepoRefusedError, type TwoRepoDeps } from "@fx/core/src/repos/twinTwoRepo.js";
import { adoptTwinPlanWhenReady } from "@fx/core/src/repos/twinAdopt.js";
import { getTwinPaths, setTwinPaths, TwinPathsConflictError, TwinRemovedError, TWIN_FIXED_PRIVATE, type TwinPaths } from "@fx/core/src/repos/twinPaths.js";
import type { RouteEntry } from "../registry.js";
import { RunnerHttpError } from "@fx/runner-cloud";
import { ApiError } from "../errors.js";
import { SESSION_LIMITS } from "../ratelimit/session.js";

/**
 * The kill switch. Production never sets it: it is the constant (on since ON-27d4c). Tests flip it.
 * `closePublishPr` (D#845 ON-27c2, set by the app) closes the publish pull request a removed twin still has open on the public repository; with none, nothing is closed.
 */
export const twinRouteDeps: {
  enabled: boolean;
  closePublishPr: ((input: { accountId: string; userId: string; twinId: string }) => Promise<unknown>) | null;
  closeSyncPr: ((input: { accountId: string; userId: string; twinId: string }) => Promise<unknown>) | null;
  /** D#845 ON-27d4c: Merge. Merges the open publish pull request through the App (set by the app). With none, the route answers 503 `not_configured`. */
  mergePr: ((input: { accountId: string; userId: string; twinId: string; confirmNoChecks?: boolean }) => Promise<TwinMergeAnswer>) | null;
  /** D#845 ON-27f: the open issues of the twin's public repository (set by the app). With none, the route answers 503 `not_configured`. */
  listIssues: ((input: { accountId: string; userId: string; twinId: string }) => Promise<TwinIssuesAnswer>) | null;
  /** D#845 ON-27f: brings one public issue into the private twin (set by the app). With none, the route answers 503 `not_configured`. */
  bringIssue: ((input: { accountId: string; userId: string; twinId: string; issue: number }) => Promise<TwinBringAnswer>) | null;
  /** D#845 TR-1: the two-repo check's GitHub reads (the App's installation token) and our App's slug, set by the app. With none, the mode route answers 503 `not_configured`. */
  twoRepo: TwoRepoDeps | null;
  /** D#845 TR-1: the kill switch for two-repo mode. A server constant, off; tests flip it. */
  twoRepoEnabled: boolean;
  /** D#845 (private twin made on the person's machine): signs and issues the `twin_create` job (set by the app). With none, the route answers 503 `not_configured`. */
  createOnMachine: ((input: { accountId: string; userId: string; repoId: string; runnerId: string; owner: string; name: string }) => Promise<{ request_id: string; job_id: string }>) | null;
  /** D#845: the newest create of a public repo and the machines that could make one (set by the app). With none, the route answers 503 `not_configured`. */
  readCreate: ((input: { accountId: string; userId: string; repoId: string; owner?: string }) => Promise<z.infer<typeof twinCreateReadSchema>>) | null;
} = { enabled: TWIN_ENABLED, closePublishPr: null, closeSyncPr: null, mergePr: null, listIssues: null, bringIssue: null, twoRepo: null, twoRepoEnabled: TWO_REPO_ENABLED, createOnMachine: null, readCreate: null };

/** The answers `listIssues` and `bringIssue` give (the shapes of runner-cloud's `TwinIssueList` and `TwinIssueBring`, which this package cannot import). */
export type TwinIssuesAnswer =
  | { result: "ok"; issues: Array<{ number: number; title: string; author: string; brought: number | null }>; canBring: boolean }
  | { result: "not_found" | "github_unavailable" }
  | { result: "twin_state"; state: string };
export type TwinBringAnswer =
  | { result: "ok" | "already"; privateIssue: number }
  | { result: "not_found" | "no_issue" | "issue_not_open" | "github_unavailable" | "not_private" | "visibility_unknown" | "in_progress" }
  | { result: "twin_state"; state: string };

/** The answer `mergePr` gives (the shape of runner-cloud's `TwinMerge`, which this package cannot import). */
export type TwinMergeAnswer =
  | { result: "merged" | "already"; pr: number }
  | { result: "not_found" | "no_open_pr" | "pr_changed" | "pr_blocked" | "github_unavailable" }
  | { result: "twin_state"; state: string }
  | { result: "checks_unread" | "checks_failed" | "checks_pending" | "no_checks"; check: string | null; sentence: string };

const enabled = (): void => {
  if (!twinRouteDeps.enabled) throw new ApiError(503, "not_configured", "private twins are not available yet");
};

const idParams = z.object({ id: z.string() });
const createBody = z.object({ runner_id: z.string().uuid(), owner: z.string().min(1).max(39), name: z.string().min(1).max(100) }).strict();
const failureCodes = z.enum(["gh_missing", "gh_untrusted", "gh_failed", "not_signed_in", "owner_mismatch", "no_org_permission", "name_taken", "create_failed", "clone_failed", "head_moved", "too_large", "push_failed", "kind_unsupported", "job_expired", "job_silent", "job_overran"]);
const twinCreateReadSchema = z.object({
  request: z
    .object({
      id: z.string().uuid(),
      phase: z.enum(["waiting", "working", "failed", "needs_install", "done", "not_recorded"]),
      step: z.enum(["gh_check", "clone", "create", "push", "done"]).nullable(),
      machine: z.object({ runner_id: z.string().uuid(), name: z.string() }),
      github_account: z.object({ login: z.string(), id: z.number().int() }),
      target: z.object({ owner: z.string(), name: z.string() }),
      failure_code: failureCodes.nullable(),
      failure_message: z.string().nullable(),
      /** True when a repository by that name exists on GitHub (it is never deleted by us, even when a later step failed). It is NOT a claim that this request made it: the twin is only ever trusted by owner, name, privacy and the commit the App reads. */
      repo_created: z.boolean(),
      private_full_name: z.string().nullable(),
      twin_id: z.string().uuid().nullable(),
      /** What recording the twin answered once the repository was made: `ok`, or why not (`twin_exists`, `pairing_exists`, `not_found`, `refused`). */
      record_result: z.string().nullable(),
      created_at: z.string(),
      updated_at: z.string(),
    })
    .nullable(),
  owner: z.string(),
  machines: z.array(z.object({ runner_id: z.string().uuid(), name: z.string(), github_login: z.string(), fits: z.enum(["login", "org"]), last_seen_at: z.string() })),
});

/** The runner-cloud issuer and reader speak `RunnerHttpError`; the dispatcher speaks `ApiError`. The refusal's fixed code and sentence pass through. */
async function fromRunnerRefusal<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof RunnerHttpError) throw new ApiError(error.status, error.code, error.message);
    throw error;
  }
}
const mergeBody = z.object({ pr: z.literal("publish"), confirm_no_checks: z.boolean().optional() }).strict();
const modeBody = z
  .object({
    mode: z.enum(["publish", "two_repo"]),
    q5: z.object({ version: z.literal("q5-1"), no_actions_secrets_reachable: z.literal(true), secrets_in_default_branch_environments: z.literal(true), no_self_hosted_runners: z.literal(true) }).strict().optional(),
  })
  .strict()
  .refine((b) => b.mode !== "two_repo" || b.q5 !== undefined, { message: "two_repo needs the q5 statement" });
const sha40 = z.string().regex(/^[0-9a-f]{40}$/);
const approveBody = z
  .object({ identifier_sha: sha40.optional(), plan_data_sha: sha40.optional() })
  .strict()
  .refine((b) => b.identifier_sha !== undefined || b.plan_data_sha !== undefined, { message: "name at least one rule file's sha" });

const twinSchema = z.object({
  id: z.string(),
  public_repo_id: z.string(),
  /** Null until the App can see the private repo. */
  private_repo_id: z.string().nullable(),
  private_name: z.string(),
  state: z.enum(["creating", "not_connected", "seeding", "ready", "paused", "conflict", "refused", "failed", "removed"]),
  overlay_globs: z.array(z.string()),
  published_private_sha: z.string().nullable(),
  synced_public_sha: z.string().nullable(),
  publish_pr: z.number().int().nullable(),
  sync_pr: z.number().int().nullable(),
  failure_code: z.string().nullable(),
  /** Changes merged on the twin that the last parity check found waiting to publish; null before any check has run. */
  merged_count: z.number().int().nullable(),
  /** Changes on the public repo that the last parity check found waiting to come in; null before any check has run. */
  new_changes_count: z.number().int().nullable(),
  /** `public_repo_private`: the public repo has turned private and the twin keeps working; null otherwise. */
  note: z.enum(["public_repo_private"]).nullable(),
  /**
   * Set while the twin is refused because a declared rule file is not the approved one (FU-413): the published base and the head the publish looked at, and per rule file its path and git object sha before and now.
   * Shas only, never content: a person reads the file on the private repo (compare `base` with `head` there) and approves the shas shown. Null otherwise.
   */
  rule_change: z
    .object({
      base: z.string(),
      head: z.string(),
      files: z.array(z.object({ slot: z.enum(["identifier", "plan_data"]), path: z.string(), old: z.string().nullable(), new: z.string() })),
    })
    .nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

const toItem = (t: RepoTwin): z.infer<typeof twinSchema> => ({
  id: t.id, public_repo_id: t.publicRepoId, private_repo_id: t.privateRepoId, private_name: t.privateName, state: t.state, overlay_globs: t.overlayGlobs,
  published_private_sha: t.publishedPrivateSha, synced_public_sha: t.syncedPublicSha, publish_pr: t.publishPr, sync_pr: t.syncPr, failure_code: t.failureCode, merged_count: t.mergedCount, new_changes_count: t.newChangesCount, note: t.note, rule_change: t.ruleChange,
  created_at: t.createdAt, updated_at: t.updatedAt,
});

const pathsSchema = z.object({
  overlay_globs: z.array(z.string()),
  binary_globs: z.array(z.string()),
  /** Exact paths the install added; read-only. */
  install_paths: z.array(z.string()),
  /** The fixed roots and secret defaults that are always private; read-only. */
  fixed_roots: z.array(z.string()),
  identifier_rules_path: z.string().nullable(),
  plan_data_rules_path: z.string().nullable(),
  /** Send this back with a change; a change against any other value is `twin_paths_changed`. */
  revision: z.string(),
});
const toPaths = (p: TwinPaths): z.infer<typeof pathsSchema> => ({
  overlay_globs: p.overlayGlobs, binary_globs: p.binaryGlobs, install_paths: p.installPaths, fixed_roots: [...TWIN_FIXED_PRIVATE],
  identifier_rules_path: p.identifierRulesPath, plan_data_rules_path: p.planDataRulesPath, revision: p.revision,
});
const pathsBody = z.object({ revision: z.string().min(1), overlay_globs: z.array(z.string()).optional(), binary_globs: z.array(z.string()).optional() }).strict();
const adoptBody = z.object({ setup_id: z.string().uuid() }).strict();

async function change(ctx: { pool: Pool; principal: { accountId: string; userId: string } }, id: string, action: TwinAction): Promise<z.infer<typeof twinSchema>> {
  enabled();
  try {
    const twin = toItem(await changeRepoTwin({ pool: ctx.pool, principal: ctx.principal }, id, action));
    // The removal stands whatever follows: a publish or sync pull request that cannot be closed now stays open on GitHub, and the removed twin ignores its merge. Each close is tried on its own.
    if (action === "remove") {
      for (const [close, stage] of [[twinRouteDeps.closePublishPr, "twin.close_publish_pr"], [twinRouteDeps.closeSyncPr, "twin.close_sync_pr"]] as const) {
        if (close === null) continue;
        try {
          await close({ accountId: ctx.principal.accountId, userId: ctx.principal.userId, twinId: id });
        } catch (closeError) {
          reportError(closeError, { stage });
        }
      }
    }
    return twin;
  } catch (err) {
    if (err instanceof TwinStateError) throw new ApiError(409, "twin_state", `a twin that is ${err.state} cannot be ${action === "remove" ? "removed" : `${action}d`}`, undefined, { state: err.state });
    throw err;
  }
}

const common = { minRole: "admin", idempotency: "never", rateClass: "write", paramsSchema: idParams, responseSchema: twinSchema } as const;
const stateExtra = { "409": "`twin_state`: the twin's state does not allow this (`data.state` is what it is). Nothing changed.", "503": "`not_configured`: private twins are not on yet." };

/** The private twin of a public repo (ON-27a): the create, the read, and the undo routes. Writes are session only and owner or admin. */
export const repoTwinRoutes: RouteEntry[] = [
  {
    method: "POST",
    path: "/api/v1/repos/{id}/twin-create",
    operationId: "createRepoTwinOnMachine",
    summary: "Ask one of the person's own machines to make the private twin of a public repo",
    description:
      "Session only, owner or admin; `{id}` is the public repo. The machine named by `runner_id` makes the private repository `owner/name` with its own GitHub sign-in (`gh repo create --private`) and copies the public default branch into it; the cloud holds no GitHub permission to do it. " +
      "Checked before anything is signed: the machine is the requester's own (registered by them, or reporting the GitHub account they linked; another member's machine is never used, because the job acts with that host's own GitHub sign-in), is online, lists the twin capability and is signed in to GitHub as `owner` or under an owner the account already uses, and the name is one GitHub accepts. " +
      "Answers `{request_id, job_id}`; read the progress with `GET /api/v1/repos/{id}/twin-create`. Never deletes a repository.",
    extraResponses: {
      "403": "`forbidden` (not an owner or admin) or `runner_not_yours` (the machine belongs to another member).",
      "404": "`not_found` (no such repo) or `runner_not_found` (no such machine in this account).",
      "409": "`runner_offline`, `runner_cannot_create` (the runner is too old), `github_account_unknown` (the machine is not signed in to GitHub), `github_account_mismatch`, `twin_exists`, `pairing_exists`, `twin_create_live` (one is already running), `repo_unnamed` or `default_branch_empty`.",
      "422": "`validation_failed`: the owner or name is not one GitHub accepts, or names the public repo itself.",
      "503": "`not_configured` (private twins are not on yet, or the cloud cannot sign a job now) or `github_unavailable`.",
    },
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    paramsSchema: idParams,
    bodySchema: createBody,
    responseSchema: z.object({ request_id: z.string().uuid(), job_id: z.string().uuid() }),
    async handler(ctx, input) {
      enabled();
      assertRepoIdShape(input.params.id!);
      if (!forgeIntake.open) throw new ApiError(409, FORGE_CLOSED_CODE, FORGE_CLOSED_SENTENCE);
      if (twinRouteDeps.createOnMachine === null) throw new ApiError(503, "not_configured", "private twins are not available yet");
      const body = input.body as z.infer<typeof createBody>;
      return fromRunnerRefusal(() => twinRouteDeps.createOnMachine!({ accountId: ctx.principal.accountId, userId: ctx.principal.userId, repoId: input.params.id!, runnerId: body.runner_id, owner: body.owner, name: body.name }));
    },
  },
  {
    method: "GET",
    path: "/api/v1/repos/{id}/twin-create",
    operationId: "getRepoTwinCreate",
    summary: "The newest private-twin create of a public repo, and the machines that could make one now",
    description:
      "Session only, owner or admin; `{id}` is the public repo. `request` is null before any create, else its `phase` (`waiting`, `working`, `failed`, `needs_install`, `done`, `not_recorded`), the machine and the GitHub account it ran as, the owner and name asked, the step, and for a failure its closed `failure_code` and a sentence. " +
      "`needs_install` means the repository was made and the twin recorded, but the GitHub App cannot see it yet: the person installs the App on it (the install link is `GET /api/v1/github/install-url`). `waiting` also covers a twin that is recorded and connected but whose default branch the App has not yet read at the commit the machine pushed; `done` means the twin itself is ready, and `failed` with `head_moved` or `push_failed` that the App read another commit or none. `not_recorded` covers a twin the cloud refused to attach (a twin or pairing appeared meanwhile, or the machine's reported repository id was another repository's or a public one). A request whose job went quiet or ran out of time reads `failed` with `job_expired`, `job_silent` or `job_overran`. " +
      "`machines` lists the requester's own machines online now that list the twin capability and are signed in to GitHub as `owner` (query; default the newest request's owner, else the public repo's) or under an owner the account already uses, signed-in-as-owner first.",
    extraResponses: { "403": "`forbidden`: not an owner or admin.", "404": "`not_found`.", "422": "`validation_failed`: the owner is not one GitHub accepts.", "503": "`not_configured`: private twins are not on yet." },
    minRole: "admin",
    idempotency: "never",
    rateClass: "read",
    paramsSchema: idParams,
    querySchema: z.object({ owner: z.string().optional() }),
    responseSchema: twinCreateReadSchema,
    async handler(ctx, input) {
      enabled();
      assertRepoIdShape(input.params.id!);
      if (twinRouteDeps.readCreate === null) throw new ApiError(503, "not_configured", "private twins are not available yet");
      const query = (input.query ?? {}) as { owner?: string };
      return fromRunnerRefusal(() => twinRouteDeps.readCreate!({ accountId: ctx.principal.accountId, userId: ctx.principal.userId, repoId: input.params.id!, owner: query.owner }));
    },
  },
  {
    method: "GET",
    path: "/api/v1/repos/{id}/twin",
    operationId: "getRepoTwin",
    summary: "The live private twin that has this repo as either half (the public repo or the private twin), or null",
    minRole: "member",
    idempotency: "never",
    rateClass: "read",
    paramsSchema: idParams,
    extraResponses: { "503": "`not_configured`: private twins are not on yet." },
    responseSchema: z.object({ twin: twinSchema.nullable() }),
    async handler(ctx, input) {
      enabled();
      const twin = await getRepoTwin({ pool: ctx.pool, principal: ctx.principal }, input.params.id!);
      return { twin: twin ? toItem(twin) : null };
    },
  },
  {
    method: "GET",
    path: "/api/v1/twins/{id}/paths",
    operationId: "getRepoTwinPaths",
    summary: "A twin's private paths and the revision to change them against (owner or admin)",
    extraResponses: { "503": "`not_configured`: private twins are not on yet." },
    ...common,
    responseSchema: pathsSchema,
    async handler(ctx, input) {
      enabled();
      return toPaths(await getTwinPaths({ pool: ctx.pool, principal: ctx.principal }, input.params.id!));
    },
  },
  {
    method: "PUT",
    path: "/api/v1/twins/{id}/paths",
    operationId: "setRepoTwinPaths",
    summary: "Change the person's private paths and binary globs (owner or admin); one audit row",
    extraResponses: { ...stateExtra, "409": "`twin_paths_changed` (read the paths again) or `twin_state` (the twin was removed).", "422": "`invalid_role_settings_input`: a path is not allowed, or a rule file would no longer be private." },
    ...common,
    bodySchema: pathsBody,
    responseSchema: pathsSchema,
    async handler(ctx, input) {
      enabled();
      const body = input.body as z.infer<typeof pathsBody>;
      try {
        const patch = { ...(body.overlay_globs ? { overlayGlobs: body.overlay_globs } : {}), ...(body.binary_globs ? { binaryGlobs: body.binary_globs } : {}) };
        return toPaths(await setTwinPaths({ pool: ctx.pool, principal: ctx.principal }, input.params.id!, body.revision, patch));
      } catch (err) {
        if (err instanceof TwinPathsConflictError) throw new ApiError(409, "twin_paths_changed", "the private paths changed; read them again");
        if (err instanceof TwinRemovedError) throw new ApiError(409, "twin_state", "a twin that is removed cannot change its paths", undefined, { state: "removed" });
        throw err;
      }
    },
  },
  {
    method: "POST",
    path: "/api/v1/twins/{id}/adopt-plan",
    operationId: "adoptRepoTwinPlan",
    summary: "Use the public repo's approved plan as the twin setup's plan, with no survey (owner or admin; the twin must be ready or paused)",
    description: "`{id}` is the twin and `setup_id` the setup of its private repo. A plan that cannot be carried is `adopted: false` with the reason (`no_draft`: the public repo has none; `bad_state`: the setup has a survey or is past it).",
    extraResponses: { ...stateExtra, "409": "`twin_not_ready`: the twin is not ready or paused. Nothing changed." },
    ...common,
    bodySchema: adoptBody,
    responseSchema: z.object({ adopted: z.boolean(), draft_id: z.string().nullable(), reason: z.enum(["no_draft", "bad_state"]).nullable() }),
    async handler(ctx, input) {
      enabled();
      const r = await adoptTwinPlanWhenReady({ pool: ctx.pool, principal: ctx.principal }, input.params.id!, (input.body as z.infer<typeof adoptBody>).setup_id);
      if (r.ok) return { adopted: true, draft_id: r.draftId, reason: null };
      if (r.reason === "twin_not_ready") throw new ApiError(409, "twin_not_ready", "the private twin is not ready or paused");
      return { adopted: false, draft_id: null, reason: r.reason };
    },
  },
  {
    method: "POST",
    path: "/api/v1/twins/{id}/pause",
    operationId: "pauseRepoTwin",
    summary: "Pause a twin: no publish or sync is issued while it is paused (the engine keeps working)",
    extraResponses: stateExtra,
    ...common,
    handler: (ctx, input) => change(ctx, input.params.id!, "pause"),
  },
  {
    method: "POST",
    path: "/api/v1/twins/{id}/resume",
    operationId: "resumeRepoTwin",
    summary: "Resume a paused twin",
    extraResponses: stateExtra,
    ...common,
    handler: (ctx, input) => change(ctx, input.params.id!, "resume"),
  },
  {
    method: "POST",
    path: "/api/v1/twins/{id}/check",
    operationId: "checkRepoTwinAgain",
    summary: "Check again: compare the twin and its public repo on the next sweep",
    description: "Owner or admin. Marks the twin's parity check due; the sweep compares the two repositories within a minute or two and the card's counts and state follow. Nothing is sent to GitHub by this call. Answers the twin as it reads now.",
    extraResponses: stateExtra,
    ...common,
    handler: async (ctx, input) => {
      enabled();
      try {
        return toItem(await checkRepoTwinAgain({ pool: ctx.pool, principal: ctx.principal }, input.params.id!));
      } catch (err) {
        if (err instanceof TwinStateError) throw new ApiError(409, "twin_state", `a twin that is ${err.state} cannot be checked again`, undefined, { state: err.state });
        throw err;
      }
    },
  },
  {
    method: "POST",
    path: "/api/v1/twins/{id}/approve-rules",
    operationId: "approveRepoTwinRules",
    summary: "Approve the changed rule file a refused twin is waiting on, by the git object shas shown (owner or admin)",
    description:
      "`{id}` is the twin. A publish is refused when a declared rule file (the private-name rules or the plan-figure rules) is not the one approved, or, with none approved yet, not the one at the last published version; the twin's `rule_change` then names each file's path and its git object sha before and now (never content; the person reads the change on the private repo). Send back the `new` sha of each file in `rule_change`, as `identifier_sha` and `plan_data_sha`. The shas are pinned, the twin is ready again and the next publish is held to them. One audit row. Shas that are not the ones pending now (a newer change arrived, or the rule file's path moved) are `twin_rules_changed` and nothing is written.",
    extraResponses: {
      ...stateExtra,
      "404": "`not_found`: no such twin.",
      "409": "`twin_state` (the twin is not waiting on a rule change; `data.state` is what it is) or `twin_rules_changed` (the shas are not the pending ones: read the twin again). Nothing changed.",
    },
    ...common,
    bodySchema: approveBody,
    async handler(ctx, input) {
      enabled();
      const body = input.body as z.infer<typeof approveBody>;
      try {
        return toItem(await approveTwinRules({ pool: ctx.pool, principal: ctx.principal }, input.params.id!, { ...(body.identifier_sha === undefined ? {} : { identifier: body.identifier_sha }), ...(body.plan_data_sha === undefined ? {} : { planData: body.plan_data_sha }) }));
      } catch (err) {
        if (err instanceof TwinStateError) throw new ApiError(409, "twin_state", `a twin that is ${err.state} is not waiting on a rule change`, undefined, { state: err.state });
        if (err instanceof TwinRuleChangedError) throw new ApiError(409, "twin_rules_changed", "the rule change is not the one you were shown; look at it again");
        throw err;
      }
    },
  },
  {
    method: "POST",
    path: "/api/v1/twins/{id}/mode",
    operationId: "setRepoTwinMode",
    summary: "Switch a twin between publish mode and two-repo mode (owner or admin)",
    description:
      "`{id}` is the twin. `publish` is today's flow and needs nothing. `two_repo` keeps code, CI and merges on the public repo and needs `q5`, the person's statement (all three fields `true`, `version` `q5-1`), and a two-repo check that passes NOW: the cloud re-reads GitHub (the App is on the public repo, the twin's Actions are off, the public default branch is protected by a ruleset or classic protection our App cannot bypass with a review that goes stale on a push, the workflow token is read-only and cannot approve pull requests, no self-hosted runners, the two repos are private and public as expected and on one installation) and refuses with a closed `data.code` otherwise. The statement is kept whole on the `twin.mode_changed` audit row. Off until two-repo mode is switched on.",
    extraResponses: {
      "404": "`not_found`: no such twin.",
      "409": "`two_repo_refused` (`data.code` is one of the closed codes: `app_not_on_public_repo`, `not_same_installation`, `public_repo_not_public`, `twin_repo_not_private`, `twin_actions_enabled`, `actions_settings_unreadable`, `workflow_token_not_read_only`, `actions_can_approve_prs`, `self_hosted_runners`, `no_protected_default_branch`, `default_branch_unreadable`, `github_unavailable`, `check_missing`, `check_stale`, `q5_required`) or `twin_state`. Nothing changed.",
      "503": "`not_configured`: two-repo mode is not on yet.",
    },
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    paramsSchema: idParams,
    bodySchema: modeBody,
    responseSchema: z.object({ mode: z.enum(["publish", "two_repo"]), changed: z.boolean(), public_default_branch: z.string().nullable() }),
    async handler(ctx, input) {
      enabled();
      if (!twinRouteDeps.twoRepoEnabled || twinRouteDeps.twoRepo === null) throw new ApiError(503, "not_configured", "two-repo mode is not available yet");
      const body = input.body as z.infer<typeof modeBody>;
      try {
        const out = await setTwinMode({ pool: ctx.pool, principal: ctx.principal }, input.params.id!, body.mode, body.q5, twinRouteDeps.twoRepo);
        return { mode: out.mode, changed: out.changed, public_default_branch: out.publicDefaultBranch };
      } catch (err) {
        if (err instanceof TwoRepoRefusedError) throw new ApiError(409, "two_repo_refused", `two-repo mode refused: ${err.code}`, undefined, { code: err.code });
        if (err instanceof TwinStateError) throw new ApiError(409, "twin_state", `a twin that is ${err.state} cannot change mode`, undefined, { state: err.state });
        throw err;
      }
    },
  },
  {
    method: "POST",
    path: "/api/v1/twins/{id}/merge",
    operationId: "mergeRepoTwinPr",
    summary: "Merge the twin's open publish pull request through the GitHub App",
    description:
      "Owner or admin; `{id}` is the twin. `pr` must be `publish`: the publish pull request on the public repo (the sync pull request is the engine's to merge, so a `sync` request is a validation error). The number and repository are the cloud's own records, never the request's. A publish pull request whose head the cloud has not recorded, or whose head moved, is `twin_pr_changed`. The App makes the merge as one squash at the head it just read, so a pull request that moved is refused. A pull request GitHub will not merge yet (a required check or review) is `twin_pr_blocked`: finish it on GitHub. Before the call every check and status of that head is read, required or not: one that failed is `twin_checks_failed`, one still running (or none yet on a commit younger than ten minutes) is `twin_checks_pending`, a list that could not be read in full is `twin_checks_unread` (`data.check` names a failed or running check). A head with no checks at all is `twin_no_checks`; sending `confirm_no_checks: true` merges it.",
    extraResponses: {
      "404": "`not_found`: no such twin.",
      "409": "`twin_state` (the twin is not ready, paused or in conflict; `data.state` is what it is), `twin_no_pr` (no such pull request is open), `twin_pr_changed` (it was closed or its head moved: look at it again) `twin_pr_blocked` (GitHub will not merge it yet), or `twin_checks_failed`, `twin_checks_pending`, `twin_checks_unread`, `twin_no_checks` (the head's checks).",
      "503": "`not_configured` (private twins are not on yet, or no GitHub App) or `github_unavailable`.",
    },
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    paramsSchema: idParams,
    bodySchema: mergeBody,
    responseSchema: z.object({ merged: z.boolean(), already: z.boolean(), pr: z.number().int() }),
    async handler(ctx, input) {
      enabled();
      assertRepoIdShape(input.params.id!);
      if (twinRouteDeps.mergePr === null) throw new ApiError(503, "not_configured", "merging is not available now");
      const out = await twinRouteDeps.mergePr({ accountId: ctx.principal.accountId, userId: ctx.principal.userId, twinId: input.params.id!, ...((input.body as z.infer<typeof mergeBody>).confirm_no_checks === true ? { confirmNoChecks: true } : {}) });
      switch (out.result) {
        case "checks_unread":
        case "checks_failed":
        case "checks_pending":
        case "no_checks":
          throw new ApiError(409, out.result === "no_checks" ? "twin_no_checks" : `twin_${out.result}`, out.sentence, undefined, out.check === null ? undefined : { check: out.check });
        case "merged":
        case "already":
          return { merged: true, already: out.result === "already", pr: out.pr };
        case "not_found":
          throw new ApiError(404, "not_found", "no such twin");
        case "twin_state":
          throw new ApiError(409, "twin_state", `a twin that is ${out.state} cannot be merged into`, undefined, { state: out.state });
        case "no_open_pr":
          throw new ApiError(409, "twin_no_pr", "no such pull request is open on this twin");
        case "pr_changed":
          throw new ApiError(409, "twin_pr_changed", "the pull request was closed or changed on GitHub; look at it again");
        case "pr_blocked":
          throw new ApiError(409, "twin_pr_blocked", "GitHub will not merge this yet; it may need a passing check or a review first. Finish those on GitHub, then try again");
        default:
          throw new ApiError(503, "github_unavailable", "GitHub could not be reached; try again");
      }
    },
  },
  {
    method: "GET",
    path: "/api/v1/twins/{id}/issues",
    operationId: "listRepoTwinIssues",
    summary: "The open issues of the twin's public repo (newest 20, no pull requests), read through the GitHub App",
    description: "Any member; `{id}` is the twin. Each item is the issue's number, title and author login, and `brought_issue`: the number of the private issue it was brought into, or null. `can_bring` is true for an owner or admin, who may bring one with the bring route.",
    extraResponses: { "404": "`not_found`: no such twin.", "409": "`twin_state`: the twin is not ready, paused or in conflict (`data.state` is what it is).", "503": "`not_configured` (private twins are not on yet, or no GitHub App) or `github_unavailable`." },
    minRole: "member",
    idempotency: "never",
    rateClass: "read",
    sessionLimit: SESSION_LIMITS.twinIssuesRead,
    paramsSchema: idParams,
    responseSchema: z.object({
      issues: z.array(z.object({ number: z.number().int(), title: z.string(), author: z.string(), brought_issue: z.number().int().nullable() })),
      can_bring: z.boolean(),
    }),
    async handler(ctx, input) {
      enabled();
      assertRepoIdShape(input.params.id!);
      if (twinRouteDeps.listIssues === null) throw new ApiError(503, "not_configured", "listing issues is not available now");
      const out = await twinRouteDeps.listIssues({ accountId: ctx.principal.accountId, userId: ctx.principal.userId, twinId: input.params.id! });
      switch (out.result) {
        case "ok":
          return { issues: out.issues.map((i) => ({ number: i.number, title: i.title, author: i.author, brought_issue: i.brought })), can_bring: out.canBring };
        case "not_found":
          throw new ApiError(404, "not_found", "no such twin");
        case "twin_state":
          throw new ApiError(409, "twin_state", `a twin that is ${out.state} has no issues to bring`, undefined, { state: out.state });
        default:
          throw new ApiError(503, "github_unavailable", "GitHub could not be reached; try again");
      }
    },
  },
  {
    method: "POST",
    path: "/api/v1/twins/{id}/issues/{number}/bring",
    operationId: "bringRepoTwinIssue",
    summary: "Bring one open issue of the public repo into the private twin as an issue there",
    description:
      "Owner or admin; `{id}` is the twin and `{number}` the public issue. The cloud reads that issue's title and body through the GitHub App and opens an issue in the private repo: the title behind the fixed marker `[public, untrusted] `, the label `from-public`, and a body of a fixed header (who brought it; the text is the public author's and untrusted) and the original text, quoted and inert, cut to 64 KiB. No comments, no attachments. Once per public issue: a second call answers `already: true` and the private issue's number, and makes no GitHub call.",
    extraResponses: {
      "404": "`not_found`: no such twin or no such issue.",
      "409": "`twin_state` (the twin is not ready, paused or in conflict; `data.state` is what it is), `issue_not_open` (it is a pull request or closed), `issue_bring_in_progress` (another click is bringing it right now) or `twin_not_private` (the private repo is no longer private: nothing was written).",
      "422": "`validation_failed`: the issue number is not a number.",
      "503": "`not_configured` (private twins are not on yet, or no GitHub App) or `github_unavailable`.",
    },
    minRole: "admin",
    idempotency: "never",
    rateClass: "write",
    paramsSchema: z.object({ id: z.string(), number: z.string() }),
    responseSchema: z.object({ private_issue: z.number().int(), already: z.boolean() }),
    async handler(ctx, input) {
      enabled();
      assertRepoIdShape(input.params.id!);
      const issue = /^[1-9][0-9]{0,8}$/.test(input.params.number ?? "") ? Number(input.params.number) : null;
      if (issue === null) throw new ApiError(422, "validation_failed", "request failed validation", [{ path: "number", code: "invalid" }]);
      if (twinRouteDeps.bringIssue === null) throw new ApiError(503, "not_configured", "bringing an issue is not available now");
      const out = await twinRouteDeps.bringIssue({ accountId: ctx.principal.accountId, userId: ctx.principal.userId, twinId: input.params.id!, issue });
      switch (out.result) {
        case "ok":
        case "already":
          return { private_issue: out.privateIssue, already: out.result === "already" };
        case "not_found":
          throw new ApiError(404, "not_found", "no such twin");
        case "no_issue":
          throw new ApiError(404, "not_found", "no such issue");
        case "twin_state":
          throw new ApiError(409, "twin_state", `a twin that is ${out.state} cannot take an issue`, undefined, { state: out.state });
        case "issue_not_open":
          throw new ApiError(409, "issue_not_open", "only an open issue can be brought; this one is closed or is a pull request");
        case "in_progress":
          throw new ApiError(409, "issue_bring_in_progress", "this issue is being brought in right now; look again in a moment");
        case "not_private":
          throw new ApiError(409, "twin_not_private", "the private repo is no longer private, so nothing was brought into it");
        default:
          throw new ApiError(503, "github_unavailable", "GitHub could not be reached; try again");
      }
    },
  },
  {
    method: "DELETE",
    path: "/api/v1/twins/{id}",
    operationId: "removeRepoTwin",
    summary: "Stop publishing: the twin ends here and the private repo stays on GitHub (it is never deleted)",
    extraResponses: stateExtra,
    ...common,
    handler: (ctx, input) => change(ctx, input.params.id!, "remove"),
  },
];
