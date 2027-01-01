import { z } from "zod";
import type { Pool } from "pg";
import { COPY, checkNotRunReason } from "@fulcrumaxe/runner-protocol";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { FILE_LIST_NOTICE_COPY_KEY, REVIEW_STOP_COPY_KEY, SPLIT_BUDGET_SHORT_CODE, getWorkItemActivity } from "@fx/core/src/work-items/activity.js";
import { readJobFailedSentence } from "@fx/core/src/work-items/stalled.js";
import { PUBLIC_CHANGE_STATES } from "@fx/core/src/repos/publicChangeCopy.js";
import { NOT_CHECKED_WHY, VERIFY_DETAIL_CODES,VERIFY_HOLD_REASONS, VERIFY_METHODS, VERIFY_REASON_CODES, VERIFY_ROW_STATUSES, VERIFY_RUN_WAITS } from "@fx/core/src/verify/rows.js";
import { PERSON_ANSWERS } from "@fx/core/src/verify/personAnswers.js";
import { JOURNEY_REASONS,JOURNEY_STATUSES, NOTED_MARKS, NOTED_WROTE_MAX, STEP_RESULTS, readVerifyAttempt } from "@fx/core/src/work-items/verifyDetail.js";
import { SAVED_IN } from "@fx/core/src/verify/saves.js";
import { APPROVE_BLOCKED_CODES, OPERATOR_ACTIONS } from "@fx/core/src/work-items/operatorActions.js";
import { STACKED_WAIT_STATES, readConflictState, readMergeGateStop, readMergeQueueState, readQueueWait, readSiblingConflict, readStackedWait } from "@fx/core/src/work-items/mergeReadiness.js";
import { statusSentence } from "@fx/core/src/setup-requests/copy.js";
import { readPrivateHold } from "@fx/core/src/work-items/privateNeeds.js";
import { readReviewRounds } from "@fx/core/src/work-items/reviewFindings.js";
import { readChildLaunch } from "@fx/core/src/decisions/childLaunch.js";
import { readSplitChildren } from "./split-parent-children.js";
import { RUNNER_DAILY_LIMIT_SENTENCE, SELF_CLEARING_WAIT_SENTENCES, isSelfClearingReviewWait, mergeQueue } from "@fx/pipeline";
import { firstRunTerms } from "@fx/pipeline/estimate";
import { remainingAccountBudgetUsd } from "@fx/spend";
import { childLaunchRoom } from "@fx/pipeline";
import { envelopeDeps } from "./proposal-envelopes.js";
import { setupRequestDeps } from "./setupRequests.js";
import { engineSettingsDeps } from "./engine.js";
import type { RouteEntry } from "../registry.js";
import { UUID_RE, notFound } from "./run-actions.js";
import { runnerUsageSchema } from "./runs.js";
import { runEndedSentence, withRunnerWords, type RunEndedCheck } from "./runnerLineWords.js";
import { readRunWait, runWaitSchema } from "./runnerWait.js";

/**
 * D#483 P4: `GET /api/v1/work-items/{id}/activity`, what the pipeline is doing for one work item. Read only, session
 * only (the Pipeline app's detail panel), member. Every list is bounded and every text is capped by the reader in
 * @fx/core; model text (comments, the Spec, run summaries) is plain text for the caller to show as text only.
 */
// D#749 VERIFY-OBSERVABILITY: one attempt's journeys and steps. Closed words and counts, plus two bounded, cleaned strings per step (the tester's label, at most 120 characters, and, on the last step of a journey that did not pass, the page fact it recorded, at most 200): both are untrusted text, shown as text only.
export const verifyAttemptSchema = z.object({
  attempt: z.number().int(),
  status: z.enum(VERIFY_ROW_STATUSES),
  reason: z.enum(VERIFY_REASON_CODES).nullable(),
  method: z.enum(VERIFY_METHODS).nullable(),
  started_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  progress: z.object({ parts: z.number().int().min(0), checked: z.number().int().min(0), total: z.number().int().min(0), commits_differ: z.boolean(), problem_part: z.number().int().min(1).optional(), asked_again: z.boolean().optional() }).optional(),
  journeys: z.array(
    z.object({
      id: z.string(),
      source: z.enum(["criterion", "recheck", "standing", "other"]),
      criterion: z.number().int().nullable(),
      status: z.enum(JOURNEY_STATUSES),
      reason: z.enum(JOURNEY_REASONS).nullable(),
      steps_done: z.number().int(),
      evidence: z.object({ page_fact: z.boolean(), undo_checked: z.boolean(), reloaded: z.boolean(), nothing_changed: z.literal(true).optional(), put_back_by_server: z.literal(true).optional(), put_back: z.enum(["done", "pending", "failed"]).optional(), undone_under: z.string().optional() }),
      console_errors: z.number().int(),
      console_kinds: z.array(z.string()).optional(),
      refused: z.array(z.string()).optional(),
      refused_more: z.boolean().optional(),
      for_person: z.string().optional(),
      reported_fail: z.boolean().optional(),
      judged_without_acting: z.literal(true).optional(),
      seen_unsure: z.enum(["page_too_large", "text_hidden", "text_unseen"]).optional(),
      seen_on: z.string().optional(),
      not_checked: z.enum(NOT_CHECKED_WHY).optional(),
      why: z.string().optional(),
      noted: z.object({ mark: z.enum(NOTED_MARKS).optional(), kept: z.enum(SAVED_IN).optional(), wrote: z.number().int().min(0).max(NOTED_WROTE_MAX) }).optional(),
      steps: z.array(z.object({ index: z.number().int(), label: z.string(), result: z.enum(STEP_RESULTS), reason: z.enum(JOURNEY_REASONS).nullable(), note: z.string().nullable() })),
    }),
  ),
  attempts: z.array(z.object({ attempt: z.number().int(), status: z.enum(VERIFY_ROW_STATUSES), reason: z.enum(VERIFY_REASON_CODES).nullable(), at: z.string(), left_for_person: z.number().int().min(0).optional(), person_judged: z.enum(["works", "broken"]).optional() })),
});

