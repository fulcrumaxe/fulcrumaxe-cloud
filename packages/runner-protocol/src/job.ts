/**
 * The job the cloud hands a runner. Every field is a bounded identifier, an enum, a digest, a number or a timestamp,
 * apart from three pieces of prose for the agent: `spec.text`, `task.prompt` and `role_card.text` (and, since D#601 MEM-3b, the two bounded `memory` strings). No field can carry a
 * command, a URL, an image or binary reference, an environment map or a settings object, and strict parsing refuses any
 * unlisted key. The one list of values is `sandbox_allowances` (D#6 R7a): entries of a closed kind, each a path, a plain host or the
 * loopback address, which the cloud signs only after an admin approved them and the runner refuses if they cross the floor. The job travels signed (jobSignature.ts); the runner trusts nothing in it unsigned.
 *
 * D#6 R3b (correction C12 section 2.3): the job was reshaped before any runner shipped. `spec` may be null (a run with
 * no Spec), `task` and `role_card` carry the prompt and the role card with a digest each, the repository is always
 * private, `role_tools_sha256` pins the tool table the runner must hold for the role, `continues` names the earlier run
 * and session a fix round resumes, and `credential_mode` is gone (the runner knows its own mode from its registration).
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { CONTEXT_WINDOW_MAX_TOKENS } from "./contextLevers.js";
import { CONTEXT_SPILL_CODES, CONTEXT_SPILL_MAX_TOTAL_BYTES } from "./contextSpill.js";
import { MAX_EXCLUDE_RULES, isRuleablePath } from "./excludeRules.js";
import { MAX_JOB_PINS, isPinPath } from "./pinRules.js";
import { CheckSchema, JobAllowancesSchema } from "./sandboxAllowances.js";
import { BROWSER_CHROME_CAPABILITY, BROWSER_METHODS, BROWSER_PLAYWRIGHT_CAPABILITY, DEPLOY_ORDER_CAPABILITY, DEPLOY_VERIFIER_ROLE } from "./deployVerifier.js";
import { SURVEY_ROLE } from "./projectDraft.js";
import { DISCOVERY_ANALYST_ROLE, PROPOSAL_VERIFIER_ROLE } from "./verifierGuard.js";

/** Largest `spec.text`, in characters. It matches the cap on a request body. */
export const MAX_SPEC_TEXT_CHARS = 256 * 1024;
/** Largest `task.prompt` and `role_card.text`, in characters. */
export const MAX_TASK_PROMPT_CHARS = 128 * 1024;
export const MAX_ROLE_CARD_CHARS = 64 * 1024;
/**
 * D#601 MEM-3b: the most bytes either memory string of a job may hold. It is the largest memory slot a repository may choose (the pipeline's
 * `MEMORY_SLOT_MAX_BYTES`, checked equal by a test), and the person and fenced parts together are one slot, so each is within it.
 */
export const MAX_JOB_MEMORY_BYTES = 8192;

/**
 * The roles a runner may run: the executor and its fix loop, spec drafting, the panel seats, docs, the advisory
 * accessibility pass and, by the owner ruling of C12 section 1 (which supersedes R1b's exclusion of them), the four
 * reviewers whose verdict can gate a merge on a `runner_local` repo: code, security, acceptance and the debater.
 *
 * D#483 S4-b2c: and the claim verifier (`PROPOSAL_VERIFIER_ROLE`), a light read-only job. Adding it here is backwards compatible: a runner
 * built before it refuses such a job at parse (this list is the job's closed `role` enum), and the cloud offers it only to a runner whose
 * hello advertised `proposal_verifier` (`RUNNER_CAPABILITY_FOR_ROLE`), so the protocol version does not move.
 * D#483 S4-f4: and the discovery analyst (`DISCOVERY_ANALYST_ROLE`), the same kind of job, gated by `discovery_analyst`.
 * D#749 V2a: and the deploy verifier (`DEPLOY_VERIFIER_ROLE`), a browser job gated by `browser_chrome_v1`; the same backwards-compatible reasoning applies.
 */
export const RUNNER_ELIGIBLE_ROLES = [
  "executor", "project-manager", "technical-architect", "product-owner", "cost-analyst",
  "performance-expert", "security-expert", "docs-writer", "accessibility-reviewer", "ux-designer", "researcher",
  "code-reviewer", "security-reviewer", "acceptance-tester", "debater", PROPOSAL_VERIFIER_ROLE,
  DISCOVERY_ANALYST_ROLE, DEPLOY_VERIFIER_ROLE, SURVEY_ROLE,
] as const;
export const RunnerRole = z.enum(RUNNER_ELIGIBLE_ROLES);

/**
 * D#6 R4d-4 (C33): the roles whose job carries `review: { head_sha }`, the commit the runner checks out for the review. These four
 * are the runner-eligible roles whose verdict gates a merge. The cloud's job issuer and the runner both read this list, so there
 * is no second copy of it.
 */
export const REVIEW_JOB_ROLES = ["code-reviewer", "security-reviewer", "acceptance-tester", "debater"] as const;
export type ReviewJobRole = (typeof REVIEW_JOB_ROLES)[number];
export const isReviewJobRole = (role: string): role is ReviewJobRole => (REVIEW_JOB_ROLES as readonly string[]).includes(role);

/**
 * D#483 S4-b2c: the roles whose job carries `review: { head_sha }`: the four reviewers, and the claim verifier, whose `head_sha` is the pinned
 * commit its cites are re-read at; the discovery analyst's is the commit it reads. The verifier is not a review role (it gates no merge, gets no review prompt text and no sandbox route): it
 * only shares the field, so the runner checks out exactly that commit, detached. The deploy verifier (D#749 V2a) shares it too: its pinned commit is the merge commit, so the checkout holds the Spec it checks. A job of these roles without the field, or of any other role
 * with it, is refused on both sides.
 */
export const PINNED_COMMIT_JOB_ROLES: readonly string[] = Object.freeze([...REVIEW_JOB_ROLES, PROPOSAL_VERIFIER_ROLE, DISCOVERY_ANALYST_ROLE, DEPLOY_VERIFIER_ROLE, SURVEY_ROLE]);
export const jobCarriesPinnedCommit = (role: string): boolean => PINNED_COMMIT_JOB_ROLES.includes(role);

