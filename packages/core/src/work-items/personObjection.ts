import type { PoolClient } from 'pg';
import { readPublicPull, readPlanePush, SEND_HELD_EVENT } from '../repos/planePushRecord.js';
import { BASE_SYNCED } from './baseSync.js';
import { HOLD_SEEN, recordDriverEvent } from './driverEvents.js';
import { personAskedSql } from './restackHold.js';
import { TERMINAL_WORK_ITEM_STAGES } from './stages.js';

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

/** What a person's Request changes keeps from being published without being asked. */
export interface PublishHold {
  /** `untaken`: a note no run has taken. `run_failed`: a run took one, and neither it nor a later build run has succeeded (a stopped run too). */
  waiting: 'untaken' | 'run_failed' | null;
  /** The private commits the runs that took a note started from: the versions the person asked to change. */
  turnedDown: string[];
  /** The newest build run of the item, and whether it is still going. */
  lastRun: string | null;
  running: boolean;
}

export { SEND_HELD_EVENT };

/** An item sent back to discussion: it is not being built or reviewed, and nothing is sent for it by itself. */
export const IN_DISCUSSION_STAGES: readonly string[] = ['triaged', 'discussing', 'spec_ready'];

export async function readPublishHold(client: PoolClient, accountId: string, workItemId: string): Promise<PublishHold> {
  const { rows } = await client.query<{ status: string; head: string | null; failed: boolean }>(
    `SELECT c.status, s.head_sha AS head, c.applied_run_id IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM agent_runs took JOIN agent_runs r ON r.account_id = took.account_id AND r.work_item_id = took.work_item_id AND r.role = 'executor' AND r.status = 'succeeded' AND r.created_at >= took.created_at
               WHERE took.account_id = c.account_id AND took.id = c.applied_run_id) AS failed
       FROM work_item_transitions t
       JOIN work_item_corrections c ON c.account_id = t.account_id AND c.work_item_id = t.work_item_id AND t.source_ref = 'request_changes:' || c.id::text
       LEFT JOIN work_item_driver_events s ON s.account_id = c.account_id AND s.work_item_id = c.work_item_id AND s.kind = 'fix_round_started' AND s.run_id = c.applied_run_id
      WHERE t.account_id = $1 AND t.work_item_id = $2 AND t.to_stage = 'changes_requested' AND c.kind = 'run_note' AND c.status IN ('accepted', 'applied')`,
    [accountId, workItemId],
  );
  if (rows.length === 0) return { waiting: null, turnedDown: [], lastRun: null, running: false };
  const { rows: last } = await client.query<{ id: string; status: string }>("SELECT id, status FROM agent_runs WHERE account_id = $1 AND work_item_id = $2 AND role = 'executor' ORDER BY created_at DESC, id LIMIT 1", [accountId, workItemId]);
  return {
    waiting: rows.some((r) => r.status === 'accepted') ? 'untaken' : rows.some((r) => r.failed) ? 'run_failed' : null,
    turnedDown: [...new Set(rows.flatMap((r) => (r.head === null ? [] : [r.head])))],
    lastRun: last[0]?.id ?? null,
    running: last[0]?.status === 'pending' || last[0]?.status === 'running',
  };
}

/**
 * What the card says instead of anything that promises a send, while a person's note holds one. `owed`: something of this change is not in the public
 * repository as far as the card knows. Null: the note holds nothing here, or the run that has it is still going.
 */
export async function readHeldSendSentence(client: PoolClient, accountId: string, workItemId: string, opts: { owed: boolean; canPress: boolean; canRequest: boolean }): Promise<string | null> {
  const hold = await readPublishHold(client, accountId, workItemId);
  if (hold.running || hold.lastRun === null) return null;
  const { rows } = await client.query<{ why: string }>(
    `SELECT e.payload->>'why' AS why FROM run_events e WHERE e.account_id = $1 AND e.run_id = $2 AND e.kind = $3
       AND NOT EXISTS (SELECT 1 FROM plane_push_attempts a JOIN agent_runs pr ON pr.account_id = a.account_id AND pr.id = a.run_id WHERE a.account_id = e.account_id AND pr.parent_run_id = e.run_id)`,
    [accountId, hold.lastRun, SEND_HELD_EVENT],
  );
  if (!opts.owed && rows.length === 0) return null;
  // Only a button the card offers is named.
  const press = 'Press Try the push again to send the version as it is';
  const way = opts.canPress ? (opts.canRequest ? ` ${press}, or press Request changes for another round.` : ` ${press}.`) : opts.canRequest ? ' Press Request changes for another round.' : '';
  if (hold.waiting === 'untaken') return 'Nothing is sent by itself while your Request changes waits for a fix run.';
  if (hold.waiting === 'run_failed') return `Nothing is sent by itself: you asked for changes, and the run that took your note did not finish its work.${way}`;
  return rows.some((r) => r.why === 'turned_down') ? `Nothing was sent: the run that took your note changed nothing, so this is still the version you asked to change.${way}` : null;
}

