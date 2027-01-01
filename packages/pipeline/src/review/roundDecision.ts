import type { Pool, PoolClient } from "pg";
import { BEHAVIOUR_GAPS_CODE, BEHAVIOUR_NOTE_CODE, BEHAVIOUR_SENT_CODE, gapCodes } from "@fx/core/src/work-items/behaviourList.js";
import { onceForItem,readRoundGaps, type BehaviourSource } from "./behaviourGate.js";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { recordDriverEvent, reviewFixRoundsSql, toCode } from "@fx/core/src/work-items/driverEvents.js";
import { UNVERIFIABLE_ESCALATION_CODE, UNVERIFIABLE_NO_COVER_REASON, UNVERIFIABLE_PRIVATE_COPY_REASON } from "@fx/core/src/work-items/reviewHold.js";
import { readUnverifiable, UNVERIFIABLE_LIST_UNREAD_REASON, VERDICTS_DIFFER_REASON } from "@fx/core/src/work-items/unverifiable.js";
import { REVIEW_INCOMPLETE } from "@fx/core/src/work-items/reviewNote.js";
import { settlePartClaims } from "@fx/core/src/work-items/partContext.js";
import { incompleteSql } from "@fx/core/src/runActions/retryKind.js";
import { checkFixRound, maxFixRounds } from "@fx/spend";
import type { ExecutionTargetRegistry } from "@fx/runner";
import { escalate } from "../build/fixLoop.js";
import type { CiGate, CiWaitReason } from "./ciWait.js";
import type { WorkItemStage } from "@fx/core/src/work-items/stages.js";
import { endedStage, recordEndedNotes } from "./endedItem.js";
import { recordRunFollowUps } from "./followUps.js";
import { recordVerdictsInOrder, type GatheredVerdict, type RecordedVerdict, type VerdictRole } from "./verdicts.js";

/**
 * D#483 P3: one review round's verdicts recorded, and what the driver does next.
 *
 *   all_passed   every required role passed on this head: the merge gate is next.
 *   fix          at least one `needs-fix` (and no `fail`), and the item still has a fix round left: start one.
 *   escalated    the item has used its maxFixRounds(): it is now `needs_human` (the escalation event is emitted too).
 *   reviewer_fail  a reviewer said `fail` (wrong approach, or it could not review): no fix round is worth starting. The
 *                item stays at Changes requested and the driver stops, with the stop recorded.
 *   fix_running  a fix round, or the review that follows one, is already running for what these verdicts found: nothing is recorded, nothing starts and nothing is
 *                escalated. Another reader of the same verdicts (a second workflow of the item) has it; this one ends.
 *   incomplete   a required role has no verdict (it could not be started): nothing is decided, the driver stops.
 *   environment_failure  (D#598 P7d) a reviewer could not run the tests (its environment failed, not the code): NO verdict is recorded,
 *                no fix round starts, and the driver stops with the fact `reviewer_environment`. The same for every account.
 *   unverifiable  a required reviewer says it could not verify some criteria here (its test skipped or could not run in its environment): a fact about the
 *                environment, not a judgment of the code. Its verdict is not recorded, no fix round starts, and the item goes to Needs a person (`escalated`, code
 *                `reviewer_unverifiable`, reasons: the roles, then why the checks did not stand in, see reviewHold.ts) with the criteria in the reviewer's run. Real problems the OTHER reviewers found still decide first
 *                (a `fail` is reviewer_fail, a `needs-fix` is a fix round): a person is asked only when nothing else is wrong.
 *   reviewer_no_verdict  a required reviewer's runs on this head kept ending without a verdict (killed at a memory limit, a lost runner, cancelled,
 *                out of time) and the driver's bounded re-runs are used up. Its `fail` is not a verdict: nothing is recorded for it, no fix round
 *                starts, and the item goes to Needs a person (`escalated`, code `reviewer_no_verdict`, reasons: the role and how its last run ended).
 *                Genuine non-passes of the other reviewers are still recorded (never their passes: the round is not complete).
 *   ci_pending   (D#598 P7b) the head's CI or a repo-wide guard is still running: NOTHING is recorded, not even a needs-fix.
 *                The driver waits and asks again with the same verdicts; the decision is made once CI has finished.
 *   head_moved   (D#598 P7b) the pull request's head is no longer the reviewed one: NOTHING is recorded. The driver reviews the new head.
 *
 * Rounds are counted by the fix rounds that STARTED (the `fix_round_started` driver events), not by stage transitions:
 * two reviewers asking for changes on one head record two transitions but are ONE round. The fix loop's own transition
 * count is therefore not used here (`recordReviewVerdict` runs in its `deferred` mode).
 */

