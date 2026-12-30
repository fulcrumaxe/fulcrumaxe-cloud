import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { DiscoverySettings } from '@fx/plan-data';

/**
 * D#483 S4-b2b: the claim verifier's two daily limits, in one place for the sweep that refuses by them and the read that reports them.
 *
 *  - `discovery.externalVerifiesPerRepoPerDay`: how many verifier runs for outsiders' proposals one repository may start in a UTC day.
 *    `overExternalDailyLimit` is the one predicate: the sweep starts nothing for a proposal it holds, and the detail route's `verify_wait`
 *    reads `daily_limit` from the same call, so the two cannot disagree (no second count).
 *  - `discovery.perRepoDailyUsd`: what one repository's verifier and analyst runs may spend in a UTC day (the post-merge tester has its own cap and its own counter, see `DailySide`). `overRepoDailyUsd` is checked by the sweep
 *    before anything is reserved.
 *
 * `verifyHold` is the one function that decides which of the two (if either) holds a proposal. The sweep refuses by it and the detail
 * route's `verify_wait` reads it, so the two cannot drift.
 *
 * Both are counted from the run keys (`proposalVerifyKey`), so they need no stamp of their own. All reads run inside the caller's tenant
 * transaction, under the tables' own RLS.
 */

export const PROPOSAL_VERIFY_KEY_PREFIX = 'proposal-verify:';
export const VERIFY_WAITS = ['queued', 'daily_limit', 'daily_spend', 'runner_check_not_built'] as const;
export type VerifyWait = (typeof VERIFY_WAITS)[number];

/** What a run key is made of: the proposal's id, the text the run is asked about, and the attempt. */
export interface VerifyKeyInput {
  id: string;
  title: string;
  summary: string | null;
  gh_number: number | null;
  discussion_number: number | null;
  verify_attempts: number;
  /** Times the proposal was sent back to be checked (0994). From the first on it is part of the key, so a re-check never meets the run of an earlier one. */
  verify_requeues: number;
  /** D#483 S4-f2: the analyst's `path:start-end` refs. Null for every row made before them, whose key must not change; required so a caller cannot forget it. */
  analysis_refs: readonly string[] | null;
}
type Query = Pick<PoolClient, 'query'>;

/** The proposal's source refs as the verifier is given them: `#<n>`, then the analyst's refs (none for a row that has none, so its key is unchanged). */
export const verifySourceRefs = (p: Pick<VerifyKeyInput, 'gh_number' | 'discussion_number' | 'analysis_refs'>): string[] => [
  ...[p.gh_number, p.discussion_number].filter((n): n is number => n !== null).map((n) => `#${n}`),
  ...(p.analysis_refs ?? []),
];

/** The first 8 hex of a hash of the proposal text a run is asked about (title, summary, source refs). */
const textHash8 = (p: VerifyKeyInput): string =>
  createHash('sha256').update(JSON.stringify([p.title, p.summary, verifySourceRefs(p)])).digest('hex').slice(0, 8);

/**
 * The current attempt's run key, `proposal-verify:<id>:<text_hash_8>:<attempts>`, plus `:<requeues>` once the proposal was sent back for a re-check. The text is part of the key, so an edited proposal sent
 * back to `pending` starts a fresh key space. The id stays the second `:` field: the counters below read it there.
 */
export const proposalVerifyKey = (p: VerifyKeyInput): string => `${PROPOSAL_VERIFY_KEY_PREFIX}${p.id}:${textHash8(p)}:${p.verify_attempts}${p.verify_requeues > 0 ? `:${p.verify_requeues}` : ''}`;

/** Verifier runs keyed for one repository's proposals and started this UTC day. `$1` account, `$2` repo, `$3` the key prefix pattern. */
const verifierRunsToday = (externalOnly: boolean): string => `SELECT k.run_id FROM agent_run_idempotency_keys k
       JOIN proposals p ON p.account_id = k.account_id AND p.id::text = split_part(k.idempotency_key, ':', 2)
      WHERE k.account_id = $1 AND k.idempotency_key LIKE $3 AND k.created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
        AND p.repo_id = $2${externalOnly ? " AND p.provenance = 'external'" : ''}`;

