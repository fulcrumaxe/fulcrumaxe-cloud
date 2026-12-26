import { MEMORY_LIMIT_BYTES } from "./messages.js";

/**
 * The exact words the product shows about the local runner. One place, so the dashboard never retypes them and a test can
 * pin each string. Placeholders in braces (`{repo}`, `{time}`, ...) are filled from server data by the caller.
 *
 * D#6 R2b (correction C12 section 5): the last sentence of `localOnly` changed, and `localAutoMerge` is new. The reviews of
 * a runner repo run on the customer's machine, and a repo admin may let a pull request that passes them merge without a
 * person; both strings say that plainly.
 */
export const COPY = {
  localOnly:
    "The agent runs on your machine, signed in with your own Claude login or API key, and pushes with your own git credentials. Our cloud never receives your source files, diffs or Claude credentials. It sees pull-request titles and descriptions, commit messages, the paths of changed files, and run status. You can check this: the runner's source is published for anyone to read, and every message it can send is defined in its protocol package. Reviews run on your machine. A person on your team merges every PR, unless a repo admin turns on auto-merge for this repo.",
  /** Shown where an owner or admin turns auto-merge on for one repo. */
  localAutoMerge:
    "Reviews for this repo run on your machine, through your runner and your own Claude plan. With auto-merge on, a pull request that passes those reviews, your CI and your branch protection merges without a person.",
  cloudVerified:
    "The agent runs on your machine. Its pushes pass through our GitHub proxy in transit and are not stored, and each pull request is reviewed in our sandbox on the API key you connect. Reviewed pull requests can merge automatically.",
  keyRequired: "Cloud-verified review runs on an API key you connect. With a Claude subscription alone, this repo stays local-only.",
  /** D#6 R5b-2b-iii (C40): the repo mode picker in the Repos app. The one place each word is written; the app retypes none of them. */
  modeTitle: "Where this repo's work runs",
  modeSandbox: "Sandbox",
  modeSandboxHelp: "The agent runs in our cloud sandbox.",
  modeLocalOnly: "Local-only",
  modeCloudVerified: "Cloud-verified",
  modeKeyRequiredWhy: "Cloud-verified is off until a model API key is connected.",
  modeTypeName: "Type the repository's full name to confirm.",
  modeApply: "Change mode",
  modeCancel: "Cancel",
  modeSaving: "Saving...",
  modeSaved: "Saved. The mode changed.",
  modeLeaveCancels: "Moving this repo to the sandbox cancels its queued runner runs. A run that is already running is not stopped.",
  /** D#767: the confirm step's effect sentences, before Apply. `{n}` is the repo's `pending_runner_runs`. */
  modeLeaveQueued: "Queued runner runs that this change cancels and that need starting again: {n}.",
  modeLeaveSetsAside: "The allowances and check command you approved for this repo are set aside when it leaves your runner, so approve them again before any job carries them.",
  modeLeaveAutoMergeOff: "This change turns off \"Merge after reviews on your machine\" for this repo.",
  /** The repo's own Auto-merge setting, which a mode change never writes: said when it is on. */
  modeMainAutoMergeStays: "This change does not turn off this repo's Auto-merge setting. It stays on, so a pull request that passes review can be merged automatically unless another rule holds it for a person. You can turn it off with the Auto-merge switch on this page.",
  modeNeedsReapproval: "This repo's approved allowances and check command are set aside. Approve them again in this repo's runner sandbox settings before any job carries them.",
  modeAdminOnly: "Only owners and admins can change this.",
  modeSaveFailed: "That change couldn't be saved. Try again.",
  modeNameMismatch: "That isn't the repository's name. Type it exactly, including capital letters.",
  modeCopyChanged: "The wording changed, so it was reloaded. Read it and confirm again.",
  modeKeyGone: "No usable model API key is connected any more, so cloud-verified stayed off.",
  modePublicRepo: "A public repository can't run on a runner.",
  modeVisibilityUnknown: "The repository's visibility couldn't be read. Try again in a moment.",
  /** D#6 R2b: the repo settings control for local-review auto-merge (opt-in). `localAutoMerge` above is the wording an admin reads before turning it on. */
  autoMergeTitle: "Merge after reviews on your machine",
  autoMergeIsOn: "Auto-merge is on for this repo.",
  autoMergeIsOff: "Auto-merge is off. A person merges every pull request.",
  autoMergeTurnOn: "Turn on auto-merge",
  autoMergeTurnOff: "Turn off auto-merge",
  autoMergeSavedOn: "Saved. Auto-merge is on.",
  autoMergeSavedOff: "Saved. Auto-merge is off.",
  autoMergeHumanOnly: "A person merges every pull request in this repository, so auto-merge can't be turned on.",
  autoMergeNotLocal: "Auto-merge is only for repositories that run on your machine (local-only).",
  /** D#6 R5b-2a / R5b-2b-i: the gate line of a cloud-verified pull request whose review did not start. Exact text; the one place each is written. */
  reviewKeyMissing: "A review is waiting for your model key to be connected.",
  reviewQuietUnsettled: "Reviews are waiting for pushes to settle.",
  /** D#598 P7c: the review section's line for a head that is only a merge of the base branch (wording approved in the Spec). */
  reviewMergeOnlyRecheck: "Re-checked after a merge from main (no code changes)",
  reviewRoundCap: "This pull request has been reviewed on three versions, so no further automatic review will run. A person reviews and merges it.",
  reviewComputeCap: "This month's allowance for cloud review compute is used up, so this pull request is not reviewed automatically. A person reviews and merges it. The allowance resets on the 1st, UTC.",
  usageLimits: "Work runs within your own Claude plan's usage limits. When you reach them, work pauses until they reset. fulcrumaxe cannot raise them.",
  runner: "Runs the Claude Code you have already signed in to.",
  waiting: "Waiting for a runner: none has been online for {repo} since {time}. Start `fx-runner run` on {machine}.",
  approval: "Waiting for {person} to approve (it runs on their Claude plan).",
  /** D#6 R2b-4a (C30 section 2 item 4, C31 section 3): the approval words the runner screens and the Pipeline row show. The UI retypes none of them. */
  approvalMine: "This run needs your approval. It runs on your Claude plan.",
  approvalButton: "Approve run",
  approvalDone: "Approved. Waiting for your runner.",
  approvalRefused: "This run can no longer be approved.",
  /** A run the claim approved by itself (the dial said announce, and its plan holder's consent is on). `{person}` is that plan holder. */
  approvalAuto: "Approved automatically. It runs on {person}'s Claude plan.",
  /** The sentence a plan holder agrees to when they turn "Run work without asking each time" on for one runner. */
  planConsentText:
    "Let work on this runner's repos run on my Claude plan without asking each time. This includes work anyone in this account starts on those repos. You can turn this off at any time.",
  /** The repo-settings control for the runner-run dial: its title, then its three values (ask, announce, act). */
  dialRunnerRuns: "Runner runs on a member's plan",
  dialRunnerRunsAsk: "Ask each run",
  dialRunnerRunsAnnounce: "Approve and tell me",
  dialRunnerRunsAct: "Approve without asking",
  lost: "Runner lost contact at {time}. Retrying from the last pushed commit (attempt {n} of 2).",
  timedOut: "Timed out waiting for a runner.",
  /** The reason on a queued runner run that was cancelled because its repo left `runner_local` (failure reason `execution_mode_changed`). */
  executionModeChanged: "Cancelled because this repository was moved off your runner. Retry to run it under the new setting.",
  paused: "Paused: Claude usage limit reached.",
  /** D#6 R4a-7: shown on a run its owner took over by hand on the runner machine (failure reason `taken_over`). `{time}` is the time of the `taken_over` event. */
  takenOver: "Taken over on the runner machine at {time}",
  /** D#6 R4a-2 (C24 section 1): `{detail}` is the closed code the runner sent, shown as it is; nothing else the runner says is shown. */
  jobRefused: "Your runner refused this job ({detail}). Update the runner, then retry.",
  /** D#6 R4a-6 (C16 section 1.3): on the runner screen for a runner whose sandbox does not work. `{reason}` is the closed code it reported. */
  sandboxUnavailable: "Sandbox not working on this machine ({reason}). Run `fx-runner doctor` there to see the fix.",
  agentFailed: "The agent stopped without finishing. Retry, or open the run for details.",
  /** A run the job's turn limit ended (run_ended `turn_limit`, failure reason `turn_limit`). */
  turnLimit: "This job was stopped at the turn limit before it finished. It is not started again by itself. Retry, or split the work into smaller pieces.",
  /** D#6 RUNNER-AGENT-NO-FULLCHECK: a run whose agent the job's memory limit ended (run_ended `resource_limit`, failure reason `resource_limit`). */
  resourceLimit: "This job hit its memory limit on your runner, so the agent was stopped before it finished. Retry, or give jobs more memory on that machine (`fx-runner config set budget.light.memory` or `budget.heavy.memory`).",
  /** D#6 CARD-OOM-CAUSE-WORDS: the same sentence with the cap the job ran under; `{limit}` is `memoryLimitText` of the runner's `memory_limit_bytes`. Used only for a valid value, else `resourceLimit`. */
  resourceLimitNamed: "This job hit its {limit} memory limit on your runner, so the agent was stopped before it finished. Retry, or give jobs more memory on that machine (`fx-runner config set budget.light.memory` or `budget.heavy.memory`).",
  runnerSetupFailed: "Your runner could not start the agent ({detail}). Check the runner's setup, then retry.",
  /** D#6 R4a-3b (C25 section 1.4): shown when a fix round's push was rejected. */
  pushRejected: "Your runner could not push to the pull request's branch, because the branch changed while the agent was working. Retry to run on the new head.",
  pushTooLarge:
    "This push is {size} MB; the limit through our proxy is 4 MB. A person can push this commit, or you can switch this repo to local-only (auto-merge turns off).",
  /** D#6 R5a-2b (C27 section 4.5): shown for a `run_ended` `clone_limited`. Exact text (C28 section 3 item 7); the one place it is written. */
  cloneLimited: "This repository has used today's download allowance through our proxy. The runner keeps a copy, so this is rare. It resets at 00:00 UTC.",
  /** D#6 R4d-2 (C32 section 2), the three details of a run that published nothing. Exact text; the one place each is written. */
  headNotFromBase: "The agent's work did not start from this run's starting point, so the runner did not publish it. Build again.",
  sandboxStubCommitted: "The agent committed empty placeholder files the sandbox makes, so the runner did not publish it. Build again.",
  workspaceGitRefused: "The runner could not safely read the agent's git folder, so nothing was published. Update fx-runner, then Build again.",
  /** The description of the draft pull request our cloud opens when a runner run finishes. Fixed text: the agent's own output never goes into it. */
  // One description per place the run was started in (`agent_runs.execution_mode`): the customer's machine, our sandbox, or not recorded, which claims nothing.
  pullRequestBody: "Opened by fulcrumaxe for run {run} on work item {item}. The agent ran on your own machine; this description is fixed text and holds nothing the agent wrote.",
  pullRequestBodySandbox: "Opened by fulcrumaxe for run {run} on work item {item}. The agent ran in our cloud sandbox; this description is fixed text and holds nothing the agent wrote.",
  pullRequestBodyUnplaced: "Opened by fulcrumaxe for run {run} on work item {item}. This description is fixed text and holds nothing the agent wrote.",
  /** The pull request title when the work item has none. */
  pullRequestTitleFallback: "Changes from your runner",
  /** D#6 R2b-3f: why an executor run ended `scope_unknown` when the Spec's file scope could not be read (no scope on record, or one the matcher cannot parse). */
  scopeUnknown:
    "This work's file scope could not be read, so the changes were not checked and no pull request was opened. The branch is kept so you can open the PR yourself.",
  /** D#6 R4d-5a (C34 section 2.4): a build refused at start (`spec_has_no_file_list`) and a run that ended `scope_unknown` with detail `no_file_list`. Exact text; the one place it is written. */
  specHasNoFileList:
    "This Spec has no file list, so the platform cannot check the agent's changes and will not open a pull request. Re-spec to have the project manager add the list (the Spec's text stays the same), then Build again.",
  /** D#6 R4d-5b (C34 section 2.4): shown after a Re-spec whose project-manager file list could not be read (nothing was changed). Exact text; the one place it is written. */
  respecListUnreadable: "The project manager's file list for this Spec could not be read, so nothing was changed. Re-spec to try again.",
  /** D#6 R4d-5c (C36 section 3): a retry, fix round or continuation refused `no_spec_version` because the run it follows was built before runs were tied to a Spec version. Exact text; the one place it is written. */
  noSpecVersion:
    "This work was built before the platform recorded which Spec it was built against, so it cannot be continued on your runner. Re-spec if the Spec needs a change, then Build again.",
  /** D#6 R2b-3f (C23 section 3): the one `scope_unknown` variant for a renamed file. It names no path. */
  scopeUnknownRenamed:
    "GitHub reported a renamed file. A rename's old path can't be read without reading file contents, which this repository's runner setting forbids. The branch is kept so you can open the PR yourself.",
  /** D#6 R2b-3f (C23 section 4): `pr_rejected` with the HTTP status GitHub answered. Never any GitHub message text. */
  prRejected: "GitHub refused to open the pull request (HTTP {status}). The branch is kept so you can open the PR yourself.",
  /** D#6 R2b-3f: `pr_rejected` when no HTTP status exists, because an open pull request on the run's branch was not opened by fulcrumaxe and was left untouched. */
  prRejectedForeign:
    "GitHub already has an open pull request for this branch that fulcrumaxe did not open, so it was left alone. The branch is kept so you can open the PR yourself.",
  pricingLine: "The runner is free to use. The $49 plan pays for the cloud side: dispatch, verification, the dashboard and review compute.",
} as const;

