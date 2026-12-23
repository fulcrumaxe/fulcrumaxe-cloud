import type { PoolClient } from 'pg';
import { runNotReservedSql } from '@fx/core/src/decisions/spendAskState.js';
import { QUEUE_TTL_MS } from '@fx/core/src/runs/dispatchLimit.js';
import { currentEnvelope, envelopeLockKey, envelopeSpentUsd } from './envelope.js';

/**
 * D#483 S5-b2c-1: what is left of a parent's envelope for a planned PR child's first run, DECIDED UNDER THE ENVELOPE'S LOCK (`reserve()`'s own lock, so a launch and
 * a run's admission never read the same headroom). The sum is the envelope's current amount, minus what its items have spent or hold (ledger plus open
 * reservations: `envelopeSpentUsd`, the same sum `reserve()` uses), minus one first-run price for every OTHER item on the envelope that was launched but has not
 * started a run yet (it will reserve, so it is spoken for; `autostartRoom` counts its pending items the same way). That last term is what makes two children
 * launched at once unable to pass an envelope with room for one: the first sees the envelope whole, the second sees it with the first's run already counted.
 * With `waitingNeedUsd` each of those items is counted at its own figure (a follow-up's first run is not a build), else all at `firstRunUsd`.
 *
 * The check is a pre-check. `reserve()` still admits the run itself and is the binding one. Fails closed: no envelope, or a price that is not a positive number,
 * is `fits: false`. Must run inside a `withTenant` transaction.
 */
export interface ChildEnvelopeRoom {
  fits: boolean;
  /** What is left after the spend and the launched-but-unstarted items, never below 0. */
  remainingUsd: number;
  /** Other items on the envelope that were launched and have not started a run. */
  pendingItems: number;
}

const tt = (usd: number): number => Math.round(usd * 10_000);

/**
 * Items admitted onto the envelope ($2) that have not started a run, one item ($3) excluded. A run row that has not reserved its money yet counts as not started:
 * it is in `envelopeSpentUsd` only once it has, so this counts it once, and a start that dies in between is still counted.
 */
const ADMITTED_SQL = `w.account_id = $1 AND w.envelope_id = $2 AND w.id <> $3 AND w.stage = 'triaged'
        AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.account_id = w.account_id AND r.work_item_id = w.id AND r.status <> 'cancelled' AND NOT (${runNotReservedSql('r')} AND r.created_at > now() - make_interval(secs => ${QUEUE_TTL_MS / 1000})))`;

/** Planned PR and follow-up children of a parent `p` on the envelope ($2), not yet admitted onto it, that only money (or a person's click) holds back. */
const HELD_BACK_SQL = `w.account_id = $1 AND p.envelope_id = $2 AND w.envelope_id IS NULL AND w.planned_pr_key IS NOT NULL AND w.stage = 'triaged'
        AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.account_id = w.account_id AND r.work_item_id = w.id AND r.status <> 'cancelled')
        AND (CASE WHEN w.follow_up_id IS NOT NULL THEN COALESCE(follow_up_child_blocker(w.id), 'needs_person_approval') = 'needs_person_approval'
                  ELSE planned_pr_child_blocker(w.id) IS NULL END)`;

/**
 * The count `ChildEnvelopeRoom.pendingItems` reports, on its own: items already ADMITTED onto this envelope (their own `envelope_id` is set) that are
 * still `triaged` with no `agent_runs` row other than `cancelled`, one item excluded. Lock-free -- `childEnvelopeRoom` calls this under the envelope's
 * lock; a display read that decides nothing calls it without one.
 *
 * This is only HALF of what a display owes a person who might raise the limit: a child `prepareChildLaunch` refused `parent_envelope_reached` never
 * reaches `work_item_set_child_envelope` (it throws first), so it never gets an `envelope_id` of its own and never joins this count. `envelopeHeldBackChildren`
 * is the other half.
 */