export type RoundDecision = "all_passed" | "fix" | "escalated" | "reviewer_fail" | "reviewer_no_verdict" | "incomplete" | "ci_pending" | "head_moved" | "environment_failure" | "unverifiable" | "fix_running" | "item_ended";

export interface RoundInput {
  accountId: string;
  workItemId: string;
  headSha: string;
  prNumber: number;
  /** Fix rounds already started for this item. Read from the driver events when absent (the driver does not pass it: it survives a restart). */
  round?: number;
  /** The roles whose verdicts the merge gate will require on this head. */
  requiredRoles: readonly VerdictRole[];
  verdicts: readonly GatheredVerdict[];
}

export interface RoundResult {
  decision: RoundDecision;
  /** Fix rounds already started when this decision was made. */
  round: number;
  recorded: RecordedVerdict[];
  /** `item_ended` only: how the item had already ended. The verdicts and follow-ups are kept; nothing else moves. */
  ended?: WorkItemStage;
  /** The fix round this decision would start (1-based). Set for `fix`. */
  nextRound?: number;
  /** Why CI is not finished (fixed words). Set for `ci_pending` only. */
  ciReasons?: CiWaitReason[];
  /** The required checks that never reported (names), when `required_missing` is a reason. Set for `ci_pending` only. */
  ciMissing?: string[];
  /** The checks that had not finished (names), when `check_running` or `status_pending` is a reason. Set for `ci_pending` only. */
  ciRunning?: string[];
  ciCancelled?: string[];
  ciReplaced?: string[];
  /** The finished checks that failed on the reviewed head, when CI is the reason for this round's fix. */
  ciFailed?: string[];
  /** Set for `fix` when this round sends the fix round what the tester's list does not show: its run, and the gaps as stored codes. */
  behaviourGaps?: { runId: string; codes: string[] };
  /** Set for `fix` when the tester left a criterion to another planned part and the claim does not count (partContext.ts): its run. */
  partClaimsRejected?: string;
}

/** Fix rounds started so far for one item (the driver events). */
export async function fixRoundsStarted(pool: Pool, accountId: string, workItemId: string): Promise<number> {
  return withTenant(pool, accountId, async (client) => {
    const { rows } = await client.query<{ n: string }>(`SELECT count(*)::text AS n FROM work_item_driver_events e WHERE e.account_id = $1 AND e.work_item_id = $2 AND ${reviewFixRoundsSql("e")}`, [accountId, workItemId]);
    return Number(rows[0]?.n ?? "0");
  });
}

/**
 * Whether these verdicts were already acted on by someone else: a builder run of the item is live (its fix round for them, counted already or about to be), or a
 * reviewer of a required role started on this head after theirs is live (the look that follows a fix round which changed nothing). Without this, the second reader
 * of the last allowed round counted that round against itself and took the item to a person while its builder was still at work.
 * A check-runner does not count: it only repeats the repository's check, and nobody behind it has these verdicts.
 */
async function alreadyActedOn(pool: Pool, input: RoundInput): Promise<boolean> {
  const ids = input.verdicts.map((v) => v.runId);
  return withTenant(pool, input.accountId, async (client) => {
    const { rows } = await client.query(
      `SELECT 1 FROM agent_runs r WHERE r.account_id = $1 AND r.work_item_id = $2 AND r.status IN ('pending', 'running')
          AND (r.role = 'executor'
               OR (r.head_sha = $3 AND r.role = ANY($4::text[]) AND r.created_at > (SELECT max(v.created_at) FROM agent_runs v WHERE v.account_id = $1 AND v.id = ANY($5::uuid[]))))
        LIMIT 1`,
      [input.accountId, input.workItemId, input.headSha, [...input.requiredRoles], ids],
    );
    return rows.length > 0;
  });
}

