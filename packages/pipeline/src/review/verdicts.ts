import { isPassWord } from "@fx/core/src/runActions/retryKind.js";
import { REVIEW_INCOMPLETE } from "@fx/core/src/work-items/reviewNote.js";
import type { Pool, PoolClient } from "pg";
import { withTenant } from "@fx/core/src/tenancy/withTenant.js";
import { recordDriverEvent, toCode } from "@fx/core/src/work-items/driverEvents.js";
import { MAX_UNVERIFIABLE, MAX_UNVERIFIABLE_CHARS, UNVERIFIABLE_WORD, readUnverifiable, type UnverifiableItem } from "@fx/core/src/work-items/unverifiable.js";
import { namesDefect } from "@fx/core/src/runActions/retryKind.js";
import type { ExecutionTargetRegistry } from "@fx/runner";
import { recordReviewVerdict } from "../build/fixLoop.js";
import type { ReviewVerdict, ReviewerAgentRole } from "../build/types.js";
import { MAX_FINDINGS, MAX_FINDING_CHARS } from "./findingCaps.js";
import { readFollowUps, recordRunFollowUps, type FollowUp } from "./followUps.js";

/**
 * D#483 P3: what the reviewers said, read and recorded.
 *
 * Reading. A reviewer's verdict is the JSON string `pass` (in any case, space around it ignored), or exactly `needs-fix` or `fail`, in the envelope of a run that
 * SUCCEEDED. Anything else is `fail`: another word, another case of the other two, a number, a missing envelope, a run that failed or was
 * cancelled. The one exception is `unverifiable` (see @fx/core work-items/unverifiable.ts): with a usable list of criteria it reads as `fail` plus the flag
 * `unverifiable`, so nothing that ignores the flag can mistake it for a pass or a needs-fix. The code reviewer's `security_review_needed` counts only as the JSON boolean `true`. Findings and summary are
 * model text: bounded here, shown only as text, and sanitized again when they go into a prompt.
 *
 * Recording. The item's stage is the LAST verdict recorded, so the order matters (live, a pass recorded after a needs-fix
 * showed "ready to merge" with a needs-fix pending). `recordVerdictsInOrder` therefore takes every verdict of the head
 * first and records the passes first and the non-passes last, so a needs-fix is never overwritten by a later pass. The
 * fix round itself is not dispatched here (`fixDispatch: "deferred"`): the driver starts it, counts it and escalates it.
 */

export type VerdictRole = ReviewerAgentRole | "debater";

export { readFollowUps, type FollowUp };
export { MAX_FINDINGS, MAX_FINDING_CHARS, UNVERIFIABLE_WORD, MAX_UNVERIFIABLE, MAX_UNVERIFIABLE_CHARS, readUnverifiable };
export type { UnverifiableItem };
export const MAX_SUMMARY_CHARS = 4000;

export interface ReadVerdict {
  verdict: ReviewVerdict;
  findings: string[];
  /** D#600 CX-4a: the same findings before the 600-character cut (at most MAX_FINDINGS). A fix prompt spills them and marks the cut. */
  fullFindings: string[];
  summary: string;
  /** The code reviewer asked for a security review. Only the JSON boolean `true` counts. */
  securityNeeded: boolean;
  /**
   * D#598 P7d: the reviewer says it could not run the tests (the test command would not start, or a tool it needs was refused).
   * That is a fact about the environment, not a judgment of the code. Only the JSON boolean `true` counts.
   */
  environmentFailure: boolean;
  /**
   * The reviewer says it could not verify some criteria here (`"verdict":"unverifiable"`, see `UNVERIFIABLE_WORD`; its list may be missing or unreadable). `verdict` is
   * `fail` then, so a reader that knows nothing of this outcome treats it as it always treated a `fail`. The items stay in the run's stored envelope.
   */
  unverifiable?: true;
  /**
   * The run produced a verdict at all: it SUCCEEDED and its envelope carries a `verdict` key. A run that failed (an agent killed at its memory limit, a lost
   * runner), timed out or was cancelled, and a succeeded run with no envelope or no `verdict` in it, said nothing about the code. Its `verdict` still reads
   * `fail` (never a pass), but it must never be recorded or reused as one: the driver runs that reviewer again. A `verdict` key with a wrong word is a verdict
   * (`fail`), and so is any finding, or `environment_failure`, with no `verdict` key at all (neither is ever run again by itself).
   */
  hasVerdict: boolean;
  /** D#483 S5-b2d-1: the non-blocking follow-ups the reviewer raised (see `readFollowUps`). Present only when there is one, so every other verdict keeps its shape. */
  followUps?: FollowUp[];
}

