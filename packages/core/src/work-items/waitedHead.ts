import type { PoolClient } from 'pg';
import { BASE_SYNCED } from './baseSync.js';

/**
 * A review or a fix round that waits on a limit waits on one head of the pull request, and a push ends the wait: a new head is a new ask. One push is not such a push:
 * the platform's own merge of the base branch into the item's branch (`base_synced`, whose key names the merge's first parent and the merge commit). The wait then
 * follows the merge, and any number of them in a row. The webhook's fact for the same merge commit is the same head, in whichever order the two were written.
 * The parked-stage sweep and the item's card both read this, so they agree.
 */

/** What a review or a fix round writes once it has moved on: after the latest wait, any of these ends it. */
export const HEAD_WAIT_PROGRESS_KINDS: readonly string[] = Object.freeze(['review_started', 'review_verdicts', 'fix_round_started', 'fix_round_refused', 'fix_pushed_nothing', 'fix_round_failed', 'escalated', 'merge_gate', 'merged_by_gate', 'stopped']);

/** A wait older than this has no workflow left that asks again (a live one asks every five minutes). */
export const HEAD_WAIT_ORPHAN_SECONDS = 600;

const LINK = new RegExp(`^${BASE_SYNCED}:([0-9a-f]{40,64})\\.\\.([0-9a-f]{40,64})$`);
const SEEN_PUSH = /^observed:([0-9a-f]{40,64})\.\./;

/** `tip`: the head the wait is for now (the newest merge of the base into `waited`, else `waited`). `moved`: some other commit reached the pull request since. */
export async function readWaitedHead(client: PoolClient, accountId: string, workItemId: string, stage: string, waited: string): Promise<{ tip: string; moved: boolean }> {
  const facts = (
    await client.query<{ seq: string; kind: string; code: string | null; stage: string | null; head_sha: string | null; dedupe_key: string }>(
      `SELECT seq, kind, code, stage, head_sha, dedupe_key FROM work_item_driver_events
        WHERE account_id = $1 AND work_item_id = $2 AND kind IN ('pr_head_pushed', 'stage_waiting', 'review_started') ORDER BY seq`,
      [accountId, workItemId],
    )
  ).rows.map((f) => ({ ...f, seq: BigInt(f.seq) }));
  // A review of `waited` established it as the head: what was recorded before that is older history.
  const reviewed = facts.reduce((at, f) => (f.kind === 'review_started' && f.head_sha === waited ? f.seq : at), 0n);
  const pushes = facts.filter((f) => f.kind === 'pr_head_pushed');

  const merges = new Map<string, { to: string; seq: bigint }>();
  for (const p of pushes) {
    const link = p.code === BASE_SYNCED && p.seq > reviewed ? LINK.exec(p.dedupe_key) : null;
    if (link) merges.set(link[1]!, { to: link[2]!, seq: p.seq });
  }
  const own = new Set([waited]);
  let tip = waited;
  let since: bigint | undefined;
  for (let next = merges.get(tip); next !== undefined && !own.has(next.to); next = merges.get(tip)) {
    since ??= next.seq;
    tip = next.to;
    own.add(tip);
  }

  // Pushes are judged from the first wait on `waited`, or from the first merge that followed it when that was recorded earlier.
  let from = facts.find((f) => f.kind === 'stage_waiting' && f.stage === stage && f.head_sha === waited)?.seq ?? 0n;
  if (since !== undefined && since < from) from = since;
  const moved = pushes.some((p) => {
    if (p.head_sha !== null && own.has(p.head_sha)) return false;
    // Someone replaced a head of ours before the platform's next look at it: that counts wherever it sits among the facts.
    const left = SEEN_PUSH.exec(p.dedupe_key)?.[1];
    return p.seq > from || (left !== undefined && own.has(left) && p.seq > reviewed);
  });
  return { tip, moved };
}

/**
 * The card's half: whether the item's review or fix round is parked on a head that other commits have since replaced, so that nothing starts it again. Nothing while
 * a workflow may still be asking, after the stage went on, or while a run of the item is live.
 */
export async function readOvertakenWait(client: PoolClient, workItemId: string): Promise<boolean> {
  const wait = (
    await client.query<{ account_id: string; seq: string; stage: string | null; head_sha: string | null; old: boolean }>(
      `SELECT account_id, seq, stage, head_sha, created_at <= now() - make_interval(secs => $2::int) AS old FROM work_item_driver_events
        WHERE work_item_id = $1::uuid AND kind IN ('stage_waiting', 'build_waiting') ORDER BY seq DESC LIMIT 1`,
      [workItemId, HEAD_WAIT_ORPHAN_SECONDS],
    )
  ).rows[0];
  if (!wait || !wait.old || wait.head_sha === null || (wait.stage !== 'review' && wait.stage !== 'fix_round')) return false;
  const ended = await client.query(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM work_item_driver_events e WHERE e.work_item_id = $1::uuid AND e.kind = ANY($2::text[]) AND e.seq > $3::bigint)
        OR EXISTS (SELECT 1 FROM agent_runs r WHERE r.work_item_id = $1::uuid AND r.status NOT IN ('succeeded', 'failed', 'timed_out', 'killed_spend', 'refused_spend', 'cancelled'))`,
    [workItemId, [...HEAD_WAIT_PROGRESS_KINDS], wait.seq],
  );
  if (ended.rows.length > 0) return false;
  return (await readWaitedHead(client, wait.account_id, workItemId, wait.stage, wait.head_sha)).moved;
}
