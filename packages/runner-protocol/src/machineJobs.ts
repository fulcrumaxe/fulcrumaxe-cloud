/**
 * D#845 ON-1: signed machine jobs, the work the cloud asks of a person's own machine to set a project up, update it, run an engine session and remove it. A machine job is not a run job:
 * it has no lease, no model call of its own and no run row, so the run-job schema (job.ts) is not widened. It is signed with the job signer's key and `key_id` scheme over `canonicalJson`,
 * and a signed job binds to one runner (`runner_id`), one repo (`repo_gh_id`) and a life of at most 30 minutes. A runner checks the signature, the runner, the expiry and the closed `args`
 * of its kind before it touches anything. Every shape is strict at every depth.
 * Which runner is offered which job is decided by `machineJobOffered` (and the other `*Offered` functions below), which the claim path reads: the capability on the runner's latest hello, the
 * protocol version and, for a microVM job, the machine's sandbox engine. None of them widens a permission; each only narrows what a runner is offered.
 */
import { createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { z } from "zod";
import { SHA40_PATTERN, ENGINE_VERSION_PATTERN } from "./engineEvents.js";
import { TWIN_SYNC_MAX_PATHS, TWIN_SYNC_WARNING, isTwinDefaultBranch, isTwinSyncPath, twinSyncBranch } from "./twinSync.js";
import { canonicalJson, JobSignatureError, type JobKeyring } from "./jobSignature.js";
import { DEVICE_REGISTER_CAPABILITY, ENGINE_SESSION_CAPABILITY, MACHINE_LOGIN_CAPABILITY, MEM_RESTORE_CAPABILITY, PROJECT_SETUP_CAPABILITY, TASK_KIND_CAPABILITY, TWIN_CAPABILITY, type RunnerCapability, type TASK_KINDS } from "./job.js";
import { MACHINE_ONBOARDING_MIN_PROTOCOL } from "./messages.js";
import { ColdstartCode, ColdstartState } from "./coldstartStatus.js";
import { GITHUB_LOGIN_PATTERN } from "./githubIdentity.js";
import { StartCarryArgs, StopCarryArgs } from "./stateCarry.js";

const safeInt = z.number().int().safe();
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

export const MACHINE_JOB_KINDS = ["project_setup", "engine_update", "engine_session_start", "engine_session_stop", "engine_session_delete", "project_remove", "twin_seed", "twin_publish", "twin_sync", "memory_restore", "twin_create"] as const;
export type MachineJobKind = (typeof MACHINE_JOB_KINDS)[number];
/** The longest a machine job lives after it was issued, in seconds. */
export const MACHINE_JOB_MAX_LIFE_S = 1800;
/** How far ahead of the verifier's clock `issued_at` may be, in seconds. */
export const MACHINE_JOB_MAX_CLOCK_SKEW_S = 60;
/** The only hosts an engine tarball may be fetched from. */
export const ENGINE_TARBALL_HOSTS = ["codeload.github.com", "github.com"] as const;
export const ENGINE_STOP_REASONS = ["person", "halt", "move", "remove", "operate_off", "plan", "token_refresh_failed", "park"] as const; // `park` (MC-6a1) is a person's Stop of the whole machine; `token_refresh_failed` (ON-18) is the runner's own, after three failed repo-token refreshes in a row
export const MACHINE_ENGINE_REQUIREMENTS = ["microvm", "any"] as const;
export const SETUP_MODES = ["pr", "direct"] as const;
/** The install and update branches: `fx/engine-install-<version>` and `fx/engine-update-<version>`, the version digits and dots only. */
export const ENGINE_INSTALL_BRANCH = /^fx\/engine-install-[0-9.]{5,20}$/;
export const ENGINE_UPDATE_BRANCH = /^fx\/engine-update-[0-9.]{5,20}$/;

/** An https URL on an allowed host: no credentials, no port, no query, no fragment, and a plain path with no `..`. */
export function isEngineTarballUrl(value: string): boolean {
  if (value.length > 300) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch { // fx-swallow-ok: a string that is not a URL is simply not a tarball URL
    return false;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "" || url.search !== "" || url.hash !== "") return false;
  if (!(ENGINE_TARBALL_HOSTS as readonly string[]).includes(url.hostname)) return false;
  return /^\/[A-Za-z0-9._/-]{1,250}$/.test(url.pathname) && !url.pathname.includes("..") && url.href === value;
}

const strict = <S extends z.ZodRawShape>(shape: S) => z.object(shape).strict();
export const EngineReleaseRef = strict({
  version: z.string().regex(ENGINE_VERSION_PATTERN),
  commit_sha: z.string().regex(SHA40_PATTERN),
  tarball_url: z.string().refine(isEngineTarballUrl, { message: "the tarball is not on an allowed host" }),
  tarball_sha256: sha256Hex,
});
/** D#845 ON-27b: a repository of the twin job, named as GitHub names it. The runner builds the https address from these and nothing else. */
const GH_OWNER = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/);
const GH_NAME = z.string().regex(/^[A-Za-z0-9._-]{1,100}$/).refine((name) => !/^\.+$/.test(name), { message: "not a repository name" });
const GH_BRANCH = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,60}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,60}){0,3}$/).refine((b) => !b.includes("..") && !b.endsWith(".lock"), { message: "not a branch name" });
/** The pack the seed fetches may not pass this (GitHub refuses a push over 2 GB, and the twin is pushed in one go). */
export const TWIN_SEED_MAX_PACK_BYTES = 1_900_000_000;
export const PlanRef = strict({ draft_id: z.string().uuid(), version: safeInt.min(1), sha256: sha256Hex });

