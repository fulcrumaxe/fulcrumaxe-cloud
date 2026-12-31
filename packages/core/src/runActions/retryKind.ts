/**
 * What a person's Retry of a finished run can start, decided from how the run was first started.
 *
 * The pipeline reads a run's result under the key it started it with (`advance:<item>:<step>`). A retry is keyed
 * `run-action:<id>`, so it only helps where its result is read some other way:
 *   - a review run: the worker's review listing counts a retry under the run it retried, and the merge gate reads runs by head;
 *   - a build: the run pushes its branch;
 *   - a run the pipeline did not start: unchanged.
 * Every other pipeline run (a planning step, the verifier, a fix round, a merge-queue re-check) is not offered one.
 */

import { redactText } from '@fx/runtime/src/redact.js';
import { DEPS_CAUSE_WORDS } from './depsCause.js';
import { REVIEW_INCOMPLETE } from '../work-items/reviewNote.js';

/** The key of the pipeline run this run is a retry (or continuation) of, or its own; null when the pipeline started none of them. `runId` is a SQL expression. */
export const originKeySql = (runId: string): string => `(WITH RECURSIVE up(id, account_id, role, parent_run_id, depth) AS (
    SELECT o.id, o.account_id, o.role, o.parent_run_id, 0 FROM agent_runs o WHERE o.id = ${runId}
    UNION ALL
    SELECT p.id, p.account_id, p.role, p.parent_run_id, up.depth + 1
      FROM up JOIN agent_runs p ON p.account_id = up.account_id AND p.id = up.parent_run_id AND p.role = up.role
     WHERE up.depth < 20 AND NOT EXISTS (SELECT 1 FROM agent_run_idempotency_keys k WHERE k.account_id = up.account_id AND k.run_id = up.id AND starts_with(k.idempotency_key, 'advance:'))
  )
  SELECT k.idempotency_key FROM up JOIN agent_run_idempotency_keys k ON k.account_id = up.account_id AND k.run_id = up.id AND starts_with(k.idempotency_key, 'advance:')
   ORDER BY up.depth LIMIT 1)`;

export type RetryRefusal = 'retry_stage' | 'retry_fix_round' | 'retry_delta' | 'retry_build_again' | 'retry_moved_on' | 'retry_newer_run' | ReviewRetryAnswer;

export type RetryKind =
  | { kind: 'review'; headSha: string; rereview: number }
  | { kind: 'build' }
  | { kind: 'plain' }
  | { kind: 'none'; reason: RetryRefusal };

/** Roles whose run needs a pinned checkout and a record of its own that a retry cannot remake. */
const NEVER_ROLES: readonly string[] = ['deploy-verifier', 'proposal-verifier', 'discovery-analyst', 'check-runner'];
export const REVIEWER_ROLES: readonly string[] = ['code-reviewer', 'security-reviewer', 'acceptance-tester', 'debater'];
/** A reviewer is started afresh after an environment failure only while the head has had fewer than this many such runs of its role. */
export const ENVIRONMENT_RUNS_MAX = 3;

const REVIEWER_ROLES_SQL = "'code-reviewer', 'security-reviewer', 'acceptance-tester', 'debater'";

/** SQL, true when the run row `a` reported findings, in any form: a list with an entry, a non-empty text or a non-empty object. */
export const findingsSql = (a: string): string =>
  `(CASE jsonb_typeof(${a}.envelope -> 'findings') WHEN 'array' THEN jsonb_array_length(${a}.envelope -> 'findings') > 0 WHEN 'string' THEN btrim(${a}.envelope ->> 'findings') <> '' WHEN 'object' THEN ${a}.envelope -> 'findings' <> '{}'::jsonb ELSE false END)`;

/** The characters trimmed from a verdict word before it is read, the same set in SQL and here. */
const WORD_TRIM_SQL = "E' \\t\\n\\r\\f\\x0B'";
const wordSql = (a: string): string => `btrim(COALESCE(${a}.envelope ->> 'verdict', ''), ${WORD_TRIM_SQL})`;

