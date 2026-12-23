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

export type RetryRefusal = 'retry_stage' | 'retry_fix_round' | 'retry_delta' | 'retry_build_again' | 'retry_moved_on' | 'retry_newer_run' | 'retry_has_verdict';

export type RetryKind =
  | { kind: 'review'; headSha: string; rereview: number }
  | { kind: 'build' }
  | { kind: 'plain' }
  | { kind: 'none'; reason: RetryRefusal };

/** Roles whose run needs a pinned checkout and a record of its own that a retry cannot remake. */
const NEVER_ROLES: readonly string[] = ['deploy-verifier', 'proposal-verifier', 'discovery-analyst'];
const REVIEWER_ROLES: readonly string[] = ['code-reviewer', 'security-reviewer', 'acceptance-tester', 'debater'];
/**
 * The words that are a reviewer's verdict. A run recorded one when it SUCCEEDED and its envelope holds one of these; a missing, empty or unreadable word is no
 * verdict, so that run may be retried. A reviewer that could not run the tests answers `fail`, which the merge gate counts like any `fail`, so it is one too.
 */
const VERDICT_WORDS = "'pass', 'needs-fix', 'fail', 'unverifiable'";

/** SQL, true when the run row `alias` recorded a verdict. */
export const recordedVerdictSql = (alias: string): string => `(${alias}.status = 'succeeded' AND COALESCE(${alias}.envelope ->> 'verdict', '') IN (${VERDICT_WORDS}))`;

/**
 * SQL, true when the run `runId` is a reviewer's and it, or a run on the same line (the run it retried or continued, and the retries of that), recorded a verdict.
 * Such a review is never run again: the retry's answer would take the place of the one already given. A run the pipeline started itself begins a line of its own.
 */
export const verdictGivenSql = (runId: string): string => `(EXISTS (WITH RECURSIVE line(id, account_id, role, head_sha, parent_run_id, pipeline) AS (
    SELECT o.id, o.account_id, o.role, o.head_sha, o.parent_run_id, EXISTS (SELECT 1 FROM agent_run_idempotency_keys k WHERE k.account_id = o.account_id AND k.run_id = o.id AND starts_with(k.idempotency_key, 'advance:'))
      FROM agent_runs o WHERE o.id = ${runId} AND o.role IN ('code-reviewer', 'security-reviewer', 'acceptance-tester', 'debater')
    UNION
    SELECT n.id, n.account_id, n.role, n.head_sha, n.parent_run_id, EXISTS (SELECT 1 FROM agent_run_idempotency_keys k WHERE k.account_id = n.account_id AND k.run_id = n.id AND starts_with(k.idempotency_key, 'advance:'))
      FROM line l JOIN agent_runs n ON n.account_id = l.account_id AND n.role = l.role AND n.head_sha IS NOT DISTINCT FROM l.head_sha AND (n.id = l.parent_run_id OR n.parent_run_id = l.id)
     WHERE (n.id = l.parent_run_id AND NOT l.pipeline)
        OR (n.parent_run_id = l.id AND NOT EXISTS (SELECT 1 FROM agent_run_idempotency_keys k WHERE k.account_id = n.account_id AND k.run_id = n.id AND starts_with(k.idempotency_key, 'advance:')))
  )
  SELECT 1 FROM line l JOIN agent_runs v ON v.account_id = l.account_id AND v.id = l.id WHERE ${recordedVerdictSql('v')}))`;

/** `verdictGivenSql` for one run, on the caller's own tenant transaction. */
export async function reviewVerdictGiven(client: Querier, runId: string): Promise<boolean> {
  const { rows } = await client.query(`SELECT ${verdictGivenSql('$1::uuid')} AS given`, [runId]);
  return rows[0]?.given === true;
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
