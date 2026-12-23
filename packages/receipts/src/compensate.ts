import type { CompensationKind } from "@fx/db/src/reversalCompensation.js";
import type { GitPort, GitRefusal, RebuildPort } from "./ports.js";
import type { ReversalPlan } from "./reverse.js";

/**
 * Carries out one reversal plan (D#7 DP7-2d): what happens on GitHub and in the pipeline once `planReversal` has decided. The answer is the row
 * the worker records with `finishCompensation`; nothing here writes a row, reads a clock or holds a database connection.
 *
 *  - `refused`: no port is called. The row is `refused`, `not_reversible`.
 *  - `free_redecide` (inside the window, or before the build): no port is called. The row is `none_before_build`.
 *  - `compensating_work`: the retraction is DP7b's, and its port answers the unavailable state today, so the row is `unavailable`,
 *    `retraction_unavailable`, and no port is called.
 *  - `rerun` (R-S1-1): the fresh build gets its own branch. The runner's is `fx/<run>-g<n>`; a sandbox Build again pushes `fx/<run id>-g1` and never forces
 *    (SANDBOX-RERUN-BRANCH-a), so a cloud item (sandbox or paired sandbox, top-level or child) is re-run too. The refusal `rerun_would_overwrite_branch`, before any port is
 *    called, stays for two cases only: the running build path does not carry that rule (`rerunBranch.scheme` absent), or a planned PR child's build identity does not resolve
 *    (`rerunBranch.identityResolved` false). A reversal recorded by policy has no person to act for: refused with `no_person_actor`, and nothing is filed in the orchestrator's
 *    name. Otherwise the open pull request is closed at exactly its recorded head (the branch is kept, never deleted or rewritten), then Build again is filed in the person's name.
 *  - `revert_pr` (R-S1-3): one draft revert pull request for the customer to review. The merged change stays until they merge it.
 *
 * A port that refuses, or throws, ends the row `failed` with a fixed code. The receipt already stands and its row stays with it; the next tick
 * claims the row again until the attempts cap.
 */

/** Every code a compensation can end with. `head_moved` and `person_managed` mean the pull request was left exactly as it was. */
export const COMPENSATE_REASONS = [
  "pr_reopened",
  "local_only",
  "built_since",
  "not_reversible",
  "retraction_unavailable",
  "rerun_would_overwrite_branch",
  "no_person_actor",
  "head_moved",
  "person_managed",
  "state_changed",
  "revert_refused",
  "rerun_refused",
  "tooling_error",
  // Migration 0936: the two the worker step ends a row with when GitHub or our own row is gone (reversalCompensate.ts).
  "no_installation",
  "repo_gone",
] as const;
export type CompensateReason = (typeof COMPENSATE_REASONS)[number];

export interface CompensateSubject {
  accountId: string;
  workItemId: string;
  /** The item's repository as `owner/name`. */
  repo: string;
  /**
   * Which side builds the item: `runner` for the customer's runner, `cloud` for our sandbox. The caller derives it from the item's effective
   * execution mode (its placement, else `repos.execution_mode`) with the runner package's own `sideOfMode`, so there is no second list of modes.
   */
  side: "runner" | "cloud";
  /** The reversal receipt's `actor`: the session user id of the person who asked, or the literal `policy`. */
  actor: string;
  /**
   * SANDBOX-RERUN-BRANCH-b (C27 R4), read only for `side: "cloud"`. `scheme` is the running deployment's `SANDBOX_RERUN_BRANCH_SCHEME` (null: its build path has no per-run branch rule);
   * `identityResolved` is false for a planned PR child whose build identity does not resolve for a start. Absent: the refusal stands.
   */
  rerunBranch?: { scheme: number | null; identityResolved: boolean };
  /** The pull request an earlier attempt of this reversal asked GitHub to close (the row's `pr_number`); null or absent when none did. */
  closeAsked?: number | null;
}

export interface CompensatePorts {
  git: GitPort;
  rebuild: RebuildPort;
}

export interface CompensateOutcome {
  kind: CompensationKind;
  state: "done" | "failed";
  reasonCode: CompensateReason | null;
  /**
   * `revert_pr`: the revert we opened (absent until it is open). `rerun` done: the original pull request, now closed, or null when there was none. `rerun`
   * failed: the original ONLY when this reversal asked GitHub to close it, which is what a retry and the sentence a person reads go by; else null.
   */
  prNumber: number | null;
  /** The Build again request filed for a re-run. */
  runActionId: string | null;
}