/** `pass` in any case with space around it means pass; no other word does. The one rule for the gate, the listing, the retry and the pipeline's reader. */
export const isPassWord = (raw: unknown): boolean => typeof raw === 'string' && /^[ \t\n\r\f\v]*pass[ \t\n\r\f\v]*$/i.test(raw);
/**
 * Whether the run `a` reads as a pass: `isPassWord` over its word, or a debater that asked for changes without proof (`debaterAsReviewed`). `a` is an `agent_runs`
 * row with its `role`, `status` and `envelope`.
 */
export const passWordSql = (a: string): string => `(lower(${wordSql(a)}) = 'pass' OR ${debaterWithoutProofSql(a)})`;

/** What a debater's finding must be about to count: something promised does not work, work is lost, a secret is shown, money is wasted. */
export const PROOF_SEVERITIES = ['not_working', 'work_lost', 'secret_shown', 'money_wasted'] as const;
export interface Proof {
  finding: string;
  severity: (typeof PROOF_SEVERITIES)[number];
  command: string;
  output: string;
}

const said = (v: unknown): v is string => typeof v === 'string' && v.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, '') !== '';

/** The complete entries of a debater's `proven`: all four fields, a severity of the list. The platform checks that they are there; it cannot run the command again. */
export function readProofs(envelope: Record<string, unknown> | null): Proof[] {
  const raw = envelope !== null && Object.hasOwn(envelope, 'proven') ? envelope.proven : undefined;
  if (!Array.isArray(raw)) return [];
  return raw.filter((p): p is Proof => typeof p === 'object' && p !== null && said((p as Proof).finding) && said((p as Proof).command) && said((p as Proof).output) && PROOF_SEVERITIES.includes((p as Proof).severity));
}

const provenSql = (a: string): string =>
  `(CASE jsonb_typeof(${a}.envelope -> 'proven') WHEN 'array' THEN EXISTS (SELECT 1 FROM jsonb_array_elements(${a}.envelope -> 'proven') p(v)
      WHERE jsonb_typeof(p.v) = 'object' AND (p.v ->> 'severity') IN (${PROOF_SEVERITIES.map((s) => `'${s}'`).join(', ')})
        AND ${['finding', 'command', 'output'].map((k) => `jsonb_typeof(p.v -> '${k}') = 'string' AND btrim(p.v ->> '${k}', ${WORD_TRIM_SQL}) <> ''`).join(' AND ')}) ELSE false END)`;

/**
 * Whether a run's envelope asks for changes: the one word `needs-fix`, and no second, different verdict beside it. Nothing else is read differently for a debater: its
 * `fail` is a review it could not do, whatever it lists, and stays one.
 */
function asksForChanges(envelope: Record<string, unknown>): boolean {
  const word = typeof envelope.verdict === 'string' ? envelope.verdict.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, '') : '';
  return word === 'needs-fix' && envelope.verdicts_differ !== true;
}

/** SQL, true when the run `a` is a debater that asked for changes and proved nothing: its findings are notes, and it reads as a pass. */
export const debaterWithoutProofSql = (a: string): string =>
  `COALESCE(${a}.role = 'debater' AND ${a}.status = 'succeeded' AND NOT ${environmentSql(a)} AND ${wordSql(a)} = 'needs-fix' AND NOT ${verdictsDifferSql(a)} AND NOT ${provenSql(a)}, false)`;

const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}/g;
/** Keys and email addresses masked, as the card masks them, BEFORE the cut: a command's output can print either. */
const masked = (text: string, max: number): string => redactText(text, []).replace(EMAIL, '[redacted]').slice(0, max);

/** A proof as one finding, for the builder and the card. */
export const proofText = (p: Proof): string => `${masked(p.finding, 2000)} [${p.severity}] Shown by: ${masked(p.command, 300)} -- output: ${masked(p.output, 600)}`;

/** How a debater's request for changes stands (`debaterWithoutProofSql` is the same rule). Null: not a debater, or it did not ask for changes. */
export function debaterStanding(role: string, envelope: Record<string, unknown> | null): 'proven' | 'without_proof' | null {
  if (role !== 'debater' || envelope === null || envelope.environment_failure === true || !asksForChanges(envelope)) return null;
  return readProofs(envelope).length === 0 ? 'without_proof' : 'proven';
}

/**
 * A run's envelope as the platform reads it. Only a debater's is read differently: asking for changes without proof is a pass; with proof, its findings are the
 * proven ones alone, so nothing else reaches a fix round.
 */