/** The decision for gathered verdicts, with no database. Pure. */
export function decideRound(input: { requiredRoles: readonly VerdictRole[]; verdicts: readonly { role: VerdictRole; verdict: string; environmentFailure?: boolean; noVerdict?: boolean; unverifiable?: boolean; incomplete?: boolean }[]; fixRoundsStarted: number }): RoundDecision {
  // A continued review that left a point open, whoever's it is: a person, before anything the others say, and also where it could not run the tests: the commit stays
  // refused for that role, so starting reviewers again would lead nowhere and the open points must be shown.
  if (input.verdicts.some((v) => v.incomplete === true)) return "unverifiable";
  // A reviewer that could not run the tests has said nothing about the code: it is never a needs-fix (so never a fix round) and never a pass.
  if (input.verdicts.some((v) => v.environmentFailure === true)) return "environment_failure";
  // Nor has a reviewer whose run ended without a verdict: its `fail` is not a judgment, so it is never a reviewer_fail and never a fix round.
  if (input.verdicts.some((v) => v.noVerdict === true && input.requiredRoles.includes(v.role))) return "reviewer_no_verdict";
  const byRole = new Map(input.verdicts.map((v) => [v.role, v.verdict]));
  if (input.requiredRoles.some((r) => !byRole.has(r))) return "incomplete";
  // A reviewer that could not verify here has said nothing about the code either. What the others found still decides; only when they have no complaint is a person asked.
  const unverifiableRoles = new Set(input.verdicts.filter((v) => v.unverifiable === true).map((v) => v.role));
  const verdicts = input.requiredRoles.filter((r) => !unverifiableRoles.has(r)).map((r) => byRole.get(r));
  if (verdicts.some((v) => v === "fail")) return "reviewer_fail";
  if (verdicts.some((v) => v !== "pass")) return checkFixRound(input.fixRoundsStarted + 1) === "escalate" ? "escalated" : "fix";
  if (input.requiredRoles.some((r) => unverifiableRoles.has(r))) return "unverifiable";
  return "all_passed";
}

/** The `unverifiable` runs of this round that carry no list anybody can read. */
async function unreadListRuns(pool: Pool, accountId: string, verdicts: RoundInput["verdicts"]): Promise<{ unread: Set<string>; differ: Set<string> }> {
  const ids = verdicts.filter((v) => v.unverifiable === true).map((v) => v.runId);
  if (ids.length === 0) return { unread: new Set(), differ: new Set() };
  const { rows } = await withTenant(pool, accountId, (client) => client.query<{ id: string; list: unknown; differ: unknown }>("SELECT id, envelope -> 'unverifiable' AS list, envelope -> 'verdicts_differ' AS differ FROM agent_runs WHERE account_id = $1 AND id = ANY($2::uuid[])", [accountId, ids]));
  return { unread: new Set(rows.filter((r) => readUnverifiable(r.list).length === 0).map((r) => r.id)), differ: new Set(rows.filter((r) => r.differ === true).map((r) => r.id)) };
}

/** The runs of this round stored as `REVIEW_INCOMPLETE`, read from the runs themselves. */
async function incompleteRuns(pool: Pool, accountId: string, verdicts: RoundInput["verdicts"]): Promise<Set<string>> {
  const { rows } = await withTenant(pool, accountId, (client) => client.query<{ id: string }>(`SELECT r.id FROM agent_runs r WHERE r.account_id = $1 AND r.id = ANY($2::uuid[]) AND ${incompleteSql("r")}`, [accountId, verdicts.map((v) => v.runId)]));
  return new Set(rows.map((r) => r.id));
}

/**
 * `ci` is required, not optional: a caller that does not pass one cannot record a verdict, so the wait cannot be skipped by omission.
 * The gate is read BEFORE any write; if it throws, nothing is recorded and the caller's step retries.
 */
