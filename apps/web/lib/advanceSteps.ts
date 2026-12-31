import type { AdvanceFacade, AdvancePrSource, AdvanceRunOutcome, AdvanceRunStart, AdvanceTriageResult } from "@fx/worker";
import type { IssueReader } from "@fx/github";
import { advanceActionFor } from "@fx/core/src/work-items/advance.js";
import { buildClassifyRunPrompt, decideFromLabels, pauseOnDenial, proposalIntakeBody, siteStep } from "@fx/pipeline";

/** The login the triage event carries for an item approved from a proposal. The item is internal because a person approved it; this is a fixed label, not a GitHub account. */
export const PROPOSAL_TRIAGE_LOGIN = "fx-proposal-approval";

/**
 * D#483 P1: the bodies of the stage driver's durable steps (apps/web/workflows/workItemAdvance.ts holds the
 * directives and calls these). Plain async functions over injected ports, so they run in a test without the Workflow
 * service. All the I/O of the driver is here: a workflow body imports no Node module, so prompts are built here too.
 *
 * Every refusal is DATA with a fixed reason code, never a throw: a step that throws is retried by the Workflow
 * service, and none of these refusals gets better by retrying. Only a failure with no definite answer (the issue read
 * on a GitHub outage) throws inside the reader; `loadBody` catches it and reports `fetch_failed`, so the workflow ends
 * with a fixed code and the person can approve again.
 */
export type AdvanceWorker = Pick<AdvanceFacade, "advanceLoadItem" | "advanceStartRun" | "advanceRunOutcome" | "advanceTriage" | "advancePanel" | "advanceSpec" | "advanceBuild" | "advanceBuildFailed">;

export type LoadFailure =
  | "worker_unavailable"
  | "not_found"
  | "external_requires_human"
  | "no_issue_link"
  /** D#483 S5-b2c-3: the build identity's other refusals (a planned PR child whose parent was deleted). */
  | "child_orphaned"
  | "not_advanceable"
  | "reader_unavailable"
  | "issue_missing"
  | "issue_closed"
  | "fetch_failed";

export type LoadedAdvance =
  /** An item at `spec_ready` with a published Spec: the build follows. No issue read (the Spec is in the database). `specVersion` is the Spec the person approved: the build is pinned to it. */
  | { ok: true; mode: "build"; number: number | null; specVersion: number | null; splits?: true; hasChildren?: true }
  /** An item at `needs_human` that still has its Spec ("Build again"): a fresh build, after a look for a pull request that is still open for the issue's branch (the repository facts are for that lookup). */
  | ({ ok: true; mode: "rebuild"; number: number | null; specVersion: number | null; repoId: string; owner: string; name: string; reviewHold?: boolean; branch: string } & AdvancePrSource)
  /** A small, bug or doc item the pipeline triaged (no panel) that has no Spec yet: the project manager's short Spec, from the issue as it reads NOW (an edited issue is what a re-approval wants). */
  | { ok: true; mode: "light"; category: string; title: string; body: string; /** D#483 S5-b2d-2b: a follow-up child, started by its launch: the text is the follow-up row's, and the start ask was the launch's. */ followUp?: true }
  /** An item discussed by the pipeline that has no Spec yet (a panel or Spec step that failed): the panel and the Spec run again. */
  | { ok: true; mode: "spec" }
  /** An item at `in_progress` with no run live: its build ended and nobody recorded what came of it. Look for the pull request (found: the review; none: Needs human, against `executorRunId`). */
  | { ok: true; mode: "check_build"; specVersion: number | null; executorRunId: string | null; checkFailedRunId: string | null }
  /** An item whose pull request is open (pr_opened, changes_requested, review_passed): reviews, fix rounds and the merge gate. Pinned to the approved Spec version. */
  | { ok: true; mode: "review"; number: number | null; specVersion: number | null }
  | {
      ok: true;
      mode: "triage";
      repoId: string;
      owner: string;
      name: string;
      /** The issue's number; null for an item approved from a proposal with no issue (S4-e). */
      number: number | null;
      /** Set for that item: the proposal whose title and summary are the input (never a GitHub read). */
      proposalId?: string;
      login: string;
      title: string;
      body: string;
      /** Set when a trusted, unambiguous label decided the category: the classify run is skipped. */
      decided: string | null;
      /** The label that decided it, as written on the issue. */
      because: string | null;
      /** Trusted labels the classifier should weigh. */
      hints: string[];
    }
  | { ok: false; reason: LoadFailure };