export type CopyKey = keyof typeof COPY;

/**
 * D#6 R4d-2 (C32 section 3): the line for each detail the runner's git path can end a run with. Each says what happened to the work and what to do;
 * none holds a path, a code or text from the agent. The last three are the rulings' exact words (`COPY`).
 */
export const GIT_PATH_LINES = {
  head_moved: "The branch was no longer at the commit the check was ordered for, so nothing was run.",
  push_ref_refused: "The runner would not publish the agent's work, because it was not shaped like a run's branch. Nothing was published. Build again.",
  snapshot_refused: "The runner could not safely copy the agent's work out of its folder (it may be too large), so nothing was published. Build again.",
  push_failed: "The runner could not push the agent's work to GitHub with your git credentials, so nothing was published. Check that git can push to this repository from that machine, then Build again.",
  mirror_failed: "The runner could not update its local copy of this repository, so the run did not start. Check the runner machine's git access to the repository, then Build again.",
  mirror_dir_insecure: "The folder where the runner keeps its repository copies is not private enough to use. Fix its permissions, then Build again.",
  git_version_unsupported: "The git on the runner machine is too old. Update git, then Build again.",
  workspace_failed: "The runner could not prepare a working folder for the agent. Check the disk space and git access on that machine, then Build again.",
  workspace_git_refused: COPY.workspaceGitRefused,
  head_not_from_base: COPY.headNotFromBase,
  base_conflict: "The branch this run continues is behind the default branch and the two conflict, so the runner did not start the agent or run the check on a stale base. Resolve the conflict in the branch (or Build again), then retry.",
  sandbox_stub_committed: COPY.sandboxStubCommitted,
  review_sha_not_in_mirror: "The runner's copy of the repository does not have the commit to review on any branch, so the review did not start. If the pull request comes from a fork, it cannot be reviewed on your machine. Otherwise, review again.",
  researcher_web_off: "This runner is not set up for the researcher: its owner has not turned on web access for it (fx-runner config set researcher.web on), or it uses the microVM engine, which cannot run a web-only job. Nothing was run. Turn it on, or run the lookup on a runner that has it.",
  context_spill_unwritable: "The runner could not save the longer text this run's prompt points to, so it did not start the agent with a reference to a file that is not there. Check the disk space and folder permissions on that machine, then Build again.",
  sandbox_unusable: "The sandbox on the runner machine could not start the agent's shell, so the run was stopped before the agent began. Update fx-runner and the Claude Code install on that machine, then Build again.",
  // D#845 ON-10c: a project survey that changed the working copy.
  workspace_written: "The survey changed files in the working copy, which it is never allowed to do, so it was stopped and nothing it wrote was kept. Try the survey again.",
  // D#587 B-5b-3b: a run in a microVM that ended without a result. Each says what happened and what to do; none holds a path, an id or text from the agent.
  vm_admission_refused: "The runner machine had no room to start a virtual machine for this run (its limits or free memory), so the run did not start. Free memory or raise the VM limits in the runner's settings, then Build again.",
  vm_boot_failed: "The runner could not start or reach the virtual machine for this run, so the run was stopped. Check that the VM helper is installed and ready on that machine (fx-runner doctor), then Build again.",
  vm_egress_unavailable: "The runner could not open the network path for this run's virtual machine, so the run did not start. Check the VM helper and its socket on that machine (fx-runner doctor), then Build again.",
  vm_token_delivery_failed: "The runner could not hand a Claude token to the virtual machine, so the agent did not start. If this machine has no token set for virtual machines, run fx-runner credentials set-vm-token there, then Build again. Otherwise run fx-runner doctor on it.",
  vm_workspace_failed: "The runner could not move the working copy into or out of the virtual machine, so the run was stopped. Nothing was published. Build again.",
  vm_teardown_incomplete: "The runner could not confirm that this run's virtual machine was fully cleaned up. The machine was shut down and the run's work was not kept. Run fx-runner doctor on that machine, then Build again.",
  // The cloud has no git ticket key, so the fault is on the cloud side; the runner needs no change.
  git_ticket_unavailable: "The cloud is not set up for Cloud-verified runs yet (it cannot sign git access for your runner). An admin needs to finish the setup; your runner is fine.",
} as const;