/** D#483 S4-f3: the docs-and-code analyst's run key, `docs-code-analysis:<analysis_id>:<attempt>`. The analysis id stays the second `:` field. */
export const ANALYSIS_KEY_PREFIX = 'docs-code-analysis:';
export const analysisRunKey = (analysisId: string, attempt: number): string => `${ANALYSIS_KEY_PREFIX}${analysisId}:${attempt}`;

/**
 * D#749 V3b: the post-merge tester's run key, `verify-stage:<verify_row_id>`. The row id stays the second `:` field. D#749 VERIFY-SIGNIN-EXPIRY: a row that was parked for a new sign-in and starts
 * again takes `verify-stage:<verify_row_id>:<n>` (n = how many times it was parked), so the second job is not the first one replayed; a row never parked keeps the plain key. D#6: each further part of a check made in parts adds `:p<n>` (n = parts finished).
 */
export const VERIFY_STAGE_KEY_PREFIX = 'verify-stage:';
export const verifyStageRunKey = (rowId: string, parks = 0, part = 0): string => `${VERIFY_STAGE_KEY_PREFIX}${rowId}${parks > 0 ? `:${parks}` : ''}${part > 0 ? `:p${part}` : ''}`;

/**
 * The repository's day is counted in TWO counters that never see each other's runs (D#749):
 *  - 'claims': the claim verifier's runs and (S4-f3) the docs-and-code analyst's runs, started this UTC day, against the shared `discovery.perRepoDailyUsd`.
 *  - 'tester': the post-merge tester's runs (D#749 V3b), started this UTC day, against the stage's own `discovery.deployVerifyPerRepoDailyUsd`.
 * Each side counts its own ledger rows and its own open reservations only, so a tester run never holds a claim or an analysis, and their spend never holds the tester. One repository's
 * total for a day is therefore bounded by the shared cap plus the tester's cap. `$1` account, `$2` repo, `$3` the first branch's key prefix pattern (a literal per side, see `overRepoDailyUsd`).
 */
export type DailySide = 'claims' | 'tester';

const claimRunsToday = (): string => `${verifierRunsToday(false)}
      UNION ALL
     SELECT k.run_id FROM agent_run_idempotency_keys k
       JOIN discovery_analyses d ON d.account_id = k.account_id AND d.id::text = split_part(k.idempotency_key, ':', 2)
      WHERE k.account_id = $1 AND k.idempotency_key LIKE '${ANALYSIS_KEY_PREFIX}%' AND k.created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
        AND d.repo_id = $2`;

const testerRunsToday = (): string => `SELECT k.run_id FROM agent_run_idempotency_keys k
       JOIN verify_rows v ON v.account_id = k.account_id AND v.id::text = split_part(k.idempotency_key, ':', 2)
      WHERE k.account_id = $1 AND k.idempotency_key LIKE $3 AND k.created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
        AND v.repo_id = $2`;

/**
 * D#6: how many browser checks of one repository STARTED this UTC day, automatic and pressed ones together: the tester's runs that reached `running` (`started_at`, migration
 * 0610). A run whose sandbox never started has none and uses no place in the day.
 */
export async function testerStartsToday(client: Query, accountId: string, repoId: string): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM agent_run_idempotency_keys k
       JOIN verify_rows v ON v.account_id = k.account_id AND v.id::text = split_part(k.idempotency_key, ':', 2)
       JOIN agent_runs r ON r.account_id = k.account_id AND r.id = k.run_id
      WHERE k.account_id = $1 AND k.idempotency_key LIKE $3 AND v.repo_id = $2
        -- D#6: a sandbox that was tried and did not start counts too, so repeats are bounded by the day.
        AND coalesce(r.started_at, CASE WHEN r.runtime <> 'runner' AND r.status IN ('failed', 'timed_out') THEN r.created_at END) >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
    [accountId, repoId, `${VERIFY_STAGE_KEY_PREFIX}%`],
  );
  return rows[0]?.n ?? 0;
}

/**
 * D#6: whether one check's own runs (every part and every repeat of one, on any day: ledger rows and open reservations) plus `nextUsd` are past `capUsd`. A check
 * made in parts may cost no more than the repository's day, however many days it takes.
 */