/**
 * D#483 S4-b2c: a role a runner runs only when its hello said it can (`HelloMessage.capabilities`), keyed by role. The claim leaves such a
 * role out for a runner that did not advertise the capability on its latest hello. A role not named here needs none.
 * D#6 RUNNER-WAKE R3a: `wake_v1` gates no role. It tells the cloud the runner can read a `wake` grant on its hello and claim replies (wake.ts).
 */
export const RUNNER_CAPABILITIES = ["proposal_verifier", "check_only_v1", "wake_v1", "plane_merge_v1", "memory_limit_v1", "plane_merge_queue_v1", "discovery_analyst", "conflict_facts_v1", "ordered_facts_v1", "tip_publish_v1", "mem_proposal_v1", BROWSER_CHROME_CAPABILITY, DEPLOY_ORDER_CAPABILITY, BROWSER_PLAYWRIGHT_CAPABILITY, "overlap_facts_v1", "engine_bridge_v1", "sandbox_commands_v1", "device_register_v1", "project_setup_v1", "survey_v1", "machine_login_v1", "repo_token_refresh_v1", "watch_mode_v1", "kvm_fact_v1", "preflight_v1", "heartbeat_inventory_v1", "engine_lease_v1", "survey_public_v1", "twin_v1", "platform_fact_v1", "engine_carry_v1", "gh_login_v1", "engine_session_v1", "app_backend_v1", "app_publish_v1", "engine_migrate_layout_v1", "engine_two_repo_v1", "mem_sync_v1", "mem_restore_v1", "engine_token_login_v1", "ux_designer_v1", "researcher_web_v1"] as const;
/** D#587 B-7b: a runner that lists it can receive signed sandbox commands on its claim reply and ack them on its next claim (sandboxCommands.ts). It gates no role and needs protocol 21. */
export const SANDBOX_COMMAND_CAPABILITY = "sandbox_commands_v1" as const;
/**
 * D#845 ON-1: the six capabilities of machine onboarding. Each gates one family of signed work, and a runner that did not list it on its latest hello is never offered that work (machineJobs.ts, `machineWorkAllowed`). All need protocol 22 or later.
 *  - `device_register_v1`: the runner can register through the device flow (its shapes arrive with the rows that build the flow; only the flag is here).
 *  - `project_setup_v1`: `project_setup`, `engine_update` and `project_remove` jobs.
 *  - `survey_v1`: a task of kind `survey`.
 *  - `engine_session_v1`: `engine_session_start`, `engine_session_stop` and `engine_session_delete` jobs.
 *  - `machine_login_v1`: the `claude_login_start` and `claude_login_code` machine commands.
 *  - `repo_token_refresh_v1`: the runner may ask for a repo-scoped installation token for a session it runs.
 */
export const DEVICE_REGISTER_CAPABILITY = "device_register_v1" as const;
export const PROJECT_SETUP_CAPABILITY = "project_setup_v1" as const;
export const SURVEY_CAPABILITY = "survey_v1" as const;
/**
 * A runner that lists it can run a check-only job (`Job.check_only`): the approved check on one named commit of a branch, with no agent, no merge of the default
 * branch and no push. The cloud offers such a job to no other runner: an older runner's strict parse would refuse the key.
 */
export const CHECK_ONLY_CAPABILITY = "check_only_v1" as const;
/**
 * The role the cloud stores a check-only run under, so that nothing which treats an item's executor runs as its build ever sees one. Cloud-only: the signed job stays
 * an executor fix job with `check_only`, and no runner is told this name.
 */
export const CHECK_RUN_ROLE = "check-runner" as const;
/**
 * D#845 ON-10e1: a runner that lists `survey_public_v1` accepts a signed survey job whose repo is public (`repo.private` false) and is offered no other public job. The one predicate every gate uses:
 * true only for the survey role on a survey task. There is no allow list and no setting; an unknown visibility is never "public" here, each gate refuses it on its own.
 */
export const SURVEY_PUBLIC_CAPABILITY = "survey_public_v1" as const;
/**
 * D#845 ON-27b: a runner that lists `twin_v1` accepts the private twin's machine jobs (`twin_seed` now; publish and sync later), which read a public repo anonymously and push to the twin alone. It gates no role and needs
 * protocol 22. A build lists it (last) only because its run command registers a handler for each of the three twin jobs (ON-27d4c).
 */
export const TWIN_CAPABILITY = "twin_v1" as const;
/**
 * D#845 MC-9b2: a runner that lists `engine_carry_v1` accepts the optional `carry` on a signed `engine_session_stop` (export the state directory) and `engine_session_start` (import it). It gates no job kind: the cloud
 * sends the key only to a runner whose latest hello lists this, because a runner without it refuses a job with an unknown key. A build lists it (last) only when it has both handlers.
 */
export const ENGINE_CARRY_CAPABILITY = "engine_carry_v1" as const;
export const publicRepoAllowed = (role: string, taskKind: string): boolean => role === SURVEY_ROLE && taskKind === "survey";
export const ENGINE_SESSION_CAPABILITY = "engine_session_v1" as const;
export const MACHINE_LOGIN_CAPABILITY = "machine_login_v1" as const;
/** D#845 ON-19c: `gh_login_v1` says this build runs the `gh_login_start` and `gh_logout` machine commands (the GitHub sign-in relay) on a managed server. */
export const GH_LOGIN_CAPABILITY = "gh_login_v1" as const;
export const REPO_TOKEN_REFRESH_CAPABILITY = "repo_token_refresh_v1" as const;
/**
 * D#845 watch mode: a runner that lists `watch_mode_v1` on its hello can keep on-demand events on its machine, send the slim status and the detail session. It gates no role. The cloud answers with
 * `capabilities: ["watch_mode"]` on the hello reply (replies.ts) only to a runner that listed this, so a runner built before it, whose reply parse is strict, never sees the field.
 */
export const WATCH_MODE_HELLO_CAPABILITY = "watch_mode_v1" as const;
/**
 * D#845 ON-6c: a runner that lists `kvm_fact_v1` on its hello may send `facts.kvm` (whether the machine has a usable KVM device), but only on a hello AFTER a reply that listed `kvm_fact`: the first hello never carries it.
 * A cloud built before the field refuses it (its `RunnerFacts` is strict), so the release order is never relied on. It gates no role. The cloud answers with `capabilities: ["kvm_fact"]` (replies.ts) only to a runner that listed this.
 */