/**
 * D#599 HO-2b: what the dashboard shows for a `run_ended` `handed_off` event. The runner's closed `detail` (HO-1) says how the stop went; an event with no
 * detail, or one this build does not know, still gets a line of its own, never the plain "The run ended" of a run that is not ending.
 */
export const HANDED_OFF_LINES = {
  pushed: "Your work was saved and is being handed over to the other side",
  push_failed: "Saving your work failed; the other side continues from the last version that reached the branch",
  deadline: "The runner did not finish in time; the other side continues from the last version that reached the branch",
} as const;
export const HANDED_OFF_FALLBACK_LINE = "Your work is being handed over to the other side";
export function handedOffText(detail: string | null | undefined): string {
  // Own-property lookup: a detail such as "constructor" is not a key of the table.
  return detail && Object.hasOwn(HANDED_OFF_LINES, detail) ? (HANDED_OFF_LINES as Readonly<Record<string, string>>)[detail]! : HANDED_OFF_FALLBACK_LINE;
}

/** D#6 R4d-4 (C33 section 3): the line for a review job the runner refused before starting it (`job_refused`). */
export const REVIEW_REFUSED_LINE = "The runner refused a review job it could not check. Update fx-runner, then review again.";
export const JOB_REFUSED_LINES = { review_sha_missing: REVIEW_REFUSED_LINE, review_wrong_role: REVIEW_REFUSED_LINE } as const;