/** The load of an item that is going to be triaged (the issue was read). */
export type TriageLoaded = Extract<LoadedAdvance, { ok: true; mode: "triage" }>;
/** The load of an item at spec_ready that is going to be built. */
export type BuildLoaded = Extract<LoadedAdvance, { ok: true; mode: "build" }>;

/** Reads the item and its issue and applies the label rule. The issue's title, body and labels are third-party text: they go only into the prompt (sanitized there) and the discussion body. */
export async function loadBody(worker: AdvanceWorker | null, reader: IssueReader | null, accountId: string, workItemId: string): Promise<LoadedAdvance> {
  if (!worker) return { ok: false, reason: "worker_unavailable" };
  const item = await worker.advanceLoadItem(accountId, workItemId);
  if (!item) return { ok: false, reason: "not_found" };
  if (item.provenance !== "internal") return { ok: false, reason: "external_requires_human" };
  if (!item.repoId || !item.ghOwner || !item.ghName) return { ok: false, reason: "no_issue_link" };
  // S4-e: an item with no issue number is loaded only when a proposal backs it, and only for the triage; every later mode still needs the number.
  const fromProposal = item.ghNumber === null && item.proposal ? item.proposal : null;
  // A planned part or a follow-up of an item with no issue has neither: its own branch (from the build identity) is what it is built and reviewed on.
  const unnumberedPart = item.child === true && item.branch !== undefined;
  if (item.ghNumber === null && fromProposal === null && !unnumberedPart) return { ok: false, reason: (item.identityRefusal === "child_orphaned" ? "child_orphaned" : "no_issue_link") };
  // The one table (@fx/core work-items/advance.ts), the same one the route and the worker's perform ask, says whether this
  // stage and state can be advanced and by what. A later stage adds a mode here and a branch in the workflow.
  const verdict = advanceActionFor({ stage: item.stage, discussion_id: item.hasDiscussion ? "d" : null, kind: item.kind, has_spec: item.hasSpec, no_verdict_hold: item.reviewHold === true, ...(item.child === true ? { child: true } : {}), ...(item.followUp === true ? { follow_up: true } : {}) });
  if (!verdict.ok) return { ok: false, reason: "not_advanceable" };
  // D#483 S5-b2d-2b: a follow-up child has no issue of its own (`ghNumber` is its root's): its short Spec is written from the follow-up it was made from, never from the root's issue.
  if (verdict.action === "light_spec" && item.followUp === true) {
    if (item.followUpText === undefined) return { ok: false, reason: "child_orphaned" };
    return { ok: true, mode: "light", category: item.kind ?? "", title: item.followUpText.title, body: item.followUpText.why, followUp: true };
  }
  // From the build on, an item with no issue needs only its own branch (the build identity gives one to an item the product's approval of a proposal made).
  // The panel and the Spec again reads no issue either, so the Approve press that asks for it goes the same way.
  const builds = verdict.action === "spec" || verdict.action === "build" || verdict.action === "rebuild" || verdict.action === "check_build" || verdict.action === "review";
  if (fromProposal !== null && builds && item.branch === undefined) return { ok: false, reason: "no_issue_link" };
  if (fromProposal !== null && !builds) {
    // The proposal's own title and summary, read from the database in the item's tenant transaction: no GitHub call, no label rule. The text is third-party
    // (it can come from an outside author's issue), so it goes to every prompt through `sanitize` like an issue body does; the approval made the item
    // internal, not the text trusted. The body is built by `proposalIntakeBody` and nowhere else, for the triage and for the short Spec alike.
    // S4-b3: the supported claims and the system-read evidence excerpts go in its slots (the load read them in the same tenant transaction). They are
    // as untrusted as the summary and reach the prompt through the same fence. With neither, the body is the summary-only body, byte for byte.
    const intake = proposalIntakeBody({ summary: fromProposal.summary, claims: fromProposal.claims ?? [], evidence: fromProposal.evidence ?? [] });
    // The root of a small, bug or doc item (S4-e4): the short Spec reads the same proposal text the triage did, as it reads NOW (an edited proposal is what a re-approval wants).
    if (verdict.action === "light_spec") return { ok: true, mode: "light", category: item.kind ?? "", title: fromProposal.title, body: intake };
    if (verdict.action !== "triage") return { ok: false, reason: "no_issue_link" };
    return { ok: true, mode: "triage", repoId: item.repoId, owner: item.ghOwner, name: item.ghName, number: null, proposalId: fromProposal.id, login: PROPOSAL_TRIAGE_LOGIN, title: fromProposal.title, body: intake, decided: null, because: null, hints: [] };
  }
  // Null only for an item with no issue, which reaches only the build and what follows it (none of those reads an issue).
  const ghNumber = item.ghNumber;
  // Build again looks for the pull request on the item's branch, which is its build identity's (the worker derives the number and the branch from the same read).
  if ((verdict.action === "rebuild" || (verdict.action === "review" && item.stage === "needs_human")) && item.branch === undefined) return { ok: false, reason: (item.identityRefusal === "child_orphaned" ? "child_orphaned" : "no_issue_link") };
  // The build: the Spec is in the database, so no issue is read.
  if (verdict.action === "build") return { ok: true, mode: "build", number: ghNumber, specVersion: item.specVersion, ...(item.splits === true ? { splits: true as const } : {}), ...(item.hasChildren === true ? { hasChildren: true as const } : {}) };
  if (verdict.action === "rebuild") return { ok: true, mode: "rebuild", number: ghNumber, specVersion: item.specVersion, repoId: item.repoId, owner: item.ghOwner, name: item.ghName, executionMode: item.executionMode, recordedPr: item.recordedPr, prExecutionMode: item.prExecutionMode, branch: item.branch! };
  // The panel and the Spec again, for the pipeline's own root item: no issue read either.
  if (verdict.action === "spec") return { ok: true, mode: "spec" };
  if (verdict.action === "check_build") return { ok: true, mode: "check_build", specVersion: item.specVersion, executorRunId: item.executorRunId, checkFailedRunId: item.checkFailedRunId ?? null };
  // A reviewer kept ending without a verdict and the item sits at Needs a person: Approve reviews the open pull request again. The workflow looks for that
  // pull request first (the rebuild mode's lookup) and builds again when none is open, as it always did.
  if (verdict.action === "review" && item.stage === "needs_human") return { ok: true, mode: "rebuild", reviewHold: true, number: ghNumber, specVersion: item.specVersion, repoId: item.repoId, owner: item.ghOwner, name: item.ghName, executionMode: item.executionMode, recordedPr: item.recordedPr, prExecutionMode: item.prExecutionMode, branch: item.branch! };
  if (verdict.action === "review") return { ok: true, mode: "review", number: ghNumber, specVersion: item.specVersion };
  if (!reader) return { ok: false, reason: "reader_unavailable" };
  const light = verdict.action === "light_spec";
  let issue;
  try {
    if (ghNumber === null) return { ok: false, reason: "no_issue_link" };
    issue = await reader({ repoId: item.repoId, owner: item.ghOwner, name: item.ghName, number: ghNumber });
  } catch {
    // fx-swallow-ok: fixed code only is logged and returned; the reader's message can carry a repository name, and a login must never reach a log
    console.warn(JSON.stringify({ event: "advance.issue_read_failed", work_item_id: workItemId }));
    return { ok: false, reason: "fetch_failed" };
  }
  if (issue.status === "missing") return { ok: false, reason: "issue_missing" };
  if (issue.state !== "open") return { ok: false, reason: "issue_closed" };
  if (light) return { ok: true, mode: "light", category: item.kind ?? "", title: issue.title, body: issue.body };
  // The item is internal, so the intake already trusted the issue's author: that author's own labels count.
  const label = decideFromLabels(issue.labels, issue.login, true);
  return {
    ok: true,
    mode: "triage",
    repoId: item.repoId,
    owner: item.ghOwner,
    name: item.ghName,
    number: ghNumber,
    login: issue.login,
    title: issue.title,
    body: issue.body,
    decided: label.decided,
    because: label.because,
    hints: label.hints,
  };
}