export const KVM_FACT_HELLO_CAPABILITY = "kvm_fact_v1" as const;
/**
 * D#587 B-7c: a runner that lists `platform_fact_v1` on its hello may send `facts.platform` (`linux`, `wsl2` or `macos`, so a WSL2 machine is not shown as plain Linux), but only on a hello AFTER a reply that listed
 * `platform_fact`: the first hello never carries it. A cloud built before the field refuses both the capability and the key (its `RunnerFacts` is strict), so the release order is never relied on. It gates no role.
 */
export const PLATFORM_FACT_HELLO_CAPABILITY = "platform_fact_v1" as const;
/**
 * D#845 ON-21b: a runner that lists `preflight_v1` on its hello may send `facts.preflight` (the closed codes of its preflight that are not `ok`), but only on a hello AFTER a reply that listed `preflight`:
 * the first hello never carries it. A cloud built before the field refuses it (its `RunnerFacts` is strict), so the release order is never relied on. It gates no role.
 */
export const PREFLIGHT_HELLO_CAPABILITY = "preflight_v1" as const;
/**
 * D#587 FU-179: a runner that lists `heartbeat_inventory_v1` on its hello may put its sandbox inventory (`sandboxes`) on a heartbeat while a run is held, but only after a hello reply that listed
 * `heartbeat_inventory`. A cloud built before it refuses the field (its heartbeat message is strict), so the release order is never relied on. It gates no role. It needs protocol 21 or later.
 */
export const HEARTBEAT_INVENTORY_HELLO_CAPABILITY = "heartbeat_inventory_v1" as const;
/**
 * D#845 ON-13c3: a runner that lists `engine_lease_v1` on its hello can read `engine_lease` on a claim or heartbeat reply (the 15 minute lease of its running engine session) and stops that session on its own when the lease ran out
 * and the cloud is not heard. A cloud built before it refuses the capability on the hello, the runner drops it and never self-stops. It gates no role and needs protocol 22 or later.
 */
export const ENGINE_LEASE_HELLO_CAPABILITY = "engine_lease_v1" as const;
/** The engine bridge: a runner that lists it sends engine events, pulls signed engine commands and asks for decisions (engineEvents.ts, engineCommands.ts). It gates no role. */
export const ENGINE_BRIDGE_CAPABILITY = "engine_bridge_v1" as const;
/** D#6 PUBLIC-MERGE PR2a: `plane_merge_v1` gates no role either. A runner that lists it can claim and execute a merge order (messages.ts, plane-merge-*). */
export const PLANE_MERGE_CAPABILITY = "plane_merge_v1" as const;
/**
 * D#6 CARD-OOM-CAUSE-WORDS: `memory_limit_v1` gates no role. A runner that keeps it after its hello may put `memory_limit_bytes` on a `run_ended` `resource_limit` event. A cloud that predates the
 * field refuses the capability on the hello (400), the runner drops it and sends no field, so the key never reaches a strict parse that would refuse it. The protocol version does not move.
 */
export const MEMORY_LIMIT_CAPABILITY = "memory_limit_v1" as const;
/**
 * D#694 B7-1: `plane_merge_queue_v1` gates no role. A runner that lists it can put a merge order's pull request into GitHub's merge queue, and the cloud sends the order's
 * `merge_mode` on the go reply only to such a runner. For a queue repository and a runner without it the cloud answers no go (`runner_update_required`) and issues no credential.
 */
export const PLANE_MERGE_QUEUE_CAPABILITY = "plane_merge_queue_v1" as const;
/** D#483 S4-f4: `discovery_analyst` gates the discovery analyst's job (`RUNNER_CAPABILITY_FOR_ROLE`). */
export const DISCOVERY_ANALYST_CAPABILITY = "discovery_analyst" as const;
/**
 * D#519 MQ4-e2-a: `conflict_facts_v1` gates no role. A runner that kept it after its hello may put a `conflict` verdict on the merge report that follows a refused (405) merge
 * call. A cloud that predates the field refuses the capability on the hello (400), the runner drops it and sends no field, so the key never reaches a strict parse that would refuse it.
 */
export const CONFLICT_FACTS_CAPABILITY = "conflict_facts_v1" as const;
/**
 * D#483 S5-j2c1: `ordered_facts_v1` gates no role. A runner that kept it after its hello is sent the repository's ordered-resource configuration on the merge-order claim reply (`ordered_config`) and may put an
 * `ordered` fact on its plane-merge-verify. A cloud that predates the field refuses the capability on the hello (400), the runner drops it and sends no field; a runner without it is never sent the key. The protocol version does not move.
 */
export const ORDERED_FACTS_CAPABILITY = "ordered_facts_v1" as const;
/**
 * D#483 S5-j2e-RUNNER: `overlap_facts_v1` gates no role. A runner that kept it after its hello (and kept `ordered_facts_v1`) may put an `overlap_facts` verdict on a plane-merge-verify whose ordering fact says the
 * default branch gained files the pull request also changes. A cloud that predates the field refuses the capability on the hello (400), the runner drops it and sends no field. The protocol version does not move.
 */
export const OVERLAP_FACTS_CAPABILITY = "overlap_facts_v1" as const;
/**
 * D#598 P1g-3a-3: `tip_publish_v1` gates no role. A runner that kept it after its hello may put `at_tip: true` on the plane-push-token request of a fix round that added no commit, and the cloud then
 * grants an update only to the one round it started after a person confirmed Replace; the runner publishes the branch tip it fetched. A cloud that predates the field refuses the capability on the hello (400),
 * the runner drops it and sends no field; a runner without it is never granted one. The protocol version does not move.
 */
export const TIP_PUBLISH_CAPABILITY = "tip_publish_v1" as const;
/**
 * D#601 MEM-6: `mem_proposal_v1` gates no role. A runner that kept it after its hello may send the memory proposals a person said yes to, at a terminal, on the memory-proposals route. A cloud that predates the route
 * refuses the capability on the hello (400), the runner drops it and offers nothing; a runner without it never offers, so the route never sees it. The protocol version does not move.
 */
export const MEM_PROPOSAL_CAPABILITY = "mem_proposal_v1" as const;
/**
 * D#473 FA-10b2: `app_publish_v1` gates no role. A runner that kept it after its hello may publish an app folder of a connected repository, at an exact commit, on the app-publish route (it becomes a PENDING version the owner approves in the shell).
 * A cloud that predates the route refuses the capability on the hello (400), the runner drops it and publishes nothing; a runner without it is refused on the route (403 `capability_missing`). The protocol version does not move.
 */