export function debaterAsReviewed(role: string, envelope: Record<string, unknown> | null): Record<string, unknown> | null {
  const standing = debaterStanding(role, envelope);
  if (envelope === null || standing === null) return envelope;
  return standing === 'without_proof' ? { ...envelope, verdict: 'pass' } : { ...envelope, findings: readProofs(envelope).map(proofText) };
}

/** SQL, true when the run `a` answered: it SUCCEEDED with a non-empty verdict word, known or not, or with any finding. Such a review is never retried. */
export const answeredSql = (a: string): string => `(${a}.status = 'succeeded' AND (${wordSql(a)} <> '' OR ${findingsSql(a)}))`;

/** SQL, true when the run `a`'s stored verdict is `REVIEW_INCOMPLETE` (work-items/reviewNote.ts): a person, whatever ran after it. */
export const incompleteSql = (a: string): string => `(${a}.status = 'succeeded' AND COALESCE(${a}.envelope ->> 'verdict' = '${REVIEW_INCOMPLETE}', false))`;

/** SQL, true when the run `a` said it could not run the tests (the exact JSON `true`). */
export const environmentSql = (a: string): string => `(${a}.status = 'succeeded' AND COALESCE(${a}.envelope -> 'environment_failure' = 'true'::jsonb, false))`;

/** The stage row the platform writes, with the status move, on a reviewer run whose `pass` does not count (see `uncountedPassSql`). */
export const PASS_NOT_COUNTED_STAGE = 'pass_not_counted';

const stageSql = (runId: string, accountId: string, ...stages: string[]): string =>
  `EXISTS (SELECT 1 FROM run_events ps WHERE ps.account_id = ${accountId} AND ps.run_id = ${runId} AND ps.kind = 'run.stage' AND ps.payload ->> 'stage' IN (${stages.map((s) => `'${s}'`).join(', ')}))`;

/** SQL, true when the platform's record says the run's dependencies did not install. */
export const installFailedSql = (runId: string, accountId: string): string => stageSql(runId, accountId, 'deps_install_failed');

/** SQL, true when the run's record says how the project was set up: installed, or nothing to install. */
export const installMarkedSql = (runId: string, accountId: string): string => stageSql(runId, accountId, 'deps_installed', 'deps_none');

/**
 * SQL, true when the run `a` should have an install mark and has none: a run on a person's machine, or a cloud run whose sandbox was launched (it records `sandbox_ready` first). The merge gate
 * holds the automatic merge on one; it matters for an older runner, which does not say "nothing to install", and for a cloud run that ended before the mark was required.
 */
export const installUnrecordedSql = (a: string): string =>
  `((${a}.runtime = 'runner' OR ${stageSql(`${a}.id`, `${a}.account_id`, 'sandbox_ready')}) AND NOT ${installMarkedSql(`${a}.id`, `${a}.account_id`)})`;

/**
 * SQL, true when the run `a`, as it ends, is a reviewer's `pass` that does not count: the platform's own record says the project's dependencies did not install (or could not be checked) where
 * it ran, or, for a cloud run, says nothing: the mark is written best effort, so its absence proves no install. The agent's word is not asked. Read once, by the status writer, which marks such a
 * run; a run that ended before this rule has no mark and keeps its pass. A run on a person's machine with no mark is left to the merge gate, which only holds the automatic merge.
 */
export const uncountedPassSql = (a: string): string =>
  `(${a}.status = 'succeeded' AND ${a}.role IN (${REVIEWER_ROLES_SQL}) AND ${passWordSql(a)} AND NOT ${environmentSql(a)} AND (${stageSql(`${a}.id`, `${a}.account_id`, 'deps_install_failed', 'deps_install_unknown')} OR (${a}.runtime = 'production' AND NOT ${installMarkedSql(`${a}.id`, `${a}.account_id`)})))`;

/** SQL, true when the run was marked so. Such a run is a review without a verdict: never a pass, and never an answer that stops the reviewer being run again. */
export const passNotCountedSql = (runId: string, accountId: string): string => stageSql(runId, accountId, PASS_NOT_COUNTED_STAGE);

/**
 * SQL, true when a later `pass` must not hide what the run `a` said: any answer other than the exact word `pass`. A reviewer that could not run the tests
 * said nothing about the code, whatever word it wrote, unless it also reported findings.
 */