export const activityResponseSchema = z.object({
  stage: z.string(),
  halted: z.boolean(),
  waiting_on_answer: z.boolean(),
  repo: z.object({ owner: z.string(), name: z.string() }).nullable(),
  issue_number: z.number().int().nullable(),
  pr_number: z.number().int().nullable(),
  auto_merge: z.boolean(),
  comments: z.array(z.object({ role: z.string().nullable(), body: z.string(), created_at: z.string() })),
  comments_truncated: z.boolean(),
  spec: z.object({ version: z.number().int(), body: z.string() }).nullable(),
  runs: z.array(
    z.object({
      id: z.string().uuid(),
      role: z.string(),
      status: z.string(),
      usd: z.number().nullable(),
      created_at: z.string(),
      summary: z.string().nullable(),
      lines: z.array(z.object({ at: z.string(), text: z.string() })),
      // D#6 C42-3: where the run ran, and for a run on the person's machine its cost as a state (never a silent 0), a sentence for the states with no figure, and when the runner last checked in.
      runtime: z.string().optional(),
      // A refused run only: the fixed code that says why it was refused (the status stays refused_spend).
      failure_reason: z.string().optional(),
      runner_usage: runnerUsageSchema.nullable().optional(),
      runner_usage_state: z.enum(["recorded", "not_priced", "not_recorded"]).nullable().optional(),
      runner_usage_note: z.string().nullable().optional(),
      runner_checked_in_at: z.string().nullable().optional(),
      // D#6 C42-3b: a runner run only: why it is not running yet (present only while it is pending), with the sentence to show.
      wait: runWaitSchema.nullable().optional(),
    }),
  ),
  runs_truncated: z.boolean(),
  steps: z.array(
    z.object({
      kind: z.string(),
      state: z.string(),
      code: z.string().nullable(),
      result: z.string().nullable(),
      reasons: z.array(z.string()),
      at: z.string(),
      finished_at: z.string().nullable(),
    }),
  ),
  notice: z.object({ kind: z.enum(["not_feasible", "needs_human", "check_failed", "no_file_list", "respec_failed", "build_slot_wait", "resume_refused", "spec_refused", "superseded", "review_limit_wait", "public_update_stopped", "no_change", "job_failed", "spend_wait"]), reason: z.string(), resets_at: z.string().optional(), failed_files: z.array(z.object({ name: z.string(), hint: z.string().optional() })).max(20).optional(), failed_files_more: z.number().int().min(1).optional(), out_of_scope_files: z.array(z.object({ path: z.string(), kind: z.enum(["modified", "added"]) })).max(20).optional(), out_of_scope_files_more: z.number().int().min(1).optional() }).nullable(),
  // D#598 P7c: present only while the newest review round was a merge-only re-check; `sentence` is the approved line.
  review_recheck: z.object({ kind: z.literal("merge_only"), sentence: z.string() }).nullable().optional(),
  // D#598 P1f-6a: the item's change to its paired public repo; absent when the item has none. `sentence` is fixed words; `actions` is empty until the actions ship.
  public_change: z
    .object({
      state: z.enum(PUBLIC_CHANGE_STATES),
      code: z.string().nullable(),
      sentence: z.string(),
      repo: z.string(),
      branch: z.string(),
      pr_number: z.number().int().nullable(),
      pr_url: z.string().nullable(),
      head_sha: z.string().nullable(),
      actions: z.array(z.enum(["retry_push", "open_pr", "build_again"])),
      // The private commit a press of retry_push is for; the press sends it back as `commit`. Null when none is known or retry_push is not offered.
      retry_commit: z.string().nullable(),
    })
    .nullable()
    .optional(),
  // D#598 P1f-5d-ui: what the branch cleanup of the item's current close did; absent until it has recorded a branch outcome. `sentence` is fixed words.
  branch_cleanup: z.object({ sentence: z.string() }).optional(),
  // What a hold could and could not do about a merge already handed to GitHub; absent when there is nothing to say. `sentence` is fixed words.
  merge_hold: z.object({ sentence: z.string() }).optional(),
  // Which behaviour the last review showed no working test for, where no further fix round was started for it; absent otherwise.
  not_shown: z.object({ sentence: z.string() }).optional(),
  // D#694 B6-5: the item's merge-queue state, derived on this read from its facts (never stored), the same function the merge-ready list, Inbox and the stalled list use. Absent when the item was never queued. `at` is an ISO instant for the viewer's zone.
  merge_queue: z
    .object({ state: z.enum(["queued", "removed", "not_in_queue", "no_answer"]), position: z.number().int().optional(), removed_by: z.enum(["you", "person", "unknown", "github"]).optional(), reason: z.string().optional(), at: z.string() })
    .optional(),
  // D#519 MQ4-d: present only while a merge-conflict fix round runs for the item (derived on this read; gone on the next read after it ends). `of` is the round bound.
  conflict_round: z.object({ running: z.literal(true), kind: z.enum(["conflict", "renumber", "overlap", "overlap_review"]).optional(), attempt: z.number().int(), of: z.number().int(), base_ref: z.string().nullable() }).optional(),
  // D#519 MQ4-d: present only for an item whose queue entry stopped at a merge conflict. `kind`: `attempts_spent` (fix rounds were tried), `foreign_commits` (the conflict files hold commits the platform did not write), `direct` (no fix round ran). `files` is at most 100 repository paths; `base_ref` is null when it was not recorded.
  conflict_stop: z.object({ kind: z.enum(["attempts_spent", "foreign_commits", "direct"]), attempts: z.number().int(), files: z.array(z.string()), base_ref: z.string().nullable() }).optional(),
  // D#519 MQ5-c1: present only for an item whose own queue entry waits (`ahead`: entries in front of it in this repository's queue) or stopped with a code whose sentence names a branch, a resource, a key or a parent pull request. Derived on this read; every field is optional and absent when unknown.
  queue_wait: z
    .object({ ahead: z.number().int().min(0).optional(), branch: z.string().nullable().optional(), resource: z.string().nullable().optional(), key: z.string().nullable().optional(), main_key: z.string().nullable().optional(), parent_pr: z.number().int().min(1).nullable().optional() })
    .optional(),
  // D#598 P3c: a queued stacked child's place, derived on this read from its queue entry and its parent's. `parent_pr` is the number the entry records (null when unknown). Absent for every other item.
  stacked_wait: z.object({ state: z.enum(STACKED_WAIT_STATES), parent_pr: z.number().int().nullable() }).optional(),
  // Present only while the item's newest waiting fact is the one a merge in the repository left: another pull request merged and this one may now conflict with the base. `after_pr` is the merged pull request's number. Derived on this read; absent otherwise.
  sibling_conflict: z.object({ after_pr: z.number().int().min(1) }).optional(),
  // Live bug 138: present only while the item's newest merge-gate fact is a stop for a person (`ready_human_merges`) and no new head was pushed since. `reasons` are the gate's fixed reason codes; the card words them. Derived on this read from the stored fact.
  merge_gate_stop: z.object({ reasons: z.array(z.string()), at: z.string() }).optional(),
  // Present only for a paired repository's item at review_passed whose approved Spec asks for changes to private-only paths, which this change does not make. `sentence` names them and says what to do. Derived on this read.
  private_hold: z.object({ sentence: z.string() }).optional(),
  // What the reviewers said on each reviewed head, newest first; absent when nothing was reviewed. Model text: redacted (secrets, email addresses), cut, and shown as plain text only.
  reviews: z.array(z.object({
    head: z.string(),
    at: z.string(),
    reviewers: z.array(z.object({ role: z.string(), verdict: z.enum(["pass", "unproven", "not-counted", "needs-fix", "fail", "unverifiable", "running", "none"]), findings: z.array(z.string()).max(10), findings_more: z.number().int().min(0), findings_unshown: z.number().int().min(0), summary: z.string().nullable(), not_checked: z.string().nullable(), unverified: z.array(z.string()).max(10), earlier_asked_changes: z.boolean(), earlier_findings: z.array(z.string()).max(10), earlier_findings_more: z.number().int().min(0), earlier_findings_unshown: z.number().int().min(0) })),
  })).max(5).optional(),
  // D#598 P8c-3: present only while a setup request holds the item. `sentence` is the request's status sentence (null when it has none: a withdrawn request, or one that closed meanwhile; the card then shows its own pause line).
  setup_pause: z.object({ state: z.enum(["open", "withdrawn"]), sentence: z.string().nullable() }).nullable().optional(),
  // Present only while the merge check or a restart that nobody presses for waits on a stop, a spending question or the dial. `sentence` is fixed words.
  start_hold: z.object({ sentence: z.string() }).optional(),
  // D#483 S5-b2c-2: present only for a planned PR child that has not started and has something to say: the reason it does not launch (a fixed sentence, derived on this read) and what the card offers with it, and/or the warning that it waits on a sibling (a person may still start it).
  child_launch: z
    .object({
      code: z.string().nullable(),
      sentence: z.string().nullable(),
      offers: z.enum(["close", "parent", "start"]).nullable(),
      // With offers "start": the sub-item approve route's target (POST /work-items/{work_item_id}/sub-items/{key}/approve).
      start: z.object({ work_item_id: z.string(), key: z.string() }).optional(),
      warning: z.object({ code: z.literal("waiting_on_planned_pr"), sentence: z.string() }).nullable(),
    })
    .optional(),
  // D#7 start gate (c): present only for an item that went through the start gate. `sentence` is fixed text; `name` is a person's display name (plain text); `at` is null while an ask is open.
  start_decision: z
    .object({
      state: z.enum(["asked", "started", "declined", "withdrawn", "unknown"]),
      by: z.enum(["person", "dial"]).nullable(),
      name: z.string().nullable(),
      at: z.string().nullable(),
      sentence: z.string(),
    })
    .optional(),
  // D#7 DW-R5: the class 2 and class 3 receipts recorded for the item, newest first (at most 50). Present only when the item has one; `receipts_total` only when more exist than are listed.
  receipts: z
    .array(
      z.object({
        id: z.string().uuid(),
        label: z.string(),
        class: z.union([z.literal(2), z.literal(3)]),
        at: z.string(),
        by: z.enum(["policy", "person"]),
        chosen: z.string(),
        rejected: z.string(),
      }),
    )
    .optional(),
  receipts_total: z.number().int().optional(),
  // D#6: on a bug item a person's "doesn't work" filed: the checked item, its pull request and the points that do not work. `text` and `note` are untrusted plain text.
  verify_source: z
    .object({
      item_id: z.string().uuid(),
      issue_number: z.number().int().nullable(),
      pr_number: z.number().int(),
      points: z.array(z.object({ point: z.number().int().min(0), count: z.number().int().min(1), text: z.string().nullable(), note: z.string().nullable() })),
    })
    .optional(),
  // D#749 V4b: the item's newest verify row, present only while verification is on for its repository and the item has a row. Closed values only: nothing a page or a tester wrote, no address, no account name. `reason` is set only for `unverified`; `journeys` only for `verified` or `failed`.
  verify: z
    .object({
      status: z.enum(VERIFY_ROW_STATUSES),
      reason: z.enum(VERIFY_REASON_CODES).nullable(),
      // D#749: a closed code beside an `unverified` reason (why the answer was refused, or the runner's named end of the job); null otherwise.
      detail: z.enum(VERIFY_DETAIL_CODES).nullable(),
      method: z.enum(VERIFY_METHODS).nullable(),
      journeys: z.object({ total: z.number().int(), passed: z.number().int(), failed: z.number().int(), other: z.number().int(), standing: z.number().int().optional() }).nullable(),
      account: z.enum(["matched", "mismatch", "unverifiable"]).nullable(),
      criteria: z.object({ browser: z.array(z.number().int()), checks: z.array(z.number().int()), person: z.array(z.number().int()).optional() }),
      checks_why: z.string().optional(),
      left_for_person: z.number().int().min(0).optional(),
      criteria_unread: z.number().int().min(1).optional(),
      // D#6: the points a passed check left to a person, each with the last answer. `text` and `note` are untrusted plain text. `status` above reads `failed` while one is `broken`.
      person_check: z
        .object({
          row_id: z.string().uuid(),
          merge_sha: z.string(),
          verdict: z.enum(["open", "works", "broken"]),
          judgeable: z.boolean(),
          can_answer: z.boolean().optional(),
          points: z.array(z.object({ point: z.number().int().min(0), count: z.number().int().min(1), text: z.string().nullable(), why: z.string().optional(), answer: z.enum(PERSON_ANSWERS).nullable(), note: z.string().nullable(), by: z.string().nullable(), at: z.string().nullable() })),
        })
        .optional(),
      hold: z.object({ reason: z.enum([...VERIFY_HOLD_REASONS, ...VERIFY_RUN_WAITS]), since: z.string(), sentence: z.string().optional() }).optional(),
      refused: z.array(z.string()).optional(),
      // D#6: a second try that checks what the app already runs, with no deploy: the first 7 characters of that commit.
      live_version: z.string().optional(),
      // D#6: what the newest check saved and has not put back, read now: `pending` while it is still being tried, `left` the kinds of thing given up on,
      // `changed` those left because someone else changed them meanwhile, `used` those left because they have been used.
      put_back: z.object({ pending: z.boolean(), left: z.array(z.string()), changed: z.array(z.string()).optional(), used: z.array(z.string()).optional() }).optional(),
      // Present only on a `pending` or `deploying` row that waits for another row's deploy or check of the same repository to finish. `sentence` is the fixed line to show; the numbers name that row.
      waits_for: z.object({ pr_number: z.number().int(), issue_number: z.number().int().nullable(), sentence: z.string() }).optional(),
      // Bug 174: on a merged child of a split parent. `waits_for_sibling`: a sibling is unfinished, so no check opens yet; `sentence` is the fixed line to show. `with_sibling`: this child merged before
      // its last sibling and has no check of its own; every value above is the shared row's (that child's pull request and plan key are named, `sentence` is the fixed line).
      waits_for_sibling: z.object({ pr_number: z.number().int().nullable(), key: z.string(), sentence: z.string() }).optional(),
      with_sibling: z.object({ pr_number: z.number().int().nullable(), key: z.string(), sentence: z.string() }).optional(),
      // A merged item with no check although one is due (no row, status `pending`): the merge could not be tied to its own pull request, or no check has opened for half
      // an hour. `sentence` is the fixed line to show in place of the status.
      not_opened: z.object({ sentence: z.string() }).optional(),
      bug_item_id: z.string().uuid().nullable(),
      pr_number: z.number().int(),
      at: z.string(),
      // The newest attempt's journeys and steps, with the list of attempts (null only if the rows changed between the two reads).
      attempt_detail: verifyAttemptSchema.nullable().optional(),
    })
    .optional(),
  actions: z.array(z.enum(OPERATOR_ACTIONS)),
  // Present only when the approve route would refuse an item at `triaged` because the pipeline already sorted it.
  approve_blocked: z.enum(APPROVE_BLOCKED_CODES).optional(),
  // Present only on an item at `spec_ready` whose Spec leaves a point to a person: who checks what after the merge.
  approval_check: z
    .object({ total: z.number().int(), browser: z.number().int(), checks: z.number().int(), marked: z.array(z.object({ n: z.number().int(), text: z.string(), mark: z.string(), note: z.string().optional() })), person: z.array(z.object({ n: z.number().int(), text: z.string(), why: z.string().nullable() })), nothing_by_browser: z.boolean(), person_unlisted: z.number().int().optional() })
    .optional(),
  // Present only on an item at `spec_ready` whose Spec plans two or more pull requests: the item itself is never built.
  split_children: z
    .object({ planned: z.number().int(), made: z.number().int(), started: z.number().int(), closed: z.number().int(), held: z.array(z.object({ sentence: z.string().nullable(), count: z.number().int() })) })
    .optional(),
  close_on_github: z.boolean(),
  // Request changes: why it is not offered on an open pull request (`live`, `rounds`), else null; and the notes sent with it, newest last (the person's own text).
  request_changes_blocked: z.enum(["live", "rounds"]).nullable(),
  change_requests: z.array(
    z.object({ mine: z.boolean(), name: z.string().nullable(), note: z.string(), at: z.string(), state: z.enum(["waiting", "sent", "dropped"]), run_id: z.string().uuid().nullable() }),
  ),
  // D#1013: the item's closings, newest last, at most 10; present only while the item has at least one. `name` is the closer's display name, null when it is the caller (`mine`) or that member left. `reason` is the person's own words, or null.
  closings: z.array(z.object({ mine: z.boolean(), name: z.string().nullable(), reason: z.string().nullable(), at: z.string() })).optional(),
});

