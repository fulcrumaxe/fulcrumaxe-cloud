import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { withTenant } from '../src/withTenant.js';
import { countUnreviewedClass2, markReceiptReviewed } from '../src/receiptReviews.js';
import { findRlsViolations } from '../src/rlsInventory.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';
import { PG_ERROR } from './helpers/pgErrors.js';

/**
 * [pg] D#7 part 1 of 2 (migration 1233): `receipt_reviews`, `receipt_review_mark` and `countUnreviewedClass2`. Real roles: app_user and
 * platform_ops. Reviewing has no role gate (any active member), unlike a reversal.
 */
describe('receipt_reviews (D#7 part 1 of 2) [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let opsPool: Pool;
  let a: SeedRefs;
  let b: SeedRefs;
  let aMember: string;
  let aMember2: string;

  async function addMember(accountId: string, role: 'owner' | 'admin' | 'member' = 'member'): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [id, `${id}@example.test`]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, $3)`, [accountId, id, role]);
    return id;
  }
  /** A bare receipt, no work item needed: the definer and the counter only read class, account_id and reverses_receipt_id. */
  async function receipt(
    refs: SeedRefs,
    over: Partial<{ cls: string; createdAt: string; reversesReceiptId: string | null; chosen: string | null }> = {},
  ): Promise<string> {
    const id = (await admin.query<{ id: string }>(
      `INSERT INTO decision_receipts (account_id, decision_type, class, created_at, reverses_receipt_id, chosen) VALUES ($1, 'test_strategy_choice', $2, $3, $4, $5) RETURNING id`,
      [refs.accountId, over.cls ?? 'human_over_the_loop', over.createdAt ?? new Date().toISOString(), over.reversesReceiptId ?? null, over.chosen ?? null],
    )).rows[0]!.id;
    return id;
  }
  const mark = (refs: SeedRefs, userId: string, receiptId: string, pool: Pool = appPool) =>
    withTenant(pool, refs.accountId, userId, (c) => markReceiptReviewed(c, receiptId));
  const count = (refs: SeedRefs, since: string, pool: Pool = appPool, userId: string = aMember) =>
    withTenant(pool, refs.accountId, userId, (c) => countUnreviewedClass2(c, refs.accountId, since));
  const row = async (receiptId: string) => (await admin.query(`SELECT * FROM receipt_reviews WHERE receipt_id = $1`, [receiptId])).rows[0];
  const audit = async (receiptId: string) =>
    (await admin.query(`SELECT actor, action, payload FROM audit_log WHERE payload->>'receipt_id' = $1 ORDER BY created_at`, [receiptId])).rows;
  /** Scoped to one receipt (not the whole table, which every test in this file shares). */
  const reviewsOf = async (receiptId: string) => Number((await admin.query<{ n: string }>(`SELECT count(*) AS n FROM receipt_reviews WHERE receipt_id = $1`, [receiptId])).rows[0]!.n);
  const reviewsOfAny = async (receiptIds: string[]) => Number((await admin.query<{ n: string }>(`SELECT count(*) AS n FROM receipt_reviews WHERE receipt_id = ANY($1::uuid[])`, [receiptIds])).rows[0]!.n);

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    opsPool = createPool(process.env.DATABASE_URL_PLATFORM_OPS!);
    a = await seedAccount(admin, randomUUID());
    b = await seedAccount(admin, randomUUID());
    aMember = await addMember(a.accountId, 'member');
    aMember2 = await addMember(a.accountId, 'member');
  });
  afterAll(async () => {
    admin.release();
    await Promise.all([adminPool.end(), appPool.end(), opsPool.end()]);
  });

  it('marks a class 2 receipt once, with one audit row; a second call by the same member writes neither', async () => {
    const r = await receipt(a);
    const before = Date.now();
    const out = await mark(a, aMember, r);
    expect(out.created).toBe(true);
    expect(out.reviewedBy).toBe(aMember);
    expect(new Date(out.reviewedAt).getTime()).toBeGreaterThanOrEqual(before);
    expect(await reviewsOf(r)).toBe(1);
    expect(await audit(r)).toEqual([{ actor: aMember, action: 'receipt.reviewed', payload: { receipt_id: r, review_id: expect.any(String) } }]);

    const again = await mark(a, aMember, r);
    expect(again).toEqual({ ...out, created: false });
    expect(await reviewsOf(r)).toBe(1);
    expect(await audit(r)).toHaveLength(1);
  });

  it('a second member marking the same receipt changes nothing and answers the first review', async () => {
    const r = await receipt(a);
    const first = await mark(a, aMember, r);
    const second = await mark(a, aMember2, r);
    expect(second).toEqual({ ...first, created: false });
    expect(second.reviewedBy).toBe(aMember); // the first reviewer, not the second presser
    expect(await reviewsOf(r)).toBe(1);
  });

  it('four concurrent presses on one receipt leave one row and every caller answers the same values', async () => {
    const r = await receipt(a);
    const outs = await Promise.all([aMember, aMember2, aMember, aMember2].map((u) => mark(a, u, r)));
    expect(await reviewsOf(r)).toBe(1);
    const winners = outs.filter((o) => o.created);
    expect(winners).toHaveLength(1);
    for (const o of outs) expect(o).toEqual({ reviewedAt: winners[0]!.reviewedAt, reviewedBy: winners[0]!.reviewedBy, created: o.created });
  });

  it('refuses class 3, class 1, another tenant\'s receipt, an unknown receipt, a non-member session and an inactive account, with the stated error, and writes nothing', async () => {
    const cls3 = await receipt(a, { cls: 'human_in_the_loop' });
    const cls1 = await receipt(a, { cls: 'automated_with_monitoring' });
    const bReceipt = await receipt(b);
    const code = async (p: Promise<unknown>) => {
      try { await p; return 'no_error'; } catch (e) { return (e as { code?: string }).code; }
    };
    expect(await code(mark(a, aMember, cls3))).toBe(PG_ERROR.INVALID_PARAMETER_VALUE);
    expect(await code(mark(a, aMember, cls1))).toBe(PG_ERROR.INVALID_PARAMETER_VALUE);
    expect(await code(mark(a, aMember, bReceipt))).toBe(PG_ERROR.NO_DATA_FOUND);
    expect(await code(mark(a, aMember, randomUUID()))).toBe(PG_ERROR.NO_DATA_FOUND);
    const nonMemberTarget = await receipt(a);
    expect(await code(mark(a, randomUUID(), nonMemberTarget))).toBe(PG_ERROR.INSUFFICIENT_PRIVILEGE);

    const lapsed = await seedAccount(admin, randomUUID());
    const lapsedMember = await addMember(lapsed.accountId, 'member');
    const lapsedReceipt = await receipt(lapsed);
    await admin.query(`UPDATE accounts SET deleted_at = now() WHERE id = $1`, [lapsed.accountId]);
    expect(await code(mark(lapsed, lapsedMember, lapsedReceipt))).toBe(PG_ERROR.INSUFFICIENT_PRIVILEGE);

    expect(await reviewsOfAny([cls3, cls1, bReceipt, nonMemberTarget, lapsedReceipt])).toBe(0);
  });

  it('a platform_ops login has no EXECUTE at all, and the function refuses its own session_user in a rolled-back grant', async () => {
    const r = await receipt(a);
    expect((await admin.query(`SELECT has_function_privilege('platform_ops', 'receipt_review_mark(uuid)'::regprocedure, 'EXECUTE') AS ok`)).rows[0]!.ok).toBe(false);
    await expect(mark(a, aMember, r, opsPool)).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });

    const c = await adminPool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`GRANT EXECUTE ON FUNCTION receipt_review_mark(uuid) TO platform_ops`);
      await c.query('SET LOCAL SESSION AUTHORIZATION platform_ops');
      await expect(c.query('SELECT * FROM receipt_review_mark($1::uuid)', [r])).rejects.toMatchObject({
        code: PG_ERROR.INSUFFICIENT_PRIVILEGE,
        message: expect.stringContaining('refused for a platform_ops login'),
      });
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
    }
    expect(await reviewsOf(r)).toBe(0);
  });

  it('app_user can read its own account\'s reviews but cannot INSERT, UPDATE or DELETE', async () => {
    const r = await receipt(a);
    await mark(a, aMember, r);
    const seen = await withTenant(appPool, a.accountId, aMember, (c) => c.query(`SELECT reviewed_by FROM receipt_reviews WHERE receipt_id = $1`, [r]));
    expect(seen.rows[0]!.reviewed_by).toBe(aMember);
    const seenByB = await withTenant(appPool, b.accountId, b.userId, (c) => c.query(`SELECT 1 FROM receipt_reviews WHERE receipt_id = $1`, [r]));
    expect(seenByB.rowCount).toBe(0);
    const spare = await receipt(a);
    await expect(withTenant(appPool, a.accountId, aMember, (c) =>
      c.query(`INSERT INTO receipt_reviews (account_id, receipt_id, reviewed_by) VALUES ($1, $2, $3)`, [a.accountId, spare, aMember]),
    )).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    await expect(withTenant(appPool, a.accountId, aMember, (c) => c.query(`UPDATE receipt_reviews SET reviewed_by = NULL WHERE receipt_id = $1`, [r])))
      .rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
    await expect(withTenant(appPool, a.accountId, aMember, (c) => c.query(`DELETE FROM receipt_reviews WHERE receipt_id = $1`, [r])))
      .rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
  });

  it('a deleted reviewer leaves reviewed_by null and the row otherwise intact', async () => {
    const r = await receipt(a);
    const gone = await addMember(a.accountId, 'member');
    await mark(a, gone, r);
    await admin.query(`DELETE FROM account_members WHERE user_id = $1`, [gone]);
    await admin.query(`DELETE FROM users WHERE id = $1`, [gone]);
    expect((await row(r)).reviewed_by).toBeNull();
    const replay = await mark(a, aMember, r);
    expect(replay.created).toBe(false);
    expect(replay.reviewedBy).toBeNull();
  });

  it('the composite FK (account_id, receipt_id) rejects a cross-tenant pointer even for the superuser', async () => {
    const r = await receipt(a);
    await expect(admin.query(`INSERT INTO receipt_reviews (account_id, receipt_id, reviewed_by) VALUES ($1, $2, $3)`, [b.accountId, r, b.userId]))
      .rejects.toMatchObject({ code: PG_ERROR.FOREIGN_KEY_VIOLATION });
  });

  it('receipt_id is UNIQUE: a direct insert of a second row for the same receipt is refused even for the superuser', async () => {
    const r = await receipt(a);
    await admin.query(`INSERT INTO receipt_reviews (account_id, receipt_id, reviewed_by) VALUES ($1, $2, $3)`, [a.accountId, r, aMember]);
    await expect(admin.query(`INSERT INTO receipt_reviews (account_id, receipt_id, reviewed_by) VALUES ($1, $2, $3)`, [a.accountId, r, aMember2]))
      .rejects.toMatchObject({ code: PG_ERROR.UNIQUE_VIOLATION });
  });

  describe('countUnreviewedClass2', () => {
    // A dedicated, otherwise-untouched account: the other `it`s in this file share `a`/`b` and leave class 2 receipts of their own
    // behind, which would otherwise inflate a count scoped only by account and time.
    let c: SeedRefs;
    let cMember: string;
    beforeAll(async () => {
      c = await seedAccount(admin, randomUUID());
      cMember = await addMember(c.accountId, 'member');
    });

    it('excludes a reviewed receipt, a reversed one, a refused-reversal target, class 3, one before `since`, and another tenant\'s', async () => {
      const since = '2026-01-01T00:00:00.000Z';
      const counted = await receipt(c, { createdAt: '2026-06-01T00:00:00.000Z' });
      const reviewed = await receipt(c, { createdAt: '2026-06-01T00:00:00.000Z' });
      await mark(c, cMember, reviewed);
      const reversedOriginal = await receipt(c, { createdAt: '2026-06-01T00:00:00.000Z' });
      await receipt(c, { createdAt: '2026-06-02T00:00:00.000Z', reversesReceiptId: reversedOriginal });
      const refusedOriginal = await receipt(c, { createdAt: '2026-06-01T00:00:00.000Z' });
      await receipt(c, { createdAt: '2026-06-02T00:00:00.000Z', reversesReceiptId: refusedOriginal, chosen: 'reverse_refused' });
      await receipt(c, { cls: 'human_in_the_loop', createdAt: '2026-06-01T00:00:00.000Z' });
      await receipt(c, { createdAt: '2025-01-01T00:00:00.000Z' }); // before `since`
      await receipt(b, { createdAt: '2026-06-01T00:00:00.000Z' }); // another tenant

      expect(await count(c, since)).toBe(1);
      const ids = await withTenant(appPool, c.accountId, cMember, (cl) =>
        cl.query(`SELECT id FROM decision_receipts WHERE account_id = $1 AND class = 'human_over_the_loop' AND created_at >= $2 AND reverses_receipt_id IS NULL AND NOT EXISTS (SELECT 1 FROM receipt_reviews r WHERE r.receipt_id = decision_receipts.id) AND NOT EXISTS (SELECT 1 FROM decision_receipts rr WHERE rr.account_id = decision_receipts.account_id AND rr.reverses_receipt_id = decision_receipts.id)`, [c.accountId, since]));
      expect(ids.rows.map((r: { id: string }) => r.id)).toEqual([counted]);
    });

    it('ignores other accounts and a since in the future', async () => {
      await receipt(c, { createdAt: '2026-06-01T00:00:00.000Z' });
      const empty = await seedAccount(admin, randomUUID());
      const emptyMember = await addMember(empty.accountId, 'member');
      expect(await count(empty, '2026-01-01T00:00:00.000Z', appPool, emptyMember)).toBe(0);
      expect(await count(c, '2099-01-01T00:00:00.000Z')).toBe(0);
    });
  });

  it('findRlsViolations() returns [] after the migration', async () => {
    expect(await findRlsViolations(admin)).toEqual([]);
  });

  describe('grants', () => {
    const ROLE = 'receipt_review_definer';
    it('the role is NOLOGIN and unprivileged, has no member, is a member of nothing, and owns exactly the one function', async () => {
      const { rows } = await admin.query(`SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls FROM pg_roles WHERE rolname = $1`, [ROLE]);
      expect(rows[0]).toEqual({ rolcanlogin: false, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false });
      expect((await admin.query(`SELECT 1 FROM pg_auth_members WHERE roleid = $1::regrole OR member = $1::regrole`, [ROLE])).rowCount).toBe(0);
      const owned = await admin.query<{ sig: string }>(`SELECT p.oid::regprocedure::text AS sig FROM pg_proc p WHERE p.proowner = $1::regrole ORDER BY 1`, [ROLE]);
      expect(owned.rows.map((r) => r.sig)).toEqual(['receipt_review_mark(uuid)']);
      expect((await admin.query(`SELECT has_schema_privilege($1, 'public', 'CREATE') AS ok`, [ROLE])).rows[0].ok).toBe(false);
    });
    it('receipt_review_mark is security definer, owned by the role, search_path pinned, EXECUTE for app_user only', async () => {
      const { rows } = await admin.query(
        `SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proconfig,
                (SELECT array_agg(DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee)::text END)
                   FROM aclexplode(p.proacl) a WHERE a.grantee <> p.proowner) AS grantees
           FROM pg_proc p WHERE p.proname = 'receipt_review_mark'`,
      );
      expect(rows).toEqual([{ proname: 'receipt_review_mark', owner: 'receipt_review_definer', prosecdef: true, proconfig: ['search_path=pg_catalog, public, pg_temp'], grantees: ['app_user'] }]);
    });
    it('app_user has only SELECT on receipt_reviews; the definer reads no more of decision_receipts, account_members or accounts than it needs', async () => {
      const q = async (sql: string) => (await admin.query<{ can: boolean }>(sql)).rows[0]!.can;
      expect(await q(`SELECT has_table_privilege('app_user','public.receipt_reviews','INSERT, UPDATE, DELETE, TRUNCATE') AS can`)).toBe(false);
      expect(await q(`SELECT has_column_privilege('app_user','public.receipt_reviews','reviewed_at','SELECT') AS can`)).toBe(true);
      expect(await q(`SELECT has_any_column_privilege('platform_ops','public.receipt_reviews','SELECT, INSERT, UPDATE, REFERENCES') AS can`)).toBe(false);
      expect(await q(`SELECT has_table_privilege('platform_ops','public.receipt_reviews','SELECT, INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER') AS can`)).toBe(false);
      for (const col of ['run_id', 'work_item_id', 'decision_type', 'chosen', 'rejected_alternative', 'actor']) {
        expect(await q(`SELECT has_column_privilege('${ROLE}','public.decision_receipts','${col}','SELECT') AS can`), col).toBe(false);
      }
      expect(await q(`SELECT has_column_privilege('${ROLE}','public.decision_receipts','class','SELECT') AS can`)).toBe(true);
      expect(await q(`SELECT has_column_privilege('${ROLE}','public.account_members','role','SELECT') AS can`)).toBe(false);
      expect(await q(`SELECT has_any_column_privilege('${ROLE}','public.accounts','SELECT') AS can`)).toBe(true);
      expect(await q(`SELECT has_table_privilege('${ROLE}','public.accounts','INSERT, UPDATE, DELETE') AS can`)).toBe(false);
    });
  });
});
