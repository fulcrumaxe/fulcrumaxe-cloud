import type { PoolClient } from 'pg';
import { readPublicPull, readPlanePush } from '../repos/planePushRecord.js';
import { BASE_SYNCED } from './baseSync.js';
import { HOLD_SEEN, recordDriverEvent } from './driverEvents.js';
import { personAskedSql } from './restackHold.js';

/**
 * A person's presses against a merge. The merge gate and a press take the same lock on the item, each for one short transaction of its own statements: nothing
 * holds it, or a pooled connection under it, across a call to GitHub. Before the gate calls GitHub it writes down under the lock that it is doing so, after
 * reading under the lock what the person has said; a press that finds such a call out waits for its answer. So a press is either before the gate's last read, or
 * it is told what the call did. Every reader here needs a `withTenant` transaction and uses only the client it is given.
 */

/** The `platform_check` code of the heads that stood when a person objected. The dedupe key is `objected:<correction id>:<head>`. */
export const OBJECTED_VERSION_CODE = 'objected_version';
/** A merge or enqueue call is being made (`mergecall:<token>:start` and `:end`), and a merge call GitHub answered with a merge, by the head merged. */
export const MERGE_CALL_STARTED_CODE = 'merge_call_started';
export const MERGE_CALL_ENDED_CODE = 'merge_call_ended';
export const MERGE_MADE_CODE = 'merge_made';
/** A call with no answer written this long after it began is over: the process that made it is gone. */
export const MERGE_CALL_LASTS = '2 minutes';
/** The longest the lock is waited for, and the longest a transaction holding it may sit idle. */
const LOCK_WAIT_MS = 5_000;
const LOCK_IDLE_MS = 15_000;

/** Whether the lock was not got in time: nothing was read or written under it. */
export const isLockTimeout = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === '55P03';

/** Held until the transaction ends. Taken before any row lock, by both sides. */
export async function lockMergeDecision(client: PoolClient, accountId: string, workItemId: string): Promise<void> {
  await client.query("SELECT set_config('lock_timeout', $1, true), set_config('idle_in_transaction_session_timeout', $2, true)", [String(LOCK_WAIT_MS), String(LOCK_IDLE_MS)]);
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`merge_decision:${accountId}:${workItemId}`]);
}

export async function startMergeCall(client: PoolClient, accountId: string, workItemId: string, token: string): Promise<void> {
  await recordDriverEvent(client, accountId, { workItemId, kind: 'platform_check', code: MERGE_CALL_STARTED_CODE, dedupeKey: `mergecall:${token}:start` });
}

export async function endMergeCall(client: PoolClient, accountId: string, workItemId: string, token: string, mergedHead: string | null): Promise<void> {
  if (mergedHead !== null) await recordDriverEvent(client, accountId, { workItemId, kind: 'platform_check', code: MERGE_MADE_CODE, dedupeKey: `mergemade:${mergedHead}`, headSha: mergedHead });
  await recordDriverEvent(client, accountId, { workItemId, kind: 'platform_check', code: MERGE_CALL_ENDED_CODE, dedupeKey: `mergecall:${token}:end` });
}