const BASE = {
  v: z.literal(1),
  job_id: z.string().uuid(),
  runner_id: z.string().uuid(),
  repo_gh_id: safeInt.min(1),
  setup_id: z.string().uuid().optional(),
  requires_engine: z.enum(MACHINE_ENGINE_REQUIREMENTS),
  issued_at: z.string().datetime(),
  expires_at: z.string().datetime(),
};
const job = <K extends MachineJobKind, A extends z.ZodTypeAny>(kind: K, args: A) => strict({ ...BASE, kind: z.literal(kind), args });

const TwinPrivateSet = strict({
  overlay_globs: z.array(z.string().min(1).max(512)).max(100),
  install_paths: z.array(z.string().min(1).max(1024)).max(5000),
  blob_globs: z.array(z.string().min(1).max(512)).max(100),
  identifier_rules_path: z.string().min(1).max(200).nullable(),
  plan_data_rules_path: z.string().min(1).max(200).nullable(),
});

/** One machine job. `args` belongs to its `kind` and nothing else's. */
export const MachineJob = z
  .discriminatedUnion("kind", [
    job("project_setup", strict({ mode: z.enum(SETUP_MODES), base_sha: z.string().regex(SHA40_PATTERN), engine: EngineReleaseRef, plan_ref: PlanRef, branch: z.string().regex(ENGINE_INSTALL_BRANCH) })),
    job("engine_update", strict({ engine: EngineReleaseRef, branch: z.string().regex(ENGINE_UPDATE_BRANCH), migrate_layout: z.literal(true).optional() })),
    // Every session kind carries the operate epoch the cloud read when it issued the job (a start is never signed at 0: the first on-switch makes 1).
    // `engine_version` is the version the repository's install recorded; the runner reads no engine file on the host, so the bridge takes it from here (D#845 ON-14a). Absent: the cloud had none on record, and the bridge does not start for the session.
    job("engine_session_start", strict({ at_sha: z.string().regex(SHA40_PATTERN), resume: z.boolean(), operate_epoch: safeInt.min(1), engine_version: z.string().regex(ENGINE_VERSION_PATTERN).optional(), carry: StartCarryArgs.optional() })),
    job("engine_session_stop", strict({ reason: z.enum(ENGINE_STOP_REASONS), operate_epoch: safeInt.min(0), carry: StopCarryArgs.optional() })),
    job("engine_session_delete", strict({ operate_epoch: safeInt.min(0) })),
    job("project_remove", strict({ delete_sandbox: z.boolean(), removal_pr: z.boolean() })),
    // D#845 ON-27b: the first copy of a public repo's default branch into its empty private twin. The job is bound to the TWIN's repository (`repo_gh_id`, the only one a token is ever minted for) and to the twin's setup.
    job("twin_seed", strict({
      twin_id: z.string().uuid(),
      public: strict({ owner: GH_OWNER, name: GH_NAME, gh_id: safeInt.min(1), default_branch: GH_BRANCH, head_sha: z.string().regex(SHA40_PATTERN) }),
      private: strict({ owner: GH_OWNER, name: GH_NAME, gh_id: safeInt.min(1) }),
    })),
    // D#845 ON-27c2: the twin's publish, the private default branch's change from `private.base` to `private.head` as ONE commit on the public tip, with a pull request. The job is bound to the twin's private repository and setup
    // (the same home as the seed); the public repository is the push target and the only one a token is ever minted for, named by our own rows at the token route, never by this job. The private set the commit is scanned and
    // cut by rides in the signed bytes, and the token route holds it against the live rows: a set that changed between the issue and the push mints no token.
    job("twin_publish", strict({
      twin_id: z.string().uuid(),
      public: strict({ owner: GH_OWNER, name: GH_NAME, gh_id: safeInt.min(1), tip: z.string().regex(SHA40_PATTERN) }),
      private: strict({ owner: GH_OWNER, name: GH_NAME, gh_id: safeInt.min(1), base: z.string().regex(SHA40_PATTERN), head: z.string().regex(SHA40_PATTERN) }),
      branch: z.string().regex(/^fx\/publish-[0-9a-f]{12}$/),
      // D#845 ON-27d3: set when the publish pull request is still open. The job then pushes to THAT pull request's branch (named from its first head, not this one) as D#598's compare-and-swap update of the head the cloud recorded.
      replaces_head: z.string().regex(SHA40_PATTERN).optional(),
      private_set: TwinPrivateSet,
      // The cloud's base name rules (the private repository's owner-qualified names): scanned for on top of any declared rule file, so a twin that declares none still has a name scan.
      base_names: z.array(z.string().min(3).max(200)).max(20).optional(),
      // The private repository's bare name (whole word) and the public repository's own forms, which the name scan consumes first so the public repo's own name still publishes.
      base_words: z.array(z.string().min(3).max(100)).max(5).optional(),
      mask_names: z.array(z.string().min(3).max(200)).max(20).optional(),
      // The rule files a person approved, by git object sha (the cloud's `approved_rule_files`, only a slot whose path is still the twin's current one). A slot with a pin must hold exactly that object at the head; a slot with none keeps the rule
      // that the head's file is the one at the published base. Absent: nothing is pinned.
      rule_pins: strict({ identifier: z.string().regex(SHA40_PATTERN).optional(), plan_data: z.string().regex(SHA40_PATTERN).optional() }).optional(),
    })),
    // D#601 memory sync: write the approved memories of the placed project into the machine's memory directory (the "Restore memories" button). No arguments: the runner asks the memory-sync route (GET) for what to
    // write, signed as itself, so nothing about the memories rides in the job. Bound to the repository placed on the runner (`repo_gh_id`) like every machine job.
    job("memory_restore", strict({})),
    // D#845 ON-27d2: the twin's sync, the public repository's change coming in. Homed on the twin's private repository and setup like the others; it READS the public repository anonymously and pushes ONE commit (the listed
    // `paths` set to the public tip's blobs, on the twin's tip `private.base`) to a branch of the TWIN, so the only token ever minted is the twin's. The private set rides in the signed bytes so the runner can refuse a path of it.
    job("twin_sync", strict({
      twin_id: z.string().uuid(),
      // `ref` is the public repository's default branch the tip was read from (absent: `main`, as before).
      public: strict({ owner: GH_OWNER, name: GH_NAME, gh_id: safeInt.min(1), tip: z.string().regex(SHA40_PATTERN), ref: z.string().refine(isTwinDefaultBranch, "not a branch name").optional() }),
      private: strict({ owner: GH_OWNER, name: GH_NAME, gh_id: safeInt.min(1), base: z.string().regex(SHA40_PATTERN) }),
      // A branch sync has `fx/twin-sync-<tip12>` and `paths`; a direct one (D#845 TR-8, two-repo mode) has `mode`, the twin's default branch, `synced` and NO paths. The check below holds each to its shape.
      branch: z.string().min(1).max(510), // UTF-16 units; the length rule proper (255 characters) is isTwinDefaultBranch, below
      paths: z.array(z.string().refine(isTwinSyncPath, "not a path the sync may name")).min(1).max(TWIN_SYNC_MAX_PATHS).optional(),
      mode: z.literal("direct").optional(),
      synced: z.string().regex(SHA40_PATTERN).optional(),
      private_set: TwinPrivateSet,
    })),
    // D#845 (private twin, made on the person's machine): `gh repo create <owner>/<name> --private` as the person's OWN GitHub sign-in, then the public repository's default branch pushed into it. The job is bound to the PUBLIC repository
    // (`repo_gh_id`, the one our rows know; the private repository does not exist yet) and has no setup. It names the GitHub account the person chose, by login and numeric id, so the runner can refuse a machine signed in as anyone else.
    job("twin_create", strict({
      twin_request_id: z.string().uuid(),
      public: strict({ owner: GH_OWNER, name: GH_NAME, gh_id: safeInt.min(1), default_branch: GH_BRANCH, head_sha: z.string().regex(SHA40_PATTERN) }),
      private: strict({ owner: GH_OWNER, name: GH_NAME }),
      account: strict({ login: z.string().regex(GITHUB_LOGIN_PATTERN), github_user_id: safeInt.min(1) }),
    })),
  ])
  .superRefine((j, ctx) => {
    const life = Date.parse(j.expires_at) - Date.parse(j.issued_at);
    if (!(life > 0 && life <= MACHINE_JOB_MAX_LIFE_S * 1000)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a machine job lives 1 ms to 30 min", path: ["expires_at"] });
    // D#845 MC-9b2: a stop carries a carry only on a move; a start only when it does not resume (the new machine has no kept disk to resume).
    if (j.kind === "engine_session_stop" && j.args.carry !== undefined && j.args.reason !== "move") ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a carry rides on a move stop only", path: ["args", "carry"] });
    if (j.kind === "engine_session_start" && j.args.carry !== undefined && j.args.resume) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a carry rides on a start that does not resume", path: ["args", "carry"] });
    // A twin create is homed on the public repository, has no setup, and creates a repository other than the public one, on the account it names or in an organization of it.
    if (j.kind === "twin_create" && (j.args.public.gh_id !== j.repo_gh_id || j.setup_id !== undefined || j.requires_engine !== "any" || (j.args.private.owner.toLowerCase() === j.args.public.owner.toLowerCase() && j.args.private.name.toLowerCase() === j.args.public.name.toLowerCase()))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a twin create is homed on the public repository, with no setup, and makes a different repository", path: ["args"] });
    }
    // A seed names the twin as its one target and has the twin's setup; one that names the public repository as its target is refused here and again at issue.
    if (j.kind === "twin_seed" && (j.args.private.gh_id !== j.repo_gh_id || j.args.public.gh_id === j.repo_gh_id || j.setup_id === undefined || j.requires_engine !== "any")) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a twin seed targets the private twin only, through its setup", path: ["args"] });
    }
    // A publish is homed on the twin's private repository and setup; it pushes to the other repository, the public one, to a branch named from the private head. One that names the public repository as its home is refused here and at issue.
    if (j.kind === "twin_publish" && (j.args.private.gh_id !== j.repo_gh_id || j.args.public.gh_id === j.repo_gh_id || j.setup_id === undefined || j.requires_engine !== "any" || j.args.private.base === j.args.private.head || (j.args.replaces_head === undefined && j.args.branch !== `fx/publish-${j.args.private.head.slice(0, 12)}`))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a twin publish is homed on the private twin, through its setup, and goes from its base to its head", path: ["args"] });
    }
    // A sync is homed on the twin and its setup and reads the other repository (the public one). A branch sync goes to a branch named from the public tip and lists its paths once each; a direct one names the twin's default branch
    // and the last-synced public sha, and lists no paths.
    if (j.kind === "twin_sync") {
      const a = j.args;
      const homed = a.private.gh_id === j.repo_gh_id && a.public.gh_id !== j.repo_gh_id && j.setup_id !== undefined && j.requires_engine === "any";
      const shaped = a.mode === "direct"
        ? a.paths === undefined && a.synced !== undefined && isTwinDefaultBranch(a.branch)
        : a.synced === undefined && a.branch === twinSyncBranch(a.public.tip) && a.paths !== undefined && new Set(a.paths).size === a.paths.length;
      if (!homed || !shaped) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a twin sync is homed on the private twin, through its setup, and is either the listed paths of the public tip on a sync branch or the whole public tree on the twin's default branch", path: ["args"] });
    }
  });