export const APP_PUBLISH_CAPABILITY = "app_publish_v1" as const;
/**
 * D#893 NS-C-B3: `engine_migrate_layout_v1` gates no role. A runner that lists it after its hello runs an `engine_update` job whose signed args say `migrate_layout: true` by running the engine's bootstrap with `--migrate-layout`.
 * The cloud signs that argument only for a runner whose latest hello lists it, and refuses by name otherwise; it never turns the request into a plain update. A runner built before it fails the strict job parse, so it never runs one.
 */
export const ENGINE_MIGRATE_LAYOUT_CAPABILITY = "engine_migrate_layout_v1" as const;
/**
 * D#845 TR-3: `engine_two_repo_v1` gates no role. A runner that lists it after its hello understands the optional `code` token of the repo-token reply (the public repository's PR token) and asks the code push token route. The cloud
 * sends `code` only to a runner whose latest hello lists it (a runner built before parses the reply strictly and would refuse an unknown key) and answers the push token route with 403 `capability_missing` otherwise.
 */
export const ENGINE_TWO_REPO_CAPABILITY = "engine_two_repo_v1" as const;
/**
 * D#601 memory sync: `mem_sync_v1` gates no role. A runner that lists it after its hello may send the memory files it found on its machine on the memory-sync route (POST) and ask for the approved memories of its
 * placed project (GET). A cloud that predates the route refuses the capability on the hello (400), the runner drops it and syncs nothing; a runner without it is refused on the route (403 `capability_missing`).
 * The protocol version does not move.
 */
export const MEM_SYNC_CAPABILITY = "mem_sync_v1" as const;
/**
 * D#587 bug 93: `engine_token_login_v1` says a standard-tier machine can run the separate "Allow engine sessions" sign-in (a `claude_login_start` command with `purpose: "engine_token"`) AND needs it: the build understands
 * the purpose, is not on the microVM engine (whose ordinary sign-in already stores the token), and the stored relay token is the only part its engine session still lacks. The cloud offers that sign-in, and
 * accepts such a start, only for a runner whose latest hello lists it (409 not_supported otherwise). The runner drops it as soon as the token is stored. It gates no role.
 */
export const ENGINE_TOKEN_LOGIN_CAPABILITY = "engine_token_login_v1" as const;
/**
 * D#601 memory sync: `mem_restore_v1` gates one machine job kind, `memory_restore` (machineJobs.ts): write the approved memories of the placed project into the machine's memory directory. A runner lists it only when
 * its build registers the handler, so a runner that can sync memories up but cannot yet restore them is never handed the job (it would hold its one delivered job until it expired). It needs `mem_sync_v1` and protocol 22.
 */
export const MEM_RESTORE_CAPABILITY = "mem_restore_v1" as const;
/**
 * Bug 135: `ux_designer_v1` gates the `ux-designer` panel seat (`RUNNER_CAPABILITY_FOR_ROLE`). A runner built before the role was runner-eligible parses the whole claim reply strictly and refuses a job whose `role`
 * is not in its closed enum (`invalid_reply`), so the cloud offers the role only to a runner whose latest hello listed this, and a cloud older than the value refuses the hello and the runner drops it.
 * It is a hello capability, not a protocol bump: the protocol version does not move.
 */
export const UX_DESIGNER_CAPABILITY = "ux_designer_v1" as const;
/**
 * Bug 135 part 2: `researcher_web_v1` gates the `researcher` seat, the one role a runner lets reach the web (WebSearch and WebFetch). The runner lists it only when its owner turned the setting on (default off), and the
 * job runs with NO checkout, no repository files, no credentials beyond the model's and no tool but the web pair and a Read of its own empty scratch directory (`RESEARCHER_RUNNER_TOOLS`).
 */
export const RESEARCHER_WEB_CAPABILITY = "researcher_web_v1" as const;
export const RESEARCHER_ROLE = "researcher" as const;
/** The roles whose runner job gets an empty scratch directory and nothing of the repository: no clone, no map, no pins, no memory. */
export const NO_CHECKOUT_ROLES: ReadonlySet<string> = new Set([RESEARCHER_ROLE]);
/** The tool list the researcher's runner job is signed with, and the runner runs: web and a Read of its own scratch directory (the runner confines the Read to it). No shell, no edit, no write. */
export const RESEARCHER_RUNNER_TOOLS: readonly string[] = Object.freeze(["WebFetch", "WebSearch", "Read"]);
export type RunnerCapability = (typeof RUNNER_CAPABILITIES)[number];
export const RUNNER_CAPABILITY_FOR_ROLE: Readonly<Partial<Record<(typeof RUNNER_ELIGIBLE_ROLES)[number], RunnerCapability>>> = Object.freeze({ [PROPOSAL_VERIFIER_ROLE]: "proposal_verifier", [DISCOVERY_ANALYST_ROLE]: "discovery_analyst", [SURVEY_ROLE]: SURVEY_CAPABILITY, "ux-designer": UX_DESIGNER_CAPABILITY, [RESEARCHER_ROLE]: RESEARCHER_WEB_CAPABILITY });
/**
 * D#749 V2c-1: a role that needs ANY ONE of several capabilities. The deploy verifier runs with either browser method, so a runner that lists neither never sees the role. Which of the two a given
 * job needs is the job's own signed `browser_method` (`BROWSER_CAPABILITY_FOR_METHOD`), which the claim's candidate query compares with the runner's list.
 */
export const RUNNER_ANY_CAPABILITY_FOR_ROLE: Readonly<Record<string, readonly RunnerCapability[]>> = Object.freeze({ [DEPLOY_VERIFIER_ROLE]: Object.freeze<RunnerCapability[]>([BROWSER_CHROME_CAPABILITY, BROWSER_PLAYWRIGHT_CAPABILITY]) });

/**
 * D#6 C43-2a: the slot class of a job. The class comes from the job's signed role, so no new signed field exists. The runner and
 * the cloud both read this one table. Heavy jobs build and run test suites (the executor, the acceptance tester and the code reviewer); every other runner-eligible role is light.
 */
