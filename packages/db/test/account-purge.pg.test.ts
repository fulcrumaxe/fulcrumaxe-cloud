import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '../src/pool.js';
import { insertRunner } from './helpers/runnerFixtures.js';
import { seedAccount, type SeedRefs } from './helpers/seed.js';

/**
 * PH-3.13 H6d (migration 1185): account_purge(account), on real Postgres, called the way the reconciler calls it (the platform_ops login), so the three
 * guards that fence platform_ops are really in the path. The tests that lock the table inventory are in account-purge-inventory.pg.test.ts.
 */
const KEPT_TABLES = ['accounts', 'audit_log', 'ledger', 'stripe_webhook_events', 'platform_audit', 'staff_audit_log', 'support_access_log', 'support_grants'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('account_purge (D#454 H6d)', () => {
  let admin: Pool;
  let ops: Pool;
  let tables: string[];

  beforeAll(async () => {
    admin = createPool(process.env.DATABASE_URL!);
    ops = createPool(process.env.DATABASE_URL_PLATFORM_OPS!);
    tables = (await admin.query('SELECT unnest(account_purge_tables()) AS t')).rows.map((r) => r.t as string);
  });
  afterAll(async () => {
    await admin.end();
    await ops.end();
  });

  const user = async (c: PoolClient): Promise<string> => {
    const id = randomUUID();
    await c.query('INSERT INTO users (id, email) VALUES ($1, $2)', [id, `${id}@example.test`]);
    return id;
  };

  interface Fixture {
    a: SeedRefs;
    b: SeedRefs;
    memberOnly: string;
    shared: string;
  }
  /** Account A with data in a spread of tables, two former members (one of them also a member of B), and a second account B that must come through untouched. */
  async function fixture(due: 'past' | 'future' | 'none'): Promise<Fixture> {
    const c = await admin.connect();
    try {
      const a = await seedAccount(c, randomUUID());
      const b = await seedAccount(c, randomUUID());
      const memberOnly = await user(c);
      const shared = await user(c);
      await c.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'admin'), ($4, $3, 'member')`, [a.accountId, memberOnly, shared, b.accountId]);
      await insertRunner(c, a.accountId, a.userId);
      await c.query('INSERT INTO engine_bridge_repos (account_id, repo_id) VALUES ($1, $2)', [a.accountId, a.repoId]); // its delete trigger queues work, which the purge then empties
      await insertRunner(c, b.accountId, b.userId);
      await c.query(`INSERT INTO run_action_requests (account_id, kind, target_id, requested_by, principal_kind, request_hash) VALUES ($1, 'cancel_run', $2, 'x', 'session', 'h'), ($3, 'cancel_run', $2, 'x', 'session', 'h')`, [a.accountId, randomUUID(), b.accountId]);
      const audit = `INSERT INTO audit_log (account_id, actor, action, payload) VALUES ($1, $2, $3, $4::jsonb)`;
      const rows: [string, string, string, unknown][] = [
        [a.accountId, a.userId, 'account.delete_requested', { due_at: '2026-01-15T00:00:00Z', grace_days: 14, subscription: 'none', note: 'private note', nested: { who: a.userId } }],
        [a.accountId, shared, 'model_connection.connect', { provider: 'anthropic', actor: shared }],
        [a.accountId, 'system:billing', 'account.paused', { before_status: 'active', after_status: 'paused', by: a.userId }],
        [a.accountId, memberOnly, 'account.resumed', { before_status: 'paused', after_status: shared }],
        [b.accountId, shared, 'model_connection.connect', { provider: 'anthropic', actor: shared }],
      ];
      for (const r of rows) await c.query(audit, [r[0], r[1], r[2], JSON.stringify(r[3])]);
      if (due === 'past') await c.query(`UPDATE accounts SET deletion_requested_at = now() - interval '20 days', deletion_due_at = now() - interval '6 days' WHERE id = $1`, [a.accountId]);
      if (due === 'future') await c.query(`UPDATE accounts SET deletion_requested_at = now() - interval '1 day', deletion_due_at = now() + interval '13 days' WHERE id = $1`, [a.accountId]);
      return { a, b, memberOnly, shared };
    } finally {
      c.release();
    }
  }

  async function counts(accountId: string): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const t of [...tables, 'ledger', 'audit_log']) out[t] = (await admin.query(`SELECT count(*)::int AS n FROM public.${t} WHERE account_id = $1`, [accountId])).rows[0].n;
    return out;
  }
  const purge = async (accountId: string): Promise<string> => (await ops.query('SELECT account_purge($1::uuid) AS r', [accountId])).rows[0].r as string;
  const nonEmpty = (c: Record<string, number>): string[] => Object.entries(c).filter(([, n]) => n > 0).map(([t]) => t).sort();

  describe('nothing is deleted before the window ends, or after a cancel', () => {
    it.each([['a window still running', 'future' as const], ['no request at all (a cancelled deletion clears both stamps)', 'none' as const]])('%s', async (_label, due) => {
      const f = await fixture(due);
      const before = await counts(f.a.accountId);
      expect(await purge(f.a.accountId)).toBe('not_due');
      expect(await counts(f.a.accountId)).toEqual(before);
      const acct = (await admin.query('SELECT deleted_at, purged_at FROM accounts WHERE id = $1', [f.a.accountId])).rows[0];
      expect(acct).toEqual({ deleted_at: null, purged_at: null });
      expect((await admin.query('SELECT count(*)::int n FROM users WHERE id = ANY($1::uuid[])', [[f.a.userId, f.memberOnly, f.shared]])).rows[0].n).toBe(3);
      expect((await admin.query(`SELECT count(*)::int n FROM audit_log WHERE account_id = $1 AND action = 'account.purged'`, [f.a.accountId])).rows[0].n).toBe(0);
    });

    it('a request cancelled after the list was read: the purge re-reads the stamps under the lock and deletes nothing', async () => {
      const f = await fixture('past');
      const before = await counts(f.a.accountId);
      // What cancelAccountDeletion does to the stamps.
      await admin.query('UPDATE accounts SET deletion_requested_at = NULL, deletion_due_at = NULL, deletion_sub_cancel_set = false WHERE id = $1', [f.a.accountId]);
      expect(await purge(f.a.accountId)).toBe('not_due');
      expect(await counts(f.a.accountId)).toEqual(before);
    });

    it('an unknown account is not found, and nothing else changes', async () => {
      expect(await purge(randomUUID())).toBe('not_found');
    });
  });

  describe('a due account', () => {
    it('is emptied, its former members are removed (or kept when another account needs them), its audit rows are pseudonymised, and the named records stay', async () => {
      const f = await fixture('past');
      const { accountId } = f.a;
      const before = await counts(accountId);
      const bBefore = await counts(f.b.accountId);
      // The fixture reaches the tables that carry the guards: a runner, a live run-action request, and the account's only owner.
      expect(before.runners).toBe(1);
      expect(before.run_action_requests).toBe(1);
      expect(before.engine_bridge_repos).toBe(1);
      expect(before.repos).toBeGreaterThan(0);
      const ledgerBefore = before.ledger;
      const stripeBefore = (await admin.query('SELECT stripe_customer_id FROM accounts WHERE id = $1', [accountId])).rows[0].stripe_customer_id;

      expect(await purge(accountId)).toBe('purged');

      const after = await counts(accountId);
      expect(nonEmpty(Object.fromEntries(Object.entries(after).filter(([t]) => !KEPT_TABLES.includes(t))))).toEqual([]);
      // Kept, by name: the ledger rows, the account row with its Stripe id, audit rows.
      expect(after.ledger).toBe(ledgerBefore);
      const acct = (await admin.query('SELECT deleted_at, purged_at, stripe_customer_id, deletion_due_at FROM accounts WHERE id = $1', [accountId])).rows[0];
      expect(acct.deleted_at).not.toBeNull();
      expect(acct.purged_at).not.toBeNull();
      expect(acct.stripe_customer_id).toBe(stripeBefore);
      expect(acct.deletion_due_at).not.toBeNull();

      // Users: the owner and the member who belonged here only are gone; the one who is also a member of B stays.
      const left = (await admin.query('SELECT id FROM users WHERE id = ANY($1::uuid[])', [[f.a.userId, f.memberOnly, f.shared]])).rows.map((r) => r.id);
      expect(left).toEqual([f.shared]);

      // Audit: no real user id survives in actor or payload, one random id per user, payloads cut to the allowlist.
      const audit = (await admin.query('SELECT actor, action, payload FROM audit_log WHERE account_id = $1', [accountId])).rows as { actor: string; action: string; payload: Record<string, unknown> | null }[];
      const real = [f.a.userId, f.memberOnly, f.shared];
      const text = JSON.stringify(audit);
      for (const id of real) expect(text).not.toContain(id);
      const byAction = (a: string) => audit.find((r) => r.action === a)!;
      expect(Object.keys(byAction('account.delete_requested').payload!).sort()).toEqual(['due_at', 'grace_days', 'subscription']);
      expect(byAction('model_connection.connect').payload).toEqual({});
      expect(byAction('account.paused').payload).toEqual({ before_status: 'active', after_status: 'paused' });
      expect(byAction('account.paused').actor).toBe('system:billing');
      const ownerPseudonym = byAction('account.delete_requested').actor;
      const sharedPseudonym = byAction('model_connection.connect').actor;
      const memberPseudonym = byAction('account.resumed').actor;
      for (const p of [ownerPseudonym, sharedPseudonym, memberPseudonym]) expect(p).toMatch(UUID);
      expect(new Set([ownerPseudonym, sharedPseudonym, memberPseudonym]).size).toBe(3);
      // A user named in a kept payload value gets the same id there as in the actor column.
      expect(byAction('account.resumed').payload).toEqual({ before_status: 'paused', after_status: sharedPseudonym });
      const purged = audit.filter((r) => r.action === 'account.purged');
      expect(purged).toEqual([{ actor: 'system:account_purge', action: 'account.purged', payload: { users_removed: 2 } }]);

      // Another account is not touched: its rows, its member, its audit row with the real id.
      expect(await counts(f.b.accountId)).toEqual(bBefore);
      expect((await admin.query(`SELECT actor FROM audit_log WHERE account_id = $1 AND action = 'model_connection.connect'`, [f.b.accountId])).rows[0].actor).toBe(f.shared);
      expect((await admin.query('SELECT deleted_at, purged_at FROM accounts WHERE id = $1', [f.b.accountId])).rows[0]).toEqual({ deleted_at: null, purged_at: null });
    });

    it('the platform-side security records of the account (staff and support access) survive the purge, and a user they name keeps the user row', async () => {
      const f = await fixture('past');
      const { accountId } = f.a;
      const c = await admin.connect();
      try {
        const staff = (await c.query(`INSERT INTO platform_staff (email, display_name) VALUES ($1, 'Probe') RETURNING id`, [`staff-${randomUUID()}@example.test`])).rows[0].id as string;
        await c.query(`INSERT INTO staff_audit_log (staff_id, account_id, action, reason) VALUES ($1, $2, 'account.viewed', 'support ticket')`, [staff, accountId]);
        const grant = (await c.query(
          `INSERT INTO support_grants (account_id, grantee_kind, granted_by_user_id, expires_at) VALUES ($1, 'platform', $2, now() + interval '30 minutes') RETURNING id`,
          [accountId, f.memberOnly],
        )).rows[0].id as string;
        await c.query(`INSERT INTO support_access_log (grant_id, account_id, actor_user_id, path) VALUES ($1, $2, $3, '/x')`, [grant, accountId, f.a.userId]);
        await c.query(`INSERT INTO platform_audit (account_id, actor_user_id, action) VALUES ($1, $2, 'exposure.read')`, [accountId, f.shared]);
      } finally {
        c.release();
      }
      const kept = async () => (await Promise.all(['staff_audit_log', 'support_grants', 'support_access_log', 'platform_audit'].map(async (t) => (await admin.query(`SELECT count(*)::int n FROM ${t} WHERE account_id = $1`, [accountId])).rows[0].n as number)));
      expect(await kept()).toEqual([1, 1, 1, 1]);
      expect(await purge(accountId)).toBe('purged');
      expect(await kept()).toEqual([1, 1, 1, 1]);
      // The records name three people, so those user rows stay (a foreign key from a kept table): the purge completes, and removes nobody it cannot.
      expect((await admin.query('SELECT count(*)::int n FROM users WHERE id = ANY($1::uuid[])', [[f.a.userId, f.memberOnly, f.shared]])).rows[0].n).toBe(3);
      expect((await admin.query(`SELECT payload FROM audit_log WHERE account_id = $1 AND action = 'account.purged'`, [accountId])).rows[0].payload).toEqual({ users_removed: 0 });
    });

    it('running it again is a no-op: already_purged, and no second account.purged row', async () => {
      const f = await fixture('past');
      expect(await purge(f.a.accountId)).toBe('purged');
      const first = (await admin.query('SELECT purged_at FROM accounts WHERE id = $1', [f.a.accountId])).rows[0].purged_at as Date;
      const audit = (await counts(f.a.accountId)).audit_log;
      expect(await purge(f.a.accountId)).toBe('already_purged');
      expect((await counts(f.a.accountId)).audit_log).toBe(audit);
      expect((await admin.query('SELECT purged_at FROM accounts WHERE id = $1', [f.a.accountId])).rows[0].purged_at).toEqual(first);
    });

    it('a former member that an older row of another account still names keeps the user row, and the purge still completes', async () => {
      const f = await fixture('past');
      // memberOnly left account B once; B's old row still names them (a NO ACTION foreign key), so the user row must stay and the purge still completes.
      await admin.query(`INSERT INTO invitations (account_id, email, role, token_hash, invited_by, expires_at) VALUES ($1, $2, 'member', $3, $4, now() + interval '1 day')`, [f.b.accountId, `x-${randomUUID()}@example.test`, `h-${randomUUID()}`, f.memberOnly]);
      expect(await purge(f.a.accountId)).toBe('purged');
      const left = (await admin.query('SELECT id FROM users WHERE id = ANY($1::uuid[]) ORDER BY id', [[f.a.userId, f.memberOnly, f.shared]])).rows.map((r) => r.id).sort();
      expect(left).toEqual([f.memberOnly, f.shared].sort());
      expect((await admin.query(`SELECT payload FROM audit_log WHERE account_id = $1 AND action = 'account.purged'`, [f.a.accountId])).rows[0].payload).toEqual({ users_removed: 1 });
    });

    it('refuses an account that holds claim records (append-only evidence a kept ledger row points at), and changes nothing', async () => {
      const f = await fixture('past');
      await admin.query(`INSERT INTO claim_fundings (account_id, claim_ref, listing_ref, kind, cap_model_usd, cap_compute_usd) VALUES ($1, $2, $3, 'self', 1, 1)`, [f.a.accountId, randomUUID(), randomUUID()]);
      const before = await counts(f.a.accountId);
      await expect(purge(f.a.accountId)).rejects.toMatchObject({ code: '23001' });
      expect(await counts(f.a.accountId)).toEqual(before);
      expect((await admin.query('SELECT purged_at FROM accounts WHERE id = $1', [f.a.accountId])).rows[0].purged_at).toBeNull();
    });
  });

  describe('who can call it, and how far it reaches', () => {
    it('only platform_ops may execute it; the owner is a NOLOGIN role with no DELETE on the kept tables', async () => {
      const acl = (await admin.query(`SELECT has_function_privilege('platform_ops', 'account_purge(uuid)', 'EXECUTE') AS ops, has_function_privilege('app_user', 'account_purge(uuid)', 'EXECUTE') AS app,
                                             (SELECT rolcanlogin OR rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = 'account_purger') AS powerful,
                                             (SELECT pg_get_userbyid(proowner) FROM pg_proc WHERE proname = 'account_purge') AS owner`)).rows[0];
      expect(acl).toEqual({ ops: true, app: false, powerful: false, owner: 'account_purger' });
      for (const t of KEPT_TABLES) {
        for (const p of ['DELETE', 'TRUNCATE']) expect((await admin.query('SELECT has_table_privilege($1, $2, $3) AS h', ['account_purger', t, p])).rows[0].h, `${p} on ${t}`).toBe(false);
      }
      // audit_log: UPDATE only of the two columns the pseudonymisation rewrites.
      expect((await admin.query(`SELECT has_column_privilege('account_purger', 'audit_log', 'account_id', 'UPDATE') AS a, has_column_privilege('account_purger', 'audit_log', 'actor', 'UPDATE') AS b, has_column_privilege('account_purger', 'audit_log', 'action', 'UPDATE') AS c`)).rows[0]).toEqual({ a: false, b: true, c: false });
    });

    it('is bound to the one account the function names: as account_purger, with another account set, every purge table deletes nothing of this one', async () => {
      const f = await fixture('past');
      const c = await admin.connect();
      try {
        await c.query('BEGIN');
        await c.query('SET LOCAL ROLE account_purger');
        await c.query(`SELECT set_config('app.purge_account_id', $1, true)`, [f.b.accountId]);
        for (const t of tables) {
          const r = await c.query(`DELETE FROM public.${t} WHERE account_id = $1`, [f.a.accountId]);
          expect(r.rowCount, t).toBe(0);
        }
        // Even with no WHERE at all, the policy confines the delete to the account that is set (a leaf table, so no cascade is in the way).
        const bOwn = (await admin.query('SELECT count(*)::int n FROM invitations WHERE account_id = $1', [f.b.accountId])).rows[0].n;
        expect(bOwn).toBeGreaterThan(0);
        expect((await c.query('DELETE FROM invitations')).rowCount).toBe(bOwn);
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
      expect((await counts(f.a.accountId)).repos).toBeGreaterThan(0);
    });

    it('cannot be used to read or change another table: no INSERT or UPDATE on any purge table, and the audit update is for the account set only', async () => {
      const f = await fixture('past');
      const c = await admin.connect();
      try {
        await c.query('BEGIN');
        await c.query('SET LOCAL ROLE account_purger');
        await c.query(`SELECT set_config('app.purge_account_id', $1, true)`, [f.a.accountId]);
        await expect(c.query(`UPDATE repos SET gh_name = 'x' WHERE account_id = $1`, [f.a.accountId])).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK');
        await c.query('BEGIN');
        await c.query('SET LOCAL ROLE account_purger');
        await c.query(`SELECT set_config('app.purge_account_id', $1, true)`, [f.a.accountId]);
        const other = await c.query(`UPDATE audit_log SET payload = '{}'::jsonb WHERE account_id = $1`, [f.b.accountId]);
        expect(other.rowCount).toBe(0);
        const own = await c.query(`UPDATE audit_log SET payload = '{}'::jsonb WHERE account_id = $1`, [f.a.accountId]);
        expect(own.rowCount).toBeGreaterThan(0);
        await expect(c.query(`DELETE FROM audit_log WHERE account_id = $1`, [f.a.accountId])).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
    });
  });
});