/** What the dashboard shows for a `run_ended` `job_refused` event's detail: a line of its own for the review refusals, else the plain code. */
export function jobRefusedText(detail: string): string {
  const own = (JOB_REFUSED_LINES as Readonly<Record<string, string>>)[detail];
  return own !== undefined ? own : `Your runner refused this job (${detail}).`;
}

const MEMORY_MB = 1_048_576;
const MEMORY_GB = 1_073_741_824;

/**
 * A memory cap in the units the runner's settings use (`budget.*.memory` is in GB of 2^30 bytes). From one GB up it is whole GB, or one decimal when it is not a whole number ("6 GB",
 * "1.5 GB"); below that it is whole MB, at least 1 ("512 MB"). Null for anything that is not a positive safe integer within `MEMORY_LIMIT_BYTES`, so a bad value never reaches a sentence.
 */
export function memoryLimitText(bytes: unknown): string | null {
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < MEMORY_LIMIT_BYTES.min || bytes > MEMORY_LIMIT_BYTES.max) return null;
  if (bytes < MEMORY_GB) return `${Math.max(1, Math.round(bytes / MEMORY_MB))} MB`;
  return `${Math.round((bytes / MEMORY_GB) * 10) / 10} GB`;
}

/** What the dashboard shows for a `run_ended` `resource_limit` event: the sentence naming the cap when the runner sent a valid one, else the plain sentence an older runner's run gets. */
export function resourceLimitText(memoryLimitBytes?: unknown): string {
  const limit = memoryLimitText(memoryLimitBytes);
  return limit === null ? COPY.resourceLimit : COPY.resourceLimitNamed.replace("{limit}", limit);
}