/** The exact words only. `Pass`, ` pass`, `PASS`, `passed`, `ok`, 1 and true are all `fail`. */
export function normalizeVerdict(raw: unknown): ReviewVerdict {
  return isPassWord(raw) ? "pass" : raw === "needs-fix" || raw === "fail" ? raw : "fail";
}

/** Findings in any form (a list with an entry, a text, an object with a key): the reviewer answered. The SQL of the same rule is `findingsSql` in @fx/core. */
function hasFindings(raw: unknown): boolean {
  if (typeof raw === "string") return raw.trim() !== "";
  return typeof raw === "object" && raw !== null && Object.keys(raw).length > 0;
}

/** A run's verdict from its status and envelope. A run that did not succeed has no verdict: it is `fail`. */
export function readVerdict(status: string, envelope: Record<string, unknown> | null): ReadVerdict {
  const env = status === "succeeded" && envelope !== null && typeof envelope === "object" && !Array.isArray(envelope) ? envelope : null;
  const raw = env && Object.hasOwn(env, "verdict") ? env.verdict : undefined;
  const findingsRaw = env && Object.hasOwn(env, "findings") ? env.findings : undefined;
  const summaryRaw = env && Object.hasOwn(env, "summary") ? env.summary : undefined;
  const flag = env && Object.hasOwn(env, "security_review_needed") ? env.security_review_needed : undefined;
  const envFlag = env && Object.hasOwn(env, "environment_failure") ? env.environment_failure : undefined;
  // With a list, or with one that cannot be read, the reviewer says it could not check: that is for a person and never a complaint. So is a continued review that
  // left a point open (`REVIEW_INCOMPLETE`, written by us): it reads the same way, and `recordRound` reads the word itself from the run to keep anything from covering it.
  const unverifiable = raw === UNVERIFIABLE_WORD || raw === REVIEW_INCOMPLETE;
  // A defect it reports beside "could not verify" is not hidden by it: it reads as `needs-fix` (`namesDefect`: findings carry no severity or type).
  const defect = raw === UNVERIFIABLE_WORD && namesDefect(findingsRaw);
  const followUps = readFollowUps(status, envelope);
  const fullFindings = Array.isArray(findingsRaw) ? findingsRaw.filter((f): f is string => typeof f === "string").slice(0, MAX_FINDINGS) : [];
  return {
    verdict: defect ? "needs-fix" : normalizeVerdict(raw),
    findings: fullFindings.map((f) => f.slice(0, MAX_FINDING_CHARS)),
    fullFindings,
    summary: typeof summaryRaw === "string" ? summaryRaw.slice(0, MAX_SUMMARY_CHARS) : "",
    securityNeeded: flag === true,
    environmentFailure: envFlag === true,
    // Present only when true, so every other verdict keeps exactly the shape it always had.
    ...(unverifiable && !defect ? { unverifiable: true as const } : {}),
    hasVerdict: env !== null && (Object.hasOwn(env, "verdict") || hasFindings(findingsRaw) || env.environment_failure === true),
    ...(followUps.length > 0 ? { followUps } : {}),
  };
}

/** Passes first, non-passes last; the order inside each group is kept. */
export function recordingOrder<T extends { verdict: ReviewVerdict }>(verdicts: readonly T[]): T[] {
  return [...verdicts.filter((v) => v.verdict === "pass"), ...verdicts.filter((v) => v.verdict !== "pass")];
}