export async function envelopeWaitingItems(client: PoolClient, input: { accountId: string; envelopeId: string; excludeItemId: string }): Promise<number> {
  const { rows } = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM work_items w WHERE ${ADMITTED_SQL}`, [input.accountId, input.envelopeId, input.excludeItemId]);
  return rows[0]!.n;
}

/**
 * The other half: planned PR children AND follow-up children of every split parent whose OWN envelope is `envelopeId`, not yet admitted onto it
 * (no `envelope_id` of their own). Joined through the parent rather than keyed by one parent's id because `approveProposalBatch` can attach the same
 * `batch`-scope envelope to several split parents at once: each then has its own children, and all of them wait on the one shared limit. A planned PR
 * child is judged by `planned_pr_child_blocker`'s defaults (skip neither the sibling wait nor the external hold); a follow-up child is judged by
 * `follow_up_child_blocker`'s default (0920 and 0965) -- except that `needs_person_approval` still counts: a person made it into an item, their Approve
 * starts it, and that Approve goes through the money check. Both rules run in the one query, so no per-child loop takes the envelope's lock.
 */
export async function envelopeHeldBackChildren(client: PoolClient, input: { accountId: string; envelopeId: string }): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM work_items w JOIN work_items p ON p.id = w.parent_id AND p.account_id = w.account_id WHERE ${HELD_BACK_SQL}`,
    [input.accountId, input.envelopeId],
  );
  return rows[0]!.n;
}

const WAITING_COLUMNS = `w.repo_id AS "repoId", w.placement, (SELECT r.execution_mode FROM repos r WHERE r.id = w.repo_id AND r.account_id = w.account_id) AS "executionMode",
        (w.planned_pr_key IS NOT NULL AND w.follow_up_id IS NULL) AS "plannedPr"`;

export interface EnvelopeWaitingItem {
  /** Null for an item with no repository. */
  repoId: string | null;
  placement: string | null;
  executionMode: string | null;
  plannedPr: boolean;
}

/** Both halves as rows, for a read that prices each waiting item's first run. Lock-free. */
export async function envelopeWaitingList(client: PoolClient, input: { accountId: string; envelopeId: string; excludeItemId: string }): Promise<EnvelopeWaitingItem[]> {
  const { rows } = await client.query<EnvelopeWaitingItem>(
    `SELECT ${WAITING_COLUMNS} FROM work_items w WHERE ${ADMITTED_SQL}
      UNION ALL
     SELECT ${WAITING_COLUMNS} FROM work_items w JOIN work_items p ON p.id = w.parent_id AND p.account_id = w.account_id WHERE ${HELD_BACK_SQL}`,
    [input.accountId, input.envelopeId, input.excludeItemId],
  );
  return rows;
}

export async function childEnvelopeRoom(
  client: PoolClient,
  input: { accountId: string; envelopeId: string; childId: string; firstRunUsd: number; now?: Date; /** The figure the launched-but-unstarted items need together; read after the lock is taken. */ waitingNeedUsd?: (items: EnvelopeWaitingItem[]) => Promise<number>; /** False only for a screen that decides nothing: the same sum, without the lock. */ lock?: boolean },
): Promise<ChildEnvelopeRoom> {
  const { accountId, envelopeId, childId } = input;
  if (input.lock !== false) await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [envelopeLockKey(accountId, envelopeId)]);
  const cur = await currentEnvelope(client, accountId, envelopeId);
  if (cur === null) return { fits: false, remainingUsd: 0, pendingItems: 0 };
  const spent = await envelopeSpentUsd(client, accountId, envelopeId, input.now ?? new Date());
  const pendingItems = await envelopeWaitingItems(client, { accountId, envelopeId, excludeItemId: childId });
  const price = tt(input.firstRunUsd);
  if (!Number.isFinite(input.firstRunUsd) || price <= 0) return { fits: false, remainingUsd: 0, pendingItems };
  let pending = pendingItems * price;
  if (input.waitingNeedUsd !== undefined) {
    const { rows } = await client.query<EnvelopeWaitingItem>(`SELECT ${WAITING_COLUMNS} FROM work_items w WHERE ${ADMITTED_SQL}`, [accountId, envelopeId, childId]);
    pending = tt(await input.waitingNeedUsd(rows));
  }
  const left = tt(cur.amountUsd) - tt(spent) - pending;
  return { fits: price <= left, remainingUsd: Math.max(0, left) / 10_000, pendingItems };
}