export const JOB_CLASSES = ["light", "heavy"] as const;
export type JobClass = (typeof JOB_CLASSES)[number];
export const JOB_CLASS_BY_ROLE: Readonly<Record<(typeof RUNNER_ELIGIBLE_ROLES)[number], JobClass>> = {
  executor: "heavy",
  "acceptance-tester": "heavy",
  "project-manager": "light",
  "technical-architect": "light",
  "product-owner": "light",
  "cost-analyst": "light",
  "performance-expert": "light",
  "security-expert": "light",
  "docs-writer": "light",
  "accessibility-reviewer": "light",
  // Bug 135: a panel seat on a UI discussion. It reads the checkout and answers with a comment (wireframe text), so it is light like the other seats.
  "ux-designer": "light",
  // Bug 135 part 2: a web lookup with no checkout.
  researcher: "light",
  // Heavy: the code reviewer runs the changed packages' test suites (its role card makes that mandatory), like the acceptance tester.
  // Live OOM 10-24: a code-reviewer run under the 2 GB light budget was killed at ~2 GB peak. The security reviewer only reads (635 MB peak), so it stays light.
  "code-reviewer": "heavy",
  "security-reviewer": "light",
  debater: "light",
  [PROPOSAL_VERIFIER_ROLE]: "light",
  [DISCOVERY_ANALYST_ROLE]: "light",
  // D#749 V2a: a browser job counts as heavy in the light and heavy accounting (the scarcer slot, so a machine short of room is never over-committed). The one-at-a-time rule
  // that is specific to it is BROWSER_JOB_SLOTS_PER_RUNNER (deployVerifier.ts), which the cloud's claim enforces; a runner may refuse a second one as well.
  [DEPLOY_VERIFIER_ROLE]: "heavy",
  // D#845 ON-10a: the survey only reads the checkout.
  [SURVEY_ROLE]: "light",
};
/** The runner-eligible roles of the light class; any other role (an unknown one included) is heavy, so the cloud's SQL can say `role = ANY(...)` for light and `NOT` for heavy. */
export const LIGHT_JOB_ROLES: readonly string[] = RUNNER_ELIGIBLE_ROLES.filter((role) => JOB_CLASS_BY_ROLE[role] === "light");
/** A role missing from the table counts as heavy, the scarcer slot (fail closed). */
export const jobClassOfRole = (role: string): JobClass => (Object.hasOwn(JOB_CLASS_BY_ROLE, role) ? JOB_CLASS_BY_ROLE[role as keyof typeof JOB_CLASS_BY_ROLE] : "heavy");

export const JOB_MODES =["local", "verified"] as const;

/** What the run is for. Closed. The runner picks its tools from the role, never from this. */
export const TASK_KINDS = ["implement", "fix", "review", "advise", "survey"] as const;
export const TaskKind = z.enum(TASK_KINDS);
/**
 * D#845 ON-1: a task kind a runner runs only when its hello listed the capability. An older runner's strict parse refuses the kind, so the claim leaves such a job out for a runner
 * without the capability (and below protocol 22), the same way it leaves out a role (`RUNNER_CAPABILITY_FOR_ROLE`). A kind not named here needs none.
 */
export const TASK_KIND_CAPABILITY: Readonly<Partial<Record<(typeof TASK_KINDS)[number], RunnerCapability>>> = Object.freeze({ survey: SURVEY_CAPABILITY });

const uuid = z.string().uuid();
const memoryText = z.string().refine((value) => Buffer.byteLength(value, "utf8") <= MAX_JOB_MEMORY_BYTES, { message: `a memory string is at most ${MAX_JOB_MEMORY_BYTES} bytes` });
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

/** A Claude Code session id: a bounded identifier. */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/** A branch name: bounded segments, no "..". */
const branchName = z
  .string()
  .regex(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/)
  .max(200)
  .refine((value) => !value.includes(".."));

/**
 * The shape of every branch a runner run pushes, and so of every branch a continuation may continue: `fx/<run id>-g<lease generation>`, the
 * generation a positive integer of at most nine places. The one copy: the schema below, the job issuer, `done` and the verdict writer all import it.
 */
const RUN_BRANCH_REST = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-g[1-9][0-9]{0,8}";
export const RUNNER_RUN_BRANCH = new RegExp(`^fx/${RUN_BRANCH_REST}$`);

/**
 * D#599 PL-2b: the one extra branch a continuation may push to besides a run branch: the item's own pull request head. Two shapes, and no third:
 *  - `fx/issue-<n>`, `n` the item's issue number (1 to 10 digits, no leading zero);
 *  - D#483 S5-b2c-3: `fx/<n>-<key>`, a planned PR child's branch, `n` its PARENT's issue number (1 to 12 digits, no leading zero) and `key` the child's key
 *    (`[a-z0-9-]{1,32}`). A run branch (`fx/<uuid>-g<n>`) can look like this when the first group of the uuid is all digits, so that shape is excluded here.
 * The pattern is exported once and every check that widens a branch rule imports it: no copy, no prefix, no wildcard. Whether `n` and `key` are the item's
 * own is decided by the cloud (the job issuer, the ticket route), never by a pattern; the shape only ever applies to a job that carries a bound pull request number.
 */
export const ITEM_PR_BRANCH = new RegExp(`^fx/(?:issue-[1-9][0-9]{0,9}|(?!${RUN_BRANCH_REST}$)[1-9][0-9]{0,11}-[a-z0-9-]{1,32})$`);

/** True for the child shape of `ITEM_PR_BRANCH` (`fx/<parent#>-<key>`), false for `fx/issue-<n>` and for anything that is not an item pull request branch. */
export const isChildItemBranch = (branch: string): boolean => ITEM_PR_BRANCH.test(branch) && !branch.startsWith("fx/issue-");

/** The largest value of a Postgres `integer`; a pull request number in a job stays inside it. */
const PR_NUMBER_MAX = 2_147_483_647;

/**
 * `continues`: the earlier run a fix round carries on from, and the one branch it works on.
 *  - `session_id` is null when no session is claimed: a round on the other side of a hand-over never claims to continue a session it did not run.
 *  - `pr_number` is present if and only if `branch` is an item pull request branch (`ITEM_PR_BRANCH`); the cloud binds it to the item's open pull
 *    request at issue time. An item pull request branch with a session id is refused.
 *  - `base_sha` (FIXROUND-BASE-SYNC R2-b) is the commit the cloud chose as the diff base of the round's public publish: the tip of the pull request's base it brought the branch up to date with.
 *    The runner never picks its own. On an item pull request branch the cloud signs it for a runner of `BASE_SHA_JOB_MIN_PROTOCOL` or later, on a run branch (R2-c0) of `BASE_SHA_RUN_BRANCH_JOB_MIN_PROTOCOL` or later; omitted on every other job, so their canonical JSON and signature are unchanged.
 */