export const rejectsSql = (a: string): string =>
  `((${environmentSql(a)} AND ${findingsSql(a)}) OR (NOT ${environmentSql(a)} AND ${answeredSql(a)} AND NOT ${passWordSql(a)}))`;

/** Whole findings that name no defect, each with or without a final period and in any case; an empty one too. Nothing is matched by part. */
const NO_DEFECT_WORDS = ['none', 'n/a', '-', 'no findings', 'no defects found'];
const NO_DEFECT_TEXTS: readonly string[] = ['', ...NO_DEFECT_WORDS.flatMap((w) => [w, `${w}.`])];
const saysNothing = (text: string): boolean => NO_DEFECT_TEXTS.includes(text.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, '').toLowerCase());
const noDefectSql = (text: string): string => `(lower(btrim(${text}, ${WORD_TRIM_SQL})) IN (${NO_DEFECT_TEXTS.map((t) => `'${t}'`).join(', ')}))`;

/** True when `findings`, in any form, names a defect. They are plain text with no severity or type, so any entry that says something counts. */
export function namesDefect(findings: unknown): boolean {
  if (typeof findings === 'string') return !saysNothing(findings);
  if (Array.isArray(findings)) return findings.some((f) => (typeof f === 'string' ? !saysNothing(f) : f !== null));
  return typeof findings === 'object' && findings !== null && Object.keys(findings).length > 0;
}

/**
 * SQL, true when the run `a` wrote `unverifiable` and `findings` names a defect too (`namesDefect`, the same rule as `readVerdict`). It stands for `needs-fix`, so green
 * CI never covers it.
 */
export const defectUnverifiableSql = (a: string): string =>
  `(${a}.envelope ->> 'verdict' = 'unverifiable' AND CASE jsonb_typeof(${a}.envelope -> 'findings')
      WHEN 'array' THEN EXISTS (SELECT 1 FROM jsonb_array_elements(${a}.envelope -> 'findings') f(v) WHERE f.v <> 'null'::jsonb AND NOT (jsonb_typeof(f.v) = 'string' AND ${noDefectSql("f.v #>> '{}'")}))
      WHEN 'string' THEN NOT ${noDefectSql(`${a}.envelope ->> 'findings'`)}
      WHEN 'object' THEN ${a}.envelope -> 'findings' <> '{}'::jsonb
      ELSE false END)`;

/** Every character JavaScript's `trim()` takes off (white space and line ends), as a Postgres literal: `readUnverifiable` trims a criterion with it. */
const JS_TRIM_SQL = `E'${['0009', '000A', '000B', '000C', '000D', '0020', '00A0', '1680', '2000', '2001', '2002', '2003', '2004', '2005', '2006', '2007', '2008', '2009', '200A', '2028', '2029', '202F', '205F', '3000', 'FEFF'].map((c) => `\\u${c}`).join('')}'`;

/** SQL, true when the run `a` carries no list `readUnverifiable` can read an item from. */
export const unreadUnverifiableSql = (a: string): string =>
  `NOT (CASE jsonb_typeof(${a}.envelope -> 'unverifiable') WHEN 'array' THEN EXISTS (SELECT 1 FROM jsonb_array_elements(${a}.envelope -> 'unverifiable') u(v)
      WHERE jsonb_typeof(u.v) = 'object' AND jsonb_typeof(u.v -> 'criterion') = 'string' AND btrim(u.v ->> 'criterion', ${JS_TRIM_SQL}) <> '') ELSE false END)`;

/** SQL, true when the run `a` gave two different verdicts (`combineReviewAnswer`): nobody knows which was meant, so green CI never covers it. */
export const verdictsDifferSql = (a: string): string => `COALESCE(${a}.envelope -> 'verdicts_differ' = 'true'::jsonb, false)`;

/** SQL, the word a rejecting run `a` stands for: its own, or `fail` where it wrote none, wrote one that reads as a pass, or wrote `unverifiable` with no list anybody can read. */
export const rejectionWordSql = (a: string): string => `(CASE WHEN ${passWordSql(a)} OR ${wordSql(a)} = '' THEN 'fail' WHEN ${defectUnverifiableSql(a)} THEN 'needs-fix' WHEN ${wordSql(a)} = 'unverifiable' AND (${unreadUnverifiableSql(a)} OR ${verdictsDifferSql(a)}) THEN 'fail' ELSE ${wordSql(a)} END)`;

