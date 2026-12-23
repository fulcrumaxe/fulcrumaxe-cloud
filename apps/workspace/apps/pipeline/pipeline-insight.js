// D#483 P4: what the Pipeline detail shows about a work item's live pipeline: a pure model, and the panel that draws it.
//
// Input is the body of GET /api/v1/work-items/{id}/activity. Nothing here touches the DOM, the network or the
// clock, so every state (no discussion, no Spec, no runs, running, failed, a long text) is a unit test. Every
// sentence about the pipeline is chosen from recorded fields only (a status, a stage, the repo's auto-merge
// setting, a fixed code); where the record has nothing, the model says nothing rather than guessing.
//
// Model text (comments, the Spec, a run summary, a command line) is passed through as strings and is shown by the
// view with textContent only. This file never builds markup from it.
//
// The file has two halves: the pure model (no DOM, no network) and, below the divider, the panel that draws it. They
// share one file because the Pipeline app has a per-app boot-file ceiling (build/budget.mjs).
import { clockText, h, timeNode, usd as apiUsd } from "../_lib/dom.js";
import { api, createRetryGate, refusalLabel, isRateLimited, retryWords, waitSeconds } from "../_lib/api.js";
import { APPROVE_SENTENCES, approveSentenceFor, refusalSentence, sayLive, stageWords } from "./pipeline-actions.js";


/** Agent roles by the phase they belong to. A role not listed is labelled "Run". */
export const PHASES = {
  "project-manager": "Triage & Spec",
  "technical-architect": "Panel",
  "product-owner": "Panel",
  "performance-expert": "Panel",
  "security-expert": "Panel",
  "cost-analyst": "Panel",
  executor: "Build",
  "code-reviewer": "Review",
  "acceptance-tester": "Review",
  "security-reviewer": "Review",
  debater: "Review",
  "accessibility-reviewer": "Review",
  "browser-tester": "Review",
  "deploy-verifier": "Verify",
  "proposal-verifier": "Verify",
  "discovery-analyst": "Discovery",
};

const ROLE_WORDS = {
  "project-manager": "Project manager",
  "technical-architect": "Technical architect",
  "product-owner": "Product owner",
  "performance-expert": "Performance expert",
  "security-expert": "Security expert",
  "cost-analyst": "Cost analyst",
  executor: "Executor",
  "code-reviewer": "Code reviewer",
  "acceptance-tester": "Acceptance tester",
  "security-reviewer": "Security reviewer",
  debater: "Debater",
  "accessibility-reviewer": "Accessibility reviewer",
  "browser-tester": "Browser tester",
  "deploy-verifier": "Deploy verifier",
  "proposal-verifier": "Proposal verifier",
  "discovery-analyst": "Discovery analyst",
};

export const phaseOf = (role) => PHASES[role] || "Run";
export const roleWord = (role) => ROLE_WORDS[role] || (typeof role === "string" && role ? role : "Agent");

/** Run statuses that are still going: these sections open by default. */
export const LIVE_STATUSES = new Set(["pending", "running", "paused"]);
const STATUS_WORDS = {
  pending: "starting",
  running: "running",
  paused: "paused",
  succeeded: "finished",
  failed: "failed",
  timed_out: "timed out",
  cancelled: "cancelled",
  killed_spend: "stopped at the spend limit",
  refused_spend: "not started: spend limit",
};
export const statusWord = (status, reason) => (status === "refused_spend" ? "not started: " + refusalLabel(reason) : STATUS_WORDS[status] || "ended");