const ContinuesSchema = z
  .object({
    parent_run_id: uuid,
    session_id: z.string().regex(SESSION_ID_PATTERN).nullable(),
    branch: branchName,
    pr_number: z.number().int().min(1).max(PR_NUMBER_MAX).optional(),
    base_sha: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    // The branch is one of exactly two shapes, whether or not a pull request number is present: a run branch or the item's pull request branch.
    if (!RUNNER_RUN_BRANCH.test(value.branch) && !ITEM_PR_BRANCH.test(value.branch)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a continuation branch is a run branch or an item pull request branch", path: ["branch"] });
    const itemBranch = ITEM_PR_BRANCH.test(value.branch);
    if (itemBranch !== (value.pr_number !== undefined)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "pr_number is present exactly when the branch is an item pull request branch", path: ["pr_number"] });
    if (itemBranch && value.session_id !== null) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a foreign session is never claimed on an item pull request branch", path: ["session_id"] });
  });

/** SHA-256 of a string's UTF-8 bytes, lowercase hex: the digest `task.prompt_sha256` and `role_card.sha256` hold. */
export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** D#601 MEM-3b: the memory a job carries, both strings within `MAX_JOB_MEMORY_BYTES`, no other key. */
export const JobMemorySchema = z.object({ person: memoryText, fenced: memoryText }).strict();
export type JobMemory = z.infer<typeof JobMemorySchema>;

/**
 * D#600 CX-5c: the repository paths and globs kept out of the run's context. Only the paths and globs as the person saved them: never file text and never pin content.
 * At least one (an empty list is omitted, not sent), at most `MAX_EXCLUDE_RULES`, each a path `isRuleablePath` accepts, none twice. The runner turns each into the
 * same deny entries the cloud's sandbox writes (`excludeDenyRules`).
 */
export const JobExcludesSchema = z
  .array(z.string().refine(isRuleablePath, { message: "an excluded path must be repository-relative and free of control characters, backslashes and . or .. segments" }))
  .min(1)
  .max(MAX_EXCLUDE_RULES)
  .refine((paths) => new Set(paths).size === paths.length, { message: "an excluded path appears once" });
export type JobExcludes = z.infer<typeof JobExcludesSchema>;

/**
 * D#600 CX-4b: the full text a cut prompt points at, one entry per closed section code (`CONTEXT_SPILL_CODES`), so no key and no code can name a path. At least one (an empty list is omitted),
 * each text non-empty and the texts together within `CONTEXT_SPILL_MAX_TOTAL_BYTES`. This is cloud-assembled text going down to the runner; nothing of it comes back up.
 */
export const JobSpillSchema = z
  .array(z.object({ code: z.enum(CONTEXT_SPILL_CODES), text: z.string().min(1).max(CONTEXT_SPILL_MAX_TOTAL_BYTES) }).strict())
  .min(1)
  .max(CONTEXT_SPILL_CODES.length)
  .superRefine((files, ctx) => {
    if (new Set(files.map((f) => f.code)).size !== files.length) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a spill code appears once" });
    if (files.reduce((n, f) => n + Buffer.byteLength(f.text, "utf8"), 0) > CONTEXT_SPILL_MAX_TOTAL_BYTES) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `the spill texts are at most ${CONTEXT_SPILL_MAX_TOTAL_BYTES} bytes together` });
  });
export type JobSpill = z.infer<typeof JobSpillSchema>;

/**
 * D#600 CX-5c2: the files a person pinned for this run, as repository-relative PATHS only: never file text. `paths` is at least one, at most `MAX_JOB_PINS`, each a path
 * `isPinPath` accepts (no `*` or `?`), none twice. `budget_bytes` is the repository's prompt budget now, a figure the runner compares the pins with to record
 * `pins_over_budget`; pins are never cut by it. The runner reads each file from its own checkout at the run's start commit.
 */
export const JobPinsSchema = z
  .object({
    paths: z
      .array(z.string().refine(isPinPath, { message: "a pinned path must be repository-relative and free of control characters, backslashes, . or .. segments, * and ?" }))
      .min(1)
      .max(MAX_JOB_PINS)
      .refine((paths) => new Set(paths).size === paths.length, { message: "a pinned path appears once" }),
    budget_bytes: z.number().int().min(1).max(2_097_152).optional(),
  })
  .strict();
export type JobPins = z.infer<typeof JobPinsSchema>;

/**
 * D#519 MQ4-e2-c1 (C18, C19): marks a job as a merge-conflict round and carries the anchors the cloud recorded for it, so the runner's attestation is computed against values the cloud signed and
 * not against its own record of where the round began. All three are the cloud's own (`merge_conflict_rounds`). Present only on an executor's `fix` job that continues a branch; omitted (never null)
 * on every other job, so their canonical JSON and signature are unchanged. The cloud signs it only for a runner of `CONFLICT_ATTEST_JOB_MIN_PROTOCOL` or later.
 */
export const JobConflictRoundSchema = z.object({ from_sha: z.string().regex(/^[0-9a-f]{40}$/), base_sha: z.string().regex(/^[0-9a-f]{40}$/), base_ref: branchName }).strict();
export type JobConflictRound = z.infer<typeof JobConflictRoundSchema>;

/** D#6 RUNNER-CHECK-SKIP-NO-COMMIT: the closed kinds of fix round a job may name (`Job.fix_round_kind`). */
export const FIX_ROUND_KINDS = ["check_fix", "review_fix"] as const;
export type FixRoundKind = (typeof FIX_ROUND_KINDS)[number];

