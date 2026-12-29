import { AUTOMATIC_KEY_PREFIXES } from './automaticKeys.js';

/**
 * The codes of the `stopped` fact the stage driver records when its own job failed (apps/web workflows/workItemAdvance.ts writes the same words). The fact is for
 * a person to read. It is not an outcome of the item's work, so every reader that decides what may run by itself passes over it.
 */
export const JOB_FAILED_CODE = 'job_failed';
/** The job that failed was writing the Spec again: no build is offered for it, which would build from the old one. */
export const RESPEC_JOB_FAILED_CODE = 'job_failed_respec';
export const JOB_FAILED_CODES: readonly string[] = Object.freeze([JOB_FAILED_CODE, RESPEC_JOB_FAILED_CODE]);
/** SQL: the code in `column` is not one of them (a fact with no code is not). `column` is the caller's own text, never input. */
export const notJobFailedSql = (column: string): string => `COALESCE(${column}, '') NOT IN (${JOB_FAILED_CODES.map((c) => `'${c}'`).join(', ')})`;

/** The failed job that ends the automatic starts: the ones before it are read past, this one is a stop like any other. */
export const JOB_FAILED_BOUND = 3;
/**
 * SQL, true once that many of the item's jobs have failed since the item last moved to another stage (the record that a job ended well) and since a real person
 * last asked for anything on it. A recorded wait does not begin the count again: a job may record one and then fail every time, and the facts do not say which
 * job wrote which. A request the product filed is no person's, though it stands in one's name: it is known by its key's prefix (automaticKeys.ts).
 * `account` and `item` are the caller's own text, never input.
 */
export const jobFailuresSpentSql = (account: string, item: string): string => `(SELECT count(*) FROM work_item_driver_events jf
   WHERE jf.account_id = ${account} AND jf.work_item_id = ${item} AND jf.kind = 'stopped' AND NOT (${notJobFailedSql('jf.code')})
     AND jf.created_at > GREATEST(
       COALESCE((SELECT max(jt.created_at) FROM work_item_transitions jt WHERE jt.account_id = ${account} AND jt.work_item_id = ${item} AND jt.from_stage <> jt.to_stage), '-infinity'::timestamptz),
       COALESCE((SELECT max(jp.created_at) FROM run_action_requests jp WHERE jp.account_id = ${account} AND jp.principal_kind = 'session'
                    AND (jp.target_id = ${item} AND jp.kind NOT IN ('cancel_run', 'cancel_work_item')
                      OR jp.kind = 'retry_run' AND jp.target_id IN (SELECT jr.id FROM agent_runs jr WHERE jr.account_id = ${account} AND jr.work_item_id = ${item}))
                    AND NOT (COALESCE(jp.idempotency_key, '') LIKE ANY (ARRAY[${AUTOMATIC_KEY_PREFIXES.map((p) => `'${p}%'`).join(', ')}]))), '-infinity'::timestamptz))) >= ${JOB_FAILED_BOUND}`;