/**
 * Items whose newest build run had a send held and that nothing holds any more. A send held before anything was pushed leaves no attempt behind, so no other
 * list of the wake finds it: its run is settled again. A run that has made a publish attempt is not listed. However old the hold is: a note can be withdrawn late.
 * An item parked for a person or sent back to discussion is not listed: its press is the way on.
 */
export async function readHeldSends(client: PoolClient, accountId: string, only: { repoId?: string; workItemId?: string }, opts: { limit: number }): Promise<Array<{ id: string; repo_id: string; run_id: string }>> {
  // The limit counts only what can be sent, so neither held ones nor turned-down versions can keep another off the list. The two conditions on the notes are
  // `readPublishHold`'s `waiting`, in one query.
  const { rows } = await client.query<{ id: string; repo_id: string; run_id: string }>(
    `SELECT w.id, w.repo_id, r.id AS run_id FROM work_items w
       CROSS JOIN LATERAL (SELECT x.id, x.status FROM agent_runs x WHERE x.account_id = w.account_id AND x.work_item_id = w.id AND x.role = 'executor' ORDER BY x.created_at DESC, x.id LIMIT 1) r
      WHERE w.account_id = $1 AND ($2::uuid IS NULL OR w.repo_id = $2) AND ($3::uuid IS NULL OR w.id = $3) AND w.halted_at IS NULL AND w.stage <> ALL($4::text[]) AND r.status = 'succeeded'
        AND EXISTS (SELECT 1 FROM run_events e WHERE e.account_id = w.account_id AND e.run_id = r.id AND e.kind = $5)
        AND NOT EXISTS (SELECT 1 FROM run_events e WHERE e.account_id = w.account_id AND e.run_id = r.id AND e.kind = $5 AND e.payload->>'why' = 'turned_down')
        AND NOT EXISTS (SELECT 1 FROM plane_push_attempts a JOIN agent_runs pr ON pr.account_id = a.account_id AND pr.id = a.run_id WHERE a.account_id = w.account_id AND pr.parent_run_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM work_item_transitions t JOIN work_item_corrections c ON c.account_id = t.account_id AND c.work_item_id = t.work_item_id AND t.source_ref = 'request_changes:' || c.id::text
                         WHERE t.account_id = w.account_id AND t.work_item_id = w.id AND t.to_stage = 'changes_requested' AND c.kind = 'run_note'
                           AND (c.status = 'accepted' OR (c.status = 'applied' AND c.applied_run_id IS NOT NULL AND NOT EXISTS (
                                 SELECT 1 FROM agent_runs took JOIN agent_runs ok ON ok.account_id = took.account_id AND ok.work_item_id = took.work_item_id AND ok.role = 'executor' AND ok.status = 'succeeded' AND ok.created_at >= took.created_at
                                  WHERE took.account_id = c.account_id AND took.id = c.applied_run_id))))
      ORDER BY w.created_at, w.id LIMIT $6`,
    [accountId, only.repoId ?? null, only.workItemId ?? null, [...TERMINAL_WORK_ITEM_STAGES, ...IN_DISCUSSION_STAGES, 'needs_human'], SEND_HELD_EVENT, opts.limit],
  );
  return rows;
}

/** Whether a person asked for changes on the item after `since`. */
export async function hasNoteSince(client: PoolClient, accountId: string, workItemId: string, since: string): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM work_item_transitions t JOIN work_item_corrections c ON c.account_id = t.account_id AND c.work_item_id = t.work_item_id AND t.source_ref = 'request_changes:' || c.id::text
      WHERE t.account_id = $1 AND t.work_item_id = $2 AND t.to_stage = 'changes_requested' AND c.kind = 'run_note' AND c.status IN ('accepted', 'applied') AND c.created_at > $3::timestamptz LIMIT 1`,
    [accountId, workItemId, since],
  );
  return rows.length > 0;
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
