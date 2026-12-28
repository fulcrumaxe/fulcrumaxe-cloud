import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';
import { PG_ERROR } from './helpers/pgErrors.js';

/** D#1013: work_item_closings (migration 1255) -- columns, constraints, append-only grants, row policies and purge membership. */
describe('work_item_closings (D#1013)', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let opsPool: Pool;
  let a: SeedRefs;
  let b: SeedRefs;
  let aAdmin: string;
  let aMember: string;

  async function addMember(accountId: string, role: 'admin' | 'member'): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [id, `${id}@example.test`]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)`, [accountId, id, role]);
    return id;
  }

  /** A `to_stage = 'closed'` transition of `refs.workItemId`, as `recordStage` would record one; returns its id. */
  async function closedTransition(refs: SeedRefs, ref = `close:${randomUUID()}`): Promise<string> {
    const { rows } = await admin.query<{ id: string }>(
      `INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, source, source_ref, at)
       VALUES ($1, $2, 'triaged', 'closed', 'control_plane', $3, now()) RETURNING id`,
      [refs.accountId, refs.workItemId, ref],
    );
    return rows[0]!.id;
  }

  const insertClosing = (accountId: string, userId: string, transitionId: string, workItemId: string, reason: string | null) =>
    withTenant(appPool, accountId, userId, (c) =>
      c.query(`INSERT INTO work_item_closings (transition_id, account_id, work_item_id, reason, closed_by) VALUES ($1, $2, $3, $4, $5)`, [transitionId, accountId, workItemId, reason, userId]),
    );
  const row = async (transitionId: string) => (await admin.query(`SELECT * FROM work_item_closings WHERE transition_id = $1`, [transitionId])).rows[0];

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    opsPool = createPool(process.env.DATABASE_URL_PLATFORM_OPS!);
    a = await seedAccount(admin, randomUUID());
    b = await seedAccount(admin, randomUUID());
    aAdmin = await addMember(a.accountId, 'admin');
    aMember = await addMember(a.accountId, 'member');
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end(), opsPool.end()]);
  });

  describe('writing a closing', () => {
    it('an owner or an admin may insert one naming themselves; a member, a non-member and a mismatched closed_by are refused', async () => {
      const t1 = await closedTransition(a);
      await expect(insertClosing(a.accountId, a.userId, t1, a.workItemId, 'Duplicate')).resolves.toBeTruthy();
      expect((await row(t1)).reason).toBe('Duplicate');
      expect((await row(t1)).closed_by).toBe(a.userId);

      const t2 = await closedTransition(a);
      await expect(insertClosing(a.accountId, aAdmin, t2, a.workItemId, null)).resolves.toBeTruthy();
      expect((await row(t2)).reason).toBeNull();

      const t3 = await closedTransition(a);
      await expect(insertClosing(a.accountId, aMember, t3, a.workItemId, null)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      expect(await row(t3)).toBeUndefined();

      const t4 = await closedTransition(a);
      await expect(insertClosing(a.accountId, randomUUID(), t4, a.workItemId, null)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });

      // The session says it is aAdmin but the row claims someone else closed it: the insert policy's own check, not just membership.
      const t5 = await closedTransition(a);
      await expect(
        withTenant(appPool, a.accountId, aAdmin, (c) =>
          c.query(`INSERT INTO work_item_closings (transition_id, account_id, work_item_id, reason, closed_by) VALUES ($1, $2, $3, NULL, $4)`, [t5, a.accountId, a.workItemId, a.userId]),
        ),
      ).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    });

    it('platform_ops holds nothing on the table: a read or a write from that login is refused', async () => {
      const t = await closedTransition(a);
      await insertClosing(a.accountId, a.userId, t, a.workItemId, 'x');
      await expect(withTenant(opsPool, a.accountId, (c) => c.query(`SELECT 1 FROM work_item_closings WHERE transition_id = $1`, [t]))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      await expect(withTenant(opsPool, a.accountId, (c) => c.query(`INSERT INTO work_item_closings (transition_id, account_id, work_item_id, closed_by) VALUES (gen_random_uuid(), $1, $2, NULL)`, [a.accountId, a.workItemId]))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    });
  });

  describe('append-only: no UPDATE or DELETE for app_user', () => {
    it('is refused at the grant, not only by a row policy', async () => {
      const t = await closedTransition(a);
      await insertClosing(a.accountId, a.userId, t, a.workItemId, 'x');
      await expect(withTenant(appPool, a.accountId, a.userId, (c) => c.query(`UPDATE work_item_closings SET reason = 'y' WHERE transition_id = $1`, [t]))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      await expect(withTenant(appPool, a.accountId, a.userId, (c) => c.query(`DELETE FROM work_item_closings WHERE transition_id = $1`, [t]))).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      expect((await row(t)).reason).toBe('x');
      const q = async (sql: string) => (await admin.query<{ can: boolean }>(sql)).rows[0]!.can;
      expect(await q(`SELECT has_table_privilege('app_user', 'public.work_item_closings', 'UPDATE, DELETE, TRUNCATE') AS can`)).toBe(false);
      expect(await q(`SELECT has_table_privilege('app_user', 'public.work_item_closings', 'SELECT') AS can`)).toBe(true);
      expect(await q(`SELECT has_any_column_privilege('app_user', 'public.work_item_closings', 'INSERT') AS can`)).toBe(true);
    });
  });

  describe('the CHECKs', () => {
    it('a reason of 500 characters is kept, 501 is refused, and an empty or whitespace-only string is refused by the CHECK itself (the empty-reason case is normally NULL, checked in @fx/core)', async () => {
      const t1 = await closedTransition(a);
      await expect(insertClosing(a.accountId, a.userId, t1, a.workItemId, 'x'.repeat(500))).resolves.toBeTruthy();
      const t2 = await closedTransition(a);
      await expect(insertClosing(a.accountId, a.userId, t2, a.workItemId, 'x'.repeat(501))).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      const t3 = await closedTransition(a);
      await expect(insertClosing(a.accountId, a.userId, t3, a.workItemId, '')).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      const t3b = await closedTransition(a);
      await expect(insertClosing(a.accountId, a.userId, t3b, a.workItemId, '   ')).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      // Line breaks and tabs are blank too, and padding does not make room past 500.
      const t3c = await closedTransition(a);
      await expect(insertClosing(a.accountId, a.userId, t3c, a.workItemId, '\n\r\t\n')).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      const t3d = await closedTransition(a);
      await expect(insertClosing(a.accountId, a.userId, t3d, a.workItemId, `${'x'.repeat(500)}   `)).rejects.toMatchObject({ code: PG_ERROR.CHECK_VIOLATION });
      // Characters, not bytes: 500 four-byte characters fit.
      const t4 = await closedTransition(a);
      await expect(insertClosing(a.accountId, a.userId, t4, a.workItemId, '\u{1F600}'.repeat(500))).resolves.toBeTruthy();
    });

    it('a work item of another account named with this account_id is refused by the composite foreign key', async () => {
      const t = await closedTransition(a);
      await expect(admin.query(`INSERT INTO work_item_closings (transition_id, account_id, work_item_id, closed_by) VALUES ($1, $2, $3, $4)`, [t, a.accountId, b.workItemId, a.userId])).rejects.toMatchObject({ code: PG_ERROR.FOREIGN_KEY_VIOLATION });
    });

    it('a closing is tied to a move to closed of the same item: another move, or another account\'s, is refused', async () => {
      const { rows } = await admin.query<{ id: string }>(
        `INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, source, source_ref, at) VALUES ($1, $2, 'triaged', 'needs_human', 'control_plane', $3, now()) RETURNING id`,
        [a.accountId, a.workItemId, `x:${randomUUID()}`],
      );
      await expect(insertClosing(a.accountId, a.userId, rows[0]!.id, a.workItemId, null)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      await expect(insertClosing(a.accountId, a.userId, await closedTransition(b), a.workItemId, null)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    });
  });

  describe('deletes cascade; a removed user leaves the row and clears closed_by', () => {
    it('deleting the transition removes the closing', async () => {
      const t = await closedTransition(a);
      await insertClosing(a.accountId, a.userId, t, a.workItemId, 'x');
      await admin.query(`DELETE FROM work_item_transitions WHERE id = $1`, [t]);
      expect(await row(t)).toBeUndefined();
    });
    it('deleting the work item removes its closings', async () => {
      const item = randomUUID();
      await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance) VALUES ($1, $2, $3, 'feature', 'internal')`, [item, a.accountId, a.repoId]);
      const { rows } = await admin.query<{ id: string }>(
        `INSERT INTO work_item_transitions (account_id, work_item_id, from_stage, to_stage, source, source_ref, at) VALUES ($1, $2, 'triaged', 'closed', 'control_plane', $3, now()) RETURNING id`,
        [a.accountId, item, `close:${randomUUID()}`],
      );
      const t = rows[0]!.id;
      await insertClosing(a.accountId, a.userId, t, item, 'x');
      await admin.query(`DELETE FROM work_items WHERE id = $1`, [item]);
      expect(await row(t)).toBeUndefined();
    });
    it('a deleted closer leaves the row and its reason, with closed_by cleared', async () => {
      const gone = await addMember(a.accountId, 'admin');
      const t = await closedTransition(a);
      await insertClosing(a.accountId, gone, t, a.workItemId, 'kept');
      await admin.query(`DELETE FROM account_members WHERE user_id = $1`, [gone]);
      await admin.query(`DELETE FROM users WHERE id = $1`, [gone]);
      const r = await row(t);
      expect(r.reason).toBe('kept');
      expect(r.closed_by).toBeNull();
    });
  });

  describe('cross-account isolation', () => {
    it("a user in account B reads 0 of account A's closings", async () => {
      const t = await closedTransition(a);
      await insertClosing(a.accountId, a.userId, t, a.workItemId, 'x');
      const seenByB = await withTenant(appPool, b.accountId, b.userId, (c) => c.query(`SELECT transition_id FROM work_item_closings WHERE transition_id = $1`, [t]));
      expect(seenByB.rowCount).toBe(0);
    });
  });

  describe('purge membership and the verification-run guard', () => {
    it('account_purge_tables() names it immediately before work_item_transitions', async () => {
      const listed = (await admin.query<{ t: string }>('SELECT unnest(account_purge_tables()) AS t')).rows.map((r) => r.t);
      const i = listed.indexOf('work_item_closings');
      expect(i).toBeGreaterThan(-1);
      expect(listed[i + 1]).toBe('work_item_transitions');
    });
    it('the purge role holds SELECT(account_id) and DELETE, with a row policy for the account it purges; app_user holds no DELETE', async () => {
      const q = async (sql: string) => (await admin.query<{ can: boolean }>(sql)).rows[0]!.can;
      expect(await q(`SELECT has_column_privilege('account_purger', 'public.work_item_closings', 'account_id', 'SELECT') AS can`)).toBe(true);
      expect(await q(`SELECT has_table_privilege('account_purger', 'public.work_item_closings', 'DELETE') AS can`)).toBe(true);
      expect(await q(`SELECT has_table_privilege('app_user', 'public.work_item_closings', 'DELETE') AS can`)).toBe(false);
      const pols = await admin.query<{ policyname: string }>(`SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'work_item_closings' AND policyname LIKE 'account\\_purge\\_%'`);
      expect(pols.rows.map((r) => r.policyname).sort()).toEqual(['account_purge_delete', 'account_purge_select']);
    });
    it('is guarded against a verification run write (1244: every table either records, passes, or is guarded)', async () => {
      const { rows } = await admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid = 'public.work_item_closings'::regclass AND tgname = 'zz_verify_change' AND tgenabled <> 'D'`,
      );
      expect(rows[0]!.n).toBe(1);
    });
  });
});