/**
 * SQL, true when the reviewer run `x` (an `agent_runs` row) could not run the tests and a person has since asked for the item to go on, so that this reviewer is
 * started again on the same head. Not where it reported findings on this head (they stand, and another start could not clear them), and not once the head has
 * had `ENVIRONMENT_RUNS_MAX` such runs of the role. Nothing but a person's own start counts: a refused press does not.
 */
export const environmentRestartSql = (x: string): string => `(${x}.role IN (${REVIEWER_ROLES_SQL}) AND ${environmentSql(x)}
  AND (SELECT count(*) FILTER (WHERE ${findingsSql('er')}) = 0 AND count(*) < ${ENVIRONMENT_RUNS_MAX} FROM agent_runs er
        WHERE er.account_id = ${x}.account_id AND er.work_item_id = ${x}.work_item_id AND er.role = ${x}.role AND er.head_sha IS NOT DISTINCT FROM ${x}.head_sha AND ${environmentSql('er')})
  AND EXISTS (SELECT 1 FROM run_action_requests q WHERE q.account_id = ${x}.account_id AND q.kind = 'advance_work_item' AND q.target_id = ${x}.work_item_id
        AND q.principal_kind = 'session' AND q.state IN ('accepted', 'claimed', 'done') AND q.created_at > COALESCE(${x}.ended_at, ${x}.updated_at)))`;

/**
 * True when a person's press on the item can start no reviewer again: its review last stopped because a reviewer could not run the tests, no newer commit has
 * been seen, and that reviewer either reported findings or has had its `ENVIRONMENT_RUNS_MAX` runs on the commit.
 */
export async function environmentRestartSpent(client: Querier, workItemId: string): Promise<boolean> {
  const { rows } = await client.query(
    `WITH stop AS (
       SELECT account_id, head_sha, seq, created_at FROM work_item_driver_events
        WHERE work_item_id = $1::uuid AND kind = 'stopped' AND code = 'reviewer_environment' ORDER BY seq DESC LIMIT 1
     ), runs AS (
       SELECT a.id, a.role, a.status, a.envelope, a.created_at FROM stop s JOIN agent_runs a ON a.account_id = s.account_id AND a.work_item_id = $1::uuid AND a.head_sha = s.head_sha
        WHERE a.role IN (${REVIEWER_ROLES_SQL}) AND a.status <> 'refused_spend'
     )
     SELECT 1 FROM stop s
      WHERE NOT EXISTS (SELECT 1 FROM work_item_driver_events p WHERE p.work_item_id = $1::uuid AND p.kind = 'pr_head_pushed' AND p.seq > s.seq AND p.head_sha IS DISTINCT FROM s.head_sha)
        AND NOT EXISTS (SELECT 1 FROM agent_runs n WHERE n.account_id = s.account_id AND n.work_item_id = $1::uuid AND n.role IN (${REVIEWER_ROLES_SQL}) AND n.head_sha <> s.head_sha AND n.created_at > s.created_at)
        AND EXISTS (SELECT 1 FROM runs x WHERE ${environmentSql('x')} AND (${findingsSql('x')}
              OR ((SELECT count(*) FROM runs c WHERE c.role = x.role AND ${environmentSql('c')}) >= ${ENVIRONMENT_RUNS_MAX}
                  AND x.id = (SELECT l.id FROM runs l WHERE l.role = x.role ORDER BY l.created_at DESC, l.id DESC LIMIT 1))))`,
    [workItemId],
  );
  return rows.length > 0;
}

const DEPS_CAUSES_SQL = Object.keys(DEPS_CAUSE_WORDS).map((c) => `'${c}'`).join(', ');

/**
 * SQL, the fixed install cause the platform recorded for the run `runId`, or NULL. A retry reviews the same commit, so it would end the same way. A cloud run ends with the
 * cause as its failure reason; a reviewer on a person's machine runs on, and the cause is a stage row of it.
 */
