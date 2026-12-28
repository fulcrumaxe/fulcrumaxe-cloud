import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { seedAccount, type SeedRefs } from '@fx/db/test/helpers/seed.js';
import { CLOSE_REASON_MAX } from '../src/work-items/operatorActions.js';
import { CloseReasonError, closeWorkItem, type OperatorMoveCtx } from '../src/work-items/operatorMoves.js';

/**
 * D#1013: `closeWorkItem`'s reason handling -- trimming, the length and NUL checks (nothing at all is written when they refuse),
 * and the duplicate branch (a keyed repeat of Close leaves the existing closing and its reason standing).
 */
describe('closeWorkItem: the reason (D#1013)', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.DATABASE_URL_APP_USER!);
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await appUserPool.end();
  });

  let n = 0;
  async function item(t: SeedRefs, stage = 'triaged') {
    const id = randomUUID();
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage, gh_number) VALUES ($1, $2, $3, 'feature', 'internal', $4, $5)`, [id, t.accountId, t.repoId, stage, 900 + n++]);
    return id;
  }
  const ctx = (t: SeedRefs, key?: string): OperatorMoveCtx => ({ pool: appUserPool, principal: { accountId: t.accountId, userId: t.userId, role: 'owner' }, idempotencyKey: key ?? null });
  const closingOf = async (id: string) => (await admin.query<{ reason: string | null; closed_by: string | null; transition_id: string }>(`SELECT reason, closed_by, transition_id FROM work_item_closings WHERE work_item_id = $1`, [id])).rows;
  const transitionsOf = async (id: string) => (await admin.query(`SELECT id FROM work_item_transitions WHERE work_item_id = $1`, [id])).rows;
  const auditsOf = async (accountId: string) => (await admin.query(`SELECT 1 FROM audit_log WHERE account_id = $1 AND action = 'work_item.closed'`, [accountId])).rows;

  it('criterion 7: "  Duplicate  " writes exactly one closing row, keyed on the transition the call recorded, trimmed and attributed to the caller', async () => {
    const t = await seedAccount(admin, randomUUID());
    const id = await item(t);
    await closeWorkItem(ctx(t), id, '  Duplicate  ');
    const [transition] = await transitionsOf(id);
    const [closing] = await closingOf(id);
    expect(closing).toEqual({ reason: 'Duplicate', closed_by: t.userId, transition_id: transition!.id });
  });

  it('criterion 8: whitespace-only, null and omitted all close the item and write a closing row with reason NULL', async () => {
    const t = await seedAccount(admin, randomUUID());
    for (const reason of ['   ', null, undefined] as const) {
      const id = await item(t);
      await closeWorkItem(ctx(t), id, reason);
      expect(await closingOf(id)).toEqual([{ reason: null, closed_by: t.userId, transition_id: expect.any(String) }]);
    }
  });

  it('more than CLOSE_REASON_MAX code points throws CloseReasonError and writes nothing at all: no transition, no closing, no audit row', async () => {
    const t = await seedAccount(admin, randomUUID());
    const id = await item(t);
    await expect(closeWorkItem(ctx(t), id, 'x'.repeat(CLOSE_REASON_MAX + 1))).rejects.toBeInstanceOf(CloseReasonError);
    expect(await transitionsOf(id)).toEqual([]);
    expect(await closingOf(id)).toEqual([]);
    expect(await auditsOf(t.accountId)).toEqual([]);
    // Exactly CLOSE_REASON_MAX is accepted.
    await closeWorkItem(ctx(t), id, 'x'.repeat(CLOSE_REASON_MAX));
    expect((await closingOf(id))[0]!.reason).toBe('x'.repeat(CLOSE_REASON_MAX));
    // Counted in code points, not UTF-16 units: an astral character is one.
    const id2 = await item(t);
    await closeWorkItem(ctx(t), id2, '\u{1F600}'.repeat(CLOSE_REASON_MAX));
    expect((await closingOf(id2))[0]!.reason).toBe('\u{1F600}'.repeat(CLOSE_REASON_MAX));
  });

  it('a reason holding a NUL character throws CloseReasonError and writes nothing', async () => {
    const t = await seedAccount(admin, randomUUID());
    const id = await item(t);
    await expect(closeWorkItem(ctx(t), id, 'bad\u0000reason')).rejects.toBeInstanceOf(CloseReasonError);
    expect(await transitionsOf(id)).toEqual([]);
    expect(await closingOf(id)).toEqual([]);
  });

  it('criterion 12: close with reason A, reopen, close again with reason B -- two closing rows, one per closing transition, carrying A and B; neither row is ever updated', async () => {
    const t = await seedAccount(admin, randomUUID());
    const id = await item(t);
    await closeWorkItem(ctx(t), id, 'A');
    await admin.query(`UPDATE work_items SET stage = 'triaged' WHERE id = $1`, [id]);
    await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, source, source_ref, at) VALUES ($1, $2, 'closed', 'triaged', 'control_plane', $3, now())`, [t.accountId, id, `reopen:${randomUUID()}`]);
    await closeWorkItem(ctx(t), id, 'B');
    const rows = await closingOf(id);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.reason).sort()).toEqual(['A', 'B']);
    expect(new Set(rows.map((r) => r.transition_id)).size).toBe(2);
  });

  it('the duplicate branch: a close transition is reopened, then closed again with the SAME idempotency key -- recordStage finds its own earlier source_ref, nothing new is inserted, and the first closing and its reason stand', async () => {
    const t = await seedAccount(admin, randomUUID());
    const id = await item(t);
    await closeWorkItem(ctx(t, 'k1'), id, 'first reason');
    await admin.query(`UPDATE work_items SET stage = 'triaged' WHERE id = $1`, [id]);
    await admin.query(`INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, source, source_ref, at) VALUES ($1, $2, 'closed', 'triaged', 'control_plane', $3, now())`, [t.accountId, id, `reopen:${randomUUID()}`]);
    // Replayed with a different reason: the move itself is a no-op (recordStage's own duplicate check, keyed on the same source_ref, fires before legality), so nothing it would have written is written, and the earlier closing stands.
    await closeWorkItem(ctx(t, 'k1'), id, 'a different reason');
    const closed = (await admin.query(`SELECT 1 FROM work_item_transitions WHERE work_item_id = $1 AND to_stage = 'closed'`, [id])).rowCount;
    expect(closed).toBe(1);
    const rows = await closingOf(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.reason).toBe('first reason');
    // The move did not happen again: the item is still at the stage the reopen left it at.
    expect((await admin.query<{ stage: string }>(`SELECT stage FROM work_items WHERE id = $1`, [id])).rows[0]!.stage).toBe('triaged');
  });
});