export async function overCheckUsd(client: Query, accountId: string, rowId: string, nextUsd: number, capUsd: number): Promise<boolean> {
  const { rows } = await client.query<{ over: boolean }>(
    `WITH runs AS (SELECT run_id FROM agent_run_idempotency_keys WHERE account_id = $1 AND (idempotency_key = $2::text OR idempotency_key LIKE $2::text || ':%'))
     SELECT (COALESCE((SELECT sum(l.usd) FROM ledger l WHERE l.account_id = $1 AND l.run_id IN (SELECT run_id FROM runs)), 0)
           + COALESCE((SELECT sum(s.usd_reserved) FROM spend_reservations s WHERE s.account_id = $1 AND s.state = 'open' AND s.run_id IN (SELECT run_id FROM runs)), 0)
           + $3::numeric) > $4::numeric AS over`,
    [accountId, `${VERIFY_STAGE_KEY_PREFIX}${rowId}`, String(nextUsd), String(capUsd)],
  );
  return rows[0]?.over !== false;
}

/** D#6: what the card and "Verify again" say for a check held by the count: fixed words and the number of checks that started today. */
export const dailyCheckCountSentence = (started: number): string =>
  `${started} ${started === 1 ? 'check has' : 'checks have'} run for this repository today. This one starts by itself tomorrow (UTC).`;

/**
 * External proposals of one repository whose verifier run was started this UTC day. It counts run STARTS: every attempt's key is a row,
 * so a retry of the same proposal takes another place in the day. That is intended: each attempt spends.
 */