export async function readMergeCallOut(client: PoolClient, accountId: string, workItemId: string): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM work_item_driver_events s WHERE s.account_id = $1 AND s.work_item_id = $2 AND s.kind = 'platform_check' AND s.code = $3 AND s.created_at > now() - interval '${MERGE_CALL_LASTS}'
        AND NOT EXISTS (SELECT 1 FROM work_item_driver_events e WHERE e.account_id = s.account_id AND e.work_item_id = s.work_item_id AND e.kind = 'platform_check' AND e.code = $4
                          AND e.dedupe_key = replace(s.dedupe_key, ':start', ':end')) LIMIT 1`,
    [accountId, workItemId, MERGE_CALL_STARTED_CODE, MERGE_CALL_ENDED_CODE],
  );
  return rows.length > 0;
}

export const MERGE_CALL_OUT: unique symbol = Symbol('merge_call_out');
const PRESS_LOOKS = 30;
const PRESS_LOOK_MS = 200;

/** Runs `work` under the item's lock once no merge call is out, looking again for a few seconds; no connection is held while waiting. */
export async function betweenMergeCalls<T>(
  accountId: string,
  workItemId: string,
  inTx: <R>(fn: (client: PoolClient) => Promise<R>) => Promise<R>,
  work: (client: PoolClient) => Promise<T>,
): Promise<T | typeof MERGE_CALL_OUT> {
  for (let look = 0; look < PRESS_LOOKS; look += 1) {
    try {
      const out = await inTx(async (client): Promise<T | typeof MERGE_CALL_OUT> => {
        await lockMergeDecision(client, accountId, workItemId);
        return (await readMergeCallOut(client, accountId, workItemId)) ? MERGE_CALL_OUT : work(client);
      });
      if (out !== MERGE_CALL_OUT) return out;
    } catch (err) {
      if (!isLockTimeout(err)) throw err;
      return MERGE_CALL_OUT;
    }
    await new Promise((done) => setTimeout(done, PRESS_LOOK_MS));
  }
  return MERGE_CALL_OUT;
}

/** The heads the item's open pull request stands at: the published head of a paired change, and the newest head the item's facts carry. */
async function readCurrentHeads(client: PoolClient, accountId: string, workItemId: string): Promise<string[]> {
  const published = (await readPublicPull(client, accountId, workItemId)) === null ? null : ((await readPlanePush(client, accountId, workItemId))?.headSha ?? null);
  const { rows } = await client.query<{ head_sha: string }>(
    `SELECT head_sha FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND head_sha IS NOT NULL AND NOT (kind = 'platform_check' AND code = $3) ORDER BY seq DESC LIMIT 1`,
    [accountId, workItemId, MERGE_MADE_CODE],
  );
  return [...new Set([published, rows[0]?.head_sha ?? null].filter((h): h is string => h !== null))];
}

/** The version the item stands at now has been merged by the gate. A merge of an earlier version says nothing about this one. */
export async function readMergedNow(client: PoolClient, accountId: string, workItemId: string): Promise<boolean> {
  const { rows } = await client.query("SELECT 1 FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'platform_check' AND code = $3 AND head_sha = ANY($4::text[]) LIMIT 1", [
    accountId,
    workItemId,
    MERGE_MADE_CODE,
    await readCurrentHeads(client, accountId, workItemId),
  ]);
  return rows.length > 0;
}

/** A merge of this item is in a runner's hands: an open order that has not run out. The runner makes the call itself, so nothing here can stop it. */
export async function readMergeOrderOut(client: PoolClient, accountId: string, workItemId: string, states: readonly string[] = ['pending', 'claimed', 'authorized']): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM plane_merge_orders WHERE account_id = $1 AND work_item_id = $2 AND state = ANY($3::text[])
        AND (deadline_at > now() OR (state = 'authorized' AND lease_expires_at > now())) LIMIT 1`,
    [accountId, workItemId, states],
  );
  return rows.length > 0;
}