/** The first non-empty line of a text, cut to `max` characters (one line, for a collapsed row). */
export function firstLine(text, max = 110) {
  const line = String(text == null ? "" : text).split("\n").map((l) => l.trim()).find((l) => l.length > 0) || "";
  return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

/**
 * The panel's signed comments split into rounds. A role's first comment is Round 1; its second and later comments
 * are the challenge round. (The record carries no round number, so this is the same rule the panel itself follows.)
 */
export function groupRounds(comments) {
  const seen = new Map();
  const round1 = [];
  const challenge = [];
  (Array.isArray(comments) ? comments : []).forEach((c, i) => {
    const key = c && typeof c.role === "string" ? c.role : "agent";
    const n = (seen.get(key) || 0) + 1;
    seen.set(key, n);
    const row = { key: "c:" + key + ":" + n, role: c.role, who: roleWord(c.role), body: String(c.body == null ? "" : c.body), preview: firstLine(c.body), at: c.created_at, index: i };
    (n >= 2 ? challenge : round1).push(row);
  });
  return { round1, challenge };
}

/** "$1.23" for a run's recorded cost, or "" when none. */
export function usdText(usd) {
  return Number.isFinite(usd) ? "$" + usd.toFixed(2) : "";
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * C42-4: a run on the person's machine has no spend of its own, so its cost is the estimate at API prices and its state, never a bare "$0".
 * `head` is the short text after the title; `note` is the server's sentence for a state with no figure ("not the same as $0"). A live run has neither yet.
 */
export function runnerCost(run) {
  const u = isObj(run.runner_usage) ? run.runner_usage : null;
  const note = typeof run.runner_usage_note === "string" && run.runner_usage_note !== "" ? run.runner_usage_note : null;
  if (u && Number.isFinite(u.api_equivalent_usd)) return { head: "≈ " + apiUsd(u.api_equivalent_usd) + " at API prices · " + (u.credential_mode === "api_key" ? "on your own API key" : "on your plan"), note: null };
  if (run.runner_usage_state === "not_priced" || u) return { head: "usage not priced", note };
  if (run.runner_usage_state === "not_recorded") return { head: "usage not recorded", note };
  return { head: "", note: null };
}

/** What a run with no lines says: "No activity recorded." only once it is over. */
export function noActivityText(run) {
  if (!LIVE_STATUSES.has(run.status)) return SENTENCES.noActivity;
  if (run.runtime !== "runner") return "Nothing recorded yet.";
  return run.status === "running" ? "Your runner has started; nothing recorded yet" : "Not started yet; nothing recorded yet.";
}

/** One agent run as a section: its phase, a title, whether it starts open, its summary and its newest lines. */
export function runView(run, maxLines = 40) {
  const live = LIVE_STATUSES.has(run.status);
  const lines = Array.isArray(run.lines) ? run.lines : [];
  const runner = run.runtime === "runner";
  const rc = runner ? runnerCost(run) : null;
  const waitText = runner && run.status === "pending" && isObj(run.wait) && typeof run.wait.text === "string" && run.wait.text !== "" ? run.wait.text : null;
  const seen = runner && run.status === "running" ? clockText(run.runner_checked_in_at) : null;
  return {
    runner,
    emptyText: noActivityText(run),
    costNote: rc ? rc.note : null,
    waitText,
    checkedIn: seen ? "Runner checked in " + seen : null,
    attachHint: runner && live,
    id: typeof run.id === "string" ? run.id : "",
    key: "r:" + run.id,
    phase: phaseOf(run.role),
    role: roleWord(run.role),
    status: run.status,
    statusWord: statusWord(run.status, run.failure_reason),
    live,
    openByDefault: live,
    cost: rc ? rc.head : usdText(run.usd),
    at: run.created_at,
    summary: typeof run.summary === "string" && run.summary.trim() ? run.summary : null,
    lines: lines.slice(-maxLines).map((l) => String(l.text)),
    hiddenLines: Math.max(0, lines.length - maxLines),
  };
}

const KIND_WORDS = {
  continue_work_item: "Continue request",
  cancel_work_item: "Cancel request",
  cancel_run: "Cancel request for a run",
  retry_run: "Retry request",
  start_preview: "Preview request",
};
const STATE_WORDS = { accepted: "waiting to start", claimed: "being handled", done: "done", refused: "refused", failed: "failed" };
const RESULT_WORDS = {
  started: "the pipeline started",
  waiting: "the build is waiting for a build slot",
  merged: "Merge gate: merged",
  ready_human_merges: "Merge gate: not merged, a person merges",
  merge_enqueued: "Merge gate: queued in GitHub's merge queue",
  merge_delegated: "Merging on your runner",
  pr_not_open: "Merge gate: the pull request is not open",
  head_moved: "Merge gate: the pull request changed after review",
  refused: "Merge gate: refused",
};
const REASON_WORDS = {
  pr_draft: "the pull request is a draft",
  // Retired by D#483 S5-j: nothing emits this now; a step result stored before then still names it and keeps its sentence.
  one_build_per_repo_until_d598: "this repository builds one item at a time",
  waiting_for_build_slot_repo: "this repository's build slots are all taken",
  waiting_for_build_slot_account: "your account's build slots are all taken",
  head_sha_malformed: "the pull request's head could not be read",
  run_timestamp_invalid: "a review run has an invalid time",
  ci_not_green: "CI is not green",
  auto_merge_not_allowed: "auto-merge is not allowed",
  private_paths_left: "the Spec also asks for private-only files, so a person merges",
  public_repo_clamp: "this repository is public or could not be checked, so a person merges",
  human_merge_only: "the operator set this repository so that a person merges",
  local_reviews_passed_advisory: "Reviews passed on your machine. A person merges this pull request.",
  merge_call_refused: "GitHub refused the merge",
  // D#483 S5-j2a1: another merge on this repository (a direct merge or the queue's slot) holds it for now; this one asks again.
  merge_repo_busy: "Another merge on this repository is finishing; this one goes next.",
  // D#483 S5-j2a2: the order check of the merge. `ordered_resource_out_of_order` keeps the queue's sentence (see FIELD_SENTENCES and BLOCKING_SENTENCES).
  // Both this and pr_author_unverified are in TRANSIENT_GATE_REASONS: the webhook asks the gate again when a check finishes green or the pull request is reopened or marked ready. No timer does.
  ordered_resource_unreadable: "We couldn't read this repository to check the order of its migrations, so the platform didn't merge. It is checked again when a check on the pull request next finishes green, or when the pull request is reopened or marked ready. You can press Check the merge to check now; or merge it yourself on GitHub.",
  ordered_resource_path_too_long: "A file path in this pull request is too long to check the order of this repository's migrations, so the platform stopped it. Remove the file, or merge it by hand.",
  merge_hold_expired: "This repository was held for a pull request in GitHub's merge queue for 24 hours; the hold was ended so other merges can go.",
  ordered_resource_waiting: "Waiting for a pull request ahead of it in GitHub's merge queue, so the migration numbers stay in order.",
  overlap_unreviewed: "The base branch changed files this pull request also changes after it was last reviewed. It needs a fresh review before it merges.",
  runner_ordered_unsupported: "Update the runner on your machine so it can check migration order.",
  // D#483 S5-j2e-RUNNER: the order was held for an overlap and the runner sent no facts to start the update from (a stop reason recorded under overlap_unreviewed, never a gate reason).
  overlap_facts_missing: "The base branch changed files this change also changes. Your runner needs updating to merge it in automatically; until then use Request changes.",
  // D#598 P1d-1: the author of the pull request that would merge. A person reviews and merges an outside author's pull request on GitHub.
  pr_author_untrusted: "This pull request was opened by someone who isn't an admin or maintainer of the repository, or the platform's app. The platform won't merge it. A person can review it and merge it on GitHub.",
  pr_author_unverified: "We couldn't check who opened this pull request, so the platform didn't merge it. It is checked again when a check on the pull request next finishes green, or when the pull request is reopened or marked ready. You can press Check the merge to check now.",
  // Two planes: a paired repository merges its public pull request, so these two say why a person does.
  public_pr_not_open: "The public pull request is not open (not opened yet, closed or merged).",
  // Two planes, a runner_local repository: the merge goes through the customer's own runner, and these say why a person merges instead.
  runner_merge_timeout: "Your runner did not finish the merge in time (60 minutes). A person merges the public pull request.",
  runner_merge_failed: "Your runner could not finish the merge. A person merges the public pull request.",
  runner_report_mismatch: "Your runner reported a merge or a queue entry that GitHub does not show. A person looks at the public pull request.",
  // D#694 B7-1: the repository merges through GitHub's merge queue and the runner on your machine is too old to use it. Nothing was issued.
  runner_update_required: "Update the runner on your machine so it can use this repository's merge queue.",
  public_branch_person_managed: "A person took over the public branch, so the merge is theirs. A person merges the public pull request.",
  public_head_unrecorded: "The public pull request's head is not the one the platform pushed. A person looks at it before it merges.",
  public_head_not_reviewed: "The public pull request does not hold exactly what was reviewed. A person looks at it before it merges.",
  // D#6 CLOUD-POSTS-FX-GATE1: an fx-gate1 the platform's app did not post is not counted.
  gate1_status_foreign: "The public pull request's Gate 1 check was posted by someone other than the platform, so it isn't counted. A person looks at it before it merges.",
  no_pull_request: "The platform has no pull request on record for this item to merge. A person looks.",
  go_not_applicable: "The merge could not go through your runner for this item. A person merges the public pull request.",
  pairing_changed: "The public repository's pairing changed while the merge waited. A person merges the public pull request.",
  runner_merge_unavailable: "Everything else is met. A person merges the public pull request, because it is not merged from the cloud for a repository that runs on your machine.",
  // D#598 P3b (C3 R-598-P5b-6). Read through `stackedWords`, which puts the parent's number in; this is the sentence for a stop that carries none.
  stacked_on_open_pr: "This builds on a pull request that hasn't merged yet.",
};
const BUILD_WAIT_CODES = new Set(["one_build_per_repo_until_d598", "waiting_for_build_slot_repo", "waiting_for_build_slot_account"]);
const STACKED_PR_CODE = /^stacked_on_pr_([1-9][0-9]{0,8})$/;

/** The gate's stacked stop in words: with the parent's number when the record carries it, and never a bare "#undefined". Every `stacked_on_pr_*` code is absorbed, valid or not. */
function stackedWords(codes) {
  const list = Array.isArray(codes) ? codes : [];
  const n = list.map((c) => STACKED_PR_CODE.exec(String(c))).find(Boolean);
  const stacked = list.includes("stacked_on_open_pr");
  return { codes: list.filter((c) => !/^stacked_on_pr_/.test(String(c))), sentence: stacked && n ? "This builds on #" + n[1] + ", which hasn't merged yet." : null };
}
const ROLE_CODES = { code_reviewer: "code review", security_reviewer: "security review", acceptance_tester: "acceptance test", debater: "debate" };

const plainCode = (code) => String(code).replace(/_/g, " ");

/** A fixed gate reason code in words. Codes this file does not know are shown with underscores as spaces. */
export function reasonWord(code, queueWait) {
  if (Object.hasOwn(FIELD_SENTENCES, code)) return blockingSentence(code, queueWait);
  if (REASON_WORDS[code]) return REASON_WORDS[code];
  const m = /^(missing_run|run_not_succeeded|run_not_production|verdict_not_pass)_(.+)$/.exec(String(code));
  if (m && ROLE_CODES[m[2]]) {
    const what = ROLE_CODES[m[2]];
    return { missing_run: "no " + what + " run on this commit", run_not_succeeded: "the " + what + " did not finish", run_not_production: "the " + what + " was not a production run", verdict_not_pass: "the " + what + " did not pass" }[m[1]];
  }
  return plainCode(code);
}

/** One recorded run action as a row of text, or null when it carries nothing to say. Recorded fields only. */
export function stepView(step, queueWait) {
  if (!step || typeof step.kind !== "string") return null;
  const parts = [KIND_WORDS[step.kind] || plainCode(step.kind), STATE_WORDS[step.state] || plainCode(step.state)];
  if (step.result) parts.push(RESULT_WORDS[step.result] || plainCode(step.result));
  // A Continue the build-slot claim refused carries one of the three wait codes: they read in the card's words, not as a code with spaces.
  if (step.code) parts.push("reason: " + (BUILD_WAIT_CODES.has(step.code) ? REASON_WORDS[step.code] : plainCode(step.code)));
  const stacked = stackedWords(step.reasons);
  const reasons = stacked.codes.map((c) => (c === "stacked_on_open_pr" && stacked.sentence ? stacked.sentence : reasonWord(c, queueWait)));
  return { at: step.at, text: parts.join(" · "), reasons };
}

const SAFE_NAME = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * The PR's address when the record names the repo and the PR, else null. Only validated parts are joined. `pr_number` is the
 * real pull request (the server reads it from a reviewer's run, never from the build's, which names the issue). Issues and
 * pull requests share one number space in a repository, so a PR number equal to the issue's is the issue's number leaking
 * through, and /pull/<issue> would open the issue: it is not trusted. Without a real PR number the link is GitHub's search
 * for the executor's branch (fx/issue-<n>), which finds the pull request.
 */
export function pullUrl(data) {
  if (!data || !data.repo || !SAFE_NAME.test(data.repo.owner) || !SAFE_NAME.test(data.repo.name)) return null;
  const base = "https://github.com/" + data.repo.owner + "/" + data.repo.name;
  if (Number.isInteger(data.pr_number) && data.pr_number >= 1 && data.pr_number !== data.issue_number) return base + "/pull/" + data.pr_number;
  if (Number.isInteger(data.issue_number) && data.issue_number >= 1) return base + "/pulls?q=is%3Apr+head%3Afx%2Fissue-" + data.issue_number;
  return null;
}

const PUBLIC_REPO = /^[A-Za-z0-9]([A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}$/;
const PUBLIC_BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;

/**
 * D#598 P1f-6a: the "Public change" block, from the activity's `public_change`. The server writes the sentence (fixed words);
 * the repo, branch and pull request are shown only when they have the shape of a GitHub name, and the one anchor only when its
 * address is exactly https://github.com/{repo}/pull/{pr_number}. A missing part is left out, never printed as a word for nothing.
 */
export function publicChangeView(data) {
  const p = data && data.public_change;
  if (!p || typeof p.sentence !== "string" || !p.sentence || typeof p.repo !== "string" || !PUBLIC_REPO.test(p.repo)) return null;
  return {
    sentence: p.sentence,
    repo: p.repo,
    branch: typeof p.branch === "string" && PUBLIC_BRANCH.test(p.branch) ? p.branch : null,
    prText: Number.isInteger(p.pr_number) && p.pr_number >= 1 ? "Pull request #" + p.pr_number : null,
    // The one anchor leads to exactly this pull request of the paired repository, and to nothing else a record might hold.
    prUrl: Number.isInteger(p.pr_number) && p.pr_number >= 1 && typeof p.pr_url === "string" && p.pr_url.toLowerCase() === ("https://github.com/" + p.repo + "/pull/" + p.pr_number).toLowerCase() ? p.pr_url : null,
  };
}

/**
 * The short-Spec step's refusal codes, each with its fixed sentence (the notice kind `spec_refused` carries the code, never text). Nothing was published in any of
 * these cases, and a person's way forward is the same: fix the request on GitHub and approve again, or close it. An unknown code reads as SPEC_REFUSED_GENERIC.
 */
export const SPEC_REFUSED_TAIL = " Nothing was saved. Edit the issue on GitHub and approve again, or close it.";
export const SPEC_REFUSED_SENTENCES = Object.freeze({
  invalid_spec_output: "The Spec writer's output was incomplete, so no Spec was published." + SPEC_REFUSED_TAIL,
  // The short Spec's named answer checks: each says which part of the Spec writer's answer could not be used. The step asked once more before stopping, so a person only sees these when the second answer failed too.
  light_answer_missing: "The Spec writer finished, but its answer had no readable final block, so no Spec was published." + SPEC_REFUSED_TAIL,
  light_answer_too_large: "The Spec writer's answer was too large to keep, so no Spec was published." + SPEC_REFUSED_TAIL,
  light_spec_empty: "The Spec writer's answer had an empty Spec, so no Spec was published." + SPEC_REFUSED_TAIL,
  light_private_unclassified: "The Spec writer named a private-only path without saying whether it needs a change, so it was asked again." + SPEC_REFUSED_TAIL,
  light_split_flag_missing: "The Spec writer's answer didn't say whether the work should be split into several pull requests, so no Spec was published." + SPEC_REFUSED_TAIL,
  invalid_file_scope: "The Spec writer didn't give a readable list of the files the change may touch, so no Spec was published." + SPEC_REFUSED_TAIL,
  spec_list_unreadable: "The Spec could not be published: it did not list the files it allows. Press Try the Spec again.",
  invalid_planned_prs: "The Spec writer's list of planned pull requests couldn't be read, so no Spec was published." + SPEC_REFUSED_TAIL,
  planned_prs_too_large: "The Spec writer planned more pull requests than one Spec may hold, so no Spec was published." + SPEC_REFUSED_TAIL,
  planned_split_missing: "The Spec writer said the work should be split into several pull requests but gave no list of them, so no Spec was published." + SPEC_REFUSED_TAIL,
  planned_split_unflagged: "The Spec writer listed several pull requests without saying the work should be split, so no Spec was published." + SPEC_REFUSED_TAIL,
  follow_up_not_feasible: "This follow-up isn't feasible as written, so it stopped. Close it if it's no longer needed.",
  follow_up_spec_failed: "The short Spec didn't finish. Approve again to retry.",
  follow_up_too_large: "This follow-up is too large for one pull request. Close it and raise it as its own item.",
  spec_too_large: "The Spec came out larger than a Spec may be, so it was not published." + SPEC_REFUSED_TAIL,
  item_halted: "This item is halted, so no Spec was published. Approve it again when you want it to continue, or close it.",
  publish_failed: "The Spec couldn't be saved just now, so it was not published." + SPEC_REFUSED_TAIL,
  // The Spec writer's own run failed before it could answer. Approving again starts a fresh run, so nothing needs editing first.
  empty_agent_output: "The Spec writer finished without giving an answer, so no Spec was published. Approve again to try once more, or close it.",
  clone_failed: "The Spec writer couldn't get a copy of the repository, so no Spec was published. Approve again to try once more, or close it.",
});
/** A request the pipeline retired in favour of its tracked item: the one fixed sentence, and the label of the link to that item. */
export const SUPERSEDED_SENTENCE = "This request moved to its tracked item, which carries the work from here.";
export const SUPERSEDED_LINK_LABEL = "Open the tracked item";
const ITEM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SPEC_REFUSED_GENERIC = "The Spec step stopped before publishing a Spec." + SPEC_REFUSED_TAIL;

/**
 * D#6: a review parked for the runner's daily run limit. The server sends the fixed sentence and the instant the limit starts again (`resets_at`, an ISO instant);
 * the card adds that instant in the VIEWER's zone (`timeZone` undefined: the browser's own; a test passes one). A missing or malformed instant adds nothing.
 */
export function limitResetTail(iso, timeZone) {
  const t = typeof iso === "string" ? new Date(iso) : null;
  if (t === null || Number.isNaN(t.getTime())) return "";
  return ` The limit resets at ${t.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short", ...(timeZone === undefined ? {} : { timeZone }) })}.`;
}

/**
 * D#7 DP8-f2: a decision step (an answered question whose resume did not happen) left a fixed code on the item. The card shows one sentence per code, built from the
 * code alone, never from model text or the ask's text. A start's own closed code with a start sentence reads "it didn't continue: " plus that sentence (the Approve
 * table); any other code reads as RESUME_REFUSED_GENERIC. Words approved in D#7 C22 A6, C23 and C28.
 */
export const RESUME_REFUSED_SENTENCES = Object.freeze({
  work_item_not_resumable: "Your answer was saved, but this item was stopped or closed, so it didn't continue.",
  already_answered: "Someone already answered this question. Their answer was used.",
  ask_no_run: "This question can't be answered here because its run has ended. Use Build again to start a new run.",
  prompt_not_retained: "Your answer was saved, but the original request isn't kept any more, so the work didn't continue. Use Build again to start a new run.",
  principal_not_authorised: "Your answer was saved, but only an owner or an admin can start this, so it didn't continue.",
  fix_round_context_missing: "Your answer was saved, but the fix round's details weren't kept, so it didn't continue. Use Build again to start a new run.",
  spec_unavailable: "Your answer was saved, but the Spec this work follows couldn't be read, so it didn't continue. Check the Spec, then use Build again.",
  execution_mode_changed: "Your answer was saved, but this repository now builds in a different place, so it didn't continue. Use Build again to start it there.",
  resume_pause_expired: "Your answer came after this item's 14-day pause ended, so it didn't continue. Use Build again to start a new run.",
  resume_failed: "Your answer was saved, but the work couldn't continue just now. Use Build again to try again.",
  // D#7 C31 (DP8-f3): the last five codes a resumed start records.
  start_refused: "Your answer was saved, but the work couldn't be started again from where it stopped, so it didn't continue. Use Build again to start a new run.",
  child_orphaned: "Your answer was saved, but the item this planned PR belonged to was deleted, so it didn't continue.",
  parent_closed: "Your answer was saved, but the item this planned PR belongs to is closed, so it didn't continue. Reopen that item to go on.",
  respec_needs_approval: "Your answer was saved, but the Spec changed and needs approval again, so it didn't continue. Approve the Spec, then use Build again.",
  key_not_in_approved_spec: "Your answer was saved, but this planned PR is no longer in the approved Spec, so it didn't continue.",
});
export const RESUME_REFUSED_GENERIC = "This step was refused. Open the item to see what happened.";
export const RESUME_REFUSED_START_LEAD = "Your answer was saved, but it didn't continue: ";
/** Keys of the Approve table that are outcomes of a click, not refusal codes. */
const NOT_START_CODES = new Set(["started", "started_build", "started_split", "started_spec", "started_check", "started_review", "waiting_for_slot"]);
export function resumeRefusedSentence(code) {
  if (Object.hasOwn(RESUME_REFUSED_SENTENCES, code)) return RESUME_REFUSED_SENTENCES[code];
  if (Object.hasOwn(APPROVE_SENTENCES, code) && !NOT_START_CODES.has(code)) return RESUME_REFUSED_START_LEAD + APPROVE_SENTENCES[code];
  return RESUME_REFUSED_GENERIC;
}

/** The failing-files heading on a needs-a-person card (D#6 CHECK-FAILURE-NAMES-ON-CARD). */
export const NOTICE_FAILED_FILES_LABEL = "Failing test files:";
export const NOTICE_FAILED_FILES_MORE = (n) => "+" + n + " more";
/**
 * The failing test files a notice carries (repo-relative names, each with the hint it printed, at most 20), drawn as text only. A malformed list (a non-string name, a hint that is not a string, too many)
 * draws nothing, so an odd payload never hides the sentence itself. `{}` when there is nothing to show.
 */
export function noticeFailedFiles(n) {
  const list = n && n.failed_files;
  if (!Array.isArray(list) || list.length === 0 || list.length > 20) return {};
  const files = [];
  for (const f of list) {
    if (!f || typeof f.name !== "string" || f.name === "" || (f.hint !== undefined && typeof f.hint !== "string")) return {};
    files.push(f.hint ? { name: f.name, hint: f.hint } : { name: f.name });
  }
  return { files, filesMore: Number.isInteger(n.failed_files_more) && n.failed_files_more > 0 ? n.failed_files_more : 0 };
}

/** The outside-the-list files heading on a needs-a-person card (bug 160). */
export const NOTICE_OUT_OF_SCOPE_LABEL = "Files outside the Spec's list:";
/**
 * The files outside the Spec's list a notice carries (repo-relative path and modified/added, at most 20), drawn as text only. A malformed list draws nothing, so an odd payload never hides the sentence.
 * `{}` when there is nothing to show.
 */
export function noticeOutOfScopeFiles(n) {
  const list = n && n.out_of_scope_files;
  const more = Number.isInteger(n && n.out_of_scope_files_more) && n.out_of_scope_files_more > 0 ? n.out_of_scope_files_more : 0;
  // Bug 162: a count with no name still says how many files were outside the list.
  if (Array.isArray(list) && list.length === 0 && more > 0) return { outside: [], outsideMore: more };
  if (!Array.isArray(list) || list.length === 0 || list.length > 20) return {};
  const outside = [];
  for (const f of list) {
    if (!f || typeof f.path !== "string" || f.path === "" || (f.kind !== "modified" && f.kind !== "added")) return {};
    outside.push({ path: f.path, kind: f.kind });
  }
  return { outside, outsideMore: more };
}

/** The opening of the Needs-a-person card: when the item already has a pull request the build is not "without" one, so the card names it. */
function needsPersonLead(data) {
  const pr = data && data.pr_number;
  if (Number.isInteger(pr) && pr >= 1 && pr !== data.issue_number) return "The build stopped after opening pull request #" + pr + ". The executor's own account: ";
  return "The build stopped without a pull request. The executor's own account: ";
}

/**
 * The notice banner: why the pipeline stopped and wants a person. `reason` is model text, returned as plain text and drawn
 * as a text node or a <pre> only, never markup. Any other kind, or a malformed notice, draws nothing.
 */
export function noticeBanner(data) {
  const n = data && data.notice;
  if (!n || typeof n.reason !== "string") return null;
  if (n.kind === "not_feasible") return { kind: "not_feasible", title: "Stopped before building. ", lead: "The project manager says this can't be built as written: ", tail: " Edit the issue on GitHub and approve again, or close it.", reason: n.reason };
  if (n.kind === "check_failed") return { kind: "check_failed", title: "Couldn't check the build. ", lead: "", tail: "", reason: n.reason };
  if (n.kind === "needs_human") return { kind: "needs_human", title: "Needs a person. ", lead: needsPersonLead(data), tail: "", reason: n.reason, ...noticeFailedFiles(n), ...noticeOutOfScopeFiles(n) };
  // D#6 R4d-5b: the server sends the whole sentence (the runner protocol's copy); the card adds no words of its own around it.
  if (n.kind === "no_file_list" || n.kind === "respec_failed" || n.kind === "build_slot_wait" || n.kind === "public_update_stopped") return { kind: n.kind, title: "", lead: "", tail: "", reason: n.reason };
  if (n.kind === "review_limit_wait") return { kind: n.kind, title: "", lead: "", tail: limitResetTail(n.resets_at), reason: n.reason };
  // `reason` is the tracked item's id (same account, checked by the server) or empty: the link is drawn only for a well-formed id, and the sentence never carries it.
  if (n.kind === "superseded") return { kind: "superseded", title: "", lead: "", tail: "", reason: SUPERSEDED_SENTENCE, rootId: ITEM_ID.test(n.reason) ? n.reason.toLowerCase() : null };
  if (n.kind === "spec_refused") return { kind: "spec_refused", title: "Stopped before building. ", lead: "", tail: "", reason: Object.hasOwn(SPEC_REFUSED_SENTENCES, n.reason) ? SPEC_REFUSED_SENTENCES[n.reason] : SPEC_REFUSED_GENERIC };
  if (n.kind === "resume_refused") return { kind: "resume_refused", title: "", lead: "", tail: "", reason: resumeRefusedSentence(n.reason) };
  return null;
}

/**
 * What state the item is in beyond its stage (D#7 DP8-f1): halted by a customer, and parked on an agent's question. Each is
 * drawn only when the record says exactly `true`, so an older server that sends neither draws nothing. "Waiting for your
 * answer" is approved wording; the "Halted" label is PROPOSED and held for the owner's copy approval.
 */
export const FLAG_WORDS = { halted: "Halted", waiting_on_answer: "Waiting for your answer" };
/** The "Needs you" app's id, and the label of the link to it. The link is drawn only while that app is registered. */
export const NEEDS_YOU_APP = "needs-you";
export const NEEDS_YOU_LABEL = "Needs you";
const NEEDS_YOU_TESTID = "pl-flag-needs-you";
export function stateFlags(data) {
  const out = [];
  if (data && data.halted === true) out.push({ kind: "halted", text: FLAG_WORDS.halted });
  if (data && data.waiting_on_answer === true) out.push({ kind: "waiting_on_answer", text: FLAG_WORDS.waiting_on_answer });
  return out;
}

/**
 * D#598 P8c-3: the pause line for an item a setup request holds. The server sends `setup_pause` only while a request holds the item, with the
 * request's own status sentence; the line shows that sentence as text. A request with no sentence (a withdrawn one) gets a generic line, and a
 * malformed `setup_pause` draws nothing: the line is never blank. The generic wording is recommended copy under the 10-17 delegation.
 */
export const SETUP_PAUSE_WORDS = {
  open: "Paused: this item is waiting for a setup step from a person.",
  withdrawn: "Paused: the setup request was withdrawn. The item starts again when a person advances it.",
};
export function setupPauseLine(data) {
  const p = data && data.setup_pause;
  if (!p || (p.state !== "open" && p.state !== "withdrawn")) return null;
  const sentence = typeof p.sentence === "string" ? p.sentence.trim() : "";
  return { state: p.state, text: sentence !== "" ? sentence : SETUP_PAUSE_WORDS[p.state] };
}

/**
 * D#7 start gate (c): how the item's start was decided, for the card. The server sends `start_decision` only for an item that went through the start gate,
 * with a fixed sentence and, once decided, when. The line shows that sentence and the time (the receipt of the decision: who or which setting, and when). A
 * sentence that is missing or blank falls back to the words below by state; a state this build does not know, or anything malformed, gets the generic line
 * or nothing. A code never reaches the screen.
 */
export const START_DECISION_WORDS = {
  asked: "Waiting for an owner or admin to answer in Needs you: a setting asks before this starts.",
  started: "This item was started.",
  declined: "This item was held. It does not start until a person starts it.",
  withdrawn: "The question about starting this was withdrawn before anyone answered. It is decided again the next time this item comes up to start.",
  unknown: "A decision about starting this item is on record.",
};
export function startDecisionLine(data) {
  const d = data && data.start_decision;
  if (!isObj(d)) return null;
  const state = typeof d.state === "string" && Object.hasOwn(START_DECISION_WORDS, d.state) ? d.state : "unknown";
  const sentence = typeof d.sentence === "string" ? d.sentence.trim() : "";
  const when = typeof d.at === "string" ? formatWhen(d.at) : "";
  return { state, text: (sentence !== "" ? sentence : START_DECISION_WORDS[state]) + (when !== "" ? " " + when + "." : "") };
}

/**
 * D#7 DW-R5: the decisions recorded for the item (class 2 and 3 receipts), for the card. The server sends `receipts` only when the item has some: each entry has a
 * fixed `label`, `at`, `by` (`policy` or `person`) and two option ids. A line is always words: a missing label reads "A decision", a missing or bad time and a `by` this
 * build does not know are left out, an option id that is missing or not shown is left out, and anything that is not an object is skipped. Two receipts of the same
 * type are told apart by their times. No code, id or database value is added to what the server sent.
 */
export const RECEIPTS_HEADING = "Decisions recorded for this item";
const plain = (v) => (typeof v === "string" && v.trim() !== "" && v.trim() !== "(not shown)" ? v.trim() : "");
function receiptLine(r) {
  const label = plain(r.label) || "A decision";
  const by = r.by === "policy" ? "your setting" : r.by === "person" ? "a person" : "";
  const when = typeof r.at === "string" ? formatWhen(r.at) : "";
  const chosen = plain(r.chosen);
  const rejected = plain(r.rejected);
  return (
    label + "." +
    (chosen ? " Chosen: " + chosen + "." : "") +
    (rejected ? " Not chosen: " + rejected + "." : "") +
    (by ? " Decided by " + by + (when ? ", " + when : "") + "." : when ? " " + when + "." : "")
  );
}
export function receiptsSection(data) {
  const list = data && data.receipts;
  if (!Array.isArray(list)) return null;
  const items = [];
  for (const r of list) {
    if (!isObj(r)) continue;
    const text = receiptLine(r);
    items.push({ text, class: r.class === 3 ? 3 : r.class === 2 ? 2 : 0 });
  }
  if (items.length === 0) return null;
  const total = Number.isInteger(data.receipts_total) ? data.receipts_total : 0;
  return { heading: RECEIPTS_HEADING, items, more: total > items.length ? "Showing the newest " + items.length + " of " + total + "." : null };
}

/**
 * D#749 V4b: the check on the deployed app, for the card. The server sends `verify` only while the post-merge check is on for the item's repository and the
 * item has a row, so a repository without it draws nothing, and switching it off takes the section away on the next refresh. Everything shown is words: a
 * row that has not started reads "Waiting to start" with no reason, a finished row says verified, failed or not verified, and a row that could not be checked
 * says why in a plain sentence for each of the closed reasons (a reason this build does not know gets the general sentence; the code itself is never shown).
 * The method is a badge, the step counts are numbers from the row, and the bug item a failed row filed is a button that opens it.
 */
export const VERIFY_HEADING = "Check on the deployed app";
export const VERIFY_STATUS_WORDS = {
  pending: "Waiting to start.",
  deploying: "Waiting to start.",
  running: "Being checked now.",
  verified: "Verified on the deployed app.",
  failed: "Failed: the deployed app has a problem.",
  unverified: "Not verified: the check could not be made.",
};
export const VERIFY_REASON_SENTENCES = {
  no_browser: "No browser was available to drive, so the app was not checked.",
  chrome_not_connected: "Chrome was not connected on your runner, so the app was not checked.",
  wrong_account: "The browser was signed in as a different account than the one set for checking, so nothing it did counts.",
  sign_in_refused: "The app refused the sign-in for the checking account, so it could not be checked.",
  deploy_failed: "The new version did not deploy, so there was nothing to check.",
  deployment_unreachable: "The deployed app could not be reached, so it was not checked.",
  commit_not_deployed: "The app was still running a different version than this merge, so it was not checked.",
  envelope_rejected: "The tester's answer could not be read, so its result was not trusted.",
  hollow_pass: "The tester said everything passed without showing its work, so the pass does not count.",
  journey_blocked: "A step could not be completed, so the check reached no verdict.",
  journeys_missing: "The tester did not report on every step it was given, so its result was not trusted.",
  run_failed: "The checking run itself failed before it gave an answer.",
  verify_disabled: "Checking was switched off before this one started.",
  account_unverifiable: "The signed-in account could not be confirmed with this browser method, so the result was not trusted.",
  sign_in_expired: "The checking account's saved sign-in ended and was not renewed in time, so the check was not made.",
  no_visible_journeys: "Nothing in this request's checklist is something a browser can check, so only the code checks and reviews covered it.",
};
export const VERIFY_REASON_UNKNOWN = "The check could not be made.";
/**
 * D#749: the closed code the server sends beside an `unverified` reason (`verify.detail`): why the tester's answer was refused, or how the runner ended a check that could not be made.
 * Fixed text; the code itself is never shown, and a code this build does not know draws no line.
 */
export const VERIFY_DETAIL_SENTENCES = {
  too_large: "The answer was too large to read.",
  not_json: "The answer was not in the expected form.",
  bad_shape: "The answer was missing parts it must have.",
  extra_key: "The answer held parts it must not have.",
  duplicate_journey: "The answer reported the same step twice.",
  bad_value: "The answer held a value that is not allowed.",
  unknown_journey: "The answer reported a step it was not given.",
  browser_not_connected: "The runner's browser was not ready when the check was due to start.",
  verify_signin_missing: "The runner's saved sign-in for the checking account is missing or expired. Run fx-runner verify-login on the runner, then Verify again.",
  verify_browser_unavailable: "The runner's test browser did not start, so the tester had no browser to use.",
  verify_answer_missing: "The tester finished without handing in an answer through the browser, so there was nothing to judge.",
  public_repo: "The check did not start because this repository is public, and a runner doesn't run on a public repository.",
  repo_visibility_unknown: "The check did not start because GitHub did not say whether this repository is public or private. Verify again in a few minutes.",
  verified_consent_stale: "The check did not start because this repository's verified-copy consent is out of date. Confirm it in the repository settings, then Verify again.",
  person_step: "A step needs something the checking sign-in is not allowed to do, so a person has to do it.",
  request_not_completed: "A step's request was stopped by the checking browser's own rule or got no answer, so it could not be checked.",
};
export const VERIFY_METHOD_WORDS = {
  chrome_runner: "Chrome on your runner",
  playwright_runner: "Playwright on your runner",
  playwright_sandbox: "Playwright in the sandbox",
};
/**
 * Why a check that has not started is waiting (the server's `verify.hold.reason`, a closed word). Fixed text; the word itself is never shown. A reason this build does not know draws no line,
 * so the card then says only "Waiting to start". The line is drawn only while the row waits: a started or finished check carries no hold.
 */
export const VERIFY_HOLD_SENTENCES = {
  unconfigured: "The check has not started: the spending limits for checking the deployed app are not set up yet.",
  run_over_daily: "The check has not started: the limit for one check is set higher than the daily limit, so none can start until that is changed.",
  daily_cap: "The check has not started: this repository's daily checking budget is used. It starts when the day's budget renews.",
  needs_sign_in: "The check is waiting for a new sign-in of the checking account on the runner. It runs again once the runner has a fresh one.",
};
export const VERIFY_BUG_LABEL = "Open the bug item";
/** D#587 bug 163: the planned PR child's Start button (offered while the server says nothing holds the child back). */
export const CHILD_START_LABEL = "Start this planned PR";
export const CHILD_START_STARTED = "Started. The first run will appear here shortly.";

/** Verify again: drawn in this section only while the server lists `verify_again` among the item's actions (a finished check that ended failed or not verified). */
export const VERIFY_AGAIN_LABEL = "Verify again";
export const VERIFY_AGAIN_NOTE = "Verify again checks the deployed app once more for the same merge. This result stays in the history, and a merge that needed it does not count as a hands-free pass.";
export const VERIFY_AGAIN_STARTED = "Started. The deployed app is being checked again, and this section shows the new result when it is done.";
const criterionNumbers = (list) => (Array.isArray(list) ? list.filter((n) => Number.isInteger(n) && n >= 1 && n <= 30) : []);
const criterionList = (list) => (list.length === 1 ? "criterion " + list[0] : "criteria " + list.join(", "));
/** Which Spec criteria the browser covered and which were left to the code checks (numbers only; the server sends no Spec text). Null when neither list has an entry. */
export function verifyCriteriaLines(criteria) {
  if (!isObj(criteria)) return null;
  const browser = criterionNumbers(criteria.browser);
  const checks = criterionNumbers(criteria.checks);
  if (browser.length === 0 && checks.length === 0) return null;
  return {
    browser: browser.length > 0 ? "Checked in the browser: " + criterionList(browser) + "." : null,
    checks: checks.length > 0 ? "Left to the code checks and reviews: " + criterionList(checks) + "." : null,
  };
}
/**
 * D#749: what each attempt of the check did, journey by journey and step by step (the server's `verify.attempt_detail`, or `GET .../verify-attempts/{n}` for an older
 * attempt). Closed words come from here; the only free text is each step's label and, on the last step of a journey that did not pass, a note. Both are model and page
 * text: they are cut again and drawn as text only, never as markup.
 */
export const VERIFY_JOURNEY_WORDS = { passed: "Passed", failed: "Failed", blocked: "Blocked", unproven: "Not proven", skipped: "Not run", not_judged: "Not judged" };
/** A step is "Recorded" when the tester wrote it down: nothing checked that step on its own, so it is not called passed. Only the stopping or failing step carries a verdict word. */
export const VERIFY_STEP_WORDS = { passed: "Recorded", failed: "Failed", not_passed: "Blocked here", not_reached: "Not reached" };
export const VERIFY_JOURNEY_REASON_WORDS = {
  defect_found: "A problem was found.",
  blocked: "The tester was stopped before finishing this journey.",
  no_evidence: "The tester did not show a page fact, an undo and a reload, so the pass does not count.",
  not_answered: "The tester gave no answer for this one.",
  wrong_account: "Not judged: the account check failed. The browser was signed in as a different account than the checking account, so nothing it recorded is counted.",
  account_unverifiable: "Not judged: the account check could not confirm which account the browser was signed in as, so nothing it recorded is counted.",
};
/** The same closed reasons, said about one step: only the failing and the stopping step carry one. */
export const VERIFY_STEP_REASON_WORDS = { defect_found: "A problem was found on this step.", blocked: "The tester was stopped on this step." };
export const VERIFY_ATTEMPT_LOADING = "Loading this attempt.";
export const VERIFY_ATTEMPT_UNAVAILABLE = "This attempt could not be read.";
export const VERIFY_NO_JOURNEYS = "No steps were recorded for this attempt.";
export const VERIFY_TIMES_NOTE = "Times are for the whole attempt.";
const STEP_LABEL_CAP = 120;
const STEP_NOTE_CAP = 200;
const shortText = (t, cap) => (typeof t === "string" ? t.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, " ").replace(/\s+/g, " ").trim().slice(0, cap) : "");
const yesNo = (b) => (b === true ? "yes" : "no");
function journeyTitle(j) {
  const n = Number.isInteger(j.criterion) && j.criterion >= 1 && j.criterion <= 30 ? j.criterion : null;
  if (j.source === "criterion" && n !== null) return "Criterion " + n;
  if (j.source === "recheck" && n !== null) return "Re-check of criterion " + n;
  if (j.source === "standing") return "Standing check " + shortText(j.id, 40);
  return "Check " + shortText(j.id, 40);
}
/** One attempt for display, or null when the answer is not one this build can draw. */
export function verifyAttemptView(d) {
  if (!isObj(d) || !Number.isInteger(d.attempt) || typeof d.status !== "string" || !Object.hasOwn(VERIFY_STATUS_WORDS, d.status) || !Array.isArray(d.journeys)) return null;
  const journeys = [];
  for (const j of d.journeys.slice(0, 60)) {
    if (!isObj(j) || typeof j.id !== "string" || typeof j.status !== "string" || !Object.hasOwn(VERIFY_JOURNEY_WORDS, j.status)) continue;
    const ev = isObj(j.evidence) ? j.evidence : {};
    const steps = [];
    for (const s of (Array.isArray(j.steps) ? j.steps : []).slice(0, 20)) {
      if (!isObj(s) || typeof s.result !== "string" || !Object.hasOwn(VERIFY_STEP_WORDS, s.result)) continue;
      steps.push({
        index: Number.isInteger(s.index) ? s.index : steps.length + 1,
        label: shortText(s.label, STEP_LABEL_CAP),
        result: s.result,
        resultWord: VERIFY_STEP_WORDS[s.result],
        reason: typeof s.reason === "string" && Object.hasOwn(VERIFY_STEP_REASON_WORDS, s.reason) ? VERIFY_STEP_REASON_WORDS[s.reason] : null,
        note: shortText(s.note, STEP_NOTE_CAP) || null,
      });
    }
    journeys.push({
      id: j.id.slice(0, 40),
      title: journeyTitle(j),
      status: j.status,
      statusWord: VERIFY_JOURNEY_WORDS[j.status],
      reason: typeof j.reason === "string" && Object.hasOwn(VERIFY_JOURNEY_REASON_WORDS, j.reason) ? VERIFY_JOURNEY_REASON_WORDS[j.reason] : null,
      stepsText: (Number.isInteger(j.steps_done) ? j.steps_done : steps.length) + (steps.length === 1 ? " step recorded" : " steps recorded"),
      // A journey that was not judged has no evidence verdict: the three facts are not shown, so they cannot read as a result.
      evidence: j.status === "not_judged" ? [] : ["Page fact seen: " + yesNo(ev.page_fact), "Undo checked: " + yesNo(ev.undo_checked), "Reload checked: " + yesNo(ev.reloaded)],
      steps,
    });
  }
  const times = [typeof d.started_at === "string" ? "Started " + formatWhen(d.started_at) : null, typeof d.finished_at === "string" ? "Finished " + formatWhen(d.finished_at) : null].filter((t) => t);
  const attempts = (Array.isArray(d.attempts) ? d.attempts : [])
    .filter((a) => isObj(a) && Number.isInteger(a.attempt) && typeof a.status === "string" && Object.hasOwn(VERIFY_STATUS_WORDS, a.status))
    .slice(-20)
    .map((a) => ({ n: a.attempt, label: "Attempt " + a.attempt + ": " + VERIFY_STATUS_WORDS[a.status].replace(/\.$/, "") }));
  return { attempt: d.attempt, title: "Attempt " + d.attempt, times: times.length > 0 ? times.join(". ") + ". " + VERIFY_TIMES_NOTE : null, journeys, attempts };
}
const countOf = (n) => (Number.isInteger(n) && n >= 0 ? n : null);
/** Bug 176: the server's own fixed sentence from a `{ sentence }` object (`verify.waits_for`, `waits_for_sibling`, `with_sibling`), shown as given; anything else draws nothing. */
export function verifyOwnSentence(o) {
  return isObj(o) && typeof o.sentence === "string" && o.sentence.trim() !== "" && o.sentence.length <= 300 ? o.sentence : null;
}
export function verifySection(data) {
  const v = data && data.verify;
  if (!isObj(v) || typeof v.status !== "string" || !Object.hasOwn(VERIFY_STATUS_WORDS, v.status)) return null;
  const held = v.status === "pending" || v.status === "deploying";
  const finished = v.status === "verified" || v.status === "failed";
  const total = isObj(v.journeys) ? countOf(v.journeys.total) : null;
  const passed = isObj(v.journeys) ? countOf(v.journeys.passed) : null;
  const failed = isObj(v.journeys) ? countOf(v.journeys.failed) : null;
  const counts = finished && total !== null && passed !== null && failed !== null ? passed + " of " + total + " steps passed" + (failed > 0 ? ", " + failed + " failed" : "") + "." : null;
  const reason = v.status === "unverified" ? (typeof v.reason === "string" && Object.hasOwn(VERIFY_REASON_SENTENCES, v.reason) ? VERIFY_REASON_SENTENCES[v.reason] : VERIFY_REASON_UNKNOWN) : null;
  const when = !held && typeof v.at === "string" ? formatWhen(v.at) : "";
  const holdWhy = held && isObj(v.hold) && typeof v.hold.reason === "string" && Object.hasOwn(VERIFY_HOLD_SENTENCES, v.hold.reason) ? VERIFY_HOLD_SENTENCES[v.hold.reason] : null;
  const holdWhen = holdWhy !== null && typeof v.hold.since === "string" ? formatWhen(v.hold.since) : "";
  // A waiting row says what it waits for in the server's sentence instead of the bare "Waiting to start."; a row folded into a sibling's check says so beside the shared verdict.
  const waitsFor = held ? (verifyOwnSentence(v.waits_for) ?? verifyOwnSentence(v.waits_for_sibling)) : null;
  return {
    heading: VERIFY_HEADING,
    status: held ? "waiting" : v.status,
    text: waitsFor !== null ? waitsFor : VERIFY_STATUS_WORDS[v.status] + (when !== "" ? " " + when + "." : ""),
    together: verifyOwnSentence(v.with_sibling),
    reason,
    detail: v.status === "unverified" && typeof v.detail === "string" && Object.hasOwn(VERIFY_DETAIL_SENTENCES, v.detail) ? VERIFY_DETAIL_SENTENCES[v.detail] : null,
    hold: holdWhy === null ? null : holdWhy + (holdWhen !== "" ? " Waiting since " + holdWhen + "." : ""),
    counts,
    method: !held && typeof v.method === "string" && Object.hasOwn(VERIFY_METHOD_WORDS, v.method) ? { id: v.method, label: VERIFY_METHOD_WORDS[v.method] } : null,
    criteria: verifyCriteriaLines(v.criteria),
    account: v.account === "matched" ? "Signed in as the account set for checking." : null,
    attempt: verifyAttemptView(v.attempt_detail),
    bugItemId: v.status === "failed" && typeof v.bug_item_id === "string" && ITEM_ID.test(v.bug_item_id) ? v.bug_item_id.toLowerCase() : null,
    // The server decides (its list of actions); this only checks the status is one the button belongs to.
    again: (v.status === "failed" || v.status === "unverified") && Array.isArray(data.actions) && data.actions.includes("verify_again"),
  };
}

/**
 * D#7 DP7-2f: the Reverse control. `GET /work-items/{id}/receipts` (any member) says per receipt what it costs to reverse and where a reversal stands; every
 * line below is the server's own fixed sentence (`deadline_text`, `price_text`, the reversal's `text`) or one of the words here. A reversal is never undone:
 * "Reversed" has no control. A failed reversal is shown with its reason; it has a "Try again" control only where the server says `can_retry` (a failed re-run
 * or revert the worker will not retry by itself), and that retry reuses the same reversal (D#7 DP7-2g). A receipt that reverses another names it
 * (the server says `removed item` when the original is gone). Nothing blank, `null` or a code reaches the screen.
 */
export const REVERSE_WORDS = {
  control: "Reverse",
  confirm: "Confirm reversal",
  raised: "New estimate.",
  review: "Review new estimate",
  confirmEstimate: "Confirm the estimate",
  retry: "Try again",
  cancel: "Cancel",
  reversed: "Reversed.",
  failed: "Reversal failed.",
  refusedGeneric: "This decision cannot be reversed.",
  openGeneric: "This decision can be reversed.",
  askAgain: "To change course, ask for the work again.",
  stateUnknown: "A reversal is on record for this decision.",
  reversalOf: "Reverses",
  removed: "removed item",
  spent: "Nothing is spent until you confirm.",
  needsYouPointer: "A question is waiting for you in Needs you.",
};
const REVERSAL_STATES = new Set(["pending", "awaiting_confirm", "running", "done", "failed"]);
export const RX_REFUSALS = {
  forbidden: "Only an owner or an admin can reverse a decision.",
  insufficient_role: "Only an owner or an admin can reverse a decision.",
  not_reversible: "This decision cannot be reversed. To change course, ask for the work again.",
  reversal_unavailable: "Reversals are not available right now, so nothing was changed. Try again later.",
  estimate_changed: "The estimate changed while you were deciding, so nothing was spent. Check the figure shown before you go on.",
  not_found: "This decision isn't there any more, so nothing was changed. The list has been refreshed.",
};
/** What a failed Try again says. A member sees the owner-or-admin sentence; anything not named here falls back to the shared sentences. */
export const RX_RETRY_REFUSALS = {
  forbidden: "Only an owner or an admin can retry a reversal.",
  insufficient_role: "Only an owner or an admin can retry a reversal.",
  not_retryable: "This reversal can't be tried again from here. The list has been refreshed.",
};
export const rxRetryRefusal = (e) => (e && typeof e.code === "string" && Object.hasOwn(RX_RETRY_REFUSALS, e.code) ? RX_RETRY_REFUSALS[e.code] : rxRefusal(e));
export const rxRefusal = (e) => (e && typeof e.code === "string" && has(RX_REFUSALS, e.code) ? RX_REFUSALS[e.code] : refusalSentence(e));
export const rxMoney = (usd) => (Number.isFinite(usd) ? "$" + usd.toFixed(2) : "");
export const confirmPrompt = (usd) => "A fresh build would use about " + rxMoney(usd) + " of your model spend. " + REVERSE_WORDS.spent;

/** D#7 part 1 of 2: the review control is final -- there is no unmark, so its only words are the press and the past-tense line, never a toggle. */
export const REVIEW_WORDS = {
  control: "Mark reviewed",
  fallbackName: "a team member",
  failed: "Couldn't mark this reviewed. Try again.",
};

/** "Reviewed by <name>, <when>." A blank or missing name falls back to fixed words; a missing or unparseable time just drops the clause. */
function reviewedLine(r) {
  const name = plain(r.reviewed_by_name) || REVIEW_WORDS.fallbackName;
  const when = typeof r.reviewed_at === "string" ? formatWhen(r.reviewed_at) : "";
  return "Reviewed by " + name + (when ? ", " + when : "") + ".";
}

export function reversalRows(data) {
  const list = data && data.receipts;
  if (!Array.isArray(list)) return null;
  const items = [];
  for (const r of list) {
    if (!isObj(r)) continue;
    const it = {
      id: plain(r.id), text: receiptLine(r), class: r.class === 3 ? 3 : r.class === 2 ? 2 : 0, struck: false, state: "none", hint: "", action: null, targetId: "", figure: null,
      // D#7 part 1 of 2: the server's own decision, ignoring the free-reversal deadline; the reviewed line always wins over the control when a reviewed_at is present.
      canReview: r.can_review === true,
      reviewed: typeof r.reviewed_at === "string" && r.reviewed_at !== "" ? reviewedLine(r) : "",
    };
    const rv = isObj(r.reversal) ? r.reversal : null;
    const rvText = rv ? plain(rv.text) : "";
    if (typeof r.reverses_receipt_id === "string" && r.reverses_receipt_id !== "") {
      it.state = "reversal";
      it.hint = REVERSE_WORDS.reversalOf + " " + (plain(r.reverses_text) || REVERSE_WORDS.removed) + ".";
    } else if (rv) {
      const st = REVERSAL_STATES.has(rv.state) ? rv.state : "unknown";
      it.state = st;
      if (st === "done" && rv.pr_state === "closed_unmerged" && rvText) {
        // D#7 DP7-2h: the revert was closed unmerged, so nothing was reversed: the server's sentence stands alone and the row is not struck through.
        it.hint = rvText;
      } else if (st === "done") {
        it.struck = true;
        it.hint = REVERSE_WORDS.reversed + (rvText ? " " + rvText : "");
      } else if (st === "failed") {
        it.hint = REVERSE_WORDS.failed + (rvText ? " " + rvText : "");
        if (rv.can_retry === true && plain(rv.id)) {
          it.action = "retry";
          it.targetId = plain(rv.id);
        }
      }
      else it.hint = rvText || REVERSE_WORDS.stateUnknown;
      if (st === "awaiting_confirm" && Number.isFinite(rv.estimate_usd) && plain(rv.id)) {
        it.action = "confirm";
        it.targetId = plain(rv.id);
        it.figure = rv.estimate_usd;
        it.hint = confirmPrompt(rv.estimate_usd);
      }
    } else if (r.can_reverse === true) {
      it.state = "open";
      it.action = "reverse";
      const free = r.price_kind === "free_until";
      it.hint = (free ? plain(r.deadline_text) : plain(r.price_text)) || plain(r.price_text) || plain(r.deadline_text) || REVERSE_WORDS.openGeneric;
      if (r.price_kind === "estimate" && Number.isFinite(r.price_usd)) it.figure = r.price_usd;
    } else {
      it.state = "refused";
      it.hint = (plain(r.price_text) || REVERSE_WORDS.refusedGeneric) + " " + REVERSE_WORDS.askAgain;
    }
    items.push(it);
  }
  if (items.length === 0) return null;
  const total = Number.isInteger(data.total) ? data.total : 0;
  return { heading: RECEIPTS_HEADING, items, more: total > items.length ? "Showing the newest " + items.length + " of " + total + "." : null };
}

/** The sentence after a reverse or confirm call answered: the route's own fixed words, or ours if they are missing. */
export function outcomeNote(o) {
  const msg = isObj(o) ? plain(o.message) : "";
  const needsAsk = isObj(o) && o.status === "needs_ask";
  return { text: msg || (needsAsk ? REVERSE_WORDS.needsYouPointer : "Reversal recorded."), needsYou: needsAsk };
}

/** A split parent's card: how many planned PRs have started, and how many have not and why (the server's own sentences). Empty for any other item. */
export function splitChildrenLines(data) {
  const c = data && data.split_children;
  if (!c || !Number.isInteger(c.planned) || c.planned < 2) return [];
  const lines = ["This Spec is built as " + c.planned + " separate planned pull requests. This card is not built itself."];
  if (!(c.made > 0)) return lines;
  lines.push(c.started + " of " + c.planned + " planned pull requests have started.");
  for (const g of Array.isArray(c.held) ? c.held : []) {
    if (g && g.count > 0) lines.push(g.count + " not started" + (typeof g.sentence === "string" && g.sentence ? ": " + g.sentence : "."));
  }
  if (c.closed > 0) lines.push(c.closed + " closed without merging.");
  if (c.planned > c.made) lines.push(c.planned - c.made + " not made into items yet.");
  return lines;
}

/**
 * D#483 S5-b2c-2: why a planned PR child does not start yet, for its card. The server derives `child_launch` on each read (nothing is stored on it, so it clears when
 * the thing it names clears) and sends it only for a child that has not started, with a fixed sentence. `code` and `sentence` are null when the child may start and only
 * the `warning` (it waits on a sibling; a person may still start it) is left. The line shows the sentence as sent; a missing or blank sentence shows nothing, and a code
 * never reaches the screen.
 */
export function childLaunchLine(data) {
  const c = data && data.child_launch;
  if (!isObj(c)) return null;
  const sentence = typeof c.sentence === "string" ? c.sentence.trim() : "";
  const w = isObj(c.warning) && typeof c.warning.sentence === "string" ? c.warning.sentence.trim() : "";
  const st = isObj(c.start) && typeof c.start.work_item_id === "string" && typeof c.start.key === "string" ? { workItemId: c.start.work_item_id, key: c.start.key } : null;
  // D#587 bug 163: "start" is offered only with a target for the sub-item approve route.
  const offers = c.offers === "close" || c.offers === "parent" ? c.offers : c.offers === "start" && st !== null ? "start" : null;
  if (sentence === "" && w === "" && offers !== "start") return null;
  return { blocked: sentence !== "" && offers !== "start", text: sentence !== "" ? sentence : "", warning: w, offers, start: offers === "start" ? st : null };
}

/**
 * The gate reasons that leave only a person's press on Merge. A copy of packages/core/src/work-items/mergeReadiness.ts (a core test pins the two equal).
 * An answer with no reasons, or only these, is ready; any other reason, a code this list does not know included, still blocks the merge.
 */
export const PERSON_MERGES_REASONS = [
  "auto_merge_not_allowed",
  "public_repo_clamp",
  "human_merge_only",
  "local_review_not_enabled",
  "local_reviews_passed_advisory",
  "runner_merge_unavailable",
  "runner_merge_timeout",
  "runner_merge_failed",
  "runner_report_mismatch",
  "public_branch_person_managed",
  "review_round_cap",
  "review_compute_cap",
  "private_paths_left",
];

/** One fixed sentence per blocking gate reason. Only the cloud's own words: never model text, GitHub text or a raw code. */
export const BLOCKING_SENTENCES = {
  public_pr_not_open: "The public pull request isn't open yet",
  pr_draft: "The pull request is a draft",
  ci_not_green: "Checks haven't passed yet",
  repo_ci_missing: "The repository has no checks of its own yet",
  no_branch_protection: "The base branch has no protection rules yet",
  head_sha_malformed: "The pull request's latest commit could not be read",
  run_timestamp_invalid: "A review has an invalid time, so it can't be counted yet",
  public_head_unrecorded: "The public pull request's latest commit isn't the one the platform pushed",
  public_head_not_reviewed: "The public pull request doesn't hold exactly what was reviewed",
  gate1_status_foreign: "The public pull request's Gate 1 check wasn't posted by the platform",
  stacked_on_open_pr: "It builds on a pull request that hasn't merged yet",
  merge_call_refused: "GitHub refused the merge",
  pr_author_untrusted: "Opened by someone outside the repository's admins and maintainers",
  pr_author_unverified: "Couldn't check who opened the pull request",
  merge_conflict: "The pull request has a merge conflict",
  conflict_round_running: "A merge-conflict fix round is running.",
  branch_behind: "The branch is behind its base branch",
  branch_protection_refused: "Branch protection refused the merge",
  merge_queue_waiting: "The pull request is waiting in the merge queue",
  ordered_resource_out_of_order: "Another change has to merge before this one",
  merge_repo_busy: "Another merge on this repository is finishing; this one goes next.",
  ordered_resource_unreadable: "Couldn't check the order of this repository's migrations",
  ordered_resource_path_too_long: "A file path is too long to check the order of this repository's migrations",
  overlap_unreviewed: "Files it changes were also changed on the base branch after its last review",
  runner_ordered_unsupported: "Update the runner on your machine so it can check migration order.",
  overlap_facts_missing: "Your runner sent no facts to update this change from the base branch. Update the runner, or use Request changes",
  renumber_out_of_scope: "The automatic renumber changed more than the numbered files, so a person needs to look at it",
  merge_dependency_closed: "The pull request it builds on was closed without merging",
  history_rewritten: "The branch history was rewritten after review",
  pairing_changed: "The public repository's pairing changed",
  no_pull_request: "There is no pull request on record to merge",
  go_not_applicable: "The merge could not go through your runner",
  // D#694 B7-1: the repository merges through GitHub's merge queue and the runner on this machine is too old to use it. Nothing was issued.
  runner_update_required: "Update the runner on your machine so it can use this repository's merge queue.",
};
export const REVIEW_BLOCK_SENTENCE = "A required review hasn't passed on the latest commit";
export const UNKNOWN_BLOCK_SENTENCE = "Something still blocks the merge";
export const PUBLIC_REFUSED_SENTENCE = "The public change was refused, so there is no pull request to merge";

/** D#519 MQ5-c1: a value drawn into a field-filled sentence must have the shape of a branch name, a resource name or a key. Anything else counts as missing. */
const FILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
const fillName = (v) => (typeof v === "string" && FILL_NAME.test(v) && v !== "null" && v !== "undefined" ? v : null);
const fillCount = (v, min) => (Number.isInteger(v) && v >= min ? v : null);

/**
 * D#519 MQ5-c1: the section 5 sentences that name a value. Each takes the item's `queue_wait` and answers the filled sentence, or null when a field it needs is missing,
 * blank or of the wrong shape, and the caller then shows the code's fixed sentence from BLOCKING_SENTENCES. Values are only ever joined into a string, which is drawn as a text node.
 * `history_rewritten` names nothing, so its sentence is always the same.
 */
export const FIELD_SENTENCES = Object.freeze({
  merge_queue_waiting: (q) => (fillCount(q.ahead, 1) === null ? null : `Waiting to merge: ${q.ahead} ahead of it in this repo's queue.`),
  branch_behind: (q) => (fillName(q.branch) === null ? null : `This pull request kept falling behind ${q.branch}. Update it or merge it by hand.`),
  branch_protection_refused: (q) => (fillName(q.branch) === null ? null : `${q.branch}'s protection rules refused the merge. Check the rules in GitHub or merge it by hand.`),
  ordered_resource_out_of_order: (q) => (["resource", "key", "main_key", "branch"].some((k) => fillName(q[k]) === null) ? null : orderedResourceSentence({ resource: q.resource, key: q.key, mainKey: q.main_key, branch: q.branch })),
  merge_dependency_closed: (q) => (fillCount(q.parent_pr, 1) === null ? null : `The pull request this one builds on (#${q.parent_pr}) was closed without merging.`),
  history_rewritten: () => "This branch's history was rewritten, so its reviews no longer apply.",
});

/** The banner's detail: the sentence with its closing stop. The section 5 sentences already end in one; the older fixed ones are pinned to get one added. */
const bannerDetail = (sentence) => (Object.values(BLOCKING_SENTENCES).includes(sentence) || !sentence.endsWith(".") ? sentence + "." : sentence);

/** The one sentence for a blocking reason code. `queueWait` is the activity response's `queue_wait`; it fills the section 5 sentences, and without it (or with a bad field) the code's fixed sentence is shown. */
export function blockingSentence(code, queueWait) {
  if (Object.hasOwn(FIELD_SENTENCES, code)) {
    const filled = FIELD_SENTENCES[code](isObj(queueWait) ? queueWait : {});
    if (filled !== null) return filled;
  }
  if (Object.hasOwn(BLOCKING_SENTENCES, code)) return BLOCKING_SENTENCES[code];
  if (/^stacked_on_pr_/.test(String(code))) return BLOCKING_SENTENCES.stacked_on_open_pr;
  if (/^(missing_run|run_not_succeeded|run_not_production|runner_not_trusted|verdict_not_pass)_/.test(String(code))) return REVIEW_BLOCK_SENTENCE;
  return UNKNOWN_BLOCK_SENTENCE;
}

/**
 * D#519 MQ5-a: the sentence for a pull request the ordered-resource check stopped, filled from the structured fields of the stop only (the resource, the key it adds,
 * the default branch's highest key and the branch). A field that is missing or blank gives the fixed code sentence instead, never "null" or "undefined".
 */
export function orderedResourceSentence(fields) {
  const f = isObj(fields) ? fields : {};
  const named = (v) => typeof v === "string" && v.trim() !== "" && v !== "null" && v !== "undefined";
  if (!named(f.resource) || !named(f.key) || !named(f.mainKey) || !named(f.branch)) return BLOCKING_SENTENCES.ordered_resource_out_of_order;
  return `${f.resource} ${f.key} must come after ${f.branch}'s latest (${f.mainKey}).`;
}

/** The place of the newest gate answer "a person decides" among the steps (oldest first), or -1 when there is none. */
function newestGateIndex(steps) {
  for (let i = steps.length - 1; i >= 0; i--) if (isObj(steps[i]) && steps[i].result === "ready_human_merges") return i;
  return -1;
}

/** The reasons of the newest gate answer "a person decides" among the steps, or null when no step carries one. */
function newestGateReasons(data) {
  // Live bug 138: the stored merge-gate fact (the server's `merge_gate_stop`) is the gate's own answer; the steps are run-action outcomes, which an advance never fills with it.
  if (isObj(data.merge_gate_stop) && Array.isArray(data.merge_gate_stop.reasons)) return data.merge_gate_stop.reasons.filter((r) => typeof r === "string");
  const steps = Array.isArray(data.steps) ? data.steps : [];
  const i = newestGateIndex(steps);
  if (i < 0) return null;
  return Array.isArray(steps[i].reasons) ? steps[i].reasons.filter((r) => typeof r === "string") : [];
}

/**
 * D#519 MQ5-c2: the queue chip, from the item's `queue_wait.ahead` on each read (never stored). First in line has nobody ahead, so it reads with the code's own fixed sentence
 * and never "0 ahead". Null when the item has no waiting entry or `ahead` is not a count.
 */
export function queueChip(data) {
  const q = data && isObj(data.queue_wait) ? data.queue_wait : null;
  if (q === null || !Number.isInteger(q.ahead) || q.ahead < 0) return null;
  return { ahead: q.ahead, text: q.ahead === 0 ? BLOCKING_SENTENCES.merge_queue_waiting + "." : FIELD_SENTENCES.merge_queue_waiting(q) };
}

/**
 * Why the merge is not a person's to press yet, as one fixed sentence, or null when it is. A paired item whose public change is refused or has no public pull
 * request is never ready, whatever the gate's reasons. Otherwise the newest gate answer must hold no reasons, or only "a person presses merge" ones; the public
 * pull request not being open is named before the rest, because the other reasons are about a pull request that is not there.
 */
export function mergeBlockSentence(data) {
  const p = data && data.public_change;
  if (isObj(p)) {
    if (p.state === "refused") return PUBLIC_REFUSED_SENTENCE;
    if (!(Number.isInteger(p.pr_number) && p.pr_number >= 1)) return BLOCKING_SENTENCES.public_pr_not_open;
  }
  const reasons = newestGateReasons(data);
  if (reasons === null) return null;
  const blocking = reasons.filter((r) => !PERSON_MERGES_REASONS.includes(r));
  if (blocking.length === 0) return null;
  return blockingSentence(blocking.includes("public_pr_not_open") ? "public_pr_not_open" : blocking[0], data.queue_wait);
}

/** D#694 B6-3: the label and subtitle of an item waiting in GitHub's merge queue (a core test pins both to packages/core/src/work-items/mergeReadiness.ts). */
export const QUEUED_TO_MERGE_LABEL = "Queued to merge";
export const QUEUED_TO_MERGE_SUBTITLE = "Waiting for GitHub's merge queue to build and merge it";

/**
 * Whether the item waits in GitHub's merge queue, from the server's derived `merge_queue` (the same function the ready-to-merge list, Inbox and the stalled list use), never from the
 * newest step result: a removal writes no step, so the steps alone would go on saying "Queued to merge". Never true without a pull request link.
 */
export function queuedToMerge(data) {
  const q = data && isObj(data.merge_queue) ? data.merge_queue : null;
  return q !== null && q.state === "queued" && pullUrl(data) !== null;
}

/**
 * D#694 B6-5: the card's merge-queue line. Every sentence is fixed text in this one table; the only record text is a removal reason, a plain code from the server that is
 * spelled out as words and drawn as a text node. Nothing here ever prints null, undefined or an empty reason.
 */
export const QUEUE_SENTENCES = Object.freeze({
  queued: "In GitHub's merge queue",
  removed_you: "Removed from the merge queue by you",
  removed_person: "Removed from the merge queue by a person on GitHub",
  removed_by_host: "GitHub removed it from the merge queue",
  reconciled: "GitHub's merge queue no longer lists it (found on a later check)",
  head_moved: "Waiting for review of the new commit",
  no_answer: "GitHub hasn't said where this pull request is in the merge queue for 6 hours, so a person needs to look at it.",
});
const RECONCILED_CODE = "not_in_queue_reconciled";
/** D#694 B7-2: shown under a removal by the host whose reason code is a timeout (queue entries that never got checks). Display only. */
export const QUEUE_TIMEOUT_HINT = "If this repeats, check that your CI runs on `merge_group`.";

/** A server instant in the VIEWER's zone (`timeZone` undefined: the browser's own; a test passes one); "" for a missing or malformed instant. */
export function zoneTime(iso, timeZone) {
  const t = typeof iso === "string" ? new Date(iso) : null;
  return t === null || Number.isNaN(t.getTime()) ? "" : t.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short", ...(timeZone === undefined ? {} : { timeZone }) });
}

/** The line for the item's `merge_queue`, or null when there is nothing to say. */
export function queueLine(data, timeZone) {
  const q = data && isObj(data.merge_queue) ? data.merge_queue : null;
  if (q === null) return null;
  const when = zoneTime(q.at, timeZone);
  const at = when === "" ? "" : " at " + when;
  if (q.state === "queued") return { kind: "queued", text: QUEUE_SENTENCES.queued + (Number.isInteger(q.position) && q.position >= 1 ? ", position " + q.position : "") + " since" + (when === "" ? " a moment ago" : " " + when) + "." };
  if (q.state === "no_answer") return { kind: "no_answer", text: QUEUE_SENTENCES.no_answer };
  if (q.state === "not_in_queue") return { kind: "head_moved", text: QUEUE_SENTENCES.head_moved + "." };
  if (q.state !== "removed") return null;
  const reason = typeof q.reason === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(q.reason) ? q.reason : "";
  if (q.removed_by === "you") return { kind: "removed_you", text: QUEUE_SENTENCES.removed_you + at + "." };
  if (q.removed_by === "person") return { kind: "removed_person", text: QUEUE_SENTENCES.removed_person + at + "." };
  if (reason === RECONCILED_CODE) return { kind: "reconciled", text: QUEUE_SENTENCES.reconciled + at + "." };
  return { kind: "removed_by_host", text: QUEUE_SENTENCES.removed_by_host + at + (reason === "" ? "" : ": " + reason.replace(/_/g, " ")) + ".", ...(/timeout|timed_out/.test(reason) ? { hint: QUEUE_TIMEOUT_HINT } : {}) };
}

/** D#519 MQ4-d: the words for a merge-conflict fix round. Fixed text; only structured fields (a branch name, repository paths, two counts) fill the braces. A run's summary never does. */
export const CONFLICT_SENTENCES = Object.freeze({
  running: (b, k, max) => "Resolving a conflict with " + b + ": fix attempt " + k + " of " + max + " is running.",
  renumbering: (b, k, max) => "Renumbering its new files to follow " + b + ": attempt " + k + " of " + max + " is running.",
  // D#483 S5-j2e-RUNNER: a runner's merge held for an overlap with the base branch; the round merges it in, then the merge is reviewed.
  updating: (b, k, max) => "Updating from " + b + ": round " + k + " of " + max + " is running. Files this change shares with it changed after the last review.",
  reviewing: (b, k, max) => "Reviewing the merge of " + b + ": round " + k + " of " + max + ".",
  attempts_spent: (b, f, k) => "It conflicts with " + b + f + ". We tried " + (k === 1 ? "once" : k + " times") + ", so a person needs to resolve it.",
  foreign_commits: (b, f) => "It conflicts with " + b + (f === "" ? ", and some files have commits we didn't write" : f + ", and these files have commits we didn't write") + ", so a person needs to resolve it.",
  direct: (b) => "It conflicts with " + b + ". Automatic conflict fixes don't run for this repository yet, so a person needs to resolve it.",
});
export const CONFLICT_FILES_SHOWN = 10;
export const CONFLICT_NO_BRANCH = "its target branch";
const posInt = (n) => Number.isInteger(n) && n >= 1;

/** The conflicted paths as " in a, b and 3 more" (at most 10 named), or "" when there are none to name: no empty value ever reaches the screen. */
function conflictFilesText(files) {
  const list = (Array.isArray(files) ? files : []).filter((f) => typeof f === "string" && f.trim() !== "");
  if (list.length === 0) return "";
  const named = list.slice(0, CONFLICT_FILES_SHOWN).join(", ");
  return " in " + (list.length > CONFLICT_FILES_SHOWN ? named + " and " + (list.length - CONFLICT_FILES_SHOWN) + " more" : named);
}

/** The line for a running fix round or a stop at a merge conflict, derived by the server on this read, or null when there is nothing to say. */
export function conflictLine(data) {
  const round = data && isObj(data.conflict_round) ? data.conflict_round : null;
  const stop = data && isObj(data.conflict_stop) ? data.conflict_stop : null;
  const branch = (o) => (typeof o.base_ref === "string" && o.base_ref.trim() !== "" ? o.base_ref : CONFLICT_NO_BRANCH);
  const roundWords = { renumber: CONFLICT_SENTENCES.renumbering, overlap: CONFLICT_SENTENCES.updating, overlap_review: CONFLICT_SENTENCES.reviewing };
  if (round !== null && round.running === true && posInt(round.attempt) && posInt(round.of)) return { kind: "running", text: (Object.hasOwn(roundWords, round.kind) ? roundWords[round.kind] : CONFLICT_SENTENCES.running)(branch(round), round.attempt, round.of) };
  if (stop === null) return null;
  if (stop.kind === "attempts_spent" && posInt(stop.attempts)) return { kind: "attempts_spent", text: CONFLICT_SENTENCES.attempts_spent(branch(stop), conflictFilesText(stop.files), stop.attempts) };
  if (stop.kind === "foreign_commits") return { kind: "foreign_commits", text: CONFLICT_SENTENCES.foreign_commits(branch(stop), conflictFilesText(stop.files)) };
  if (stop.kind === "direct") return { kind: "direct", text: CONFLICT_SENTENCES.direct(branch(stop)) };
  return null;
}

/**
 * D#598 P3c: a queued stacked child's line, from the server's derived `stacked_wait`. Fixed text; the only value filled in is the parent's number, taken from the integer field
 * `parent_pr` and from nothing a model wrote. Without a valid number the clause reads "its parent pull request". Never prints null, undefined or NaN.
 */
export const STACKED_SENTENCES = Object.freeze({
  waiting: (p) => "Waiting for " + p + " to merge.",
  moving: (p) => cap(p) + " merged. This pull request now goes to the main branch.",
  conflict: (p) => "Conflict after " + p + " merged: a fix round is running.",
  parent_closed: (p) => cap(p) + " was closed without merging, so this pull request can't merge as it is. A person needs to decide.",
  retarget_failed: () => "We couldn't move this pull request onto the main branch, so a person needs to do it.",
});
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
export function stackedLine(data) {
  const w = data && isObj(data.stacked_wait) ? data.stacked_wait : null;
  if (w === null || !Object.prototype.hasOwnProperty.call(STACKED_SENTENCES, w.state)) return null;
  const parent = Number.isInteger(w.parent_pr) && w.parent_pr >= 1 ? "#" + w.parent_pr : "its parent pull request";
  return { kind: w.state, text: STACKED_SENTENCES[w.state](parent) };
}

/**
 * A merge in the repository may have left this pull request conflicting with its base: the server's derived `sibling_conflict.after_pr` is the merged pull request's number
 * (present only while the sibling wake is the item's newest waiting fact). One fixed sentence; the only value filled in is that integer, from the field and from nothing a
 * model wrote. No valid number, no line: never "#undefined".
 */
export const SIBLING_CONFLICT_SENTENCE = (n) => "Conflicts with main after #" + n + " merged.";
export function siblingConflictLine(data) {
  const s = data && isObj(data.sibling_conflict) ? data.sibling_conflict : null;
  if (s === null || !Number.isInteger(s.after_pr) || s.after_pr < 1) return null;
  return { text: SIBLING_CONFLICT_SENTENCE(s.after_pr) };
}

/**
 * Live bug 138: the gate reasons that no later step of the pipeline clears, so a person has to merge: the public pull request holds a commit the platform did not push, or not what was reviewed.
 * (The cloud will not record such a head for itself: the stamp is what binds the public branch to the platform's own push.)
 */
export const PERSON_MUST_MERGE_REASONS = ["public_head_unrecorded", "public_head_not_reviewed"];

/**
 * The stop that needs a person's merge, from the stored gate fact: `{ why, detail, note, url }`, or null when the gate's newest answer is not one. `why` is the reason in words, `detail` the banner's
 * sentence, `note` the sentence under the Check the merge button, `url` the public pull request on GitHub (else the item's own pull request). Fixed words only; never "auto-merge".
 */
export function personMergeStop(data) {
  if (!data || data.stage !== "review_passed" || queuedToMerge(data)) return null;
  const blocked = mergeBlockSentence(data);
  if (blocked === null || !PERSON_MUST_MERGE_REASONS.some((r) => BLOCKING_SENTENCES[r] === blocked)) return null;
  const why = blocked.charAt(0).toLowerCase() + blocked.slice(1);
  const pub = publicChangeView(data);
  return {
    why,
    detail: "The cloud won't merge this itself, so a person has to: " + why + ". Open the pull request on GitHub, check it, and merge it there.",
    note: "The merge check finished. A person has to merge this on GitHub: " + why + ".",
    url: pub !== null && pub.prUrl !== null ? pub.prUrl : pullUrl(data),
  };
}

/** The "Ready to merge" banner, only at review_passed, with the repo's real auto-merge setting. When something still blocks the merge it says what, in fixed words, and offers no link. */
export function readyBanner(data) {
  if (!data || data.stage !== "review_passed") return null;
  // D#694 B6-3: waiting in GitHub's merge queue is not "ready for you to merge": nothing is left for a person to press.
  if (queuedToMerge(data)) return { blocked: false, queued: true, title: QUEUED_TO_MERGE_LABEL, detail: QUEUED_TO_MERGE_SUBTITLE, autoMerge: false, autoMergeText: "", url: pullUrl(data) };
  const stop = personMergeStop(data);
  if (stop !== null) return { blocked: true, personMerges: true, title: "A person needs to merge this", detail: stop.detail, autoMerge: false, autoMergeText: "", url: stop.url };
  const blocked = mergeBlockSentence(data);
  // The server's sentence for a paired change that leaves private-only work behind (`private_hold`). It replaces "Ready to merge", and joins whatever else still blocks.
  const hold = isObj(data.private_hold) && typeof data.private_hold.sentence === "string" ? data.private_hold.sentence : "";
  if (blocked !== null) return { blocked: true, title: "Not ready to merge yet", detail: bannerDetail(blocked) + (hold === "" ? "" : " " + hold), autoMerge: false, autoMergeText: "", url: null };
  if (hold !== "") {
    const pub = publicChangeView(data);
    return { blocked: true, personMerges: true, title: "A person needs to finish this", detail: hold, autoMerge: false, autoMergeText: "", url: pub !== null && pub.prUrl !== null ? pub.prUrl : pullUrl(data) };
  }
  return {
    blocked: false,
    title: "Ready to merge",
    detail: "Every required reviewer passed.",
    autoMerge: data.auto_merge === true,
    autoMergeText: data.auto_merge === true ? "Auto-merge is on for this repo: it merges once the merge gate and CI are green." : "Auto-merge is off for this repo: a person merges the pull request on GitHub.",
    url: pullUrl(data),
  };
}

const SLOT_CAUSE_WORDS = {
  memory: "memory is short",
  cpu: "the CPU is busy",
  disk: "disk space is low",
  paused: "the runner is paused",
  ceiling: "the runner is at its job limit",
  usage_limit: "the Claude usage limit is reached",
};

/**
 * "Waiting for your runner: Code reviewer, Acceptance tester (memory is short)": the runner runs not yet claimed, with the cause the runner gave for a
 * full slot, else the cloud's own sentence for why they wait. `views` are the runs' views and `raw` the matching wire runs.
 */
export function waitingLine(views, raw) {
  const roles = views.map((v) => v.role).join(", ");
  const causes = new Set();
  const sentences = new Set();
  for (const run of raw) {
    const wait = isObj(run.wait) ? run.wait : null;
    if (!wait) continue;
    if (typeof wait.limited_by === "string" && Object.hasOwn(SLOT_CAUSE_WORDS, wait.limited_by)) causes.add(SLOT_CAUSE_WORDS[wait.limited_by]);
    else if (typeof wait.text === "string" && wait.text !== "") sentences.add(wait.text);
  }
  const why = causes.size ? " (" + [...causes].join("; ") + ")" : sentences.size ? " · " + [...sentences].join("; ") : "";
  return "Waiting for your runner: " + roles + why;
}

/** Everything the panel draws, from one response. */
export function buildInsight(data, timeZone) {
  const runs = (Array.isArray(data.runs) ? data.runs : []).map((r) => runView(r));
  // The context button's accessible name is unique per run: runs of one role (a build and its fix rounds) are told apart by their place among them.
  const sameRole = new Map();
  for (const r of runs) sameRole.set(r.role, (sameRole.get(r.role) || 0) + 1);
  const seenRole = new Map();
  for (const r of runs) {
    const nth = (seenRole.get(r.role) || 0) + 1;
    seenRole.set(r.role, nth);
    r.contextLabel = "What this run loaded: " + r.role + (sameRole.get(r.role) > 1 ? ", run " + nth + " of " + sameRole.get(r.role) : "");
  }
  const rawRuns = Array.isArray(data.runs) ? data.runs : [];
  // A runner run that is still pending has not been claimed: it is not running. It is told apart, with the runner's reason, instead of read as "Running now".
  const waiting = runs.filter((r, i) => r.runner && r.status === "pending" && isObj(rawRuns[i]));
  const waitingRaw = waiting.map((r) => rawRuns[runs.indexOf(r)]);
  const running = runs.filter((r) => r.live && !waiting.includes(r));
  const finished = runs.filter((r) => !r.live);
  const spent = (Array.isArray(data.runs) ? data.runs : []).reduce((n, r) => n + (!LIVE_STATUSES.has(r.status) && Number.isFinite(r.usd) ? r.usd : 0), 0);
  return {
    flags: stateFlags(data),
    notice: noticeBanner(data),
    setupPause: setupPauseLine(data),
    startDecision: startDecisionLine(data),
    receipts: receiptsSection(data),
    verify: verifySection(data),
    childLaunch: childLaunchLine(data),
    splitLines: splitChildrenLines(data),
    banner: readyBanner(data),
    queueLine: queueLine(data, timeZone),
    queueChip: queueChip(data),
    // C25: a stacked child in a conflict round gets its own line ("Conflict after #n merged"); the general running line is not drawn beside it.
    conflictLine: stackedLine(data)?.kind === "conflict" && conflictLine(data)?.kind === "running" ? null : conflictLine(data),
    stackedLine: stackedLine(data),
    // A stacked child's own "Conflict after #n merged" line already says it; the sibling line is not drawn beside it.
    siblingLine: stackedLine(data)?.kind === "conflict" ? null : siblingConflictLine(data),
    runningText: running.length ? "Running now: " + running.map((r) => r.role).join(", ") : "Nothing is running right now.",
    waitingText: waiting.length ? waitingLine(waiting, waitingRaw) : null,
    totalsText: finished.length + " agent run" + (finished.length === 1 ? "" : "s") + " finished" + (finished.length ? " · $" + spent.toFixed(2) + " so far" : ""),
    runs,
    runsTruncated: data.runs_truncated === true,
    publicChange: publicChangeView(data),
    // D#598 P1f-5d-ui: what the branch cleanup of the item's close did. The server writes the sentence; absent until the cleanup has recorded something.
    branchCleanup: data.branch_cleanup && typeof data.branch_cleanup.sentence === "string" && data.branch_cleanup.sentence ? data.branch_cleanup.sentence : null,
    // D#598 P7c: the review section's line for a head that is only a merge of the base branch. The server writes the sentence; no reviewer run exists for it.
    recheck: data.review_recheck && data.review_recheck.kind === "merge_only" && typeof data.review_recheck.sentence === "string" ? data.review_recheck.sentence : null,
    rounds: groupRounds(data.comments),
    commentCount: Array.isArray(data.comments) ? data.comments.length : 0,
    commentsTruncated: data.comments_truncated === true,
    spec: data.spec && typeof data.spec.body === "string" ? { version: data.spec.version, body: data.spec.body } : null,
    // The field-filled sentences belong to the item's newest gate answer only; an older step keeps the fixed sentence.
    steps: (Array.isArray(data.steps) ? data.steps : [])
      .map((st, i, all) => {
        const newest = i === newestGateIndex(all);
        const v = stepView(st, newest ? data.queue_wait : undefined);
        return v && newest ? { ...v, newest } : v;
      })
      .filter(Boolean),
  };
}

// ── the panel ───────────────────────────────────────────────────────────────────────────────────────
// It reads GET /api/v1/work-items/{id}/activity, redraws only its own element every REFRESH_MS while an item is open,
// and keeps which sections the person opened or closed across those redraws. Everything is built with h(), so model
// text (comments, the Spec, run summaries, command lines) is only ever a text node or a <pre>'s text: never markup.

export const REFRESH_MS = 10000;
/** The longest the receipts read is left alone while nothing about the receipts changed. */
export const RX_MIN_MS = 60000;
export const SENTENCES = {
  loading: "Loading what the pipeline is doing…",
  error: "What the pipeline is doing isn't available right now.",
  stale: "Couldn't refresh just now. Showing the last update.",
  noRuns: "No agent has run on this item yet.",
  noActivity: "No activity recorded.",
  noPanel: "No panel discussion yet.",
  noSpec: "No Spec yet.",
  olderRuns: "Older runs aren't shown.",
  olderComments: "Older comments aren't shown.",
};

const text = (t) => h("pre", { class: "pl-ins-text" }, t);

/**
 * @param {{ call: (method: string, url: string, body?: unknown, signal?: AbortSignal) => Promise<any>, setInterval?: Function, clearInterval?: Function }} deps
 */
export function createInsightPanel(deps) {
  /** Told of every answer that was read (not an unchanged redraw's skip): the Pipeline detail draws its action buttons from it. */
  const onData = typeof deps.onData === "function" ? deps.onData : () => {};
  const setTimer = deps.setInterval || ((fn, ms) => setInterval(fn, ms));
  const clearTimer = deps.clearInterval || ((t) => clearInterval(t));
  const el = h("section", { class: "pl-live pl-ins", "data-testid": "pl-live" });
  let itemId = null;
  let state = { status: "idle", data: null, stale: false };
  let timer = null;
  let ac = null;
  let signature = "";
  let rx = null; // the receipts read (D#7 DP7-2f); null when the item has none or none was read yet; a failed read keeps the last good one
  let rxSig = ""; // the activity answer's receipts as last read with rx
  let rxAt = 0; // when rx was last tried (a failure counts: a 429 is not hammered)
  let rxForce = true; // an action or a new item: read the receipts on the next load
  const nowMs = typeof deps.now === "function" ? deps.now : () => Date.now();
  const confirming = new Map(); // receipt id -> the figure the person is being asked to confirm
  const notes = new Map(); // receipt id -> { text, needsYou } after a reverse or confirm answered
  const fresh = new Map(); // receipt id -> the live estimate a 409 estimate_changed named; shown and sent in place of an older figure
  const unseen = new Set(); // receipt ids whose estimate a refusal raised: no confirm control until the person asks to review the new figure
  const busy = new Set();
  let vAgain = { phase: "idle", text: "" }; // the Verify again press: idle | sending | started | error
  let cStart = { phase: "idle", text: "" }; // D#587 bug 163: the planned PR child's Start press: idle | sending | started | error
  let skeleton = null; // { body, live, rest } of the full section; null whenever a loading or error sentence replaced it
  /** Sections the person opened (true) or closed (false); a section not in here follows its default. */
  const toggled = new Map();

  const fold = (key, defaultOpen, attrs, summaryChildren, ...children) => {
    const node = h(
      "details",
      {
        ...attrs,
        "data-key": key,
        open: (toggled.has(key) ? toggled.get(key) : defaultOpen) ? true : null,
      },
      h(
        "summary",
        {
          class: "pl-ins-summary",
          // A click on the summary is the person's choice; a redraw that sets `open` is not recorded as one.
          onClick: () => toggled.set(key, !node.open),
        },
        ...summaryChildren
      ),
      ...children
    );
    return node;
  };

  function publicChangeBlock(c) {
    return h(
      "section",
      { class: "pl-ins-public", "data-testid": "pl-public-change" },
      h("h3", { class: "pl-detail-sub" }, "Public change"),
      h("p", { role: "status", "data-testid": "pl-public-change-sentence" }, c.sentence),
      h("p", { class: "pl-muted", "data-testid": "pl-public-change-where" }, c.repo, c.branch ? " · " + c.branch : "", c.prText ? " · " + c.prText : ""),
      c.prUrl ? h("a", { href: c.prUrl, target: "_blank", rel: "noopener noreferrer", "data-testid": "pl-public-change-link" }, "Open the public pull request on GitHub") : null
    );
  }

  async function startChildCall(target) {
    const id = itemId;
    if (id === null || cStart.phase === "sending") return;
    // The approve route requires an Idempotency-Key. The same key is kept across a press that ended with an unknown outcome, so a retry is a replay, never a second start.
    const key = cStart.key || crypto.randomUUID();
    cStart = { phase: "sending", text: "", key };
    render();
    try {
      await deps.call("POST", "/api/v1/work-items/" + encodeURIComponent(target.workItemId) + "/sub-items/" + encodeURIComponent(target.key) + "/approve", undefined, undefined, { idempotencyKey: key });
      if (itemId !== id) return;
      cStart = { phase: "started", text: CHILD_START_STARTED };
    } catch (e) {
      if (itemId !== id) return;
      cStart = { phase: "error", text: approveSentenceFor(e && e.status === 429 ? "rate_limited" : e && e.code), key };
    }
    render();
    load();
  }

  async function verifyAgainCall() {
    const id = itemId;
    if (id === null || vAgain.phase === "sending") return;
    vAgain = { phase: "sending", text: "" };
    render();
    try {
      await deps.call("POST", "/api/v1/work-items/" + encodeURIComponent(id) + "/verify-again", undefined);
      if (itemId !== id) return;
      vAgain = { phase: "started", text: VERIFY_AGAIN_STARTED };
    } catch (e) {
      if (itemId !== id) return;
      vAgain = { phase: "error", text: approveSentenceFor(e && e.status === 429 ? "rate_limited" : e && e.code) };
    }
    render();
    const say = el.querySelector('[data-testid="pl-verify-again-say"]');
    if (say) say.focus({ preventScroll: true });
    load();
  }

  /** An older attempt the person picked: { n, phase: "loading" | "ready" | "error", view }. Null shows the newest, which the activity read carries. */
  let vPick = null;

  async function pickAttempt(n, newest) {
    const id = itemId;
    if (id === null) return;
    if (n === newest) {
      vPick = null;
      render();
      return;
    }
    vPick = { n, phase: "loading", view: null };
    render();
    try {
      const view = verifyAttemptView(await deps.call("GET", "/api/v1/work-items/" + encodeURIComponent(id) + "/verify-attempts/" + encodeURIComponent(String(n))));
      if (itemId !== id || vPick === null || vPick.n !== n) return;
      vPick = view === null ? { n, phase: "error", view: null } : { n, phase: "ready", view };
    } catch {
      // fx-swallow-ok: the card says the attempt could not be read, in its own words; the error text is not shown
      if (itemId !== id || vPick === null || vPick.n !== n) return;
      vPick = { n, phase: "error", view: null };
    }
    render();
    const pick = el.querySelector('[data-testid="pl-verify-attempt-select"]');
    if (pick) pick.focus({ preventScroll: true });
  }

  function journeyRow(j, attemptNo) {
    return fold(
      "verify-journey:" + attemptNo + ":" + j.id,
      j.status === "failed" || j.status === "blocked" || j.status === "not_judged",
      { class: "pl-verify-journey", "data-testid": "pl-verify-journey", "data-journey": j.id, "data-status": j.status },
      [
        h("span", { class: "pl-verify-chip", "data-testid": "pl-verify-journey-status", "data-status": j.status }, j.statusWord),
        " ",
        h("span", { "data-testid": "pl-verify-journey-title" }, j.title),
        " ",
        h("span", { class: "pl-muted", "data-testid": "pl-verify-journey-steps" }, j.stepsText),
      ],
      j.reason ? h("p", { "data-testid": "pl-verify-journey-reason" }, j.reason) : null,
      j.evidence.length > 0 ? h("p", { class: "pl-muted", "data-testid": "pl-verify-journey-evidence" }, j.evidence.join(". ") + ".") : null,
      j.steps.length > 0
        ? h(
            "ol",
            { class: "pl-verify-steps", "data-testid": "pl-verify-steps" },
            j.steps.map((s) =>
              h(
                "li",
                { "data-testid": "pl-verify-step", "data-result": s.result },
                h("span", { class: "pl-verify-chip", "data-result": s.result }, s.resultWord),
                " ",
                h("span", { "data-testid": "pl-verify-step-label" }, s.label),
                s.reason ? h("span", { class: "pl-muted", "data-testid": "pl-verify-step-reason" }, " " + s.reason) : null,
                s.note ? h("span", { class: "pl-muted", "data-testid": "pl-verify-step-note" }, " " + s.note) : null
              )
            )
          )
        : h("p", { class: "pl-muted", "data-testid": "pl-verify-no-steps" }, VERIFY_NO_JOURNEYS)
    );
  }

  function attemptBlock(newestView) {
    if (!newestView) return null;
    if (vPick !== null && vPick.n === newestView.attempt) vPick = null;
    const shown = vPick !== null && vPick.phase === "ready" ? vPick.view : newestView;
    const options = newestView.attempts;
    return h(
      "div",
      { class: "pl-verify-attempt", "data-testid": "pl-verify-attempt", "data-attempt": String(vPick !== null ? vPick.n : newestView.attempt) },
      options.length > 1
        ? h(
            "label",
            { class: "pl-muted" },
            "Attempt ",
            h(
              "select",
              {
                "data-testid": "pl-verify-attempt-select",
                onChange: (e) => pickAttempt(Number(e.target.value), newestView.attempt),
              },
              options.map((o) => h("option", { value: String(o.n), selected: o.n === (vPick !== null ? vPick.n : newestView.attempt) ? true : null }, o.label))
            )
          )
        : null,
      vPick !== null && vPick.phase === "loading" ? h("p", { class: "pl-muted", role: "status", "data-testid": "pl-verify-attempt-loading" }, VERIFY_ATTEMPT_LOADING) : null,
      vPick !== null && vPick.phase === "error" ? h("p", { role: "status", "data-testid": "pl-verify-attempt-error" }, VERIFY_ATTEMPT_UNAVAILABLE) : null,
      vPick === null || vPick.phase === "ready"
        ? [
            shown.times ? h("p", { class: "pl-muted", "data-testid": "pl-verify-attempt-times" }, shown.times) : null,
            shown.journeys.length > 0 ? h("div", { "data-testid": "pl-verify-journeys" }, shown.journeys.map((j) => journeyRow(j, shown.attempt))) : null,
          ]
        : null
    );
  }

  function verifyBlock(v) {
    return h(
      "section",
      { class: "pl-ins-verify", "data-testid": "pl-verify", "data-status": v.status },
      h("h3", { class: "pl-detail-sub", "data-testid": "pl-verify-heading" }, v.heading),
      h("p", { role: "status", "data-testid": "pl-verify-status" }, v.text, v.method ? [" ", h("span", { class: "pl-verify-badge", "data-testid": "pl-verify-method", "data-method": v.method.id }, v.method.label)] : null),
      v.together ? h("p", { "data-testid": "pl-verify-together" }, v.together) : null,
      v.reason ? h("p", { "data-testid": "pl-verify-reason" }, v.reason) : null,
      v.detail ? h("p", { class: "pl-muted", "data-testid": "pl-verify-detail" }, v.detail) : null,
      v.hold ? h("p", { "data-testid": "pl-verify-hold" }, v.hold) : null,
      v.counts ? h("p", { class: "pl-muted", "data-testid": "pl-verify-counts" }, v.counts) : null,
      v.criteria && v.criteria.browser ? h("p", { class: "pl-muted", "data-testid": "pl-verify-criteria-browser" }, v.criteria.browser) : null,
      v.criteria && v.criteria.checks ? h("p", { class: "pl-muted", "data-testid": "pl-verify-criteria-checks" }, v.criteria.checks) : null,
      v.account ? h("p", { class: "pl-muted", "data-testid": "pl-verify-account" }, v.account) : null,
      attemptBlock(v.attempt),
      v.bugItemId && deps.onOpenItem ? h("button", { type: "button", class: "pl-act", "data-testid": "pl-verify-bug", onClick: () => deps.onOpenItem(v.bugItemId) }, VERIFY_BUG_LABEL) : null,
      v.again
        ? [
            h("button", { type: "button", class: "pl-act", "data-testid": "pl-verify-again", "aria-disabled": vAgain.phase === "sending" ? "true" : "false", onClick: () => vAgain.phase !== "sending" && verifyAgainCall() }, VERIFY_AGAIN_LABEL),
            h("p", { class: "pl-muted", "data-testid": "pl-verify-again-note" }, VERIFY_AGAIN_NOTE),
          ]
        : null,
      vAgain.text !== "" ? h("p", { role: "status", tabindex: "-1", "data-testid": "pl-verify-again-say", "data-phase": vAgain.phase }, vAgain.text) : null
    );
  }

  async function reverseCall(it, figure) {
    if (busy.has(it.id)) return;
    busy.add(it.id);
    notes.delete(it.id);
    confirming.delete(it.id);
    unseen.delete(it.id);
    render();
    const retrying = it.action === "retry";
    const body = retrying ? undefined : figure === null ? {} : { confirmEstimateUsd: figure };
    const path = retrying ? "/api/v1/reversals/" + encodeURIComponent(it.targetId) + "/retry" : it.action === "confirm" ? "/api/v1/reversals/" + encodeURIComponent(it.targetId) + "/confirm" : "/api/v1/receipts/" + encodeURIComponent(it.id) + "/reverse";
    let refusedFigure = false; // a 409 to a confirmed figure: the key that sent it must not send again
    try {
      notes.set(it.id, outcomeNote(await deps.call("POST", path, body)));
      fresh.delete(it.id);
    } catch (e) {
      refusedFigure = !!e && e.status === 409 && figure !== null;
      if (e && e.status === 409 && Number.isFinite(e.currentEstimateUsd)) {
        fresh.set(it.id, e.currentEstimateUsd);
        if (figure !== null && e.currentEstimateUsd > figure) unseen.add(it.id);
      }
      notes.set(it.id, { text: retrying ? rxRetryRefusal(e) : rxRefusal(e), needsYou: false });
    }
    busy.delete(it.id);
    rxForce = true;
    render();
    if (refusedFigure) leaveConfirm(it.id);
    load();
  }

  /**
   * Takes focus off the confirm control after a refusal: to the raised figure, which reads it out, else to the receipt's row; neither is a control.
   * Focus a person has since taken to another control, on this row or elsewhere, stays there.
   */
  function leaveConfirm(id) {
    const active = typeof document !== "undefined" ? document.activeElement : null;
    const at = active && typeof active.getAttribute === "function" ? active.getAttribute("data-rx") : null;
    if (active && active !== document.body && at !== id && at !== id + ":pl-reverse-confirm-pending") return;
    const all = [...el.querySelectorAll("[data-rx]")];
    const byKey = (key) => all.find((n) => n.getAttribute("data-rx") === key);
    const target = byKey(id + ":raised") || byKey(id);
    if (target) target.focus({ preventScroll: true });
  }

  /**
   * D#7 part 1 of 2: a second control alongside Reverse, not a replacement -- its own `busy`/`notes` keys (`id + ":review"`) so a
   * press here never touches the Reverse control, its confirm step or its note. On success the row is updated in place from the
   * response and `render()` is called, with no `load()` refetch; a later reload gets the identical line from the list route. On
   * failure one fixed sentence is shown and nothing else about the row changes -- the press is final, so there is nothing to undo.
   */
  async function reviewCall(it) {
    const key = it.id + ":review";
    if (busy.has(key)) return;
    busy.add(key);
    notes.delete(key);
    render();
    try {
      const res = await deps.call("POST", "/api/v1/receipts/" + encodeURIComponent(it.id) + "/reviewed");
      const row = rx && Array.isArray(rx.receipts) ? rx.receipts.find((r) => isObj(r) && r.id === it.id) : null;
      if (row) {
        if (typeof res.reviewed_at === "string") row.reviewed_at = res.reviewed_at;
        if (typeof res.reviewed_by_name === "string") row.reviewed_by_name = res.reviewed_by_name;
        row.can_review = false;
      }
    } catch {
      notes.set(key, { text: REVIEW_WORDS.failed, needsYou: false });
    }
    busy.delete(key);
    render();
  }

  function receiptRow(row) {
    // The figure is the server's current one: a 409's live estimate wins over an older stored figure, never the reverse.
    const live = fresh.get(row.id);
    const i = live !== undefined && row.action ? { ...row, figure: Math.max(row.figure === null ? 0 : row.figure, live), hint: row.action === "confirm" ? confirmPrompt(Math.max(row.figure, live)) : row.hint } : row;
    const note = notes.get(i.id);
    const isBusy = busy.has(i.id);
    const act = (testid, label, fn) => h("button", { type: "button", class: "pl-act", "data-testid": testid, "data-rx": i.id + ":" + testid, "aria-disabled": isBusy ? "true" : null, onClick: (e) => (busy.has(i.id) || (e && e.detail > 1) ? undefined : fn()) }, label); // detail > 1: the rest of a double click, aimed at what was there before
    const needsYou = typeof window !== "undefined" && window.FULCWM && window.FULCApps && window.FULCApps.get(NEEDS_YOU_APP);
    const asking = confirming.has(i.id);
    // A refusal raised the figure: show it and offer only a look at it, so no press already under way can confirm the new amount.
    const raised = unseen.has(i.id) && !asking && (i.action === "reverse" || i.action === "confirm");
    let control = null;
    if (raised) {
      control = h(
        "span",
        { class: "pl-rx-confirm" },
        h("span", { tabindex: "-1", "data-testid": "pl-reverse-raised", "data-rx": i.id + ":raised" }, REVERSE_WORDS.raised + " " + confirmPrompt(i.figure)),
        act("pl-reverse-review", REVERSE_WORDS.review, () => {
          unseen.delete(i.id);
          confirming.set(i.id, i.figure);
          render();
        })
      );
    } else if (asking) {
      control = h(
        "span",
        { class: "pl-rx-confirm", role: "group", "aria-label": "Confirm this reversal" },
        h("span", { "data-testid": "pl-reverse-estimate" }, confirmPrompt(confirming.get(i.id))),
        act("pl-reverse-confirm", REVERSE_WORDS.confirm, () => reverseCall(i, confirming.get(i.id))),
        act("pl-reverse-cancel", REVERSE_WORDS.cancel, () => {
          confirming.delete(i.id);
          render();
        })
      );
    } else if (i.action === "reverse") {
      control = act("pl-reverse", REVERSE_WORDS.control, () => {
        if (i.figure === null) return reverseCall(i, null);
        confirming.set(i.id, i.figure);
        render();
      });
    } else if (i.action === "confirm") control = act("pl-reverse-confirm-pending", REVERSE_WORDS.confirmEstimate, () => reverseCall(i, i.figure));
    else if (i.action === "retry") control = act("pl-reverse-retry", REVERSE_WORDS.retry, () => reverseCall(i, null));
    // D#7 part 1 of 2: a reviewed line always wins over the button, even if the server ever sent both at once.
    const reviewKey = i.id + ":review";
    const reviewNote = notes.get(reviewKey);
    const reviewBusy = busy.has(reviewKey);
    const reviewControl =
      !i.reviewed && i.canReview
        ? h("button", { type: "button", class: "pl-act", "data-testid": "pl-review", "data-rx": reviewKey, "aria-disabled": reviewBusy ? "true" : null, onClick: () => reviewCall(i) }, REVIEW_WORDS.control)
        : null;
    return h(
      "li",
      { "data-testid": "pl-receipt", "data-class": String(i.class), "data-reversal": i.state, "data-rx": i.id, tabindex: "-1" },
      i.struck ? h("s", { "data-testid": "pl-receipt-struck" }, i.text) : i.text,
      i.hint && !asking && !raised ? h("span", { class: "pl-muted", "data-testid": "pl-receipt-hint" }, " " + i.hint) : null,
      control ? [" ", control] : null,
      note ? h("span", { role: "status", "data-testid": "pl-reverse-note" }, " " + note.text + " ") : null,
      note && note.needsYou && needsYou ? h("button", { type: "button", class: "pl-act", "data-testid": NEEDS_YOU_TESTID, onClick: () => window.FULCWM.open(NEEDS_YOU_APP) }, NEEDS_YOU_LABEL) : null,
      i.reviewed ? h("span", { class: "pl-muted", "data-testid": "pl-receipt-reviewed", "data-rx": i.id + ":reviewed", tabindex: "-1" }, " " + i.reviewed) : null,
      reviewControl ? [" ", reviewControl] : null,
      reviewNote ? h("span", { role: "status", "data-testid": "pl-review-note" }, " " + reviewNote.text + " ") : null
    );
  }

  function banner(b, queueText) {
    // When the queue status carries this very sentence it is the only status; the banner shows the same words without a role.
    if (b.blocked) return h("div", { class: "pl-ins-ready", "data-testid": "pl-ready-blocked", role: queueText !== "" && b.detail === queueText ? null : "status" },h("strong", null, b.title + ". "), b.detail + (b.url ? " " : ""), b.url ? h("a", { href: b.url, target: "_blank", rel: "noopener noreferrer", "data-testid": "pl-blocked-link" }, "Open the pull request on GitHub") : null);
    if (b.queued) {
      return h(
        "div",
        { class: "pl-ins-ready", "data-testid": "pl-queued", role: "status" },
        h("strong", null, b.title + ". "),
        b.detail + ". ",
        b.url ? h("a", { href: b.url, target: "_blank", rel: "noopener noreferrer", "data-testid": "pl-queued-link" }, "Open the pull request on GitHub") : null
      );
    }
    return h(
      "div",
      { class: "pl-ins-ready", "data-testid": "pl-ready", role: "status" },
      h("strong", null, b.title + ". "),
      b.detail + " ",
      h("span", { "data-testid": "pl-ready-merge", "data-auto-merge": b.autoMerge ? "on" : "off" }, b.autoMergeText + " "),
      b.url ? h("a", { href: b.url, target: "_blank", rel: "noopener noreferrer", "data-testid": "pl-ready-link" }, "Open the pull request on GitHub") : null
    );
  }

  /** The flags, as the children of the one live region (see `skeleton`): fixed words only, never record text. */
  function flagNodes(flags) {
    const needsYou = typeof window !== "undefined" && window.FULCWM && window.FULCApps && window.FULCApps.get(NEEDS_YOU_APP);
    return flags.map((f) =>
      h(
        "span",
        { class: "pl-flag pl-flag-" + f.kind, "data-testid": "pl-flag-" + f.kind },
        f.text,
        f.kind === "waiting_on_answer" && needsYou ? [" ", h("button", { type: "button", class: "pl-act", "data-testid": NEEDS_YOU_TESTID, onClick: () => window.FULCWM.open(NEEDS_YOU_APP) }, NEEDS_YOU_LABEL)] : null
      )
    );
  }

  function noticeView(n) {
    const needsHuman = n.kind === "needs_human";
    return h(
      "div",
      { class: "pl-ins-notice", "data-testid": needsHuman ? "pl-needs-human" : n.kind === "check_failed" ? "pl-check-failed" : n.kind === "no_file_list" ? "pl-no-file-list" : n.kind === "respec_failed" ? "pl-respec-failed" : n.kind === "spec_refused" ? "pl-spec-refused" : n.kind === "resume_refused" ? "pl-resume-refused" : n.kind === "superseded" ? "pl-superseded" : n.kind === "public_update_stopped" ? "pl-public-update-stopped" : "pl-not-feasible", "data-kind": n.kind, role: "status" },
      h("strong", null, n.title),
      n.lead,
      needsHuman ? text(n.reason) : h("span", { "data-testid": "pl-notice-reason" }, n.reason),
      n.tail,
      n.files ? h("div", { "data-testid": "pl-notice-failed-files" }, h("p", null, NOTICE_FAILED_FILES_LABEL), h("ul", null, n.files.map((f) => h("li", { "data-testid": "pl-notice-failed-file" }, h("code", null, f.name), f.hint ? [" Run: ", h("code", { "data-testid": "pl-notice-failed-hint" }, f.hint)] : null)), n.filesMore ? h("li", { "data-testid": "pl-notice-failed-more" }, NOTICE_FAILED_FILES_MORE(n.filesMore)) : null)) : null,
      n.outside ? h("div", { "data-testid": "pl-notice-out-of-scope" }, h("p", null, NOTICE_OUT_OF_SCOPE_LABEL), h("ul", null, n.outside.map((f) => h("li", { "data-testid": "pl-notice-out-of-scope-file" }, f.kind + " ", h("code", null, f.path))), n.outsideMore ? h("li", { "data-testid": "pl-notice-out-of-scope-more" }, NOTICE_FAILED_FILES_MORE(n.outsideMore)) : null)) : null,
      n.rootId && deps.onOpenItem ? [" ", h("button", { type: "button", class: "pl-act", "data-testid": "pl-superseded-link", onClick: () => deps.onOpenItem(n.rootId) }, SUPERSEDED_LINK_LABEL)] : null
    );
  }

  function runSection(r) {
    const head = [
      h("span", { class: "pl-muted" }, r.phase + " · "),
      r.role + " (" + r.statusWord + ")",
      r.cost ? h("span", { class: "pl-muted" }, " · " + r.cost) : null,
    ];
    return fold(
      r.key,
      r.openByDefault,
      { class: "pl-ins-run", "data-testid": "pl-ins-run", "data-phase": r.phase, "data-status": r.status },
      head,
      r.summary ? h("div", { class: "pl-ins-run-summary", "data-testid": "pl-ins-run-summary" }, h("strong", null, "Summary"), text(r.summary)) : null,
      r.waitText ? h("p", { class: "pl-muted", role: "status", "data-testid": "pl-run-wait" }, r.waitText) : null,
      r.checkedIn ? h("p", { class: "pl-muted", "data-testid": "pl-run-checkin" }, r.checkedIn) : null,
      r.costNote ? h("p", { class: "pl-muted", "data-testid": "pl-run-cost-note" }, r.costNote) : null,
      r.attachHint ? h("p", { class: "pl-muted", "data-testid": "pl-run-attach-hint" }, "You can also watch this run on the runner machine with ", h("code", null, "fx-runner attach"), ".") : null,
      // D#600 CX-8: the Runs app's detail holds the context panel; this opens that run there.
      r.id ? h("button", { type: "button", class: "pl-act", "data-testid": "pl-run-context", "aria-label": r.contextLabel || "What this run loaded: " + r.role, onClick: () => window.FULCWM && window.FULCWM.open("runs", { runId: r.id }) }, "What this run loaded") : null,
      r.lines.length
        ? h(
            "ol",
            { class: "pl-ins-feed", "data-testid": "pl-feed" },
            r.hiddenLines ? h("li", { class: "pl-muted" }, "Earlier activity isn't shown.") : null,
            r.lines.map((l) => h("li", null, l))
          )
        : h("p", { class: "pl-muted", "data-testid": "pl-run-no-activity" }, r.emptyText)
    );
  }

  function commentRow(c) {
    return fold(c.key, false, { class: "pl-ins-comment", "data-testid": "pl-comment" }, [h("strong", null, c.who), " — ", h("span", { class: "pl-muted" }, c.preview)], text(c.body));
  }

  function roundBlock(title, rows) {
    return rows.length ? h("div", { class: "pl-ins-round", "data-testid": "pl-round" }, h("h4", { class: "pl-ins-round-title" }, title + " (" + rows.length + ")"), rows.map(commentRow)) : null;
  }

  /**
   * A redraw replaces the section's children, which shortens the page for a moment and makes the browser clamp every
   * scrolled ancestor (the detail, the app, the window frame) back toward the top. So the scroll position of each
   * scrolled ancestor, and which section's summary (or the Needs you button) had focus, are saved first and put back after the redraw.
   */
  function render() {
    const saved = [];
    for (let n = el.parentElement; n; n = n.parentElement) if (n.scrollTop > 0) saved.push([n, n.scrollTop]);
    const active = typeof document !== "undefined" ? document.activeElement : null;
    const focusDetails = active && typeof el.contains === "function" && el.contains(active) && typeof active.closest === "function" ? active.closest("details[data-key]") : null;
    const focusKey = focusDetails ? focusDetails.getAttribute("data-key") : null;
    const focusNeedsYou = !!active && typeof el.contains === "function" && el.contains(active) && typeof active.getAttribute === "function" && active.getAttribute("data-testid") === NEEDS_YOU_TESTID;
    const focusRx = active && typeof el.contains === "function" && el.contains(active) && typeof active.getAttribute === "function" ? active.getAttribute("data-rx") : null;
    draw();
    if (focusRx) {
      const all = [...el.querySelectorAll("[data-rx]")];
      // A control that is gone never hands focus to another control: a second or held Enter would press it, and a reversal cannot be taken back.
      // A finished review goes to its "Reviewed by" line; anything else goes to the receipt's own row.
      const [receipt, part] = focusRx.split(":");
      const byKey = (key) => all.find((n) => n.getAttribute("data-rx") === key);
      const target = byKey(focusRx) || (part === "review" ? byKey(receipt + ":reviewed") : null) || byKey(receipt);
      if (target) target.focus({ preventScroll: true });
    }
    if (focusNeedsYou) {
      const again = [...el.querySelectorAll("[data-testid]")].find((n) => n.getAttribute("data-testid") === NEEDS_YOU_TESTID);
      if (again) again.focus({ preventScroll: true });
    }
    if (focusKey !== null) {
      const again = [...el.querySelectorAll("details[data-key]")].find((d) => d.getAttribute("data-key") === focusKey);
      const summary = again && again.querySelector("summary");
      if (summary) summary.focus({ preventScroll: true });
    }
    for (const [n, top] of saved) n.scrollTop = top;
  }

  function draw() {
    if (state.status === "idle" || state.status === "loading") {
      skeleton = null;
      el.replaceChildren(h("p", { class: "pl-muted", role: "status", "data-testid": "pl-live-state" }, SENTENCES.loading));
      return;
    }
    if (state.status === "error" && !state.data) {
      skeleton = null;
      el.replaceChildren(h("p", { class: "pl-muted", role: "status", "data-testid": "pl-live-state" }, SENTENCES.error));
      return;
    }
    const m = buildInsight(state.data);
    const rxRows = m.receipts && rx ? reversalRows(rx) : null;
    // The flags live in one polite live region that is created once and kept across redraws, so a flag that arrives
    // on a refresh is announced; only its text is rewritten. The rest of the section is rebuilt as before.
    if (!skeleton) {
      const live = h("div", { class: "pl-ins-flags", "data-testid": "pl-flags", role: "status", "aria-live": "polite" });
      // The queue status is the one live region for the queue-waiting sentence (the chip, banner and step row show the same words without a role). It is created once and its text is only
      // rewritten when the sentence changes, so a count change is announced and an unrelated redraw is not.
      const queueLive = h("p", { class: "pl-sr", role: "status", "data-testid": "pl-queue-live" });
      const rest = h("div", { class: "pl-ins-rest" });
      const body = h("div", { class: "pl-ins-body" }, h("h3", { class: "pl-detail-sub" }, "What's happening"), live, queueLive, rest);
      skeleton = { body, live, queueLive, queueShown: "", rest };
      el.replaceChildren(body);
    }
    skeleton.live.replaceChildren(...flagNodes(m.flags));
    const queueText = m.queueChip ? m.queueChip.text : "";
    if (skeleton.queueShown !== queueText) {
      skeleton.queueShown = queueText;
      skeleton.queueLive.replaceChildren(...(queueText === "" ? [] : [h("span", null, queueText)]));
    }
    // h() skips null children; the native replaceChildren would print "null" for one.
    const restKids = [
      state.stale ? h("p", { class: "pl-muted", role: "status", "data-testid": "pl-live-state" }, SENTENCES.stale) : [],
      m.notice ? noticeView(m.notice) : [],
      m.setupPause ? h("p", { class: "pl-ins-notice", role: "status", "data-testid": "pl-setup-pause", "data-state": m.setupPause.state }, m.setupPause.text) : [],
      m.startDecision ? h("p", { class: "pl-ins-notice", role: "status", "data-testid": "pl-start-decision", "data-state": m.startDecision.state }, m.startDecision.text) : [],
      m.splitLines.map((line) => h("p", { class: "pl-ins-notice", role: "status", "data-testid": "pl-split-children" }, line)),
      m.childLaunch && m.childLaunch.text !== "" ? h("p", { class: "pl-ins-notice", role: "status", "data-testid": "pl-child-launch", "data-offers": m.childLaunch.offers || "" }, m.childLaunch.text) : [],
      m.childLaunch && m.childLaunch.warning !== "" ? h("p", { class: "pl-ins-notice", role: "status", "data-testid": "pl-child-launch-warning" }, m.childLaunch.warning) : [],
      m.childLaunch && m.childLaunch.start ? h("button", { type: "button", class: "pl-act", "data-testid": "pl-child-start", "aria-disabled": cStart.phase === "sending" ? "true" : "false", onClick: () => cStart.phase !== "sending" && startChildCall(m.childLaunch.start) }, CHILD_START_LABEL) : [],
      cStart.text !== "" ? h("p", { role: "status", "data-testid": "pl-child-start-say", "data-phase": cStart.phase }, cStart.text) : [],
      m.banner ? banner(m.banner, queueText) : [],
      m.queueLine ? h("p", { class: "pl-ins-notice", role: "status", "data-testid": "pl-queue-line", "data-kind": m.queueLine.kind }, m.queueLine.text) : [],
      m.queueChip ? h("p", { class: "pl-ins-notice", "data-testid": "pl-queue-chip" }, m.queueChip.text) : [],
      m.queueLine && m.queueLine.hint ? h("p", { class: "pl-ins-notice", "data-testid": "pl-queue-hint" }, m.queueLine.hint) : [],
      m.conflictLine ? h("p", { class: "pl-ins-notice", role: "status", "data-testid": "pl-conflict-line", "data-kind": m.conflictLine.kind }, m.conflictLine.text) : [],
      m.stackedLine ? h("p", { class: "pl-ins-notice", role: "status", "data-testid": "pl-stacked-line", "data-kind": m.stackedLine.kind }, m.stackedLine.text) : [],
      m.siblingLine ? h("p", { class: "pl-ins-notice", role: "status", "data-testid": "pl-sibling-conflict" }, m.siblingLine.text) : [],
      h("p", { "data-testid": "pl-running" }, m.runningText),
      m.waitingText ? h("p", { role: "status", "data-testid": "pl-waiting-runner" }, m.waitingText) : [],
      h("p", { class: "pl-muted", "data-testid": "pl-totals" }, m.totalsText),
      h("h3", { class: "pl-detail-sub" }, m.runs.length ? "Agent runs (" + m.runs.length + ")" : "Agent runs"),
      m.runs.length ? m.runs.map(runSection) : h("p", { class: "pl-muted", "data-testid": "pl-no-runs" }, SENTENCES.noRuns),
      m.runsTruncated ? h("p", { class: "pl-muted" }, SENTENCES.olderRuns) : [],
      m.recheck ? h("p", { class: "pl-muted", role: "status", "data-testid": "pl-review-recheck" }, m.recheck) : [],
      m.publicChange ? publicChangeBlock(m.publicChange) : [],
      m.branchCleanup ? h("p", { class: "pl-muted", role: "status", "data-testid": "pl-branch-cleanup" }, m.branchCleanup) : [],
      m.verify ? verifyBlock(m.verify) : [],
      m.receipts
        ? [
            h("h3", { class: "pl-detail-sub", "data-testid": "pl-receipts-heading" }, m.receipts.heading),
            h("ul", { class: "pl-ins-feed", "data-testid": "pl-receipts" }, rxRows ? rxRows.items.map(receiptRow) : m.receipts.items.map((i) => h("li", { "data-testid": "pl-receipt", "data-class": String(i.class) }, i.text))),
            (rxRows || m.receipts).more ? h("p", { class: "pl-muted", "data-testid": "pl-receipts-more" }, (rxRows || m.receipts).more) : [],
          ]
        : [],
      m.steps.length
        ? [
            h("h3", { class: "pl-detail-sub" }, "Pipeline steps"),
            h(
              "ol",
              { class: "pl-ins-steps", "data-testid": "pl-steps" },
              m.steps.map((s) =>
                h(
                  "li",
                  { "data-testid": "pl-step" },
                  s.at ? [timeNode(s.at, true), " "] : [],
                  s.text,
                  s.reasons.length ? h("span", { class: "pl-muted" }," — " + s.reasons.join("; ")) : []
                )
              )
            ),
          ]
        : [],
      m.commentCount
        ? fold("panel", false, { class: "pl-ins-panel", "data-testid": "pl-panel" }, [h("strong", null, "Panel discussion"), " · " + m.commentCount + " comment" + (m.commentCount === 1 ? "" : "s")], m.commentsTruncated ? h("p", { class: "pl-muted" }, SENTENCES.olderComments) : [], roundBlock("Round 1", m.rounds.round1), roundBlock("Challenge round", m.rounds.challenge))
        : h("p", { class: "pl-muted", "data-testid": "pl-no-panel" }, SENTENCES.noPanel),
      m.spec
        ? fold("spec", false, { class: "pl-ins-spec", "data-testid": "pl-spec" }, [h("strong", null, "Spec"), " · version " + m.spec.version], text(m.spec.body))
        : h("p", { class: "pl-muted", "data-testid": "pl-no-spec" }, SENTENCES.noSpec)
    ].flat(Infinity).filter((c) => c != null && c !== false);
    // dom-insert-ok: restKids is flattened and stripped of null, undefined and false just above.
    skeleton.rest.replaceChildren(...restKids);
  }

  async function load() {
    const id = itemId;
    if (id === null) return;
    if (ac) ac.abort();
    const mine = (ac = new AbortController());
    try {
      const data = await deps.call("GET", "/api/v1/work-items/" + encodeURIComponent(id) + "/activity", undefined, mine.signal);
      if (mine.signal.aborted || itemId !== id) return;
      if (!data || typeof data !== "object" || !Array.isArray(data.runs) || !Array.isArray(data.comments)) throw new Error("shape");
      // The item's receipts, read again for what a reversal needs (price, deadline, state): the activity answer lacks them. A failed read leaves the plain list.
      // The receipts are read again only when the activity answer's receipts changed, a reversal is in progress, an action just ran, or a minute has passed:
      // the read is limited per account, and a ten-second tick per open item would use that up. A failed read (a 429 included) keeps the last good answer.
      if (Array.isArray(data.receipts) && data.receipts.length > 0) {
        const rsig = JSON.stringify(data.receipts);
        const inFlight = rx !== null && Array.isArray(rx.receipts) && rx.receipts.some((r) => r && r.reversal && (r.reversal.state === "pending" || r.reversal.state === "running" || r.reversal.state === "awaiting_confirm"));
        const t = nowMs();
        if (rxForce || rx === null || rsig !== rxSig || inFlight || t - rxAt >= RX_MIN_MS) {
          rxForce = false;
          rxAt = t;
          rxSig = rsig;
          try {
            const r = await deps.call("GET", "/api/v1/work-items/" + encodeURIComponent(id) + "/receipts", undefined, mine.signal);
            if (mine.signal.aborted || itemId !== id) return;
            if (r && typeof r === "object" && Array.isArray(r.receipts)) rx = r;
          } catch {
            if (mine.signal.aborted || itemId !== id) return;
          }
        }
      } else {
        rx = null;
        rxSig = "";
      }
      // An unchanged answer is not redrawn, so an open section keeps its scroll position and any text selection.
      const sig = JSON.stringify([data, rx]);
      const changed = sig !== signature || state.status !== "ready" || state.stale;
      signature = sig;
      state = { status: "ready", data, stale: false };
      if (changed) render();
      onData(data, itemId);
    } catch {
      if (mine.signal.aborted || itemId !== id) return;
      state = { status: "error", data: state.data, stale: state.data !== null };
      signature = "";
      render();
    }
  }

  return {
    el,
    /** Starts showing `id`: loads now and then every REFRESH_MS while the page is visible. */
    start(id) {
      this.stop();
      itemId = id;
      toggled.clear();
      rx = null;
      rxSig = "";
      rxAt = 0;
      rxForce = true;
      confirming.clear();
      notes.clear();
      busy.clear();
      vAgain = { phase: "idle", text: "" };
      cStart = { phase: "idle", text: "" };
      vPick = null;
      signature = "";
      state = { status: "loading", data: null, stale: false };
      render();
      load();
      timer = setTimer(() => {
        if (typeof document === "undefined" || !document.hidden) load();
      }, REFRESH_MS);
    },
    stop() {
      if (timer !== null) clearTimer(timer);
      timer = null;
      if (ac) ac.abort();
      ac = null;
      itemId = null;
    },
    /** Reads the activity again now (after an action, or when the item's stage changed), without waiting for the timer. */
    refresh() {
      if (itemId !== null) {
        rxForce = true;
        load();
      }
    },
    /** For tests: the current view-state. */
    getState: () => state,
  };
}

// --- Plan tab (D#483 S3-L2b; folded in here for the boot-file budget) ---
// D#483 S3-L2b: the Pipeline app's Plan tab. A repository's imported plan: the Import plan button, the line for the latest
// import, the milestone table (each row opens to its tasks), what the import asked GitHub, "Approved in fulcrumaxe", and the
// undo, Remove imported plan.
//
// Rules this file keeps, each with a test in test/pipeline-plan.test.mjs or e2e/pipeline-plan.spec.ts:
//  - Every state has its own sentence: never imported, queued, importing, stopped, succeeded (and at which level when it is
//    a fallback), cut short, failed (one sentence for each of the fourteen error codes), repository detached, empty.
//  - What a person reads never comes from a server message. The only server text drawn is `error_detail`, which the
//    importer writes itself (the first problem found in the roadmap file), and only for the two codes that name one.
//  - The numbers on screen come from the API (the import's counts, the milestone table), never from this text.
//  - A failed import leaves the previous plan on screen with its import time; the next start is allowed at once.
//  - No text node is ever "null" or "undefined": every value goes through str() or a presence check before it is drawn.
//  - Text only, built with h().

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
/** Replaces the children of `el`, leaving out the absent ones: replaceChildren(null) would draw the word "null". */
// dom-insert-ok: the filter drops every absent child before the insert
const fill = (el, ...kids) => el.replaceChildren(...kids.filter((k) => k != null && k !== false));
const str = (v) => (typeof v === "string" ? v : "");
const isNum = (v) => typeof v === "number" && Number.isFinite(v);

/** How each import level is worded. Every value the API can answer has an entry; an unknown one reads as "the repository". */
export const LEVEL_WORDS = {
  roadmap_file: "the roadmap file",
  spec_tables: "the Spec task tables in your Discussions",
  issues_discussions: "your open issues and Discussions",
};
export const levelWords = (level) => (typeof level === "string" && has(LEVEL_WORDS, level) ? LEVEL_WORDS[level] : "the repository");

/** Why a plan was read at a level below the roadmap file, in words; null for the roadmap file itself. */
export function fallbackSentence(level, detail) {
  const skipped = str(detail) ? " The roadmap file was skipped because: " + str(detail).slice(0, 300) + (/[.!?]$/.test(str(detail).trim()) ? "" : ".") : "";
  if (level === "spec_tables") return "No usable roadmap file was found, so the plan was read from the Spec task tables in your Discussions." + skipped;
  if (level === "issues_discussions")
    return "No usable roadmap file or Spec task tables were found, so the plan is your open issues and Discussions. Each one is a proposal in the Inbox, and there are no milestones at this level." + skipped;
  return null;
}

/** The sentence for each of the fourteen error codes. `detail` is the importer's own first problem, used by the two codes that name one. */
export const FAILURE_CODES = [
  "repo_not_connected",
  "app_permission_missing",
  "discussions_disabled",
  "plan_file_inconsistent",
  "plan_file_too_large",
  "token_not_read_only",
  "github_unavailable",
  "rate_limited_by_github",
  "plan_file_missing",
  "plan_file_shape",
  "interrupted",
  "internal_error",
  "request_budget_exhausted",
  "plan_source_too_large",
];
const FAILURES = {
  repo_not_connected: () => "This repository isn't connected any more, so nothing was imported. Install the GitHub App on it again, then import.",
  app_permission_missing: () =>
    "The GitHub App doesn't have a permission the import needs (read access to Discussions). Open the App's settings on GitHub, accept the new permissions on this installation, then import again. Nothing was changed.",
  discussions_disabled: () => "Discussions are turned off for this repository, so its Spec tables can't be read. Turn them on in the repository's settings on GitHub, or add a roadmap file, then import again. Nothing was changed.",
  plan_file_inconsistent: (d) => "The roadmap file contradicts itself, so nothing was changed." + (str(d) ? " " + str(d).slice(0, 300) : "") + " Fix the file on GitHub, then import again.",
  plan_file_too_large: () => "The roadmap file is larger than one import can read, so nothing was changed. Trim or split it on GitHub, then import again.",
  token_not_read_only: () => "GitHub gave the import a token that could write, so it stopped before reading anything. Nothing was changed. Check the permissions of the GitHub App.",
  github_unavailable: () => "GitHub didn't answer, so nothing was changed. Try again in a few minutes.",
  rate_limited_by_github: () => "GitHub is limiting requests for this installation, so nothing was changed. Try again in a few minutes.",
  plan_file_missing: () => "The roadmap file couldn't be found, so nothing was changed.",
  plan_file_shape: (d) => "roadmap.json didn't match the expected shape" + (str(d) ? ": " + str(d).slice(0, 300) : ".") + (str(d) && !/[.!?]$/.test(str(d).trim()) ? "." : "") + " Nothing was changed.",
  interrupted: () => "The last import stopped before it finished, so nothing was changed. Import again.",
  internal_error: () => "Something went wrong on our side during the import, so nothing was changed. Try again in a moment.",
  request_budget_exhausted: () => "Reading your repo took more requests than one import is allowed, so nothing was changed.",
  plan_source_too_large: () =>
    "Your repo has more planning Discussions or Correction comments than one import can read, so nothing was changed. Hiding spam comments on GitHub brings the count back down.",
};
const FAILURE_GENERIC = "The last import failed, so nothing was changed. Try again in a moment.";
export const failureSentence = (code, detail) => (typeof code === "string" && has(FAILURES, code) ? FAILURES[code](detail) : FAILURE_GENERIC);

/** The sentences for an import start or a plan removal that was refused or failed. */
export const IMPORT_REFUSALS = {
  import_running: "An import is already running for this repository. This page updates when it finishes.",
  repo_not_connected: "This repository isn't connected any more, so nothing was imported. Install the GitHub App on it again.",
  insufficient_role: "Only an owner or an admin can import a plan.",
  session_required: "Sign in again to do this.",
  plan_import_unavailable: "Importing a plan isn't available on this server yet. Nothing was changed.",
  not_found: "This repository isn't in your account any more.",
  offline: "Couldn't reach the server, so nothing was changed. Check your connection and try again.",
  timeout: "The server took too long to answer. Check the page before you try again.",
  server_error: "Something went wrong on our side. Check the page before you try again.",
};
export function importRefusal(e) {
  if (isRateLimited(e)) return "Too many imports for this repository in the last hour. " + retryWords(waitSeconds(e));
  const code = e && typeof e.code === "string" ? e.code : "";
  if (has(IMPORT_REFUSALS, code)) return IMPORT_REFUSALS[code];
  if (e && e.kind === "server_error") return IMPORT_REFUSALS.server_error;
  return "That didn't work. Nothing was changed.";
}
export const REMOVE_REFUSALS = {
  ...IMPORT_REFUSALS,
  import_running: "An import is running, so the plan can't be removed yet. Try again when it has finished.",
};
export function removeRefusal(e) {
  const code = e && typeof e.code === "string" ? e.code : "";
  if (has(REMOVE_REFUSALS, code)) return REMOVE_REFUSALS[code];
  if (e && e.kind === "server_error") return REMOVE_REFUSALS.server_error;
  return "That didn't work. Nothing was removed.";
}

export const NEVER_SENTENCE = "Nothing has been imported for this repository yet. Import its plan to see its milestones and tasks.";
export const QUEUED_SENTENCE = "The import is queued. This page updates when it starts.";
export const RUNNING_SENTENCE = "Importing the plan from GitHub. This page updates when it finishes.";
export const STALE_SENTENCE = "The last import stopped without finishing, so nothing was changed. Import again to start over.";
export const TRUNCATED_SENTENCE = "The import stopped at a size limit, so some tasks or items may be missing.";
export const DETACHED_SENTENCE = "This repository isn't connected any more. Its plan and proposals stay readable here, but importing is turned off.";
export const EMPTY_SENTENCE = "The import found no tasks and no open items to propose.";
export const ISSUES_LEVEL_EMPTY = "This repository has no task plan, so there are no milestones to show. Any open issues and Discussions it had are in the Inbox as proposals.";
/** An import that is still queued or running after this long is treated as dead: the server closes it as interrupted on the next start. */
export const STALE_MS = 10 * 60 * 1000;
export const POLL_MS = 3000;

export const TASK_STATUS_WORDS = { done: "Done", partial: "Partly done", open: "In progress", not_started: "Not started", pending_spec: "Waiting for a Spec" };
export const taskStatusWords = (s) => (typeof s === "string" && has(TASK_STATUS_WORDS, s) ? TASK_STATUS_WORDS[s] : "");

export function formatWhen(iso) {
  const d = new Date(str(iso));
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** True when an import row is still going: queued or running and not older than STALE_MS. */
export function importIsLive(imp, now = Date.now()) {
  if (!imp || (imp.state !== "queued" && imp.state !== "running")) return false;
  const t = Date.parse(str(imp.started_at));
  return !(Number.isFinite(t) && now - t > STALE_MS);
}
const importIsStale = (imp, now) => !!imp && (imp.state === "queued" || imp.state === "running") && !importIsLive(imp, now);

const when = (iso) => {
  const w = formatWhen(iso);
  return w ? ", " + w : "";
};
/** "Imported from the roadmap file .autonomous-team/roadmap.json, Oct 15, 2:02 PM: 520 tasks, 242 done, 278 remaining." */
export function succeededLine(imp) {
  const c = imp.counts && typeof imp.counts === "object" ? imp.counts : {};
  const where = imp.level === "roadmap_file" && str(imp.source_path) ? "the roadmap file " + imp.source_path : levelWords(imp.level);
  const numbers = isNum(c.tasks) && isNum(c.done) && isNum(c.remaining) ? ": " + c.tasks + " tasks, " + c.done + " done, " + c.remaining + " remaining" : "";
  return "Imported from " + where + when(imp.finished_at) + numbers + ".";
}

/**
 * The sentences for the latest import, in the order they are shown. `from` is the newest import that succeeded (the one the
 * rows on screen came from). A failed latest import keeps the previous plan on screen and says so.
 */
export function importSentences(latest, from, now = Date.now()) {
  if (!latest) return [NEVER_SENTENCE];
  if (latest.state === "queued" && importIsLive(latest, now)) return [QUEUED_SENTENCE];
  if (latest.state === "running" && importIsLive(latest, now)) return [RUNNING_SENTENCE];
  const out = [];
  if (importIsStale(latest, now)) out.push(STALE_SENTENCE);
  else if (latest.state === "failed") out.push(failureSentence(latest.error_code, latest.error_detail));
  else if (latest.state === "succeeded") {
    out.push(succeededLine(latest));
    const why = fallbackSentence(latest.level, latest.error_detail);
    if (why) out.push(why);
    if (latest.truncated === true) out.push(TRUNCATED_SENTENCE);
    return out;
  }
  if (from && from.id !== latest.id) out.push("Your previous plan, imported" + (formatWhen(from.finished_at) ? " " + formatWhen(from.finished_at) : "") + ", is still shown.");
  else if (!from) out.push("There is no earlier plan, so nothing is shown below.");
  return out;
}

/**
 * `getRepo()` answers { id, name, connected } for the picked repository, or null. `onChange` is told when the approved list
 * changes. A plan is read with GET /repos/{id}/plan; the approved proposals with GET /proposals?state=approved.
 */
export function createPlan({ call = api, getRepo, setTimer = setTimeout, clearTimer = clearTimeout, now = () => Date.now() }) {
  const view = h("div", { class: "pl-plan-view" });
  const live = h("p", { class: "pl-sr", role: "status", "aria-live": "polite", "data-testid": "pl-plan-live" });
  const root = h("section", { class: "pl-plan", "aria-labelledby": "pl-plan-h", "data-testid": "pl-plan" }, view, live);
  let plan = null; // the GET /plan answer
  let approved = null; // [] of proposals, or null while unread
  let approvedFailed = false;
  let status = "idle"; // idle | loading | ready | error
  let errorSentence = "";
  let note = ""; // the outcome of the last click
  let importing = false;
  let removing = false;
  let confirming = false;
  let showEvidence = false;
  let limited = 0;
  const open = new Map(); // milestone key -> { status: loading|ready|error, tasks, next, more }
  let poll = null;
  let ac = null;
  let seq = 0;
  let destroyed = false;
  let loadedFor = null;
  // True from stop() (the tab was left) until show() (it was opened again): nothing is read and no poll is armed meanwhile.
  let stopped = false;
  let lastStatus = null; // the import sentences last painted, so a change is announced once

  const gate = createRetryGate({
    onChange: (remaining) => {
      limited = remaining;
      if (remaining === 0 && note.startsWith("Too many imports")) note = "";
      paint();
    },
  });

  const repoId = () => {
    const r = getRepo();
    return r ? r.id : null;
  };
  const stopPoll = () => {
    if (poll !== null) clearTimer(poll);
    poll = null;
  };
  // Leaving the tab: stop the timer, drop the request that is out, and keep any load that finishes later from arming it again.
  const stop = () => {
    stopped = true;
    stopPoll();
    if (ac) ac.abort();
    ac = null;
    seq++;
  };
  // Opening the tab again: reads the plan and, while an import is live, polls.
  const show = () => {
    stopped = false;
    lastStatus = null;
    return load();
  };
  const announce = (text) => {
    sayLive(live, text);
  };

  async function load({ quiet = false } = {}) {
    stopPoll();
    if (stopped) return;
    const repo = getRepo();
    const mine = ++seq;
    if (ac) ac.abort();
    ac = null;
    if (!repo) {
      plan = approved = null;
      status = "ready";
      loadedFor = null;
      paint();
      return;
    }
    if (loadedFor !== repo.id) {
      plan = approved = null;
      loadedFor = repo.id;
      lastStatus = null;
      note = "";
      open.clear();
      showEvidence = false;
      confirming = false;
    }
    ac = new AbortController();
    const signal = ac.signal;
    if (!quiet || !plan) {
      status = "loading";
      paint();
    }
    try {
      const p = await call("GET", "/api/v1/repos/" + encodeURIComponent(repo.id) + "/plan", undefined, signal);
      if (mine !== seq || destroyed) return;
      plan = p && typeof p === "object" && Array.isArray(p.milestones) ? p : null;
      if (!plan) throw new Error("malformed plan");
      status = "ready";
      errorSentence = "";
      if (!quiet) open.clear();
    } catch (e) {
      if ((e && e.name === "AbortError") || mine !== seq || destroyed) return;
      status = "error";
      errorSentence = e && e.code === "not_found" ? IMPORT_REFUSALS.not_found : "The plan couldn't be loaded.";
      paint();
      return;
    }
    paint();
    await loadApproved(repo.id, signal, mine);
    if (mine !== seq || destroyed) return;
    paint();
    const latest = plan && plan.latest_import;
    if (!stopped && importIsLive(latest, now())) poll = setTimer(() => load({ quiet: true }), POLL_MS);
  }

  async function loadApproved(id, signal, mine) {
    const rows = [];
    let cursor = null;
    try {
      for (let page = 0; page < 20; page++) {
        const body = await call("GET", "/api/v1/proposals?repo_id=" + encodeURIComponent(id) + "&state=approved" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""), undefined, signal);
        if (mine !== seq || destroyed) return;
        for (const p of body && Array.isArray(body.proposals) ? body.proposals : []) if (p && typeof p.id === "string" && str(p.title)) rows.push(p);
        cursor = body && typeof body.next_cursor === "string" && body.next_cursor !== "" ? body.next_cursor : null;
        if (!cursor) break;
      }
      approved = rows.sort((a, b) => (isNum(a.roadmap_position) ? a.roadmap_position : 1e9) - (isNum(b.roadmap_position) ? b.roadmap_position : 1e9));
      approvedFailed = false;
    } catch (e) {
      if ((e && e.name === "AbortError") || mine !== seq || destroyed) return;
      approvedFailed = true;
      approved = approved || [];
    }
  }

  async function startImport() {
    const id = repoId();
    if (!id || importing) return;
    importing = true;
    note = "Starting the import…";
    announce(note);
    paint();
    try {
      await call("POST", "/api/v1/repos/" + encodeURIComponent(id) + "/plan-imports", undefined);
      note = "";
      importing = false;
      await load({ quiet: true });
      return;
    } catch (e) {
      if (e && e.name === "AbortError") {
        note = "";
      } else {
        note = importRefusal(e);
        if (isRateLimited(e)) gate.start(waitSeconds(e));
        announce(note);
        if (e && e.code === "import_running") {
          importing = false;
          await load({ quiet: true });
          return;
        }
      }
    }
    importing = false;
    paint();
  }

  async function removePlan() {
    const id = repoId();
    if (!id || removing) return;
    removing = true;
    confirming = false;
    note = "Removing the imported plan…";
    announce(note);
    paint();
    try {
      const res = await call("DELETE", "/api/v1/repos/" + encodeURIComponent(id) + "/plan", undefined);
      const r = res && res.removed && typeof res.removed === "object" ? res.removed : {};
      const parts = [];
      if (isNum(r.tasks_removed)) parts.push(r.tasks_removed + (r.tasks_removed === 1 ? " task" : " tasks"));
      if (isNum(r.proposals_removed)) parts.push(r.proposals_removed + (r.proposals_removed === 1 ? " undecided proposal" : " undecided proposals"));
      note = "The imported plan was removed" + (parts.length ? " (" + parts.join(" and ") + ")" : "") + ". Approved and rejected proposals were kept. You can import it again at any time.";
      announce(note);
      removing = false;
      await load();
      return;
    } catch (e) {
      note = e && e.name === "AbortError" ? "" : removeRefusal(e);
      announce(note);
    }
    removing = false;
    paint();
  }

  async function expand(m) {
    const have = open.get(m.key);
    if (have) {
      open.delete(m.key);
      paint();
      return;
    }
    open.set(m.key, { status: "loading", tasks: [], next: null, more: false });
    paint();
    await readTasks(m.key, null);
  }

  async function readTasks(key, cursor) {
    const id = repoId();
    if (!id) return;
    const mine = seq;
    const entry = open.get(key);
    if (!entry) return;
    try {
      const body = await call("GET", "/api/v1/repos/" + encodeURIComponent(id) + "/plan?milestone=" + encodeURIComponent(key) + (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""), undefined, ac ? ac.signal : undefined);
      if (mine !== seq || destroyed || open.get(key) !== entry) return;
      const rows = body && Array.isArray(body.tasks) ? body.tasks.filter((t) => t && str(t.task_key) && str(t.title)) : [];
      entry.tasks = cursor ? entry.tasks.concat(rows) : rows;
      entry.next = body && typeof body.next_cursor === "string" && body.next_cursor !== "" ? body.next_cursor : null;
      entry.status = "ready";
    } catch (e) {
      if ((e && e.name === "AbortError") || mine !== seq || destroyed || open.get(key) !== entry) return;
      entry.status = "error";
    }
    paint();
  }

  // ---- drawing ----

  function evidence(imp) {
    if (!imp || !showEvidence) return null;
    const reqs = Array.isArray(imp.github_requests) ? imp.github_requests.filter((r) => r && str(r.method) && str(r.path)) : [];
    const perms = imp.token_permissions && typeof imp.token_permissions === "object" ? imp.token_permissions : {};
    return h(
      "div",
      { class: "pl-plan-evidence", id: "pl-plan-evidence", "data-testid": "pl-plan-evidence" },
      h("h3", {}, "What the import asked GitHub (" + reqs.length + (reqs.length === 1 ? " request)" : " requests)")),
      reqs.length
        ? h("ul", {}, reqs.map((r) => h("li", { class: "pl-plan-req", "data-method": r.method }, r.method + " " + r.path + (isNum(r.status) ? " → " + r.status : ""))))
        : h("p", { class: "pl-plan-line" }, "It made no requests."),
      h("h3", {}, "Token permissions GitHub reported"),
      Object.keys(perms).length
        ? h("ul", {}, Object.keys(perms).sort().map((k) => h("li", { class: "pl-plan-perm", "data-level": str(perms[k]) }, k + ": " + str(perms[k]))))
        : h("p", { class: "pl-plan-line" }, "GitHub reported none.")
    );
  }

  function taskList(m, entry) {
    if (entry.status === "loading") return h("p", { class: "pl-plan-line" }, "Loading the tasks…");
    if (entry.status === "error")
      return h("div", {}, h("p", { role: "alert" }, "The tasks couldn't be loaded."), h("button", { type: "button", class: "pl-btn", onClick: () => ((entry.status = "loading"), paint(), readTasks(m.key, null)) }, "Try again"));
    if (entry.tasks.length === 0) return h("p", { class: "pl-plan-line" }, "This milestone has no tasks.");
    return h(
      "div",
      {},
      h(
        "ul",
        { class: "pl-plan-tasks", "aria-label": "Tasks in " + (str(m.title) || m.key) },
        entry.tasks.map((t) => {
          const words = taskStatusWords(t.status);
          const planned = isNum(t.planned_prs) && t.planned_prs > 0 && Array.isArray(t.merged_prs) ? " · " + t.merged_prs.length + " of " + t.planned_prs + " pull requests merged" : "";
          return h("li", { class: "pl-plan-task", "data-testid": "pl-plan-task", "data-status": str(t.status) }, h("span", { class: "pl-plan-task-title" }, t.title), h("span", { class: "pl-plan-task-meta" }, t.task_key + (words ? " · " + words : "") + planned));
        })
      ),
      entry.next ? h("button", { type: "button", class: "pl-btn", "data-testid": "pl-plan-more", onClick: () => readTasks(m.key, entry.next) }, "Show more tasks") : null
    );
  }

  const detailId = (key) => "pl-plan-detail-" + String(key).replace(/[^A-Za-z0-9_-]/g, "_");

  function table() {
    if (!plan || plan.milestones.length === 0) return null;
    const rows = [];
    for (const m of plan.milestones) {
      if (!m || !str(m.key) || !isNum(m.tasks) || !isNum(m.done) || !isNum(m.remaining)) continue;
      const entry = open.get(m.key);
      const label = str(m.title) || m.key;
      rows.push(
        h(
          "tr",
          { "data-testid": "pl-plan-milestone", "data-key": m.key },
          h(
            "th",
            { scope: "row" },
            h(
              "button",
              { type: "button", class: "pl-plan-toggle", "aria-expanded": String(!!entry), "aria-controls": detailId(m.key), "data-focus": "ms:" + m.key, onClick: () => expand(m) },
              h("span", { "aria-hidden": "true" }, entry ? "▾ " : "▸ "),
              label
            )
          ),
          h("td", {}, String(m.tasks)),
          h("td", {}, String(m.done)),
          h("td", {}, String(m.remaining))
        )
      );
      if (entry) rows.push(h("tr", { class: "pl-plan-detail", id: detailId(m.key) }, h("td", { colspan: "4" }, taskList(m, entry))));
    }
    const t = plan.totals && typeof plan.totals === "object" ? plan.totals : null;
    return h(
      "table",
      { class: "pl-plan-table", "data-testid": "pl-plan-table" },
      h("caption", { class: "pl-sr" }, "Milestones of the imported plan"),
      h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Milestone"), h("th", { scope: "col" }, "Tasks"), h("th", { scope: "col" }, "Done"), h("th", { scope: "col" }, "Remaining"))),
      h("tbody", {}, rows),
      t && isNum(t.tasks) && isNum(t.done) && isNum(t.remaining)
        ? h("tfoot", {}, h("tr", {}, h("th", { scope: "row" }, "Total"), h("td", {}, String(t.tasks)), h("td", {}, String(t.done)), h("td", {}, String(t.remaining))))
        : null
    );
  }

  function roadmap() {
    if (approved === null) return null;
    return h(
      "div",
      { class: "pl-plan-roadmap", "data-testid": "pl-plan-roadmap" },
      h("h3", {}, "Approved in fulcrumaxe"),
      approvedFailed ? h("p", { role: "alert" }, "The approved list couldn't be loaded.") : null,
      approved.length === 0 && !approvedFailed
        ? h("p", { class: "pl-plan-line", "data-testid": "pl-plan-roadmap-empty" }, "Nothing has been approved yet. Approve a proposal in the Inbox to put it here.")
        : h(
            "ol",
            { class: "pl-plan-approved", "aria-label": "Approved in fulcrumaxe" },
            approved.map((p) => {
              const stage = stageWords(p.work_item_stage);
              const ms = str(p.milestone_title) || str(p.milestone_key);
              return h("li", { "data-testid": "pl-plan-approved", "data-id": p.id }, h("span", { class: "pl-plan-task-title" }, p.title), h("span", { class: "pl-plan-task-meta" }, [stage ? "Stage: " + stage : "", ms].filter(Boolean).join(" · ")));
            })
          )
    );
  }

  function emptyState() {
    if (!plan || plan.milestones.length > 0) return null;
    const from = plan.imported_from;
    if (!from) return null;
    return h("p", { class: "pl-plan-line", "data-testid": "pl-plan-empty" }, from.level === "issues_discussions" ? ISSUES_LEVEL_EMPTY : EMPTY_SENTENCE);
  }

  function paint() {
    if (destroyed) return;
    const active = view.contains(document.activeElement) ? document.activeElement : null;
    const key = active && active.getAttribute ? active.getAttribute("data-focus") : null;
    const repo = getRepo();
    const head = h("h2", { id: "pl-plan-h", class: "pl-panel-title", tabindex: "-1", "data-focus": "heading" }, repo ? "Plan for " + repo.name : "Plan");
    if (!repo) {
      fill(view, head, h("p", { class: "pl-plan-line", "data-testid": "pl-plan-empty" }, "Pick a repository to see its plan."));
      return;
    }
    if (status === "loading" && !plan) {
      fill(view, head, h("p", { class: "pl-plan-line", "data-testid": "pl-plan-loading" }, "Loading the plan…"));
      return;
    }
    if (status === "error" && !plan) {
      fill(view,
        head,
        h("div", { "data-testid": "pl-plan-error" }, h("p", { role: "alert" }, errorSentence || "The plan couldn't be loaded."), h("button", { type: "button", class: "pl-btn", "data-focus": "retry", onClick: () => load() }, "Try again"))
      );
      return;
    }
    const latest = plan ? plan.latest_import : null;
    const liveNow = importIsLive(latest, now());
    const connected = repo.connected;
    const sentences = importSentences(latest, plan ? plan.imported_from : null, now());
    const canRemove = !!latest || (plan && plan.milestones.length > 0);
    const busy = importing || liveNow || !connected || limited > 0;
    // The import status changes by polling and the block is rebuilt on every paint, so a change is said once in the live region.
    const statusText = sentences.join(" ");
    if (lastStatus !== null && statusText !== lastStatus) announce(statusText);
    lastStatus = statusText;
    fill(view,
      head,
      !connected ? h("p", { class: "pl-plan-line", "data-testid": "pl-plan-detached" }, DETACHED_SENTENCE) : null,
      h(
        "div",
        { class: "pl-plan-head" },
        h("button", { type: "button", class: "pl-btn", "data-testid": "pl-plan-import", "data-focus": "import", "aria-disabled": busy ? "true" : "false", onClick: () => !busy && startImport() }, "Import plan"),
        latest ? h("button", { type: "button", class: "pl-btn", "data-testid": "pl-plan-evidence-toggle", "data-focus": "evidence", "aria-expanded": String(showEvidence), "aria-controls": "pl-plan-evidence", onClick: () => ((showEvidence = !showEvidence), paint()) }, showEvidence ? "Hide what it asked GitHub" : "Show what it asked GitHub") : null,
        canRemove && !confirming ? h("button", { type: "button", class: "pl-btn", "data-testid": "pl-plan-remove", "data-focus": "remove", "aria-disabled": removing || liveNow ? "true" : "false", onClick: () => !(removing || liveNow) && ((confirming = true), paint()) }, "Remove imported plan") : null
      ),
      confirming
        ? h(
            "div",
            { class: "pl-plan-confirm", role: "group", "aria-label": "Remove the imported plan?", "data-testid": "pl-plan-confirm" },
            h("p", {}, "Remove the imported plan for " + repo.name + "? Its milestones and tasks go, and so do the proposals nobody has decided on. Approved and rejected proposals stay, and no work item is touched. Importing again brings the plan back."),
            h("button", { type: "button", class: "pl-btn", "data-testid": "pl-plan-remove-yes", "data-focus": "remove-yes", "aria-disabled": removing ? "true" : "false", onClick: () => !removing && removePlan() }, "Yes, remove the plan"),
            h("button", { type: "button", class: "pl-btn", "data-testid": "pl-plan-remove-no", "data-focus": "remove-no", onClick: () => ((confirming = false), paint()) }, "Keep it")
          )
        : null,
      h("div", { class: "pl-plan-status", "data-testid": "pl-plan-status" }, sentences.map((s) => h("p", { class: "pl-plan-line" }, s))),
      note ? h("p", { class: "pl-plan-sentence", "data-testid": "pl-plan-note" }, note) : null,
      status === "error" ? h("p", { role: "alert" }, errorSentence || "The plan couldn't be loaded.") : null,
      evidence(latest),
      emptyState(),
      table(),
      roadmap()
    );
    if (key) {
      const again = [...view.querySelectorAll("[data-focus]")].find((n) => n.getAttribute("data-focus") === key);
      const fallback = confirming ? "remove-no" : key === "remove-yes" || key === "remove-no" ? "remove" : null;
      // The button is gone (the plan was removed, so is its button): the safe next stop is the one after it, else the heading.
      const target = again || (fallback ? [...view.querySelectorAll("[data-focus]")].find((n) => n.getAttribute("data-focus") === fallback) : null) || view.querySelector("#pl-plan-h");
      if (target) target.focus();
    }
  }

  paint();
  return {
    el: root,
    load: show,
    show,
    stop,
    destroy() {
      destroyed = true;
      stopPoll();
      if (ac) ac.abort();
      gate.cancel();
      view.replaceChildren();
    },
  };
}