/** The classify run on the PM card. The key names the approval (the action), so a replayed step finds its run and a fresh approval after a failure starts a new one. */
export async function startClassifyBody(worker: AdvanceWorker | null, accountId: string, workItemId: string, haltEpoch: number, actionId: string, loaded: TriageLoaded, attempt = 0): Promise<AdvanceRunStart> {
  if (!worker) return { ok: false, reason: "worker_unavailable" };
  // D#483 S5-k1c: a start a spending limit denied is a named pause, and each later ask is a new attempt (its own key: a replay of the denied key finds its `refused_spend` run).
  return pauseOnDenial(
    await worker.advanceStartRun({
      accountId,
      workItemId,
      haltEpoch,
      step: siteStep("classify", actionId, attempt),
      role: "project-manager",
      prompt: buildClassifyRunPrompt({ owner: loaded.owner, name: loaded.name, number: loaded.number, title: loaded.title, body: loaded.body, labels: loaded.hints }),
    }),
  );
}

/**
 * D#6 C12 A3: only a run that is `pending` AND executes on a runner is waiting for a person's machine. A `pending` sandbox or
 * production run is the platform's own delay (or a crash between the insert and the dispatch) and counts against the normal
 * wait budget, so a wait on it still ends.
 */
export function isQueuedOnRunner(out: Pick<AdvanceRunOutcome, "status" | "runtime">): boolean {
  return out.status === "pending" && out.runtime === "runner";
}