export type MachineJob = z.infer<typeof MachineJob>;
export type MachineJobOf<K extends MachineJobKind> = Extract<MachineJob, { kind: K }>;

/** A job with its signature over `canonicalJson(job)`; `key_id` only picks which trusted key to check it with. */
export const SignedMachineJob = strict({ job: MachineJob, key_id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/), signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/) });
export type SignedMachineJob = z.infer<typeof SignedMachineJob>;

/** Signs `jobToSign` with the cloud's signing key. `key_id` must name that key. */
export function signMachineJob(jobToSign: MachineJob, keyId: string, privateKey: KeyObject): SignedMachineJob {
  const parsed = MachineJob.parse(jobToSign);
  return SignedMachineJob.parse({ job: parsed, key_id: keyId, signature: sign(null, Buffer.from(canonicalJson(parsed), "utf8"), privateKey).toString("base64url") });
}

/**
 * Verifies a signed machine job for the runner `runnerId` and returns it. Throws `JobSignatureError` and nothing else: `bad_signature` for any change to the signed bytes or a job signed for
 * another runner, `malformed` for a shape outside the closed schema (an extra key, a bad branch or host, a life over 30 minutes), `expired` once `expires_at` has passed or when `issued_at` is
 * too far ahead of `now`.
 */
export function verifyMachineJob(signed: unknown, keyring: JobKeyring, runnerId: string, now: Date = new Date()): MachineJob {
  try {
    if (typeof signed !== "object" || signed === null || Array.isArray(signed)) throw new JobSignatureError("malformed", "the signed job is not an object");
    const record = signed as Record<string, unknown>;
    if (record["signature"] === undefined || record["signature"] === null || record["signature"] === "") throw new JobSignatureError("missing_signature", "the job carries no signature");
    const parsed = SignedMachineJob.safeParse(signed);
    if (!parsed.success) throw new JobSignatureError("malformed", "the job does not match the machine job schema");
    const { job: machineJob, key_id, signature } = parsed.data;
    const entry = Object.hasOwn(keyring, key_id) ? keyring[key_id] : undefined;
    if (entry === undefined) throw new JobSignatureError("unknown_key_id", "the job names a key this runner does not trust");
    const publicKey = typeof (entry as KeyObject).export === "function" ? (entry as KeyObject) : createPublicKey({ key: entry as { kty: "OKP"; crv: "Ed25519"; x: string }, format: "jwk" });
    if (!verify(null, Buffer.from(canonicalJson(machineJob), "utf8"), publicKey, Buffer.from(signature, "base64url"))) throw new JobSignatureError("bad_signature", "the signature does not match the job");
    if (machineJob.runner_id.toLowerCase() !== runnerId.toLowerCase()) throw new JobSignatureError("bad_signature", "the job was signed for another runner");
    if (Date.parse(machineJob.expires_at) <= now.getTime()) throw new JobSignatureError("expired", "the job has expired");
    if (Date.parse(machineJob.issued_at) > now.getTime() + MACHINE_JOB_MAX_CLOCK_SKEW_S * 1000) throw new JobSignatureError("expired", "the job was issued in the future");
    return machineJob;
  } catch (error) {
    if (error instanceof JobSignatureError) throw error;
    throw new JobSignatureError("malformed", "the signed job could not be checked");
  }
}