export async function externalVerifiesToday(client: Query, accountId: string, repoId: string): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM (${verifierRunsToday(true)}) x`,
    [accountId, repoId, `${PROPOSAL_VERIFY_KEY_PREFIX}%`],
  );
  return rows[0]?.n ?? 0;
}

/**
 * True when the daily external limit holds this proposal back: it is an outsider's, its current attempt has not started (a run that
 * already started is not held back, it is answered), and the repository has used its day.
 */
export async function overExternalDailyLimit(
  client: Query,
  accountId: string,
  p: VerifyKeyInput & { repo_id: string; provenance: string },
  limit: number,
): Promise<boolean> {
  if (p.provenance !== 'external') return false;
  const started = await client.query('SELECT 1 FROM agent_run_idempotency_keys WHERE account_id = $1 AND idempotency_key = $2', [accountId, proposalVerifyKey(p)]);
  if (started.rows.length > 0) return false;
  return (await externalVerifiesToday(client, accountId, p.repo_id)) >= limit;
}

/**
 * The run stopped at the most one run may cost: the CLI's own budget stop (the run ends `failed`) or the meter's kill. The same work under the same limit would be paid
 * for again and end the same way. A kill for the account's monthly budget is not this: admission answers the next attempt. The claim verifier and the analyst both ask.
 */
export const endedAtCostLimit = (run: { status: string; subtype: string | null; abort_reason: string | null }): boolean =>
  (run.status === 'killed_spend' && run.abort_reason !== 'monthly_budget') || (run.status === 'failed' && run.subtype === 'error_max_budget_usd');

/**
 * True when the proposal's last check ended at the most one check may cost and that figure (`capUsd`) is not higher now than the one that run had. The sweep then
 * starts no further attempt and the read says so. The run's figure is its model reservation; a run that reserved none has no figure to compare, so it is held too.
 */
export async function heldAtCostLimit(client: Query, accountId: string, p: VerifyKeyInput & { verification: string }, capUsd: number): Promise<boolean> {
  if (p.verification !== 'check_failed' || p.verify_attempts < 1) return false;
  const { rows } = await client.query<{ status: string; subtype: string | null; abort_reason: string | null; cap: number | null }>(
    `SELECT r.status, e.payload#>>'{endDetail,result_subtype}' AS subtype, e.payload->>'abortReason' AS abort_reason,
            (SELECT max(s.usd_reserved) FROM spend_reservations s WHERE s.account_id = r.account_id AND s.run_id = r.id AND s.budget = 'model')::float8 AS cap
       FROM agent_run_idempotency_keys k JOIN agent_runs r ON r.account_id = k.account_id AND r.id = k.run_id
       LEFT JOIN LATERAL (SELECT x.payload FROM run_events x WHERE x.account_id = r.account_id AND x.run_id = r.id AND x.kind = 'run.status_changed' AND x.payload->>'to' = r.status::text ORDER BY x.seq DESC LIMIT 1) e ON true
      WHERE k.account_id = $1 AND k.idempotency_key = $2`,
    [accountId, proposalVerifyKey({ ...p, verify_attempts: p.verify_attempts - 1 })],
  );
  const run = rows[0];
  return run !== undefined && endedAtCostLimit(run) && !(run.cap !== null && capUsd > run.cap);
}

/** What holds a pending proposal back today: the external-author limit or the repository's USD cap. */
export type VerifyHold = 'daily_limit' | 'daily_spend';

/** The figures `verifyHold` needs: the same three the sweep reads from plan data. */
export interface VerifyHoldLimits {
  externalVerifiesPerRepoPerDay: number;
  verifyPerProposalUsd: number;
  perRepoDailyUsd: number;
}

/**
 * The one decision both the sweep and the read use. Null when the proposal's current attempt already has a run (it is answered, not
 * held). Otherwise `daily_limit` when `overExternalDailyLimit` holds it, else `daily_spend` when `overRepoDailyUsd` holds it (one more
 * reservation of `verifyPerProposalUsd` against `perRepoDailyUsd`), else null. When both hold, `daily_limit` wins. The sweep refuses by
 * this before it resolves a seat or reserves anything.
 */
export async function verifyHold(
  client: Query,
  accountId: string,
  p: VerifyKeyInput & { repo_id: string; provenance: string },
  limits: VerifyHoldLimits,
): Promise<VerifyHold | null> {
  const started = await client.query('SELECT 1 FROM agent_run_idempotency_keys WHERE account_id = $1 AND idempotency_key = $2', [accountId, proposalVerifyKey(p)]);
  if (started.rows.length > 0) return null;
  if (await overExternalDailyLimit(client, accountId, p, limits.externalVerifiesPerRepoPerDay)) return 'daily_limit';
  if (await overRepoDailyUsd(client, accountId, p.repo_id, limits.verifyPerProposalUsd, limits.perRepoDailyUsd, 'claims')) return 'daily_spend';
  return null;
}

/**
 * The detail route's `verify_wait`: null unless the proposal is `pending`; then what `verifyHold` says (`daily_limit` or `daily_spend`), else
 * `queued`, in every execution mode (a Local-only repository's check now runs on its own runner, so it reads as any other). The value
 * `runner_check_not_built` is no longer produced; it stays in `VERIFY_WAITS` so a stored or wire value from before still parses.
 * With verification off (`discovery_unconfigured`) nothing is held by a limit, so a pending proposal reads `queued`.
 */
export async function verifyWait(
  client: Query,
  accountId: string,
  p: VerifyKeyInput & { repo_id: string; provenance: string; verification: string },
  settings: DiscoverySettings,
): Promise<VerifyWait | null> {
  if (p.verification !== 'pending') return null;
  if (!settings.on) return 'queued';
  return (await verifyHold(client, accountId, p, settings)) ?? 'queued';
}

/**
 * True when starting one more run that reserves `nextUsd` would take the repository past `capUsd` today, on ONE side (see `DailySide`): the ledger rows (model and compute) of
 * that side's runs started this UTC day, plus their open reservations, plus `nextUsd`. 'claims' is the claim verifier and the analyst (against the shared cap); 'tester' is the
 * post-merge tester alone (against its own cap). Settled reservations are not counted (their spend is in the ledger), so nothing is counted twice. Compared in `numeric`, never in binary fractions.
 */
export async function overRepoDailyUsd(client: Query, accountId: string, repoId: string, nextUsd: number, capUsd: number, side: DailySide): Promise<boolean> {
  const { rows } = await client.query<{ over: boolean }>(
    `WITH runs AS (${side === 'tester' ? testerRunsToday() : claimRunsToday()})
     SELECT (COALESCE((SELECT sum(l.usd) FROM ledger l WHERE l.account_id = $1 AND l.run_id IN (SELECT run_id FROM runs)), 0)
           + COALESCE((SELECT sum(s.usd_reserved) FROM spend_reservations s WHERE s.account_id = $1 AND s.state = 'open' AND s.run_id IN (SELECT run_id FROM runs)), 0)
           + $4::numeric) > $5::numeric AS over`,
    [accountId, repoId, side === 'tester' ? `${VERIFY_STAGE_KEY_PREFIX}%` : `${PROPOSAL_VERIFY_KEY_PREFIX}%`, String(nextUsd), String(capUsd)],
  );
  // No answer is no room: fail closed.
  return rows[0]?.over !== false;
}
