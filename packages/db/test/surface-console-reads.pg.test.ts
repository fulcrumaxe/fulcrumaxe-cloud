import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';
import { findOpsInventoryViolations, OPS_VIEW_ALLOWLIST } from '../src/opsInventory.js';
import { PG_ERROR } from './helpers/pgErrors.js';

/** D#893 PR-11 (migration 1156): the two views and the one definer function the operator console's Surfaces page reads through. */

const VIEWS = ['ops_surface_environment', 'ops_surface_audit_recent'];

describe('surface console reads [pg]', () => {
  let pool: Pool;
  let admin: PoolClient;
  const staffIds: string[] = [];
  const accountIds: string[] = [];

  const newStaff = async (name: string, active = true): Promise<string> => {
    const id = randomUUID();
    await admin.query(`INSERT INTO platform_staff (id, email, display_name, active) VALUES ($1, $2, $3, $4)`, [id, `${id}@example.test`, name, active]);
    staffIds.push(id);
    return id;
  };
  const newAccount = async (): Promise<string> => {
    const id = randomUUID();
    await admin.query(`INSERT INTO accounts (id, plan, stripe_customer_id, status, hosted_plan_paid) VALUES ($1, 'starter', $2, 'active', true)`, [id, `cus_test_${id}`]);
    accountIds.push(id);
    return id;
  };

  /** Runs `fn` as `role` in a transaction that is always rolled back; `staff` sets app.staff_id when given. */
  const as = async <T>(role: string, staff: string | undefined, fn: (c: PoolClient) => Promise<T>): Promise<T> => {
    await admin.query('BEGIN');
    try {
      await admin.query(`SET LOCAL ROLE ${role}`);
      if (staff) await admin.query(`SELECT set_config('app.staff_id', $1, true)`, [staff]);
      return await fn(admin);
    } finally {
      await admin.query('ROLLBACK');
    }
  };
  const asConsole = <T>(staff: string | undefined, fn: (c: PoolClient) => Promise<T>) => as('ops_console', staff, fn);

  beforeAll(async () => {
    pool = createPool(process.env.DATABASE_URL!);
    admin = await pool.connect();
  });
  afterAll(async () => {
    await admin.query(`DELETE FROM accounts WHERE id = ANY($1::uuid[])`, [accountIds]);
    await admin.query(`DELETE FROM staff_audit_log WHERE staff_id = ANY($1::uuid[])`, [staffIds]);
    await admin.query(`DELETE FROM platform_staff WHERE id = ANY($1::uuid[])`, [staffIds]);
    admin.release();
    await pool.end();
  });

  describe('who can read', () => {
    it('ops_console, as an active staff member, reads both views and calls the lookup', async () => {
      const staff = await newStaff('Reader One');
      const acct = await newAccount();
      await asConsole(staff, async (c) => {
        await c.query('SELECT 1 FROM ops_surface_environment');
        await c.query('SELECT 1 FROM ops_surface_audit_recent');
        expect((await c.query('SELECT * FROM ops_surface_account_lookup($1)', [acct])).rowCount).toBe(1);
      });
    });

    it('with no staff member set, or an inactive or unknown one, every read is refused (42501) inside the database', async () => {
      const inactive = await newStaff('Gone Away', false);
      const acct = await newAccount();
      const reads = [
        ['environment view', 'SELECT * FROM ops_surface_environment', []],
        ['audit view', 'SELECT * FROM ops_surface_audit_recent', []],
        ['lookup', 'SELECT * FROM ops_surface_account_lookup($1)', [acct]],
      ] as const;
      for (const staff of [undefined, inactive, randomUUID()]) {
        for (const [label, sql, args] of reads) {
          await expect(
            asConsole(staff, (c) => c.query(sql, [...args])),
            `${label} as ${staff ?? 'nobody'}`,
          ).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
        }
      }
    });

    it('app_user, platform_ops and PUBLIC hold nothing on the views or the function', async () => {
      const staff = await newStaff('Other Role');
      const acct = await newAccount();
      for (const role of ['app_user', 'platform_ops']) {
        for (const v of VIEWS) {
          await expect(as(role, staff, (c) => c.query(`SELECT * FROM ${v}`)), `${role} ${v}`).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
        }
        await expect(as(role, staff, (c) => c.query('SELECT * FROM ops_surface_account_lookup($1)', [acct])), `${role} lookup`).rejects.toMatchObject({
          code: PG_ERROR.INSUFFICIENT_PRIVILEGE,
        });
      }
      // The read above is also blocked by EXECUTE on ops_current_staff, so the table-level grant is asserted directly.
      for (const role of ['app_user', 'platform_ops', 'partner_user']) {
        for (const v of VIEWS) {
          const { rows: priv } = await admin.query<{ p: boolean }>(`SELECT has_table_privilege($1, $2, 'SELECT') AS p`, [role, v]);
          expect(priv, `${role} ${v}`).toEqual([{ p: false }]);
        }
      }
      const { rows } = await admin.query<{ rel: string; public_select: boolean }>(
        `SELECT c.relname AS rel, has_table_privilege('public', c.oid, 'SELECT') AS public_select FROM pg_class c WHERE c.relname = ANY($1::text[]) AND c.relnamespace = 'public'::regnamespace`,
        [VIEWS],
      );
      expect(rows.map((r) => [r.rel, r.public_select]).sort()).toEqual([['ops_surface_audit_recent', false], ['ops_surface_environment', false]]);
      const fn = await admin.query<{ pub: boolean; console: boolean }>(
        `SELECT has_function_privilege('public', 'ops_surface_account_lookup(uuid)', 'EXECUTE') AS pub, has_function_privilege('ops_console', 'ops_surface_account_lookup(uuid)', 'EXECUTE') AS console`,
      );
      expect(fn.rows).toEqual([{ pub: false, console: true }]);
    });

    it('SELECT on the two views is granted to ops_console only, and the ops inventory is clean with both on the allowlist', async () => {
      expect(OPS_VIEW_ALLOWLIST).toEqual(expect.arrayContaining(VIEWS));
      expect(await findOpsInventoryViolations(admin)).toEqual([]);
      const { rows } = await admin.query<{ relname: string; grantee: string }>(`
        SELECT c.relname, pg_get_userbyid(a.grantee) AS grantee
          FROM pg_class c, aclexplode(c.relacl) a
         WHERE c.relname = ANY($1::text[]) AND c.relnamespace = 'public'::regnamespace AND a.privilege_type = 'SELECT' AND a.grantee <> c.relowner
         ORDER BY 1, 2`, [VIEWS]);
      expect(rows).toEqual([{ relname: 'ops_surface_audit_recent', grantee: 'ops_console' }, { relname: 'ops_surface_environment', grantee: 'ops_console' }]);
    });

    it('ops_console still reads none of the underlying tables', async () => {
      const staff = await newStaff('Table Reader');
      for (const t of ['surface_settings', 'account_surfaces', 'staff_audit_log', 'platform_staff', 'accounts']) {
        await expect(asConsole(staff, (c) => c.query(`SELECT * FROM ${t}`)), t).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      }
    });
  });

  describe('the columns are the minimum', () => {
    it('the views expose exactly the columns the page shows', async () => {
      const staff = await newStaff('Column Counter');
      await asConsole(staff, async (c) => {
        const cols = async (v: string) => (await c.query(`SELECT * FROM ${v} LIMIT 0`)).fields.map((f) => f.name);
        expect(await cols('ops_surface_environment')).toEqual(['surface_key', 'state', 'reason', 'changed_at', 'changed_by_name']);
        expect(await cols('ops_surface_audit_recent')).toEqual(['id', 'created_at', 'action', 'account_id', 'reason', 'staff_name', 'surface_key', 'state', 'previous']);
        expect((await c.query('SELECT * FROM ops_surface_account_lookup($1)', [randomUUID()])).fields.map((f) => f.name)).toEqual([
          'account_id', 'surface_key', 'state', 'reason', 'changed_at', 'changed_by_name',
        ]);
      });
    });

    it('ops_owner reads only the granted columns, and only surface.* rows of the audit log, and only the id of an account', async () => {
      const staff = await newStaff('Owner Probe');
      await admin.query(`INSERT INTO staff_audit_log (staff_id, action, reason) VALUES ($1, 'ops.other_thing', 'not a surface action')`, [staff]);
      await admin.query(`INSERT INTO staff_audit_log (staff_id, action, reason) VALUES ($1, 'surface.environment_set', 'a surface action')`, [staff]);
      await as('ops_owner', staff, async (c) => {
        const seen = await c.query(`SELECT action FROM staff_audit_log WHERE staff_id = $1`, [staff]);
        expect(seen.rows).toEqual([{ action: 'surface.environment_set' }]);
      });
      for (const sql of ['SELECT request_id FROM staff_audit_log', 'SELECT created_at FROM platform_staff', 'SELECT plan FROM accounts', 'SELECT stripe_customer_id FROM accounts']) {
        await expect(as('ops_owner', staff, (c) => c.query(sql)), sql).rejects.toMatchObject({ code: PG_ERROR.INSUFFICIENT_PRIVILEGE });
      }
    });
  });

  describe('what they return', () => {
    it('the environment view lists each setting with its reason and the display name of who changed it', async () => {
      const staff = await newStaff('Pat Environment');
      await asConsole(staff, async (c) => {
        await c.query(`SELECT ops_set_surface('memory', 'on', 'turning memory on for the pilot')`);
        const { rows } = await c.query(`SELECT * FROM ops_surface_environment WHERE surface_key = 'memory'`);
        expect(rows).toEqual([expect.objectContaining({ surface_key: 'memory', state: 'on', reason: 'turning memory on for the pilot', changed_by_name: 'Pat Environment' })]);
      });
    });

    it('the audit view shows surface.* rows with the staff name and the three payload keys, and no other action', async () => {
      const staff = await newStaff('Pat Audit');
      const acct = await newAccount();
      await admin.query(`INSERT INTO staff_audit_log (staff_id, action, reason) VALUES ($1, 'ops.not_a_surface', 'hidden')`, [staff]);
      await asConsole(staff, async (c) => {
        await c.query(`SELECT ops_set_surface('pipeline', 'on', 'first')`);
        await c.query(`SELECT ops_set_surface('pipeline', 'off', 'second')`);
        await c.query(`SELECT ops_set_account_surface($1, 'memory', 'on', 'beta')`, [acct]);
        const { rows } = await c.query(`SELECT * FROM ops_surface_audit_recent WHERE staff_name = 'Pat Audit' ORDER BY reason`);
        expect(rows.map((r) => [r.action, r.surface_key, r.state, r.previous, r.reason, r.account_id])).toEqual([
          ['surface.account_set', 'memory', 'on', null, 'beta', acct],
          ['surface.environment_set', 'pipeline', 'off', 'on', 'second', null],
          ['surface.environment_set', 'pipeline', 'on', null, 'first', null],
        ].sort((a, b) => String(a[4]).localeCompare(String(b[4]))));
      });
    });

    it('the audit view lists the newest row first', async () => {
      const staff = await newStaff('Pat Order');
      await admin.query(
        `INSERT INTO staff_audit_log (staff_id, action, reason, created_at) VALUES ($1, 'surface.environment_set', 'older', now() - interval '2 hours'), ($1, 'surface.environment_cleared', 'newer', now() - interval '1 hour')`,
        [staff],
      );
      await asConsole(staff, async (c) => {
        const { rows } = await c.query(`SELECT reason FROM ops_surface_audit_recent WHERE staff_name = 'Pat Order'`);
        expect(rows.map((r) => r.reason)).toEqual(['newer', 'older']);
      });
    });

    it('the audit view stops at the newest 100 rows', async () => {
      const staff = await newStaff('Pat Many');
      await admin.query(`INSERT INTO staff_audit_log (staff_id, action, reason) SELECT $1, 'surface.environment_set', 'row ' || g FROM generate_series(1, 130) g`, [staff]);
      await asConsole(staff, async (c) => {
        expect((await c.query('SELECT count(*)::int AS n FROM ops_surface_audit_recent')).rows).toEqual([{ n: 100 }]);
      });
    });

    it('the lookup answers an unknown id with nothing, and an existing account without overrides with one id-only row', async () => {
      const staff = await newStaff('Pat Lookup');
      const acct = await newAccount();
      await asConsole(staff, async (c) => {
        expect((await c.query('SELECT * FROM ops_surface_account_lookup($1)', [randomUUID()])).rows).toEqual([]);
        expect((await c.query('SELECT * FROM ops_surface_account_lookup(NULL)')).rows).toEqual([]);
        expect((await c.query('SELECT * FROM ops_surface_account_lookup($1)', [acct])).rows).toEqual([
          { account_id: acct, surface_key: null, state: null, reason: null, changed_at: null, changed_by_name: null },
        ]);
      });
    });

    it("the lookup returns that account's overrides in key order with the changer's name, and never another account's", async () => {
      const staff = await newStaff('Pat Overrides');
      const mine = await newAccount();
      const other = await newAccount();
      await asConsole(staff, async (c) => {
        await c.query(`SELECT ops_set_account_surface($1, 'sitekit', 'off', 'not yet')`, [mine]);
        await c.query(`SELECT ops_set_account_surface($1, 'memory', 'on', 'beta')`, [mine]);
        await c.query(`SELECT ops_set_account_surface($1, 'pipeline', 'on', 'someone else')`, [other]);
        const { rows } = await c.query('SELECT * FROM ops_surface_account_lookup($1)', [mine]);
        expect(rows.map((r) => [r.account_id, r.surface_key, r.state, r.reason, r.changed_by_name])).toEqual([
          [mine, 'memory', 'on', 'beta', 'Pat Overrides'],
          [mine, 'sitekit', 'off', 'not yet', 'Pat Overrides'],
        ]);
      });
    });
  });
});