/** D#587 live bug 141: why a split Spec's pull requests are not made yet. The numbers are read at the request; without them the sentence still says what is needed. */
export function splitBudgetSentence(money: { left: number; need: number; budget: "model" | "compute" } | null): string {
  const fmt = (n: number): string => `$${n.toFixed(2)}`;
  const made = "The pull requests of this Spec are made as soon as it allows it.";
  if (money === null) return `This month's budget is below what the first run needs. ${made} Raise it in Budget & Billing.`;
  // Compute is the plan's allowance (the run's model is paid by the operator's or the member's own plan), so the advice is about the plan, not a model budget.
  if (money.budget === "compute") return `This month's compute allowance has ${fmt(money.left)} left; the first run needs ${fmt(money.need)} of it. ${made} See Budget & Billing for the plan's allowance.`;
  return `This month's budget has ${fmt(money.left)} left; the first run needs ${fmt(money.need)}. ${made} Raise the monthly model budget in Budget & Billing.`;
}

/** D#483: the sentence for a build that waits for a slot. Fixed words around a wait code and an issue number; nothing from the item's own text. */
export function buildWaitSentence(code: string, holder: { issue_number: number | null; stage: string } | null, autoStart = true, stage?: string): string {
  // The card shows this only while the wait fact is fresh, that is while the build's workflow is still asking (every minute, for up to four hours after the start),
  // so the build starts by itself in that time whatever the item's stage. What differs is after it: `autoStart` says the slot wake would still start it.
  const button = stage === "needs_human" ? "Build again" : "Approve the Spec and build";
  const after = autoStart ? "starts by itself" : `starts by itself if a slot is free within four hours of being started. After that the cloud stops asking, and a person has to press ${button} once a slot is free`;
  if (code === "waiting_for_build_slot_account") return `Waiting for a build slot. Your account is already building as many items at once as its limit allows. This build ${after}${autoStart ? " when one of them is done" : ""}.`;
  const who = holder !== null && holder.issue_number !== null ? `issue #${holder.issue_number}` : "another item";
  return `Waiting for a build slot. All build slots for this repository are in use; ${who} is holding one. This build ${after}${autoStart ? " after that" : ""}.`;
}