/** A runner has put the version in GitHub's merge queue and nothing says it left: the app takes nothing out for a repository run on a person's machine. */
export async function readRunnerQueued(client: PoolClient, accountId: string, workItemId: string): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM work_items w JOIN repos r ON r.account_id = w.account_id AND r.id = w.repo_id
       JOIN LATERAL (SELECT e.seq, e.code, e.created_at FROM work_item_driver_events e WHERE e.account_id = w.account_id AND e.work_item_id = w.id AND e.kind = 'merge_enqueued' ORDER BY e.seq DESC LIMIT 1) arm ON true
      WHERE w.account_id = $1 AND w.id = $2 AND w.stage <> 'merged' AND r.execution_mode = 'runner_local' AND arm.code = 'queue' AND arm.created_at > now() - interval '14 days'
        AND NOT EXISTS (SELECT 1 FROM work_item_driver_events x WHERE x.account_id = w.account_id AND x.work_item_id = w.id AND x.seq > arm.seq
              AND (x.kind IN ('merge_dequeued', 'merged_via_queue') OR (x.kind = 'platform_check' AND x.code = $3)))`,
    [accountId, workItemId, HOLD_SEEN.nothingArmed],
  );
  return rows.length > 0;
}

/**
 * Whether the item's stage keeps the platform from merging it by itself: sent back to discussion or not yet built again, closed, or waiting for a person who has
 * not pressed for it since. A stopped item (`halted_at`) is kept from it whatever its stage: parking it is only a courtesy of the board.
 */
export async function readStageAgainstMerge(client: PoolClient, accountId: string, workItemId: string): Promise<boolean> {
  const { rows } = await client.query<{ stage: string; halted: boolean }>('SELECT stage, halted_at IS NOT NULL AS halted FROM work_items WHERE account_id = $1 AND id = $2', [accountId, workItemId]);
  if (rows[0]?.halted === true) return true;
  const stage = rows[0]?.stage;
  if (stage !== 'needs_human') return stage !== undefined && ['triaged', 'discussing', 'spec_ready', 'in_progress', 'closed'].includes(stage);
  const parked = "(SELECT max(t.created_at) FROM work_item_transitions t WHERE t.account_id = $1 AND t.work_item_id = $2 AND t.to_stage = 'needs_human')";
  return (await client.query(`${personAskedSql('$1', '$2::uuid', parked)} LIMIT 1`, [accountId, workItemId])).rows.length === 0;
}

/** A merged item whose person asked for a change that did not get in: the note never reached a fix run, or what was merged is the version they objected to. */
export async function readRequestLeftOut(client: PoolClient, accountId: string, workItemId: string): Promise<boolean> {
  const { rows } = await client.query<{ head_sha: string }>(
    `SELECT head_sha FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND head_sha IS NOT NULL
        AND (kind IN ('merged_by_gate', 'merged_via_queue', 'pr_head_pushed') OR (kind = 'platform_check' AND code = $3))
      ORDER BY (kind <> 'pr_head_pushed') DESC, seq DESC LIMIT 1`,
    [accountId, workItemId, MERGE_MADE_CODE],
  );
  return (await readStandingObjection(client, accountId, workItemId, rows[0]?.head_sha ?? '')) !== null;
}

/** Writes down the version the person is looking at. */
export async function recordObjectedVersion(client: PoolClient, accountId: string, workItemId: string, correctionId: string): Promise<void> {
  for (const head of await readCurrentHeads(client, accountId, workItemId)) {
    await recordDriverEvent(client, accountId, { workItemId, kind: 'platform_check', code: OBJECTED_VERSION_CODE, dedupeKey: `objected:${correctionId}:${head}`, headSha: head });
  }
}

/** `not_taken`: no fix run has taken a person's note yet. `objected`: the head is a version they objected to. */
export type Objection = 'not_taken' | 'objected';

/**
 * Whether a person's Request changes stands against merging `headSha` (a version that only took the base branch in since counts as the same one). Read from the
 * rows each time; a note the person withdraws no longer counts.
 */
export async function readStandingObjection(client: PoolClient, accountId: string, workItemId: string, headSha: string): Promise<Objection | null> {
  const { rows: synced } = await client.query<{ dedupe_key: string; head_sha: string }>(
    "SELECT dedupe_key, head_sha FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2 AND kind = 'pr_head_pushed' AND code = $3 AND head_sha IS NOT NULL",
    [accountId, workItemId, BASE_SYNCED],
  );
  const from = new Map(synced.map((r) => [r.head_sha, r.dedupe_key.slice(BASE_SYNCED.length + 1).split('..')[0]!]));
  const heads = new Set<string>();
  for (let at: string | undefined = headSha; at !== undefined && !heads.has(at); at = from.get(at)) heads.add(at);
  const { rows } = await client.query<{ status: string }>(
    `SELECT c.status FROM work_item_transitions t
       JOIN work_item_corrections c ON c.account_id = t.account_id AND c.work_item_id = t.work_item_id AND t.source_ref = 'request_changes:' || c.id::text
      WHERE t.account_id = $1 AND t.work_item_id = $2 AND t.to_stage = 'changes_requested' AND c.kind = 'run_note'
        AND (c.status = 'accepted' OR (c.status = 'applied' AND EXISTS (
              SELECT 1 FROM work_item_driver_events e WHERE e.account_id = t.account_id AND e.work_item_id = t.work_item_id AND e.kind = 'platform_check' AND e.code = $3
                 AND starts_with(e.dedupe_key, 'objected:' || c.id::text || ':') AND e.head_sha = ANY($4::text[]))))
      ORDER BY (c.status = 'accepted') DESC LIMIT 1`,
    [accountId, workItemId, OBJECTED_VERSION_CODE, [...heads]],
  );
  return rows.length === 0 ? null : rows[0]!.status === 'accepted' ? 'not_taken' : 'objected';
}

/** A person's note no fix run has taken, on an item nothing is running for: it holds every merge until a fix run takes it or it is withdrawn. */
export async function readRequestWaiting(client: PoolClient, accountId: string, workItemId: string): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM work_item_transitions t
       JOIN work_item_corrections c ON c.account_id = t.account_id AND c.work_item_id = t.work_item_id AND t.source_ref = 'request_changes:' || c.id::text
      WHERE t.account_id = $1 AND t.work_item_id = $2 AND c.kind = 'run_note' AND c.status = 'accepted'
        AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.account_id = t.account_id AND r.work_item_id = t.work_item_id AND r.status IN ('pending', 'running', 'paused')) LIMIT 1`,
    [accountId, workItemId],
  );
  return rows.length > 0;
}