const PERSON = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const GIT_REASON: Record<GitRefusal, CompensateReason> = {
  stale_head: "head_moved",
  person_managed: "person_managed",
  reopened: "pr_reopened",
  foreign_commits: "person_managed",
  not_open: "state_changed",
  not_merged: "state_changed",
  not_own: "state_changed",
  revert_refused: "revert_refused",
  unavailable: "tooling_error",
};

const row = (kind: CompensationKind, state: "done" | "failed", reasonCode: CompensateReason | null, prNumber: number | null = null, runActionId: string | null = null): CompensateOutcome => ({
  kind,
  state,
  reasonCode,
  prNumber,
  runActionId,
});

/** A port call whose throw is a fixed code: a thrown error never decides anything, and its text is never kept. */
async function attempt<T>(call: () => Promise<T>): Promise<T | null> {
  try {
    return await call();
  } catch {
    // fx-swallow-ok: a port that throws ends the row failed with tooling_error (the caller's null check); its message can carry request details and is dropped
    return null;
  }
}

/** True when a cloud re-run's new build would push a branch of its own: the deployment carries the rule, and a child's identity resolves. */
export const sandboxRerunHasOwnBranch = (r: CompensateSubject["rerunBranch"]): boolean => r !== undefined && r.scheme !== null && Number.isInteger(r.scheme) && r.scheme >= 1 && r.identityResolved;

export async function compensate(plan: ReversalPlan, subject: CompensateSubject, ports: CompensatePorts): Promise<CompensateOutcome> {
  switch (plan.kind) {
    case "refused":
      return row("refused", "done", "not_reversible");
    case "free_redecide":
      return row("none_before_build", "done", null);
    case "compensating_work":
      return row("unavailable", "done", "retraction_unavailable");
    case "revert_pr": {
      const opened = await attempt(() => ports.git.openRevertPr({ repo: subject.repo, number: plan.pr.number }));
      if (opened === null) return row("revert_pr", "failed", "tooling_error");
      if (!opened.ok) return row("revert_pr", "failed", GIT_REASON[opened.code]);
      return row("revert_pr", "done", null, opened.number);
    }
    case "rerun": {
      const pr = plan.pr;
      let asked = subject.closeAsked ?? null;
      if (subject.side === "cloud" && !sandboxRerunHasOwnBranch(subject.rerunBranch)) return row("rerun", "failed", "rerun_would_overwrite_branch", asked);
      if (!PERSON.test(subject.actor)) return row("rerun", "failed", "no_person_actor", asked);
      if (pr !== null) {
        const closed = await attempt(() => ports.git.rerunAfterBuild({ repo: subject.repo, number: pr.number, headSha: pr.headSha, closeAsked: asked === pr.number }));
        if (closed === null) return row("rerun", "failed", "tooling_error", asked);
        if (!closed.ok) return row("rerun", "failed", GIT_REASON[closed.code], closed.closeAsked ? pr.number : asked);
        asked = pr.number;
      }
      const filed = await attempt(() => ports.rebuild.buildAgain({ accountId: subject.accountId, workItemId: subject.workItemId, userId: subject.actor, ...(pr !== null ? { closedOwnPullRequest: true } : {}) }));
      if (filed === null) return row("rerun", "failed", "tooling_error", asked);
      if (!filed.ok) return row("rerun", "failed", filed.code === "refused" ? "rerun_refused" : "state_changed", asked);
      return row("rerun", "done", null, asked, filed.runActionId);
    }
  }
}

/**
 * A failed re-run whose row names a pull request, so its close may have gone out (a row written before this rule may name one that was never asked): what
 * is known, then what is left. The other reasons keep their own sentence, which claims nothing
 * about the pull request having been left alone.
 */
const AFTER_CLOSE: Partial<Record<CompensateReason, string>> = {
  tooling_error: "It can be tried again.",
  state_changed: "The item has moved on.",
  rerun_refused: "An owner or admin can use Try again on this reversal once nothing else is running.",
  // Reached after an earlier attempt's close: nothing more was done, but "left as it is" would claim the close never happened.
  head_moved: "The pull request has new commits since it was built.",
  person_managed: "It has commits the app did not make, or a person has taken the change over.",
  rerun_would_overwrite_branch: "A fresh build could not safely replace what is already there; change it on GitHub.",
  no_person_actor: "Only a person can ask for a fresh build.",
  local_only: "This repository keeps its code local, so we cannot check the pull request on the code host; look at it there.",
  built_since: "A build of this item started after this reversal was asked for, so we stopped there. An owner or admin can use Try again on this reversal to close the current pull request and build again.",
  no_installation: "Install the GitHub App again, then try again.",
  repo_gone: "Connect the repository again, then try again.",
};
const CLOSE_ASKED = "No fresh build was started, and this reversal may have closed the pull request.";
const CUT_OFF = "We could not finish this step, and the pull request may already be closed. It can be tried again.";