/** The runner's own VM job codes (fx-runner's `VM_JOB_CODES`, pinned equal by a test there): a setup fails with one when its sandbox could not be made. */
export const SETUP_VM_JOB_CODES = ["vm_admission_refused", "vm_boot_failed", "vm_egress_unavailable", "vm_token_delivery_failed", "vm_workspace_failed", "vm_teardown_incomplete"] as const;
/** What a setup may fail with besides the engine's own coldstart codes: a closed list of the runner's and the cloud's steps. */
export const SETUP_FAILURE_CODES = [
  "twin_head_moved", "twin_too_large", "twin_not_empty", "twin_fetch_failed",
  // D#845 ON-27c2: the publish route's refusals (`PLANE_REFUSAL_CODES`; a test keeps the two lists equal) that no other list here names.
  "bad_input", "pairing_self", "pairing_changed", "base_diverged", "no_changes", "scan_refused", "private_path_change", "scan_identity_mismatch", "public_unavailable", "public_tip_moved", "app_not_installed", "token_scope_mismatch",
  "branch_exists", "pr_failed", "unsafe_git_config", "public_branch_moved", "republish_base_missing", "rule_files_not_private", "private_read_failed", "base_not_ancestor", "base_unavailable", "base_not_on_default", "base_not_on_parent", "merge_in_change",
  "republish_pr_closed", "republish_pr_merged", "republish_pairing_off",
  // D#845 ON-27d2: what a twin sync may fail with besides the codes above (a path of the private set is `private_path_change`; a public tip that moved is `public_tip_moved`).
  "private_tip_moved", "sync_unsafe_path",
  // D#845 TR-8: a direct sync found a non-private file of the twin that is not what was last synced.
  "conflict",
  "engine_fetch_failed", "engine_checksum", "engine_archive_refused", "plan_fetch_failed", "plan_checksum", "plan_invalid", "setup_status_refused", "bootstrap_failed", "finalize_failed",
  "layout_collision", "repo_tree_unknown",
  // D#893 NS-C-B3 (b): a move to the new layout whose engine release does not know `--migrate-layout` (its bootstrap rejects the flag); the update ends with this name, not `bootstrap_failed`.
  "engine_migrate_unsupported",
  "bundle_refused", "push_failed", "direct_raced", "pr_open_failed", "install_head_changed", "pr_scope_refused", "labels_failed", "kind_unsupported", "job_expired", "job_silent", "job_overran", "engine_unsupported", ...SETUP_VM_JOB_CODES,
] as const;
/** The runner's own steps. None reuses a coldstart name (`bundle_out` is not `bundle`, `gh_labels` is not `labels`). */
export const SETUP_RUNNER_STEPS = ["engine_fetch", "plan_fetch", "sandbox_boot", "workspace_in", "bootstrap", "finalize", "bundle_out", "twin_fetch", "push", "pr_open", "gh_labels"] as const;
export type SetupRunnerStep = (typeof SETUP_RUNNER_STEPS)[number];
/** The step whose `ok` report ends a job of that kind `done` (and frees the runner's slot). A kind with no entry is never ended by a step report. */
export const MACHINE_JOB_FINAL_STEP: Partial<Record<MachineJobKind, SetupRunnerStep>> = { project_setup: "gh_labels" };
/** Every sub-step a progress report may name: the runner's steps and the engine's eight coldstart steps. Closed. */
export const SETUP_SUB_STEPS = ["engine_fetch", "plan_fetch", "sandbox_boot", "workspace_in", "bootstrap", "preflight", "interview", "wiring", "deps", "labels", "sandbox_hook", "bundle", "done", "finalize", "bundle_out", "twin_fetch", "push", "pr_open", "gh_labels"] as const;
/**
 * D#845 C-A1: the repo paths a `layout_collision` refusal names. At most `LAYOUT_PATHS_MAX`; each repo-relative, no `..` or `.` segment, no control character, no backslash, at most `LAYOUT_PATH_MAX_LENGTH` characters.
 * They are the user's own file names: shown as text, never as markup or a link.
 */