export const runDepsCauseSql = (runId: string, accountId: string): string =>
  `COALESCE((SELECT f.payload ->> 'failureReason' FROM run_events f WHERE f.account_id = ${accountId} AND f.run_id = ${runId} AND f.kind = 'run.status_changed' AND f.payload ->> 'to' = 'failed'
      AND f.payload ->> 'failureReason' IN (${DEPS_CAUSES_SQL}) LIMIT 1),
    (SELECT c.payload ->> 'stage' FROM run_events c JOIN agent_runs cr ON cr.account_id = c.account_id AND cr.id = c.run_id WHERE c.account_id = ${accountId} AND c.run_id = ${runId}
      AND cr.runtime = 'runner' AND cr.role IN (${REVIEWER_ROLES_SQL}) AND c.kind = 'run.stage' AND c.payload ->> 'stage' IN (${DEPS_CAUSES_SQL}) LIMIT 1))`;

export type ReviewRetryAnswer = 'retry_has_verdict' | 'retry_environment';

/**
 * SQL, why the reviewer run `runId` is not retried for what its line already said, or NULL. A line is the run, the run it retried or continued, and the
 * retries of that; a run the pipeline started itself begins a line of its own. `retry_environment` is a reviewer that could not run the tests.
 */
export const reviewAnswerSql = (runId: string): string => `(WITH RECURSIVE line(id, account_id, role, head_sha, parent_run_id, pipeline) AS (
    SELECT o.id, o.account_id, o.role, o.head_sha, o.parent_run_id, EXISTS (SELECT 1 FROM agent_run_idempotency_keys k WHERE k.account_id = o.account_id AND k.run_id = o.id AND starts_with(k.idempotency_key, 'advance:'))
      FROM agent_runs o WHERE o.id = ${runId} AND o.role IN (${REVIEWER_ROLES_SQL})
    UNION
    SELECT n.id, n.account_id, n.role, n.head_sha, n.parent_run_id, EXISTS (SELECT 1 FROM agent_run_idempotency_keys k WHERE k.account_id = n.account_id AND k.run_id = n.id AND starts_with(k.idempotency_key, 'advance:'))
      FROM line l JOIN agent_runs n ON n.account_id = l.account_id AND n.role = l.role AND n.head_sha IS NOT DISTINCT FROM l.head_sha AND (n.id = l.parent_run_id OR n.parent_run_id = l.id)
     WHERE (n.id = l.parent_run_id AND NOT l.pipeline)
        OR (n.parent_run_id = l.id AND NOT EXISTS (SELECT 1 FROM agent_run_idempotency_keys k WHERE k.account_id = n.account_id AND k.run_id = n.id AND starts_with(k.idempotency_key, 'advance:')))
  )
  SELECT CASE WHEN bool_or(${answeredSql('v')} AND NOT ${environmentSql('v')} AND NOT ${passNotCountedSql('v.id', 'v.account_id')}) THEN 'retry_has_verdict' WHEN bool_or(${environmentSql('v')}) THEN 'retry_environment' END
    FROM line l JOIN agent_runs v ON v.account_id = l.account_id AND v.id = l.id)`;

/** `reviewAnswerSql` for one run, on the caller's own tenant transaction. */
export async function reviewRetryAnswer(client: Querier, runId: string): Promise<ReviewRetryAnswer | null> {
  const { rows } = await client.query(`SELECT ${reviewAnswerSql('$1::uuid')} AS answer`, [runId]);
  return (rows[0]?.answer as ReviewRetryAnswer | null | undefined) ?? null;
}

/** 0643: at most one live reviewer per work item, head and role. A second start of one meets it, which means that reviewer is already running. */
export const LIVE_REVIEWER_INDEX = 'agent_runs_one_live_reviewer_per_head';

const REVIEW_STEP = /^review:([0-9a-f]{40}|[0-9a-f]{64}):[a-z][a-z-]*(?::rr(\d{1,3}))?(?::s\d{1,6})?(?::p\d{1,6})?(?::n[0-9a-f]{16})?$/;