/**
 * What a person reads for each outcome: fixed words, no GitHub text and no item text. After a merge the change is not undone by us: we open a revert
 * and the customer decides (R-S1-3), and the copy says so.
 */
export const COMPENSATION_COPY = {
  none_before_build: "Reversed. Nothing on GitHub was changed and nothing was built, so work already done stays as it is; decide again when you are ready.",
  rerun: "We closed the pull request and started a fresh build on a new branch. The original branch is kept.",
  rerun_without_close: "A fresh build has started on a new branch. No pull request was closed.",
  revert_pr: "We opened a revert for you to review. Nothing changes until you merge it.",
  revert_pr_closed_unmerged: "The revert pull request was closed without being merged, so the change is still in place.",
  refused: "This decision cannot be reversed.",
  unavailable: "This cannot be corrected automatically yet, so nothing was changed.",
  failed: {
    not_reversible: "This decision cannot be reversed.",
    retraction_unavailable: "This cannot be corrected automatically yet, so nothing was changed.",
    rerun_would_overwrite_branch: "This could not be carried through: what is already pushed or published for this item could not be safely replaced, so we started no build and closed nothing. Use Request changes on the item where it is offered, or make the change on GitHub.",
    no_person_actor: "Only a person can ask for a fresh build, so we did not start one. Nothing was changed.",
    head_moved: "The pull request has new commits since it was built, so we left it as it is.",
    person_managed: "This pull request has commits the app did not make, or ones we could not check, so we left it open. Merge it if you want the change, or close it on GitHub yourself.",
    local_only: "This repository keeps its code local, so we cannot check on the code host whether its pull request may be closed, and we left it as it is. Close it yourself if you do not want the change, or use Request changes on the item where it is offered.",
    built_since: "A build of this item started after this reversal was asked for, so we closed nothing and built nothing. If you still want to reverse it, an owner or admin can use Try again on this reversal, which closes the current pull request and builds again.",
    pr_reopened: "This reversal tried to close the pull request, and it is open: it was opened again, or our close did not go through. We left it open and started no build. If nothing has been added to it, an owner or admin can use Try again on this reversal to close it and build again.",
    state_changed: "We could not match this reversal to how the item stands now, so nothing was changed.",
    revert_refused: "GitHub could not open a revert for this pull request, most likely because later changes conflict with it.",
    rerun_refused: "The fresh build could not be started: an owner or admin can try this reversal again once nothing else is running.",
    tooling_error: "We could not finish this step. It can be tried again.",
    no_installation: "The GitHub App is no longer installed on this repository, so nothing was changed. Install it again, then try again.",
    repo_gone: "This repository can no longer be reached, so nothing was changed. Once it is connected again, try again.",
  } satisfies Record<CompensateReason, string>,
} as const;

/** The sentence for one outcome. */
export function compensationSentence(outcome: Pick<CompensateOutcome, "kind" | "state" | "reasonCode"> & { prNumber?: number | null }): string {
  if (outcome.kind === "rerun" && outcome.state === "failed" && typeof outcome.prNumber === "number" && outcome.reasonCode !== null) {
    const next = AFTER_CLOSE[outcome.reasonCode];
    if (next !== undefined) return `${CLOSE_ASKED} ${next}`;
  }
  // A re-run that was cut off may have closed the pull request before it could record its number (migration 1237 ends such rows this way).
  if (outcome.kind === "rerun" && outcome.state === "failed" && outcome.reasonCode === "tooling_error") return CUT_OFF;
  if (outcome.kind === "rerun" && outcome.state === "done" && outcome.prNumber === null) return COMPENSATION_COPY.rerun_without_close;
  if (outcome.state === "failed" || outcome.kind === "refused" || outcome.kind === "unavailable") {
    if (outcome.reasonCode !== null) return COMPENSATION_COPY.failed[outcome.reasonCode];
    return outcome.kind === "refused" ? COMPENSATION_COPY.refused : outcome.kind === "unavailable" ? COMPENSATION_COPY.unavailable : COMPENSATION_COPY.failed.tooling_error;
  }
  return COMPENSATION_COPY[outcome.kind];
}