/**
 * What the dashboard shows for a `run_ended` `runner_setup` event (C24 section 1, C27 section 4.5). The closed `detail` code is shown as the runner
 * sent it, except the details with a string of their own: `push_too_large` (with `size_mb`), `clone_limited`, and the git-path ones in `GIT_PATH_LINES`. Never null: a missing or
 * out-of-range size shows the plain code, not a hole in the sentence.
 */
export function runnerSetupText(detail: string, sizeMb?: number): string {
  if (detail === "clone_limited") return COPY.cloneLimited;
  const own = (GIT_PATH_LINES as Readonly<Record<string, string>>)[detail];
  if (own !== undefined) return own;
  if (detail === "push_too_large" && sizeMb !== undefined && Number.isSafeInteger(sizeMb) && sizeMb >= 5) return COPY.pushTooLarge.replace("{size}", String(sizeMb));
  return COPY.runnerSetupFailed.replace("{detail}", detail);
}

/**
 * D#6 C42-3b: why a queued runner run is not running yet, one plain sentence for each wait reason the cloud derives and each cause a runner
 * gives for a full slot. The cloud names the reason and the cause; the screens show these words and retype none.
 */
export const WAIT_LINES = {
  waiting_for_runner: "Waiting for your runner to come online",
  // D#6 PING-CONSUMERS: a runner is there but has not picked up work that became claimable 90 s or more ago.
  runner_not_responding: "Your runner isn't picking up work. Check that the machine is on and fx-runner is running.",
  waiting_for_account_cap: "Waiting: your account's runner job limit is reached",
  waiting_for_runner_slot: "Waiting for a free slot on your runner",
  waiting_for_approval: "Waiting for approval before it runs on a Claude plan",
  // D#599 PL-2b-2: `waitText` adds "(version V or later)" when the job's minimum is known; this is the line without it.
  waiting_for_runner_update: "Waiting for a runner update before this run can start",
  // D#6 R-CHK-1: the repository has an approved check and every runner that could take this run is below the version that can run it.
  runner_too_old_for_check: "Update your runner to run this repository's check.",
  runner_lost_retrying: "Your runner lost contact. A new attempt is waiting to start",
  timed_out_waiting: COPY.timedOut,
  paused_usage_limit: "Paused: Claude usage limit reached. It starts again when the limit resets",
} as const;