/** Bug 173: the line for a post-merge check that waits for another item's deploy or check in the same repository (the stage runs one at a time). Fixed words around two numbers. */
export function verifyTurnSentence(waitsFor: { pr_number: number; issue_number: number | null }): string {
  const who = waitsFor.issue_number !== null ? `issue #${waitsFor.issue_number}` : `pull request #${waitsFor.pr_number}`;
  return `Waits for ${who}'s check to finish. This repository's checks run one at a time.`;
}

/** Bug 174: a planned child is named by its pull request when it has one, else by its plan key (it never has an issue number); the key is a closed `[a-z0-9-]` word. */
const siblingName = (n: { pr_number: number | null; key: string }): string => (n.pr_number !== null ? `#${n.pr_number}` : n.key !== "" ? `the "${n.key}" pull request` : "the other planned pull request");

/** Bug 174: a merged child waits for a sibling that is not finished: the family is checked once, when the last one merges. */
export function verifySiblingWaitSentence(sibling: { pr_number: number | null; key: string }): string {
  return `Checks once ${siblingName(sibling)} merges.`;
}

/** Bug 174: a merged child that merged before its last sibling shows the check that ran on the sibling's merge, which included this one. */
export function verifyWithSiblingSentence(sibling: { pr_number: number | null; key: string }): string {
  return `Checked together with ${siblingName(sibling)}, which merged last and included this merge.`;
}