export function retryKind(role: string, originKey: string | null): RetryKind {
  if (NEVER_ROLES.includes(role)) return { kind: 'none', reason: 'retry_stage' };
  if (originKey === null) return { kind: 'plain' };
  const step = originKey.replace(/^advance:[^:]+:/, '');
  const review = REVIEW_STEP.exec(step);
  if (review) return { kind: 'review', headSha: review[1]!, rereview: review[2] === undefined ? 0 : Number(review[2]) };
  if (step.startsWith('fix:') || step.startsWith('checkfix:')) return { kind: 'none', reason: 'retry_fix_round' };
  if (step.startsWith('delta:')) return { kind: 'none', reason: 'retry_delta' };
  if (role === 'executor') return step.startsWith('build:') ? { kind: 'build' } : { kind: 'plain' };
  return { kind: 'none', reason: REVIEWER_ROLES.includes(role) ? 'retry_moved_on' : 'retry_stage' };
}

interface Querier {
  query(sql: string, values: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

/**
 * Whether a retry of a review run would still count. `retry_moved_on`: the pull request's head or the re-review round is no longer the run's, a fix round
 * started on the head, the change has merged, or the item stopped for a person in a later re-review round. `retry_newer_run`: the same role already has a newer run on this head that is live or really ran, so the
 * retry would replace its answer. `exceptRunId` is the retry's own new run, when asked inside its create transaction.
 */
export async function reviewRetryBlock(
  client: Querier,
  input: { accountId: string; workItemId: string; runId: string; role: string; headSha: string; rereview: number; exceptRunId?: string },
): Promise<'retry_moved_on' | 'retry_newer_run' | null> {
  const { rows } = await client.query(
    `WITH failed AS (SELECT created_at FROM agent_runs WHERE account_id = $1 AND id = $3),
          keys AS (SELECT k.idempotency_key AS key, k.created_at FROM agent_run_idempotency_keys k JOIN agent_runs a ON a.account_id = k.account_id AND a.id = k.run_id
                    WHERE k.account_id = $1 AND a.work_item_id = $2 AND starts_with(k.idempotency_key, 'advance:' || $2::text || ':'))
     SELECT
       (EXISTS (SELECT 1 FROM work_item_driver_events e WHERE e.account_id = $1 AND e.work_item_id = $2 AND e.kind IN ('merged_by_gate', 'merged_via_queue'))
        OR EXISTS (SELECT 1 FROM work_item_driver_events e, failed f
                    WHERE e.account_id = $1 AND e.work_item_id = $2 AND e.kind = 'pr_head_pushed' AND e.created_at > f.created_at AND e.head_sha <> $5
                      AND COALESCE(e.pr_number = (SELECT s.pr_number FROM work_item_driver_events s WHERE s.account_id = $1 AND s.work_item_id = $2 AND s.kind = 'review_started' AND s.head_sha = $5 LIMIT 1), true))
        OR EXISTS (SELECT 1 FROM keys WHERE starts_with(key, 'advance:' || $2::text || ':fix:' || $5 || ':'))
        OR EXISTS (SELECT 1 FROM keys k, failed f WHERE k.created_at > f.created_at AND starts_with(k.key, 'advance:' || $2::text || ':review:') AND NOT starts_with(k.key, 'advance:' || $2::text || ':review:' || $5 || ':'))
        OR EXISTS (SELECT 1 FROM keys WHERE starts_with(key, 'advance:' || $2::text || ':review:' || $5 || ':') AND COALESCE(substring(key FROM ':rr([0-9]{1,3})(:|$)')::int, 0) > $6)
        -- A person's "Continue the review" reads the first round's runs, so a later round's retry on a stopped item would be read by nobody.
        OR ($6::int > 0 AND EXISTS (SELECT 1 FROM work_items w WHERE w.account_id = $1 AND w.id = $2 AND w.stage = 'needs_human'))
       ) AS moved,
       EXISTS (SELECT 1 FROM agent_runs c, failed f
                WHERE c.account_id = $1 AND c.work_item_id = $2 AND c.role = $4 AND c.head_sha = $5 AND c.id <> $3 AND c.id IS DISTINCT FROM $7::uuid AND c.created_at > f.created_at
                  AND (c.status IN ('pending', 'running', 'paused')
                       OR EXISTS (SELECT 1 FROM run_events e WHERE e.run_id = c.id AND e.kind = 'run.status_changed' AND e.payload->>'to' = 'running'))) AS newer`,
    [input.accountId, input.workItemId, input.runId, input.role, input.headSha, input.rereview, input.exceptRunId ?? null],
  );
  if (rows[0]?.moved === true) return 'retry_moved_on';
  return rows[0]?.newer === true ? 'retry_newer_run' : null;
}