/** The sentence for a slot that is full, by the cause the runner gave (`limited_by`). */
export const SLOT_CAUSE_LINES = {
  memory: "Waiting for a free slot on your runner (memory is short)",
  cpu: "Waiting for a free slot on your runner (CPU is busy)",
  disk: "Waiting for a free slot on your runner (disk is low)",
  paused: "Your runner is paused",
  ceiling: "Waiting: your runner is at its job limit",
  usage_limit: "Waiting: your Claude usage limit is reached. Your runner takes new work again when it resets",
} as const;

/** The one sentence for a wait. An unknown reason or cause falls back to the plainest line, never to a code. */
export function waitText(reason: string, limitedBy: string | null, minProtocol: number | null = null): string {
  if (reason === "waiting_for_runner_update" && minProtocol !== null && Number.isSafeInteger(minProtocol) && minProtocol >= 1) return `Waiting for a runner update (version ${minProtocol} or later) before this run can start`;
  if (reason === "waiting_for_runner_slot" && limitedBy !== null && Object.hasOwn(SLOT_CAUSE_LINES, limitedBy)) return SLOT_CAUSE_LINES[limitedBy as keyof typeof SLOT_CAUSE_LINES];
  return Object.hasOwn(WAIT_LINES, reason) ? WAIT_LINES[reason as keyof typeof WAIT_LINES] : WAIT_LINES.waiting_for_runner;
}