/** The reason the runner gave for a check it could not run safely, as the run_checks row recorded it; a result with no reason (or no row yet) carries none. */
export async function readCheckReason(pool: Pool, accountId: string, userId: string, runId: string): Promise<RunEndedCheck> {
  const row = await withTenant(pool, accountId, userId, async (client) =>
    (await client.query<{ reason: string | null }>("SELECT reason FROM run_checks WHERE run_id = $1::uuid", [runId])).rows[0],
  );
  return { result: { reason: row?.reason == null ? null : checkNotRunReason(row.reason) } };
}

export const workItemActivityRoutes: RouteEntry[] = [
  {
    method: "GET",
    path: "/api/v1/work-items/{id}/activity",
    operationId: "getWorkItemActivity",
    summary: "What the pipeline is doing for one work item",
    description:
      "Session only, member. The stage, `halted` (true while a customer halt stands: set by a halt at any stage, cleared only by a person's Approve, Build again, Back to discussion or Treat as a feature that came after it), `waiting_on_answer` (true while an agent's question about this item is open or overdue and was asked by the item's newest executor run: derived from that question, so it is false once the question is answered, withdrawn, or the item has a newer run), the panel's signed comments, the newest Spec, the item's newest agent runs (oldest first, each with its summary and activity lines) and the run actions aimed at it, plus `setup_pause` ({ state: open | withdrawn, sentence }, present only while a setup request holds the item: `sentence` is that request's status sentence, null when it has none, and the card then shows a generic pause line), plus the repo, the issue number, the pull request number when a reviewer or a run's own report names one, the repo's real auto-merge setting, and a `notice` ({ kind, reason }, or null) when the pipeline stopped and needs a person: `not_feasible` (the project manager's reason the request cannot be built as written) or `needs_human` (the executor's own account of a build that ended without a pull request) or `check_failed` (the Check the build button could not decide; a fixed sentence) or, for an item at `spec_ready` or `needs_human` whose newest Spec has no readable file list, `no_file_list` (a build was refused for it, or a run ended without a pull request for it: the fixed sentence says to Re-spec, then Build again) or `respec_failed` (the last Re-spec's file list could not be read, so nothing was changed; a fixed sentence) or `build_slot_wait` (not a stop: an item at `spec_ready` or `needs_human` whose build is waiting for a build slot; the fixed sentence says why and, for the repository's slot, which item holds it) or `resume_refused` (an item at `in_progress` or `changes_requested` whose answered question did not resume it, while nothing of it is running: `reason` is a fixed CODE such as `prompt_not_retained`, `work_item_not_resumable` or `resume_pause_expired`, not a sentence, and the app shows its own words for it) or `spend_wait` (not a stop: the item stands on an open spending question, its own or its parent's; a fixed sentence with the figure on that question's button, shown as enough only when no other item draws on the limit) or `superseded` (a closed request the pipeline retired in favour of its tracked item: `reason` is that item's id when it belongs to the same account, else an empty string, and the app shows its own words and a link) or `spec_refused` (an item at `triaged` whose short Spec was refused: `reason` is a fixed CODE from the short-Spec step, such as `invalid_spec_output` or `planned_split_missing`, or `refused` for one the cloud does not know; the app shows its own words for it). `actions` lists what the caller may do to the item right now, from the same table the action routes use (`build_again`, `respec`, `back_to_discussion`, `treat_as_feature`, `close`, `reopen`): empty for a member, an external item, an item with a live run, or a stage none applies to. `approve_blocked` is present only when the approve route would refuse an item at `triaged` for its state (`question` or `already_triaged`: an item the pipeline already sorted that is still at `triaged`). `approval_check` is present only on an item at `spec_ready` whose newest Spec marks its points or leaves one to a person: `total`, `browser` and `checks` counts, `marked` (the points the browser will check, each with `n`, `text` as untrusted plain text and `mark`, a fixed phrase saying what it was marked as changing), `person` (each with its number `n`, `text` as untrusted plain text, and `why`, a fixed sentence or null) and `nothing_by_browser`, true when the Spec marks points for a person and leaves none for the browser check (such a Spec is never approved by the autonomy setting); `person_unlisted`, present only for a Spec with too many criteria to list, is how many more are a person's. `split_children` is present only on an item at `spec_ready` whose Spec plans two or more pull requests (the item itself is never built): `planned`, how many of them are `made` as items (follow-ups are not counted), how many of those have `started`, how many are `closed` without merging, and `held`, the ones not started, grouped by what their own cards say to this caller (null when a card says nothing). `public_change` is present only for an item with a change to a paired public repository: its `state`, the stored refusal `code`, a fixed `sentence` (a code the app does not know reads \"Refused: the change was not sent\"), the public `repo`, `branch`, pull request and `head_sha`, `actions` (the buttons it offers, of `retry_push` and `open_pr`) and `retry_commit` (the private commit a press of `retry_push` is for, which the press sends back as `commit`; null when none is known or it is not offered). `start_decision` is present only for an item that went through the start gate: `state` (`asked`, `started`, `declined`, `withdrawn`, or `unknown` for a state the cloud does not know), `by` (`person` or `dial`, null while nobody has decided), the person's display `name`, `at` and a fixed `sentence` to show as it is. `receipts` is present only for an item with a class 2 or class 3 decision receipt, newest first, at most 50: each has the receipt `id`, the decision's `label`, its `class` (2 or 3), `at`, `by` (`policy` when the dial decided, else `person`) and the `chosen` and `rejected` option ids (the fixed words \"(not shown)\" for a value that is not a plain id). `receipts_total` is the full count, present only when more exist than are listed. `verify` is present only while the post-merge check is on for the item's repository and the item has a row: the newest row's `status` (`pending` and `deploying` have not started, `running`, then `verified`, `failed` or `unverified`), `reason` (a closed code, only for `unverified`), `method` (how the browser was driven, or null), `journeys` ({ total, passed, failed, other, standing }, only for a finished `verified` or `failed` row; `standing`, present only above 0, is how many passed journeys are not Spec points), `account` (`matched`, `mismatch` or `unverifiable`, or null), `criteria` ({ browser, checks, person }: the Spec criteria's numbers the browser check covered, the ones left to the code checks, the reviewers and the acceptance tester, and the ones left for a person to check), `left_for_person` (how many criteria are left for a person: above 0, a `verified` result covers only part of the checklist; `person` and `left_for_person` are absent on a row opened before they were recorded), `criteria_unread` (how many criteria were past the 30 the check reads; they are counted in `left_for_person`; present only above 0), `hold` ({ reason, since }, present only on a `pending` or `deploying` row held back by one of the stage's limits: `unconfigured`, `run_over_daily`, `daily_cap` or `daily_count` (the repository has started its checks for the UTC day; `sentence` then says how many), or by a sign-in no runner has reported yet: `needs_sign_in` (on a `playwright_sandbox` row: the app did not recognise the check's session, and it runs again), or, for a sandbox check, by the account's budget or the sandbox capacity: `account_budget` or `sandbox_capacity`; `since` is when that wait began), `waits_for` ({ pr_number, issue_number, sentence }, present only on a `pending` or `deploying` row that waits for another item's deploy or check of the same repository to finish: the check runs one item at a time), `waits_for_sibling` ({ pr_number, key, sentence }, present only on a merged child of a split parent while a sibling is not finished: no check opens until every sibling has merged or ended, and the status is then `pending`), `with_sibling` ({ pr_number, key, sentence }, present only on a merged child that merged before its last sibling: it has no check of its own, the family is checked once on the last child's merge, and every verify value here is that shared check's), `refused` (what the app refused a sandbox check's session, as method and route name), `person_check` ({ row_id, merge_sha, verdict: open, works or broken, judgeable, points: each with its `point` number (0 is the one answer for every criterion past the first 30 when there are too many to list), `count`, `text`, `why` (one sentence saying why a person has to look), `answer`, `note`, `by` and `at` }), present on a row the browser passed that left points to a person: answered with `POST .../verify-judgement`, `judgeable` is false for a row opened before the texts were kept (Verify again opens one that can be answered), and while an answer is `broken` the `status` here reads `failed`), the bug item's id when a failed row filed one, the pull request number and `at`. Switching the check off removes it on the next read. Read only: nothing here undoes a decision. `verify_source` is present only on a bug item that a person's \"doesn't work\" filed: `item_id`, `issue_number` and `pr_number` of the checked work, and `points` ({ point, count, text, note }) that do not work; `text` and `note` are untrusted plain text. `close_on_github` is true when the caller could close the item but it has an open pull request, which is closed on GitHub instead. `request_changes_blocked` says why Request changes is not offered on an open pull request (`live`: agents are working on it; `rounds`: its fix rounds are used up), null otherwise. `change_requests` lists the notes owners and admins sent with Request changes (newest last, at most 10): `mine` when the caller sent it, the sender's `name` otherwise, the note as written (plain text: show it as text only), and `state` `waiting` (no fix run has taken it yet), `sent` (the fix run `run_id` carried it) or `dropped`. `closings` lists the item's closings (newest last, at most 10), present only while it has at least one: `mine` when the caller closed it, the closer's `name` otherwise (null when that member left), `reason` as written or null, and `at`. Credential-shaped text in a summary or a reason is redacted. Model text is plain text: show it as text only.",    principals: ["session"],
    minRole: "member",
    idempotency: "never",
    rateClass: "read",
    paramsSchema: z.object({ id: z.string() }),
    responseSchema: activityResponseSchema,
    async handler(ctx, input) {
      const read = await getWorkItemActivity({ pool: ctx.pool, principal: ctx.principal, ...(engineSettingsDeps.getVisibility !== null ? { repoVisibility: engineSettingsDeps.getVisibility() } : {}) }, input.params.id!);
      // A runner run's end is worded here, from the protocol's copy, the same words the Runs detail shows.
      const runs = await Promise.all(read.runs.map(async (r) => {
        const wait = r.runtime === "runner" ? await readRunWait(ctx.pool, ctx.principal.accountId, r) : undefined;
        // A run that ended on its check: the check's recorded reason (not its command, which this read does not have) decides "failed" or "could not run safely".
        const check = r.runtime === "runner" && r.lines.some((l) => l.ended?.reason === "check_failed") ? await readCheckReason(ctx.pool, ctx.principal.accountId, ctx.principal.userId, r.id) : undefined;
        return { ...r, lines: withRunnerWords(r.lines, check), ...(wait === undefined ? {} : { wait }) };
      }));
      // The review section's line for a merge-only re-check is written once, in the runner protocol's copy.
      // The field is present only when there is a line to show, so every other answer keeps the shape it had.
      // `public_change`, `start_decision` and `setup_pause` follow the same rule: absent when there is nothing to show, so every other answer keeps its shape.
      const { review_recheck: recheck, public_change: publicChange, branch_cleanup: branchCleanup, merge_hold: mergeHold, setup_pause: pause, start_decision: startDecision, receipts, verify, ...rest } = read;
      // D#6 P5: the reads the app's own shell makes by itself are not shown as something the check was refused.
      if (verify?.refused !== undefined) {
        // Loaded here, not at the top: that module reads the route table, which this file is part of.
        const excused = (await import("../verifyExcusedNames.js")).verifyExcusedNames();
        const left = verify.refused.filter((name) => !excused.has(name));
        if (left.length === 0) delete verify.refused;
        else verify.refused = left;
      }
      // The pause line is the held request's own status sentence, worded exactly as the setup-requests routes word it; absent when nothing holds the item.
      const setupPause = pause === null ? {} : {
        setup_pause: {
          state: pause.hold === "setup_request_open" ? ("open" as const) : ("withdrawn" as const),
          sentence: pause.request === null ? null : statusSentence(pause.request, { checksAvailable: setupRequestDeps.getEnvSource().available }),
        },
      };
      // D#587 bug 164: the same room check the approve route makes, so the card never offers a Start that the parent's spending limit would refuse.
      const roomRead = (lock: boolean) => async (client: Parameters<typeof childLaunchRoom>[0], i: { accountId: string; repoId: string; envelopeId: string; childId: string }) => {
        // fx-swallow-ok: a price that cannot be read is "unknown" here: the card keeps what it showed before, and the approve route decides at the click
        const room = await childLaunchRoom(client, { ...i, operator: envelopeDeps.isOperatorAccount(i.accountId), lock }).catch(() => null);
        return room === null || room.priceUsd === null ? { fits: true, remainingUsd: Number.POSITIVE_INFINITY, priceUsd: null } : room;
      };
      // A planned PR or follow-up child that has not started: why it does not launch yet, read now from the rows (nothing stored). Read as a person's Approve reads it (the sibling hold is a warning).
      const { accountId, userId, tokenId } = ctx.principal;
      const launch = read.stage === "triaged"
        ? await withTenant(ctx.pool, accountId, userId, tokenId, (client) => readChildLaunch(client, { accountId, childId: input.params.id!, person: true, followUps: true, deps: { room: roomRead(true) } }))
        : null;
      // D#587 bug 163: Start is for an owner or admin (the approve route is); a member reads the reasons and the warning but is offered nothing, as with every other action on this read.
      const mayStart = ctx.principal.role === "owner" || ctx.principal.role === "admin";
      const shown = launch !== null && launch.offers === "start" && !mayStart ? { ...launch, offers: null, sentence: null, start: undefined } : launch;
      const childLaunch = shown?.waiting !== undefined ? { child_launch: { code: null, sentence: shown.waiting, offers: null, warning: null } } : shown === null || shown.started || (shown.code === null && shown.warning === null && shown.offers === null) ? {} : { child_launch: { code: shown.code, sentence: shown.sentence, offers: shown.offers, ...(shown.start ? { start: { work_item_id: shown.start.workItemId, key: shown.start.key } } : {}), warning: shown.warning } };
      const split = read.stage === "spec_ready" ? await withTenant(ctx.pool, accountId, userId, tokenId, (client) => readSplitChildren(client, { accountId, workItemId: input.params.id!, mayStart, room: roomRead(false) })) : null;
      const queued = ["review_passed", "pr_opened", "changes_requested", "needs_human"].includes(read.stage);
      const queueState = queued ? await withTenant(ctx.pool, accountId, userId, tokenId, (client) => readMergeQueueState(client, accountId, input.params.id!)) : null;
      const stackedWait = queued ? await withTenant(ctx.pool, accountId, userId, tokenId, (client) => readStackedWait(client, accountId, input.params.id!)) : null;
      const conflict = queued ? await withTenant(ctx.pool, accountId, userId, tokenId, (client) => readConflictState(client, accountId, input.params.id!, mergeQueue.MAX_CONFLICT_ROUNDS)) : null;
      const siblingConflict = queued ? await withTenant(ctx.pool, accountId, userId, tokenId, (client) => readSiblingConflict(client, accountId, input.params.id!)) : null;
      const gateStop = queued ? await withTenant(ctx.pool, accountId, userId, tokenId, (client) => readMergeGateStop(client, accountId, input.params.id!)) : null;
      const queueWait = queued ? await withTenant(ctx.pool, accountId, userId, tokenId, (client) => readQueueWait(client, accountId, input.params.id!, mergeQueue.countAhead)) : null;
      const privateHold = read.stage === "review_passed" ? await withTenant(ctx.pool, accountId, userId, tokenId, (client) => readPrivateHold(client, accountId, input.params.id!)) : null;
      const reviews = await withTenant(ctx.pool, accountId, userId, tokenId, (client) => readReviewRounds(client, accountId, input.params.id!));
      const activity = { ...rest, ...childLaunch, ...(split === null ? {} : { split_children: split }), ...(queueWait === null ? {} : { queue_wait: queueWait }), ...(queueState === null ? {} : { merge_queue: queueState }), ...(stackedWait === null ? {} : { stacked_wait: stackedWait }), ...(siblingConflict === null ? {} : { sibling_conflict: siblingConflict }), ...(gateStop === null ? {} : { merge_gate_stop: { reasons: gateStop.reasons.slice(0, 20), at: gateStop.at.toISOString() } }), ...(conflict ?? {}), runs, ...(publicChange === null ? {} : { public_change: publicChange }), ...(branchCleanup === null ? {} : { branch_cleanup: branchCleanup }),...(mergeHold === null ? {} : { merge_hold: mergeHold }),...(startDecision === null ? {} : { start_decision: startDecision }), ...(receipts === null ? {} : { receipts: receipts.receipts, ...(receipts.total > receipts.receipts.length ? { receipts_total: receipts.total } : {}) }), ...(verify === null ? {} : { verify: { ...verify, ...(verify.waits_for === undefined ? {} : { waits_for: { ...verify.waits_for, sentence: verifyTurnSentence(verify.waits_for) } }), ...(verify.waits_for_sibling === undefined ? {} : { waits_for_sibling: { ...verify.waits_for_sibling, sentence: verifySiblingWaitSentence(verify.waits_for_sibling) } }), ...(verify.with_sibling === undefined ? {} : { with_sibling: { ...verify.with_sibling, sentence: verifyWithSiblingSentence(verify.with_sibling) } }) } }), ...(recheck === null ? {} : { review_recheck: { kind: recheck.kind, sentence: COPY.reviewMergeOnlyRecheck } }), ...(privateHold === null ? {} : { private_hold: { sentence: privateHold } }), ...(reviews.length === 0 ? {} : { reviews }), ...setupPause };
      // The Re-spec notices carry the KEY of their sentence out of @fx/core; the words are written once, in the runner protocol's copy.
      const n = activity.notice;
      // The app's own job for the item failed: the sentence its Needs you row shows, in place of whatever older notice the rows still give.
      const jobFailed = await readJobFailedSentence({ pool: ctx.pool, principal: ctx.principal }, input.params.id!);
      if (jobFailed !== null) return { ...activity, notice: { kind: "job_failed" as const, reason: jobFailed } };
      // A build the runner ended at its memory limit: the same sentence the run's own line has, naming the cap when the runner sent one. The raw end never leaves.
      if (n !== null && n.kind === "needs_human" && n.ended !== undefined) return { ...activity, notice: { kind: n.kind, reason: runEndedSentence(n.ended) ?? n.reason } };
      if (n !== null && n.kind === "review_limit_wait") return { ...activity, notice: { kind: n.kind, reason: isSelfClearingReviewWait(n.reason) ? SELF_CLEARING_WAIT_SENTENCES[n.reason] : RUNNER_DAILY_LIMIT_SENTENCE, ...(n.resetsAt === undefined ? {} : { resets_at: n.resetsAt }) } };
      if (n !== null && n.kind === "build_slot_wait" && n.reason === SPLIT_BUDGET_SHORT_CODE) {
        // Read now, never stored: the numbers move when the budget is raised or a run spends. The first run's reservation is the one the envelope writer enforces.
        const money = await withTenant(ctx.pool, accountId, userId, tokenId, async (client) => {
          const repoId = (await client.query<{ repo_id: string | null }>("SELECT repo_id FROM work_items WHERE id = $1::uuid", [input.params.id!])).rows[0]?.repo_id ?? null;
          if (repoId === null) return null;
          // The budget that actually limits this item: what admit would charge the account on this repository's run path (an operator account or a runner repo pays no model).
          const terms = await firstRunTerms(client, { accountId, repoId, operator: envelopeDeps.isOperatorAccount(accountId) });
          return { left: await remainingAccountBudgetUsd(client, accountId, new Date(), { modelPaidByAccount: terms.modelPaidByAccount }), need: terms.accountPaidUsd, budget: terms.modelPaidByAccount ? ("model" as const) : ("compute" as const) };
        });
        return { ...activity, notice: { kind: n.kind, reason: splitBudgetSentence(money) } };
      }
      if (n !== null && n.kind === "build_slot_wait") return { ...activity, notice: { kind: n.kind, reason: buildWaitSentence(n.reason, n.holder ?? null, n.autoStart !== false, activity.stage) } };
      if (n !== null && (n.kind === "no_file_list" || n.kind === "respec_failed")) return { ...activity, notice: { kind: n.kind, reason: COPY[FILE_LIST_NOTICE_COPY_KEY[n.kind]] } };
      // The review stops of a cloud-verified item do the same (D#6 R5b-2b-i).
      const key = (Object.values(REVIEW_STOP_COPY_KEY) as string[]).find((k) => n !== null && n.kind === "check_failed" && n.reason === k);
      if (n !== null && key !== undefined) return { ...activity, notice: { kind: n.kind, reason: COPY[key as (typeof REVIEW_STOP_COPY_KEY)[keyof typeof REVIEW_STOP_COPY_KEY]] } };
      // D#6 CHECK-FAILURE-NAMES-ON-CARD: the outside-only stop carries the failing test files and their hints, mapped to the wire names.
      if (n !== null && n.failedFiles !== undefined) {
        const { failedFiles, ...bare } = n;
        return { ...activity, notice: { kind: bare.kind, reason: bare.reason, failed_files: failedFiles.files, ...(failedFiles.more > 0 ? { failed_files_more: failedFiles.more } : {}) } };
      }
      // Bug 160: the out-of-scope stop carries the files outside the Spec's list, mapped to the wire names.
      if (n !== null && n.outOfScopeFiles !== undefined) {
        const { outOfScopeFiles } = n;
        return { ...activity, notice: { kind: n.kind, reason: n.reason, out_of_scope_files: outOfScopeFiles.files, ...(outOfScopeFiles.more > 0 ? { out_of_scope_files_more: outOfScopeFiles.more } : {}) } };
      }
      return activity;
    },
  },
  {
    method: "GET",
    path: "/api/v1/work-items/{id}/verify-attempts/{attempt}",
    operationId: "getWorkItemVerifyAttempt",
    summary: "One attempt of a work item's post-merge check: its journeys, their steps and evidence",
    description:
      "Session only, member. The attempt `attempt` (1 for the first check of the merge, 2 for the first Verify again, and so on) of the item's newest merge: its status, its closed reason, how the browser was driven, when it started and finished, one entry per journey (`status` passed, failed, blocked, unproven or skipped; the Spec criterion's number; the three evidence facts; the steps the tester recorded, each with a label and, on the last step of a journey that did not pass, a short note) and the list of attempts. Times are the attempt's: the tester's answer carries none per journey or step, and no planned step count, so there is no 'of total'. Labels and notes are model text, cut and cleaned: show them as text only. Answers 404 when the item, the attempt or the check is not there, including when the check is off for the repository.",
    principals: ["session"],
    minRole: "member",
    idempotency: "never",
    rateClass: "read",
    paramsSchema: z.object({ id: z.string(), attempt: z.string() }),
    responseSchema: verifyAttemptSchema,
    async handler(ctx, input) {
      const id = input.params.id!;
      const n = Number(input.params.attempt);
      if (!UUID_RE.test(id) || !Number.isInteger(n) || n < 1 || n > 1000) throw notFound();
      const found = await withTenant(ctx.pool, ctx.principal.accountId, ctx.principal.userId, (client) => readVerifyAttempt(client, id, n));
      if (found === null) throw notFound();
      return found;
    },
  },
];