/** D#6 SCOPE-IN-JOB: the most entries and the longest entry a job's `scope` holds. They match the Spec parser's own caps (`MAX_SCOPE_PATTERNS` after brace expansion, and its entry length, in @fx/core), so a list the cloud can read always fits. */
export const MAX_JOB_SCOPE_ENTRIES = 1024;
export const MAX_JOB_SCOPE_ENTRY_CHARS = 512;
/** The characters the Spec parser lets an entry hold (@fx/core `ENTRY_CHARS`): a path, `*`, `**`, a brace group and the Next.js brackets. No space, backslash or control character. */
const JOB_SCOPE_ENTRY = /^[A-Za-z0-9_.@+=,:*()[\]{}/-]+$/;
/** The Spec's file patterns as the cloud's matcher holds them (`AcceptanceScope.entries`, brace groups already expanded): a non-empty list of bounded strings. This schema only bounds them; the matcher is the cloud's own `pathInScope`. */
export const JobScopeSchema = z.array(z.string().min(1).max(MAX_JOB_SCOPE_ENTRY_CHARS).regex(JOB_SCOPE_ENTRY)).min(1).max(MAX_JOB_SCOPE_ENTRIES);

export const JobSchema = z
  .object({
    schema_version: z.literal(1),
    job_id: uuid,
    run_id: uuid,
    // Private, except a survey job of a public repo (`publicRepoAllowed`, checked in `SignedJobSchema`): any other job for a public repo does not parse. The cloud's visibility port sets this at dispatch and the claim re-checks it.
    repo: z.object({ id: uuid, owner: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/), name: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/), private: z.boolean() }).strict(),
    role: RunnerRole,
    mode: z.enum(JOB_MODES),
    spec: z
      .object({
        discussion: z.number().int().min(1),
        version: z.number().int().min(1),
        sha256: sha256Hex,
        text: z.string().max(MAX_SPEC_TEXT_CHARS),
      })
      .strict()
      .nullable(),
    task: z.object({ kind: TaskKind, prompt: z.string().max(MAX_TASK_PROMPT_CHARS), prompt_sha256: sha256Hex }).strict(),
    role_card: z.object({ text: z.string().min(1).max(MAX_ROLE_CARD_CHARS), sha256: sha256Hex }).strict(),
    // SHA-256 of the canonical JSON of the role's tool allow list. A runner refuses a job whose value differs from its own table's entry for the role.
    role_tools_sha256: sha256Hex,
    continues: ContinuesSchema.nullable(),
    // D#6 R4d-4 (C33): present exactly on a review-role job (REVIEW_JOB_ROLES), omitted (never null) on every other job so their canonical JSON
    // and signature are unchanged. The signature covers it. 40 or 64 lowercase hex, the commit under review.
    review: z.object({ head_sha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/) }).strict().optional(),
    // D#6 R7a (C35): the repo's admin-approved sandbox allowances, present only when the approved set has entries and omitted (never null or empty)
    // on every other job, so their canonical JSON and signature are unchanged. The signature covers it. The runner floor-checks it (R7b).
    sandbox_allowances: JobAllowancesSchema.optional(),
    // D#6 R-CHK-1 (C47): the repo's admin-approved check, present only while the approved set (not set aside) has one and omitted (never null) on every other job, so their
    // canonical JSON and signature are unchanged. The signature covers it. The cloud signs it only for a runner of `CHECK_JOB_MIN_PROTOCOL` or later: an older runner's strict
    // parse would refuse the key, and one that ignored it would report `done` for a run nobody checked. Only an owner or admin sets it; nothing is read from the branch.
    check: CheckSchema.optional(),
    // D#6 SCOPE-IN-JOB: the file patterns of the Spec version this run is pinned to (its `acceptance_files`), present only on a pushing-role job (a build or a check-fix round) whose pinned Spec has a readable list and omitted
    // (never null, never empty) on every other job, so their canonical JSON and signature are unchanged. The signature covers it. The cloud signs it only for a runner of `SCOPE_JOB_MIN_PROTOCOL`
    // or later: an older runner's strict parse would refuse the key. It is a hint for the runner to look early; the cloud still holds the finished pull request to the list it reads from its own rows.
    scope: JobScopeSchema.optional(),
    // D#605 FL-4: the sandbox engine this job cannot run without, present only on a job that needs a microVM and omitted (never null) on every
    // other job, so their canonical JSON and signature are unchanged. The cloud's claim hands such a job only to a runner whose reported engine
    // is `microvm`, whatever the person's routing says. Set by the cloud when it signs the job; no person-set rule can write or clear it.
    requires_engine: z.literal("microvm").optional(),
    // D#601 MEM-3b: the memory the cloud recalled for this run, split by who wrote it. `person` holds approved entries a person wrote (the runner places them after the
    // role card, sanitised and labelled); `fenced` holds the ones an agent, an import or a runner wrote (the runner puts them in their own untrusted block). Present only on a
    // job that recalled something and omitted (never null) on every other job, so their canonical JSON and signature are unchanged; the signature covers it. The cloud signs it
    // only for a runner of `MEMORY_JOB_MIN_PROTOCOL` or later (an older runner's strict parse would refuse it). The runner writes none of it to disk.
    memory: JobMemorySchema.optional(),
    // D#600 CX-5c: the paths and globs kept out of this run's context, read from the item's rules when the job is issued. Present only on a job that has excludes and omitted (never null,
    // never empty) on every other job, so their canonical JSON and signature are unchanged; the signature covers it. The cloud signs it only for a runner of `EXCLUDES_JOB_MIN_PROTOCOL` or
    // later: an older runner's strict parse would refuse the key, and a runner that started without the list would run the agent with nothing denied. Pin content is never here.
    excludes: JobExcludesSchema.optional(),
    // D#600 CX-5c2: the pinned paths of an executor's first run, read from the item's rules when the job is issued. Present only on a job that has pins and omitted (never null, never
    // empty) on every other job, so their canonical JSON and signature are unchanged; the signature covers it. The cloud signs it only for a runner of `PINS_JOB_MIN_PROTOCOL` or later:
    // an older runner's strict parse would refuse the key. Paths only: pin content never travels in a job.
    pins: JobPinsSchema.optional(),
    // D#600 CX-4b: the full text of what this run's prompt cut, written by the runner under its own spill root before the agent starts. Present only on a job whose prompt carries a trimmed marker and omitted
    // (never null, never empty) on every other job, so their canonical JSON and signature are unchanged; the signature covers it. The cloud signs it only for a runner of `SPILL_JOB_MIN_PROTOCOL` or later. It is
    // text for the agent to read, never a path: the runner builds every path itself from the closed code.
    spill: JobSpillSchema.optional(),
    // D#600 CX-6b: the model's context window in tokens, from the price table, so the local runner can tell how full the agent's context is (the figure is private plan data, so it comes down from
    // the cloud). Omitted (never null) when the model has no figure: the runner then says nothing about context. The signature covers it. The cloud signs it only for a runner of
    // `CONTEXT_WINDOW_JOB_MIN_PROTOCOL` or later: an older runner's strict parse would refuse the key.
    context_window: z.number().int().min(1).max(CONTEXT_WINDOW_MAX_TOKENS).optional(),
    // D#519 MQ4-e2-c1: see `JobConflictRoundSchema`. Omitted (never null) on every job that is not a conflict round.
    conflict_round: JobConflictRoundSchema.optional(),
    // D#749 V2c-1: how a deploy verifier job drives its browser. Present exactly on a deploy-verifier job (the cross-field rule below), omitted on every other job so their canonical JSON and signature are
    // unchanged. The cloud sets it when it issues the job; the claim hands the job only to a runner holding the method's capability; the signed tool digest covers the method's list; and the verify row's
    // method is copied from this value, never from the run's output.
    browser_method: z.enum(BROWSER_METHODS).optional(),
    // D#6 RUNNER-CHECK-SKIP-NO-COMMIT: which kind of fix round this is, from the cloud's own start: `check_fix` (the round answers a failed check) or `review_fix` (it answers a review or a person's request). Present only on an
    // executor `fix` job that continues a branch (the rule below) and omitted (never null) on every other job, so their canonical JSON and signature are unchanged; the signature covers it. The runner skips the
    // check on a tip that is still its start commit only for `review_fix`; a missing key never skips. The cloud signs it only for a runner of `FIX_ROUND_KIND_JOB_MIN_PROTOCOL` or later.
    fix_round_kind: z.enum(FIX_ROUND_KINDS).optional(),
    // Run the check again, and nothing else: the commit the cloud ordered it for, which the runner refuses to differ from once it has fetched the branch. Only on an
    // executor `fix` job that continues a branch and carries a check; omitted (never null) elsewhere. Only for a runner with `CHECK_ONLY_CAPABILITY`.
    check_only: z.object({ head_sha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/) }).strict().optional(),
    // A branch-name prefix such as "fx/". No URL, no "..".
    branch_prefix: z.string().regex(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\/$/).max(100).refine((value) => !value.includes("..")),
    model_hint: z.string().regex(/^[A-Za-z0-9._:-]{1,100}$/).nullable(),
    issued_at: z.string().datetime(),
    expires_at: z.string().datetime(),
    key_id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  })
  .strict();