/**
 * How the classify run stands. The workflow gets the category word and not the run's envelope: the envelope is model
 * output, and nothing in it but this one short string has any business in the workflow's event history. (It also keeps
 * every value import out of the workflow body, which the Workflow builder requires.)
 */
export interface ClassifyOutcome {
  status: string;
  done: boolean;
  category: string | null;
  /** The run is `pending` on a runner (a queued runner run): the workflow credits that wait to the pending ceiling, not to the work budget. */
  queuedOnRunner: boolean;
  /** The end of the follow-up chain that starts at the run asked about (D#6 R2b-3): the id to cancel when the wait runs out. The id asked about when the run is gone. */
  /** Optional: an outcome recorded by a workflow that started before this field existed has none, and the caller falls back to the run it started. */
  tailRunId?: string;
}

export async function runOutcomeBody(worker: AdvanceWorker | null, accountId: string, runId: string): Promise<ClassifyOutcome> {
  if (!worker) return { status: "missing", done: true, category: null, queuedOnRunner: false, tailRunId: runId };
  const out: AdvanceRunOutcome = await worker.advanceRunOutcome(accountId, runId);
  return { status: out.status, done: out.done, category: categoryOf(out.envelope), queuedOnRunner: isQueuedOnRunner(out), tailRunId: out.tailRunId ?? runId };
}

export interface TriageStepInput {
  workItemId: string;
  loaded: TriageLoaded;
  /** A category word, from a label or from the classify run's envelope. Parsed again by triage's own parser. */
  category: string;
}

export async function triageBody(worker: AdvanceWorker | null, accountId: string, input: TriageStepInput): Promise<AdvanceTriageResult> {
  if (!worker) return { status: "refused", reason: "worker_unavailable" };
  const { loaded } = input;
  return worker.advanceTriage(accountId, {
    workItemId: input.workItemId,
    title: loaded.title,
    body: loaded.body,
    category: input.category,
    sourceEventId: loaded.proposalId !== undefined ? `proposal:${loaded.proposalId}` : `gh-issue:${loaded.repoId}:${loaded.number}`,
    repoId: loaded.repoId,
    login: loaded.login,
    number: loaded.number,
  });
}

/** The category word in a classify run's envelope, or null. Not validated here: triage's own parser does that. */
export function categoryOf(envelope: Record<string, unknown> | null): string | null {
  const c = envelope?.category;
  return typeof c === "string" && c.length > 0 && c.length <= 200 ? c : null;
}