export interface GatheredVerdict {
  role: VerdictRole;
  runId: string;
  verdict: ReviewVerdict;
  /** D#598 P7d: the reviewer could not run the tests. Absent is false. */
  environmentFailure?: boolean;
  /** The reviewer could not verify some criteria here (see `ReadVerdict.unverifiable`). Never recorded as a verdict; the round goes to a person. Absent is false. */
  unverifiable?: boolean;
  /** The run is stored as a review that did not finish (`REVIEW_INCOMPLETE`). `recordRound` sets this from the run itself; a caller's value is not needed. */
  incomplete?: boolean;
  /**
   * The reviewer's run ended without a verdict (see `ReadVerdict.hasVerdict`), and the driver's bounded re-runs of it on this head are used up. Such an entry is
   * never recorded as a verdict; the round goes to a person (`reviewer_no_verdict`). Absent is false.
   */
  noVerdict?: boolean;
  /** With `noVerdict`: how the last run ended, as a fixed code (`resource_limit`, `agent_failed`, `cancelled`, `wait_timeout`...). */
  endCode?: string;
  /** The debater only: which reviewer it debated (its needs-fix is recorded as that reviewer's). */
  debatedRole?: "code-reviewer" | "security-reviewer";
}

export interface RecordedVerdict {
  role: VerdictRole;
  runId: string;
  verdict: ReviewVerdict;
  outcome: string;
}

export interface RecordVerdictsInput {
  accountId: string;
  workItemId: string;
  headSha: string;
  prNumber: number;
  round: number;
  verdicts: readonly GatheredVerdict[];
  /**
   * Record only the non-passes. Set when the round is incomplete (a required reviewer has no verdict): a pass recorded
   * then would leave the card at "review passed" with a reviewer still missing. Every verdict still goes in the event.
   */
  skipPasses?: boolean;
  /** A fact written in the same transaction as this run's needs-fix. */
  alsoWrite?: { runId: string; write: (client: PoolClient) => Promise<void> };
}

/**
 * Records every gathered verdict, passes first. Writes one `review_verdicts` driver event (a replay of the same head writes nothing more). Then, after and
 * outside those writes, each reviewer run's follow-ups (D#483 S5-b2d-1): `writeFollowUps` never throws, so it cannot undo or fail anything recorded here.
 */
export async function recordVerdictsInOrder(
  pool: Pool,
  registry: ExecutionTargetRegistry,
  input: RecordVerdictsInput,
  writeFollowUps: (pool: Pool, accountId: string, runId: string) => Promise<void> = recordRunFollowUps,
): Promise<{ recorded: RecordedVerdict[] }> {
  const recorded: RecordedVerdict[] = [];
  for (const v of recordingOrder(input.verdicts)) {
    if (input.skipPasses === true && v.verdict === "pass") continue;
    // A run that said nothing is never a verdict: recording its `fail` would move the item to Changes requested with nothing to fix.
    if (v.noVerdict === true) continue;
    // Nor is "could not verify here": recording its `fail` would move the item to Changes requested with nothing to fix.
    if (v.unverifiable === true) continue;
    const out = await recordReviewVerdict(pool, registry, {
      accountId: input.accountId,
      workItemId: input.workItemId,
      role: v.role,
      runId: v.runId,
      verdict: v.verdict,
      ...(v.role === "debater" ? { debatedRole: v.debatedRole ?? "code-reviewer" } : {}),
      fixDispatch: "deferred",
      ...(input.alsoWrite?.runId === v.runId ? { alsoWrite: input.alsoWrite.write } : {}),
    });
    recorded.push({ role: v.role, runId: v.runId, verdict: v.verdict, outcome: out.outcome });
  }
  await withTenant(pool, input.accountId, (client) =>
    recordDriverEvent(client, input.accountId, {
      workItemId: input.workItemId,
      kind: "review_verdicts",
      dedupeKey: `verdicts:${input.headSha}:${input.verdicts.map((v) => toCode(v.role)).sort().join('+')}`.slice(0, 200),
      reasons: input.verdicts.map((v) => `${toCode(v.role)}_${v.noVerdict === true ? "no_verdict" : v.unverifiable === true ? "unverifiable" : toCode(v.verdict)}`).slice(0, 20),
      headSha: input.headSha,
      prNumber: input.prNumber,
      round: Math.min(Math.max(input.round, 0), 20),
    }),
  );
  // Once per reviewer run of the head; the debater raises none. The definer re-checks each run's role and status, and a replay records nothing new.
  for (const runId of new Set(input.verdicts.filter((v) => v.role !== "debater").map((v) => v.runId))) await writeFollowUps(pool, input.accountId, runId);
  return { recorded };
}