export const LAYOUT_PATHS_MAX = 50;
export const LAYOUT_PATH_MAX_LENGTH = 200;
export const isLayoutPath = (value: unknown): value is string =>
  typeof value === "string" && value.length >= 1 && value.length <= LAYOUT_PATH_MAX_LENGTH && !value.startsWith("/") && !value.endsWith("/") && !/[\u0000-\u001f\u007f\\]/.test(value) && !value.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
export const LayoutPaths = z.array(z.string().refine(isLayoutPath)).max(LAYOUT_PATHS_MAX);
export const SETUP_FAILURE_REASON_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;

const TwinRuleChangeFile = strict({ path: z.string().min(1).max(200), old: z.string().regex(SHA40_PATTERN).nullable(), new: z.string().regex(SHA40_PATTERN) });
/** FU-413: the rule files a twin publish found changed, by slot. At least one. */
export const TwinRuleChange = strict({ identifier: TwinRuleChangeFile.optional(), plan_data: TwinRuleChangeFile.optional() }).refine((c) => c.identifier !== undefined || c.plan_data !== undefined, { message: "at least one rule file" });
export type TwinRuleChange = z.infer<typeof TwinRuleChange>;

/**
 * The body of `POST /api/runner/setup/:setup_id/progress`. Closed. `job_id` names the machine job the report belongs to, so a late report from an earlier attempt is told from the current one. `state` takes
 * the engine's coldstart states, `skipped` included. `failure_code` is a coldstart code (`missing_topic:<id>` carries its topic) or one of `SETUP_FAILURE_CODES`; `failure_reason` is one closed word that
 * refines a code (`bundle_refused` with `workflow`), never free text.
 */