export async function recordRound(pool: Pool, registry: ExecutionTargetRegistry, input: RoundInput, ci: CiGate, behaviour?: BehaviourSource): Promise<RoundResult> {
  const round = input.round ?? (await fixRoundsStarted(pool, input.accountId, input.workItemId));
  const asGiven = input; // `input` is rewritten below; the notes read what the reviewers themselves said.
  // Every reviewer's note goes in before any follow-up of the round, so follow-ups cannot fill the item's limit ahead of a note.
  const writeNotes = async (stage: WorkItemStage): Promise<void> => {
    for (const v of asGiven.verdicts.filter((g) => g.role !== "debater")) await recordEndedNotes(pool, asGiven, stage, v.runId);
  };
  // Asked again at the moment of each write: a person can merge or close while this step runs.
  let noted = false;
  const writeFollowUps = async (p: Pool, accountId: string, runId: string): Promise<void> => {
    const stage = noted ? null : await endedStage(p, accountId, asGiven.workItemId);
    if (stage !== null) {
      await writeNotes(stage);
      noted = true;
    }
    await recordRunFollowUps(p, accountId, runId);
  };
  const before = await endedStage(pool, input.accountId, input.workItemId);
  if (before !== null) {
    // No wait for the checks: nothing is decided any more.
    const { recorded } = await recordVerdictsInOrder(pool, registry, { accountId: input.accountId, workItemId: input.workItemId, headSha: input.headSha, prNumber: input.prNumber, round, verdicts: input.verdicts }, writeFollowUps);
    return { decision: "item_ended", ended: before, round, recorded };
  }
  const wait = await ci.read({ accountId: input.accountId, workItemId: input.workItemId, prNumber: input.prNumber, headSha: input.headSha });
  if (wait.state === "head_moved") return { decision: "head_moved", round, recorded: [] };
  if (wait.state === "pending") return { decision: "ci_pending", round, recorded: [], ciReasons: wait.reasons, ...(wait.missing ? { ciMissing: wait.missing } : {}), ...(wait.running ? { ciRunning: wait.running } : {}), ...(wait.cancelled ? { ciCancelled: wait.cancelled } : {}), ...(wait.replaced ? { ciReplaced: wait.replaced } : {}) };
  // CI that FINISHED red is a needs-fix of the head, as a reviewer's would be: the code reviewer's pass is recorded as needs-fix
  // (the same changes_requested move and fix-round bound), and the failed checks go to the fix prompt. Before this, a red head reached the merge gate and stopped for a person.
  // A round that is a fix round for another reason (a reviewer's own needs-fix) carries the failed check names too: nothing is rewritten for it.
  // Its `unverifiable` with no finding is read the same way here, and only here: the red check is the complaint. It is never a pass (a defect beside it already reads as needs-fix).
  const ciFailed = wait.state === "settled" && (wait.failed?.length ?? 0) > 0 ? wait.failed! : null;
  const open = await incompleteRuns(pool, input.accountId, input.verdicts);
  // Beside one, a reviewer that could not run the tests has not finished either: its `fail` says nothing about the code, and this round goes to a person, so it is not
  // recorded as a verdict.
  if (open.size > 0) input = { ...input, verdicts: input.verdicts.map((v) => (open.has(v.runId) ? { ...v, verdict: "fail" as const, unverifiable: true, incomplete: true } : v.environmentFailure === true ? { ...v, unverifiable: true } : v)) };
  const saysNoDefect = (v: GatheredVerdict): boolean => v.role === "code-reviewer" && v.incomplete !== true && v.environmentFailure !== true && (v.verdict === "pass" || v.unverifiable === true);
  const ciRed = ciFailed !== null && input.verdicts.some(saysNoDefect);
  if (ciRed) input = { ...input, verdicts: input.verdicts.map((v) => (saysNoDefect(v) ? { ...v, unverifiable: false, verdict: "needs-fix" as const } : v)) };
  // The acceptance tester's `unverifiable` (a criterion's test could not run in ITS
  // environment) counts as covered when the suites that test this change ran and passed on this head (`suitesRan`, see ciWait.ts: a green that skipped them, or a
  // private copy's green, is not that). Anything less keeps the stop for a person: not a pass, and not a complaint about the code. The cover is logged.
  // With no readable list, nobody knows what was not checked: neither a green run nor a sentence built from the list can stand in for it.
  const { unread, differ } = await unreadListRuns(pool, input.accountId, input.verdicts);
  const ciCovers = wait.state === "settled" && wait.suitesRan === true;
  const coveredRoles = ciCovers ? input.verdicts.filter((v) => v.unverifiable === true && v.incomplete !== true && v.environmentFailure !== true && v.role === "acceptance-tester" && !unread.has(v.runId) && !differ.has(v.runId)) : [];
  if (coveredRoles.length > 0) {
    console.log(JSON.stringify({ event: "review.unverifiable_covered_by_ci", work_item_id: input.workItemId, head: input.headSha.slice(0, 12), roles: coveredRoles.map((v) => v.role) }));
    input = { ...input, verdicts: input.verdicts.map((v) => (coveredRoles.includes(v) ? { ...v, unverifiable: false, verdict: "pass" as const } : v)) };
  }
  // What the tester of a planned part left to another part (partContext.ts). Code decides which claims count and records both kinds; one that does not count is an
  // ordinary finding, so a pass, or a "could not check" that green CI could cover later, is read as needs-fix. A review that did not finish is left to the person.
  const claimant = input.verdicts.find((v) => v.role === "acceptance-tester" && v.noVerdict !== true);
  const parts = claimant === undefined ? null : await withTenant(pool, input.accountId, (client) => settlePartClaims(client, input.accountId, { workItemId: input.workItemId, runId: claimant.runId, headSha: input.headSha, prNumber: input.prNumber, round: Math.min(round, 20) }));
  if (parts !== null && parts.rejected.length > 0 && claimant!.incomplete !== true && claimant!.environmentFailure !== true && (claimant!.verdict === "pass" || claimant!.unverifiable === true)) {
    input = { ...input, verdicts: input.verdicts.map((v) => (v.runId === claimant!.runId ? { ...v, unverifiable: false, verdict: "needs-fix" as const } : v)) };
  }
  let decision = decideRound({ requiredRoles: input.requiredRoles, verdicts: input.verdicts, fixRoundsStarted: round });
  // What the tester's list does not show goes with any fix round that is made anyway. Where it is the only complaint, the tester's pass is turned into needs-fix for
  // it once per item; after that, or with no round left, the person is told. Each of the three is recorded with the gaps, so the card can say why. It only ever
  // adds: nobody's verdict is softened and no findings are touched.
  let send: { runId: string; codes: string[] } | null = null;
  let turned = false;
  const acting = behaviour !== undefined && (decision === "all_passed" || decision === "fix");
  const passedTester = acting ? input.verdicts.find((v) => v.role === "acceptance-tester" && v.verdict === "pass" && v.unverifiable !== true) : undefined;
  const mark = passedTester === undefined ? null : await onceForItem(pool, input.accountId, input.workItemId, input.headSha, passedTester.runId);
  // A replayed step whose pass was already turned turns it again from the stored gaps: a file read that fails this time must not let it through.
  if (mark?.state === "this") {
    send = { runId: passedTester!.runId, codes: mark.codes };
    turned = true;
    input = { ...input, verdicts: input.verdicts.map((v) => (v.runId === send!.runId ? { ...v, verdict: "needs-fix" as const } : v)) };
    decision = "fix";
  }
  const left = new Set((parts?.kept ?? []).flatMap((c) => (c.criterion === null ? [] : [c.criterion])));
  const shown = acting && !turned ? await readRoundGaps(pool, behaviour, input, left) : null;
  if (shown !== null) {
    const codes = gapCodes(shown.gaps);
    const once = shown.runId === passedTester?.runId ? mark!.state : "taken";
    // Written before the verdicts, so the round's own record stays the newest.
    const tell = (code: string) =>
      withTenant(pool, input.accountId, (client) =>
        recordDriverEvent(client, input.accountId, { workItemId: input.workItemId, kind: "review_verdicts", code, dedupeKey: `${code}:${input.headSha}:${shown.runId}`, reasons: codes, headSha: input.headSha, prNumber: input.prNumber, round: Math.min(round, 20), runId: shown.runId }),
      );
    // No codes means no list: nothing is proven missing, so there is nothing to fix and nothing to hold.
    // A list asked for afterwards was written with no tools: its gaps are told and held on, and go to no fix round.
    if (codes.length === 0 || shown.asked) await tell(BEHAVIOUR_NOTE_CODE);
    else if (decision === "all_passed" && once === "open" && checkFixRound(round + 1) !== "escalate") {
      send = { runId: shown.runId, codes };
      turned = true;
      input = { ...input, verdicts: input.verdicts.map((v) => (v.runId === shown.runId ? { ...v, verdict: "needs-fix" as const } : v)) };
      decision = "fix";
    } else if (decision === "fix") {
      send = { runId: shown.runId, codes };
      await tell(BEHAVIOUR_SENT_CODE);
    } else await tell(BEHAVIOUR_NOTE_CODE);
  }
  // Before anything is written: the reader that has it records the same verdicts, and nothing of this one may move the item.
  if ((decision === "fix" || decision === "escalated") && (await alreadyActedOn(pool, input))) return { decision: "fix_running", round, recorded: [] };
  if (decision === "environment_failure") {
    const failed = input.verdicts.filter((v) => v.environmentFailure === true);
    await withTenant(pool, input.accountId, (client) =>
      recordDriverEvent(client, input.accountId, {
        workItemId: input.workItemId,
        kind: "stopped",
        // One fact per run: a reviewer started again on the same head that still cannot run the tests says so again.
        dedupeKey: `reviewer_environment:${input.headSha}:${failed[0]!.runId}`,
        code: "reviewer_environment",
        reasons: [...new Set(failed.map((v) => toCode(v.role)))].slice(0, 4),
        headSha: input.headSha,
        prNumber: input.prNumber,
        round: Math.min(round, 20),
        runId: failed[0]!.runId,
      }),
    );
    return { decision, round, recorded: [] };
  }
  // Every verdict first, then the records: passes first, non-passes last (see verdicts.ts). An incomplete round records no pass.
  const { recorded } = await recordVerdictsInOrder(pool, registry, {
    accountId: input.accountId,
    workItemId: input.workItemId,
    headSha: input.headSha,
    prNumber: input.prNumber,
    round,
    verdicts: input.verdicts,
    skipPasses: decision === "incomplete" || decision === "reviewer_no_verdict" || decision === "unverifiable",
    // The once-per-item mark and the needs-fix are one transaction: a crash keeps neither or both.
    ...(send === null || !turned
      ? {}
      : {
          alsoWrite: {
            runId: send.runId,
            write: async (client: PoolClient) => {
              await recordDriverEvent(client, input.accountId, { workItemId: input.workItemId, kind: "review_verdicts", code: BEHAVIOUR_GAPS_CODE, dedupeKey: BEHAVIOUR_GAPS_CODE, reasons: send!.codes, headSha: input.headSha, prNumber: input.prNumber, round: Math.min(round, 20), runId: send!.runId });
            },
          },
        }),
  }, writeFollowUps);

  const after = await endedStage(pool, input.accountId, input.workItemId);
  if (after !== null) {
    // Merged or closed during the writes: whatever was decided, no fix round, no escalation, nothing paid.
    await writeNotes(after);
    return { decision: "item_ended", ended: after, round, recorded };
  }

  if (decision === "escalated") {
    const runId = (input.verdicts.find((v) => v.verdict !== "pass" && v.unverifiable !== true) ?? input.verdicts.find((v) => v.verdict !== "pass")!).runId;
    await withTenant(pool, input.accountId, async (client) => {
      await escalate(client, input.accountId, input.workItemId, runId, new Date());
      await recordDriverEvent(client, input.accountId, { workItemId: input.workItemId, kind: "escalated", dedupeKey: `max_fix_rounds:${input.headSha}`, code: "max_fix_rounds", ...(ciRed ? { reasons: ["ci_red"] } : {}), headSha: input.headSha, prNumber: input.prNumber, round: Math.min(round, 20), runId });
    });
  } else if (decision === "reviewer_no_verdict") {
    const missing = input.verdicts.filter((v) => v.noVerdict === true && input.requiredRoles.includes(v.role));
    const runId = missing[0]!.runId;
    // reasons: per reviewer its role, then how its last run ended (`code_reviewer`, `resource_limit`), so the activity can say which one and why.
    const reasons = missing.flatMap((v) => [toCode(v.role), toCode(v.endCode ?? "no_verdict")]).slice(0, 8);
    await withTenant(pool, input.accountId, async (client) => {
      // A person's Approve at Needs a person reviews the pull request again; if the reviewer gives up again the item is already there, and Needs a person has
      // no edge to itself. Only the escalation event is new (it also restarts the re-run bound's count, see advanceReviewRuns).
      const at = await client.query<{ stage: string }>("SELECT stage FROM work_items WHERE id = $1 AND account_id = $2", [input.workItemId, input.accountId]);
      if (at.rows[0]?.stage !== "needs_human") await escalate(client, input.accountId, input.workItemId, runId, new Date());
      await recordDriverEvent(client, input.accountId, { workItemId: input.workItemId, kind: "escalated", dedupeKey: `reviewer_no_verdict:${input.headSha}:${runId}`, code: "reviewer_no_verdict", reasons, headSha: input.headSha, prNumber: input.prNumber, round: Math.min(round, 20), runId });
    });
  } else if (decision === "unverifiable") {
    const unfinished = input.verdicts.find((v) => v.incomplete === true);
    const unverifiable = input.verdicts.filter((v) => v.unverifiable === true && (v.incomplete === true || input.requiredRoles.includes(v.role)));
    // The card reads the list from this run, so one with a readable list comes first, then one whose verdicts differ; its role is the first reason.
    const shownRun = unfinished ?? unverifiable.find((v) => !unread.has(v.runId) && !differ.has(v.runId)) ?? unverifiable.find((v) => differ.has(v.runId)) ?? unverifiable[0]!;
    const runId = shownRun.runId;
    // Where only the acceptance tester could not verify, the checks could have stood in: say why they did not. A green that simply is not all green keeps no word.
    const coverable = unverifiable.every((v) => v.role === "acceptance-tester");
    const why = !coverable || wait.state !== "settled" ? [] : wait.privateCopy === true ? [UNVERIFIABLE_PRIVATE_COPY_REASON] : wait.allGreen === true ? [UNVERIFIABLE_NO_COVER_REASON] : [];
    const reasons = [...[...new Set([shownRun, ...unverifiable].map((v) => toCode(v.role)))].slice(0, 4), ...(unverifiable.some((v) => differ.has(v.runId)) ? [...unverifiable.filter((v) => differ.has(v.runId)).map((v) => `${toCode(v.role)}_differs`), VERDICTS_DIFFER_REASON] : unverifiable.every((v) => unread.has(v.runId)) ? [UNVERIFIABLE_LIST_UNREAD_REASON] : why)];
    // Its own word: no sentence about checks standing in, and no button that would read the checks again.
    if (unfinished !== undefined) reasons.splice(0, reasons.length, toCode(unfinished.role), REVIEW_INCOMPLETE, ...(input.verdicts.some((v) => v.environmentFailure === true) ? ["environment_failure"] : []));
    await withTenant(pool, input.accountId, async (client) => {
      // The same shape as reviewer_no_verdict: the move to Needs a person and the escalation fact are one transaction, and an item already there only gets the fact
      // (Needs a person has no edge to itself). The criteria and the reasons stay in the reviewer's run; the card reads them from there by this fact's run id.
      const at = await client.query<{ stage: string }>("SELECT stage FROM work_items WHERE id = $1 AND account_id = $2", [input.workItemId, input.accountId]);
      if (at.rows[0]?.stage !== "needs_human") await escalate(client, input.accountId, input.workItemId, runId, new Date());
      await recordDriverEvent(client, input.accountId, { workItemId: input.workItemId, kind: "escalated", dedupeKey: `reviewer_unverifiable:${input.headSha}:${runId}`, code: UNVERIFIABLE_ESCALATION_CODE, reasons, headSha: input.headSha, prNumber: input.prNumber, round: Math.min(round, 20), runId });
    });
  } else if (decision === "reviewer_fail") {
    const runId = input.verdicts.find((v) => v.verdict === "fail" && v.unverifiable !== true)!.runId;
    await withTenant(pool, input.accountId, (client) =>
      recordDriverEvent(client, input.accountId, { workItemId: input.workItemId, kind: "escalated", dedupeKey: `reviewer_fail:${input.headSha}`, code: "reviewer_fail", headSha: input.headSha, prNumber: input.prNumber, round: Math.min(round, 20), runId }),
    );
  }
  return { decision, round, recorded, ...(decision === "fix" ? { nextRound: round + 1 } : {}), ...(ciFailed !== null && decision === "fix" ? { ciFailed } : {}), ...(send !== null ? { behaviourGaps: send } : {}), ...(decision === "fix" && parts !== null && parts.rejected.length > 0 ? { partClaimsRejected: claimant!.runId } : {}) };
}

export { maxFixRounds };