export type Job = z.infer<typeof JobSchema>;

/** PH-4.10x: the purpose string of a claim-time binding. A signature made for another purpose never verifies as one. */
export const JOB_BINDING_PURPOSE = "job_claim_v1" as const;
/**
 * PH-4.10x: the claim-time binding of a signed job to the one runner and account that claimed it (the signed body names both, the run, the lease generation and a digest of the job's own canonical JSON).
 * Present only on a claim reply to a runner of `JOB_BINDING_PROTOCOL` or later: an older runner's strict parse would refuse the key, so the cloud sends it the old shape.
 */
export const JobBindingSchema = z
  .object({
    purpose: z.literal(JOB_BINDING_PURPOSE),
    account_id: uuid,
    runner_id: uuid,
    run_id: uuid,
    lease_generation: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    job_sha256: sha256Hex,
    key_id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
    issued_at: z.string().datetime(),
    expires_at: z.string().datetime(),
    signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
  })
  .strict();
export type JobBinding = z.infer<typeof JobBindingSchema>;

/** A job and its Ed25519 signature (base64url) over the canonical JSON of the job, and (PH-4.10x) the claim-time binding for a runner that speaks it. */
export const SignedJobSchema = z
  .object({
    // A conflict round is the executor's own fix round on a branch it continues: nowhere else (D#519 MQ4-e2-c1). The rule ties two fields, so it sits here and not on `JobSchema` (an object whose shape is read).
    job: JobSchema.superRefine((job, ctx) => {
      if (job.conflict_round !== undefined && (job.role !== "executor" || job.task.kind !== "fix" || job.continues === null)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "conflict_round is only on an executor fix job that continues a branch", path: ["conflict_round"] });
      }
      if (job.fix_round_kind !== undefined && (job.role !== "executor" || job.task.kind !== "fix" || job.continues === null || job.conflict_round !== undefined)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "fix_round_kind is only on an executor fix job that continues a branch and is not a conflict round", path: ["fix_round_kind"] });
      }
      if (job.check_only !== undefined && (job.role !== "executor" || job.task.kind !== "fix" || job.continues === null || job.check === undefined || job.conflict_round !== undefined || job.fix_round_kind !== undefined || job.scope !== undefined || job.continues.base_sha !== undefined)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "check_only is only on an executor fix job that continues a branch and carries a check, with nothing that would change or publish the branch", path: ["check_only"] });
      }
      if ((job.role === DEPLOY_VERIFIER_ROLE) !== (job.browser_method !== undefined)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "browser_method is on a deploy-verifier job and on no other", path: ["browser_method"] });
      }
      // D#845 ON-10e1: a public repo's job is the survey's alone.
      if (!job.repo.private && !publicRepoAllowed(job.role, job.task.kind)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "only a survey job may name a public repository", path: ["repo", "private"] });
      }
      // D#845 ON-10a: the survey role runs a survey task and no other role does (the cloud's issuer and the runner both refuse the mix).
      if ((job.role === SURVEY_ROLE) !== (job.task.kind === "survey")) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "the project-surveyor role and the survey task kind go together", path: ["task", "kind"] });
      }
    }),
    signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
    binding: JobBindingSchema.optional() }).strict();
export type SignedJob = z.infer<typeof SignedJobSchema>;

/**
 * The digests in a job that do not match the text they name. Empty means consistent. The cloud signs only a consistent
 * job, and a runner refuses an inconsistent one before it uses either text.
 */
export function jobDigestMismatches(job: Pick<Job, "task" | "role_card">): Array<"task.prompt_sha256" | "role_card.sha256"> {
  const bad: Array<"task.prompt_sha256" | "role_card.sha256"> = [];
  if (sha256Text(job.task.prompt) !== job.task.prompt_sha256) bad.push("task.prompt_sha256");
  if (sha256Text(job.role_card.text) !== job.role_card.sha256) bad.push("role_card.sha256");
  return bad;
}