export const SetupProgressBody = strict({
  job_id: z.string().uuid(),
  seq: safeInt.min(0),
  sub_step: z.enum(SETUP_SUB_STEPS),
  state: ColdstartState,
  failure_code: z.union([ColdstartCode, z.enum(SETUP_FAILURE_CODES)]).optional(),
  failure_reason: z.string().regex(SETUP_FAILURE_REASON_PATTERN).optional(),
  bundle_bytes: z.number().int().min(0).max(2_147_483_647).optional(),
  /** D#845 Ruling 73: the commit the runner pushed. Only on the `push` step reported `ok`; the cloud keeps it as `install_head_sha`. */
  head_sha: z.string().regex(SHA40_PATTERN).optional(),
  /** FU-413: a twin publish refused for a rule file that is not the approved one. Per slot: the file's path, its object sha at the published base (null: not there) and at the head. Git shas only, never content. */
  rule_change: TwinRuleChange.optional(),
  /** D#845 TR-8: the one non-fatal word of a direct twin sync, with its push `ok`: the public repository has a file at a path the twin keeps private; the file was left out. */
  warning: z.literal(TWIN_SYNC_WARNING).optional(),
}).superRefine((body, ctx) => {
  if (body.warning !== undefined && !(body.sub_step === "push" && body.state === "ok" && body.head_sha !== undefined)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a warning rides with the push step ok and its head, and nowhere else", path: ["warning"] });
  if (body.rule_change !== undefined && !(body.state === "failed" && body.failure_code === "scan_refused" && body.failure_reason === "rule_file_changed")) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a rule change rides with a scan_refused failure whose reason is rule_file_changed and nowhere else", path: ["rule_change"] });
  if (body.head_sha !== undefined && !(body.sub_step === "push" && body.state === "ok")) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a head is reported with the push step ok and nowhere else", path: ["head_sha"] });
  // A failed step names its code; a skipped one may (`cloud_owned`); a started or ok one names none. A reason needs a code, and a code that already carries its topic takes none.
  if ((body.state === "failed" && body.failure_code === undefined) || ((body.state === "started" || body.state === "ok") && body.failure_code !== undefined)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a failed step names its code and a started or ok one names none", path: ["failure_code"] });
  if (body.failure_reason !== undefined && (body.failure_code === undefined || body.failure_code.includes(":"))) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a reason needs a code that has no topic", path: ["failure_reason"] });
});
export type SetupProgressBody = z.infer<typeof SetupProgressBody>;
export const SetupProgressReply = strict({ recorded: z.literal(true) });

/**
 * D#845 ON-13a0: the report of a session job (`engine_session_start`, `_stop`, `_delete`), keyed by the signed `job_id` in the path and not by a setup. A session job has no setup row, so the setup route's fence does not
 * apply; the definer `machine_job_progress_record` (migration 1066) holds its own. The runner reports a kind's steps in `SESSION_JOB_STEP_ORDER` (it may skip one, never go back); the definer refuses a step outside the kind's list.
 */
export const SESSION_JOB_KINDS = ["engine_session_start", "engine_session_stop", "engine_session_delete"] as const;
export type SessionJobKind = (typeof SESSION_JOB_KINDS)[number];
export const SESSION_JOB_STEPS = ["admission", "session_create", "seed", "session_boot", "credentials", "supervisor", "session_stop", "snapshot", "session_delete", "done"] as const;
export type SessionJobStep = (typeof SESSION_JOB_STEPS)[number];
export const SESSION_JOB_STEP_ORDER = {
  engine_session_start: ["admission", "session_create", "seed", "session_boot", "credentials", "supervisor", "done"],
  engine_session_stop: ["admission", "session_stop", "snapshot", "done"],
  engine_session_delete: ["admission", "session_delete", "done"],
} as const satisfies Record<SessionJobKind, readonly SessionJobStep[]>;
/** How a start came up: `created` (no resume asked), `resumed` (the kept disk) or `fresh` (a resume was asked, but the sandbox or its disk was gone, so the runner seeded again). */
export const SESSION_START_MODES = ["created", "resumed", "fresh"] as const;
export const SESSION_FAILURE_CODES = ["machine_single_project", "vm_memory_low", "operate_stale", "snapshot_failed", "kind_unsupported", "engine_unsupported", ...SETUP_VM_JOB_CODES] as const;
/** The three codes the cloud alone writes onto a job that went quiet; the runner never reports them. */
export const SESSION_CLOUD_FAILURE_CODES = ["job_expired", "job_silent", "job_overran"] as const;
export const SessionJobProgressBody = strict({
  seq: safeInt.min(0),
  step: z.enum(SESSION_JOB_STEPS),
  state: z.enum(["started", "ok", "failed", "skipped"]),
  failure_code: z.enum(SESSION_FAILURE_CODES).optional(),
  failure_reason: z.string().regex(SETUP_FAILURE_REASON_PATTERN).optional(),
  start_mode: z.enum(SESSION_START_MODES).optional(),
  // D#845 MC-6a1 (Ruling 116): the report `paused {synced}` of a park's stop: whether the guest flushed its file systems before the VM stopped. It rides on the `done` step's `ok` report only. The park reads the stop's `done` state; the cloud keeps no copy of `synced` yet (the power-off before the snapshot is what makes the disk clean).
  paused: strict({ synced: z.boolean() }).optional(),
}).superRefine((body, ctx) => {
  if (body.paused !== undefined && !(body.step === "done" && body.state === "ok")) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "paused rides on the done step's ok report only", path: ["paused"] });
  // A failed step names its code and no other does; a reason needs a code. A start's mode rides on its `done` `ok` and nowhere else (the definer, which knows the kind, requires it there and refuses it on a stop or a delete).
  if ((body.state === "failed") !== (body.failure_code !== undefined)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a failed step names its code and no other step does", path: ["failure_code"] });
  if (body.failure_reason !== undefined && body.failure_code === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a reason needs a code", path: ["failure_reason"] });
  if (body.start_mode !== undefined && !(body.step === "done" && body.state === "ok")) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a start mode rides on the done step's ok report only", path: ["start_mode"] });
});
export type SessionJobProgressBody = z.infer<typeof SessionJobProgressBody>;
export const machineJobProgressPath = (jobId: string): string => `/api/runner/machine-job/${jobId}/progress`;

/**
 * D#845 (private twin, made on the person's machine): the report of a `twin_create` job, keyed by the signed `job_id` (the job has no setup). Steps in order, never back, one may be skipped: `gh_check` (the machine's `gh` and its
 * sign-in against the account the job names), `clone` (the public default branch into a scratch repository, before anything is created, so a copy that cannot be made leaves no empty repository), `create` (`gh repo create`), `push` (into the new private repository), `done`. The job ends on a `failed` report or on
 * `done` `ok`. `failure_code` is one of `TWIN_CREATE_FAILURE_CODES`, never GitHub's or git's text; `repo_created` says the private repository EXISTS on GitHub when the job stopped (it is never deleted by us).
 */
export const TWIN_CREATE_STEPS = ["gh_check", "clone", "create", "push", "done"] as const;
export type TwinCreateStep = (typeof TWIN_CREATE_STEPS)[number];
/** Why a twin create stopped. `gh_missing`: no `gh` on the machine. `gh_untrusted`: a `gh` that fails the user-owned rule. `gh_failed`: `gh` or GitHub answered nothing usable while the sign-in was read. `not_signed_in`: `gh` holds no account. `owner_mismatch`: the signed-in account is not the one the job names. `no_org_permission`: GitHub refused the create in the organization. `name_taken`: the name exists. `create_failed`: any other refusal. `clone_failed`, `head_moved`, `too_large`: the copy of the public repository. `push_failed`: the repository exists and holds nothing (or part) of the copy. */
export const TWIN_CREATE_FAILURE_CODES = ["gh_missing", "gh_untrusted", "gh_failed", "not_signed_in", "owner_mismatch", "no_org_permission", "name_taken", "create_failed", "clone_failed", "head_moved", "too_large", "push_failed", "kind_unsupported", "job_expired", "job_silent", "job_overran"] as const;
export type TwinCreateFailureCode = (typeof TWIN_CREATE_FAILURE_CODES)[number];
export const TwinCreateProgressBody = strict({
  seq: safeInt.min(0),
  step: z.enum(TWIN_CREATE_STEPS),
  state: z.enum(["started", "ok", "failed"]),
  failure_code: z.enum(TWIN_CREATE_FAILURE_CODES).optional(),
  /** True when the private repository existed on GitHub at the moment of this report (set from the `create` step's ok on; a failure after it says so, so the person is told the repository is there). */
  repo_created: z.boolean().optional(),
  /** The numeric id GitHub gave the new repository; only with `create` `ok`. */
  private_gh_id: safeInt.min(1).optional(),
  /** The commit pushed; only with `push` `ok`. */
  head_sha: z.string().regex(SHA40_PATTERN).optional(),
}).superRefine((body, ctx) => {
  if ((body.state === "failed") !== (body.failure_code !== undefined)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a failed step names its code and no other step does", path: ["failure_code"] });
  if (body.private_gh_id !== undefined && !(body.step === "create" && body.state === "ok")) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "the new repository's id rides on the create step ok only", path: ["private_gh_id"] });
  if (body.head_sha !== undefined && !(body.step === "push" && body.state === "ok")) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a head rides on the push step ok only", path: ["head_sha"] });
});
export type TwinCreateProgressBody = z.infer<typeof TwinCreateProgressBody>;
export const twinCreateProgressPath = (jobId: string): string => `/api/runner/machine-job/${jobId}/twin-create-progress`;

/**
 * D#845 ON-8f: the empty-tree commit a direct-mode setup starts from (the default branch has no commit yet). Its bytes are fixed (an empty tree, one fixed identity, epoch date), so every runner makes the same id.
 * The runner writes it into its own scratch repository with `hash-object -t commit -w` and never pushes it.
 */
export const EMPTY_BASE_COMMIT_TEXT = "tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\nauthor fulcrumaxe <runner@localhost> 0 +0000\ncommitter fulcrumaxe <runner@localhost> 0 +0000\n\nEmpty base\n";
export const EMPTY_BASE_COMMIT = "39800c809d73fe8ac54ad2ae55ad4dac1c8d98cb";

/** D#845 ON-8f: where the runner asks for its one push credential for a setup's job. Once per attempt, only after it reported the `push` step started. */
export const setupPushTokenPath = (setupId: string): string => `/api/runner/setup/${setupId}/push-token`;
export const SetupPushTokenMessage = strict({ job_id: z.string().uuid() });
/** One installation token for the one repository, `contents: write` and `metadata: read` only. It never enters a guest and is revoked by the runner after the push. */
export const SetupPushTokenReply = strict({ token: z.string().min(1).max(512), expires_at: z.string().datetime() });
export type SetupPushTokenReply = z.infer<typeof SetupPushTokenReply>;

/**
 * D#845 ON-18: where a runner asks for the repo-scoped token of its running session (needs `repo_token_refresh_v1`). `session_id` is the `engine_session_start` job id of the session the token is for; the cloud accepts only the
 * newest delivered or done start of that repo on that runner. The reply is the setup push's: one installation token, one repository, an hour.
 */
export const REPO_TOKEN_PATH = "/api/runner/engine/repo-token";
export const RepoTokenMessage = strict({ repo_gh_id: safeInt.min(1), session_id: z.string().uuid() });
/**
 * `identity` says whose GitHub identity the project runs as (ON-19b1c): `personal` only while the project's personal binding holds, otherwise `app`. The cloud sends the field ONLY for `personal`; an absent field reads as `app`.
 * Runners built before this field parse the reply strictly and refuse an unknown key, so an `app` reply stays byte-identical to the old one and only a personal project, which an old runner cannot serve safely, fails its refresh.
 */
/**
 * D#845 TR-3: the PUBLIC code repository's PR token of a two-repo twin (`pull_requests: write`, `checks` and `statuses` read; no contents), next to the private token. The cloud sends `code` ONLY to a runner whose latest hello lists
 * `engine_two_repo_v1` and only while the twin is in two-repo mode with a passing check, so every other reply keeps the exact old shape.
 */
export const RepoTokenCode = strict({ token: z.string().min(1).max(512), expires_at: z.string().datetime() });
export const RepoTokenReply = strict({ token: z.string().min(1).max(512), expires_at: z.string().datetime(), identity: z.enum(["app", "personal"]).default("app"), code: RepoTokenCode.optional() });
export type RepoTokenReply = z.infer<typeof RepoTokenReply>;

/**
 * D#845 ON-18 (Ruling 126.2): where the runner reports that it is stopping a session because its repository token could not be refreshed three times in a row. The message is the token route's. The cloud records one stop of
 * the reason `token_refresh_failed` (so the Team card and Try again can see it) only for the placed runner's current session, once; `recorded` says it did, `already` that an earlier report did.
 */
export const REPO_TOKEN_STOP_PATH = "/api/runner/engine/repo-token-stop";
export const RepoTokenStopMessage = RepoTokenMessage;
export const RepoTokenStopReply = strict({ result: z.enum(["recorded", "already"]) });
export type RepoTokenStopReply = z.infer<typeof RepoTokenStopReply>;

/**
 * D#845 TR-3: where the runner process (never the guest) asks for the host-only push token of the twin's public code repository, once per receive-pack, after its relay's ref check and scan passed (needs `engine_two_repo_v1`).
 * The message is the token route's; the public repository is the one on the twin's own row, never named by the runner. The token is `contents: write` and `metadata: read` on that one repository, valid for an hour, and the runner revokes it
 * right after the push. 30 an hour per runner and repository.
 */
export const CODE_PUSH_TOKEN_PATH = "/api/runner/engine/code-push-token";
export const CodePushTokenMessage = RepoTokenMessage;
export const CodePushTokenReply = RepoTokenCode;
export type CodePushTokenReply = z.infer<typeof CodePushTokenReply>;

/** D#845 ON-8a: where a runner told `machine_job: true` on a claim reply takes its one job, and where it reports on a setup. */
export const MACHINE_JOB_CLAIM_PATH = "/api/runner/machine-job/claim";
export const setupProgressPath = (setupId: string): string => `/api/runner/setup/${setupId}/progress`;
export const MachineJobClaimMessage = strict({});
/** One signed job, handed over once, or nothing for this runner now. */
export const MachineJobClaimReply = z.union([strict({ signed_job: SignedMachineJob }), strict({ retry_after: safeInt.min(1).max(3600) })]);
export type MachineJobClaimReply = z.infer<typeof MachineJobClaimReply>;

/** The capability each machine job kind needs on the runner's latest hello. */
export const MACHINE_JOB_CAPABILITY: Readonly<Record<MachineJobKind, RunnerCapability>> = Object.freeze({
  project_setup: PROJECT_SETUP_CAPABILITY,
  engine_update: PROJECT_SETUP_CAPABILITY,
  project_remove: PROJECT_SETUP_CAPABILITY,
  twin_seed: TWIN_CAPABILITY,
  engine_session_start: ENGINE_SESSION_CAPABILITY,
  engine_session_stop: ENGINE_SESSION_CAPABILITY,
  engine_session_delete: ENGINE_SESSION_CAPABILITY,
  // D#845 ON-27c2: last, and only because fx-runner registers the handler (run.ts). Every build lists `twin_v1` (last) since ON-27d4c, because every twin handler is registered.
  twin_publish: TWIN_CAPABILITY,
  // D#845 ON-27d2: same rule as the two above; the sync's handler is registered in run.ts and every build lists `twin_v1` since ON-27d4c.
  twin_sync: TWIN_CAPABILITY,
  // D#601 memory sync: a runner without `mem_restore_v1` is never offered it, and a runner built before the kind refuses it at parse (the discriminated union is closed).
  memory_restore: MEM_RESTORE_CAPABILITY,
  // D#845: the twin create on the person's machine. A build lists `twin_v1` only when it registers every twin handler, this one included (run.ts).
  twin_create: TWIN_CAPABILITY,
});

/** What the claim knows about a runner when it decides what to offer: its stored protocol version, the capabilities of its latest hello and the sandbox engine of its facts (absent when it sent none). */
export interface RunnerOffer {
  protocol_version: number;
  capabilities: readonly string[];
  sandbox_engine?: "os_sandbox" | "microvm" | undefined;
}
const hasCapability = (runner: RunnerOffer, capability: RunnerCapability): boolean => runner.protocol_version >= MACHINE_ONBOARDING_MIN_PROTOCOL && runner.capabilities.includes(capability);

/**
 * True when a runner may be offered a machine job of this kind: it is at protocol 22 or later, listed the kind's capability, and, for a job that requires a microVM, reported a microVM engine
 * (D#605's claim gate: a runner with no facts, or with `os_sandbox`, is never given one). Fails closed.
 */
export function machineJobOffered(kind: MachineJobKind, requiresEngine: (typeof MACHINE_ENGINE_REQUIREMENTS)[number], runner: RunnerOffer): boolean {
  if (!hasCapability(runner, MACHINE_JOB_CAPABILITY[kind])) return false;
  return requiresEngine === "any" || runner.sandbox_engine === "microvm";
}
/** True when a runner may be offered a task of this kind: kinds that need no capability are always offered; `survey` needs protocol 22 and `survey_v1`. */
export function taskKindOffered(kind: (typeof TASK_KINDS)[number], runner: RunnerOffer): boolean {
  const capability = TASK_KIND_CAPABILITY[kind];
  return capability === undefined || hasCapability(runner, capability);
}
/** True when a runner may be sent a Claude sign-in command (machineCommands.ts). */
export function loginCommandOffered(runner: RunnerOffer): boolean {
  return hasCapability(runner, MACHINE_LOGIN_CAPABILITY);
}
/** True when a runner may use the device flow (its shapes arrive with the rows that build it). */
export function deviceFlowOffered(runner: RunnerOffer): boolean {
  return hasCapability(runner, DEVICE_REGISTER_CAPABILITY);
}