/**
 * D#6 R-CHK-3d: the words for a check the runner could not run safely, one plain sentence for each closed code (`CHECK_NOT_RUN_REASONS`). The Runs detail and the run's end line
 * use these and retype none; a code this build does not know reads as `other`, never as the code itself.
 */
export const CHECK_NOT_RUN_LINES = {
  sandbox_unavailable: "The sandbox could not start the check on your runner, so it was not run.",
  sandbox_refused: "Your runner's sandbox would not run the check with the same limits the agent had (for example a missing sandbox tool or filter), so it was not run.",
  pin_failed: "The files the check names could not be pinned to the default branch's copy (a link, or something that is not a file, is on the path), so it was not run.",
  protected_unreadable: "The runner could not read the protected files of the working folder before the check, so it was not run.",
  protected_changed: "The check changed files it may not change, so its result does not count.",
  not_restored: "The runner could not give the check's files back to the branch afterwards, so the result does not count.",
  start_failed: "The runner could not start the check, so it was not run.",
  not_set_up: "The check is not set up on this runner, so it was not run.",
  base_missing: "The runner could not find the default branch's copy of the check's files, so it was not run.",
  agent_not_stopped: "The runner could not stop the agent's processes before the check, so the check was not run.",
  out_of_scope: "The runner found changed files outside the Spec's file list, so it did not run the check.",
  no_change: "The agent made no commit on this round, so the runner did not run the check.",
  other: "The runner reported that the check could not run safely, so it was not run.",
} as const;
export function checkNotRunText(reason: unknown): string {
  return typeof reason === "string" && Object.hasOwn(CHECK_NOT_RUN_LINES, reason) ? (CHECK_NOT_RUN_LINES as Readonly<Record<string, string>>)[reason]! : CHECK_NOT_RUN_LINES.other;
}

/** D#6 R-CHK-3d: the run's end line when its approved check did not pass. `command` is the job's own approved command when the caller has it. */
export function checkFailedText(detail: string | null | undefined, notRun: boolean, command?: string): string {
  const named = command === undefined || command === "" ? "The approved check" : `The approved check (${command})`;
  if (detail === "check_no_dev_shell") return `${named} needs the repository's dev shell and none was built, so it was not run and this run ended without a pull request.`;
  if (notRun) return `${named} could not run safely, so this run ended without a pull request.`;
  return `${named} failed, so this run ended without a pull request.`;
}
