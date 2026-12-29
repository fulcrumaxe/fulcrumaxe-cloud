import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '../src/pool.js';
import { seedAccount } from './helpers/seed.js';

/**
 * D#6 (migration 1246): a check's practice rows in work_items and account_wallpapers are kept out of every query by one restrictive row rule per table, not by a
 * condition in each query. So a new query needs nothing. What this file guards is every way AROUND a row rule: a role that bypasses rules, a view that runs as its
 * owner, a definer function owned by an exempt or bypassing role. A new one turns this red until somebody decides what it does with a practice row.
 */
const TABLES = ['work_items', 'account_wallpapers'];
const EXEMPT = ['account_purger', 'verify_keeper'];
/** Functions that run as a role the rule does not apply to, and read or write one of the tables: each was read for what it does with a practice row. */
const EXEMPT_FUNCTIONS = ['account_purge(uuid)', 'verify_practice_create(uuid,uuid,text,bytea)', 'verify_practice_queue(uuid,text)', 'verify_practice_remove_leftovers()', 'verify_refuse_practice_reference()', 'verify_restore(uuid)'];
/**
 * What this file does not see: a definer function owned by a role that is neither exempt nor bypassing but that calls one of the exempt functions; a definer function of
 * an exempt role is caught only when its source names a table or runs built text (EXECUTE).
 */

describe('D#6: the row rule for practice rows', () => {
  let admin: Pool;

  beforeAll(() => {
    admin = createPool(process.env.DATABASE_URL!);
  });
  afterAll(async () => {
    await admin.end();
  });

  const names = async (sql: string, values: unknown[] = []): Promise<string[]> => (await admin.query<{ n: string }>(sql, values)).rows.map((r) => r.n).sort();

  it('stands on both tables, restrictive, for every command, with the same two exempt roles', async () => {
    const { rows } = await admin.query<{ tablename: string; permissive: string; cmd: string; roles: string; qual: string; with_check: string }>(
      "SELECT tablename, permissive, cmd, roles::text AS roles, qual, with_check FROM pg_policies WHERE schemaname = 'public' AND policyname = 'verify_practice_only' ORDER BY tablename",
    );
    expect(rows.map((r) => r.tablename)).toEqual([...TABLES].sort());
    for (const r of rows) {
      expect(r).toMatchObject({ permissive: 'RESTRICTIVE', cmd: 'ALL', roles: '{public}' });
      expect(r.with_check).toBe(r.qual);
      expect(r.qual).toContain('verify_run_id IS NULL');
      expect(r.qual.match(/'[a-z_]+'::name/g)).toEqual(["'verify_keeper'::name", "'account_purger'::name"]);
    }
    expect(await names("SELECT relname AS n FROM pg_class WHERE oid = ANY ($1::regclass[]) AND relrowsecurity AND relforcerowsecurity", [TABLES])).toEqual([...TABLES].sort());
  });

  it('has no way around it: no bypassing role or member of an exempt one, no view over the tables running as its owner, no other definer function as an exempt role', async () => {
    expect(await names('SELECT rolname AS n FROM pg_roles WHERE rolbypassrls AND NOT rolsuper')).toEqual([]);
    // A member that inherits or may take the role is exempt too.
    expect(
      await names(
        `SELECT m.member::regrole::text AS n FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member
          WHERE m.roleid = ANY ($1::regrole[]) AND (m.inherit_option OR m.set_option) AND NOT r.rolsuper AND r.rolname <> current_user`,
        [EXEMPT],
      ),
    ).toEqual([]);
    // Every view that reads the tables, directly or through another view, checks the rules as its caller.
    expect(
      await names(
        `WITH RECURSIVE reads(oid) AS (
           SELECT unnest($1::regclass[])::oid
            UNION
           SELECT w.ev_class FROM reads JOIN pg_depend d ON d.refclassid = 'pg_class'::regclass AND d.refobjid = reads.oid AND d.classid = 'pg_rewrite'::regclass
             JOIN pg_rewrite w ON w.oid = d.objid)
         SELECT c.relname AS n FROM reads JOIN pg_class c ON c.oid = reads.oid
          WHERE c.relkind = 'm' OR (c.relkind = 'v' AND NOT coalesce(c.reloptions @> ARRAY['security_invoker=true'], false))`,
        [TABLES],
      ),
    ).toEqual([]);
    const definers = (who: string) =>
      names(
        `SELECT p.oid::regprocedure::text AS n FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
          WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef AND ${who} AND (p.prosrc ~* '\\m(work_items|account_wallpapers|execute)\\M' OR p.proname = 'account_purge')`,
      );
    // A definer owned by a superuser would see and write practice rows for whoever calls it.
    expect(await names(
      `SELECT p.oid::regprocedure::text AS n FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
        WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef AND (r.rolsuper OR r.rolbypassrls) AND p.prosrc ~* '\\m(work_items|account_wallpapers)\\M'`,
    )).toEqual([]);
    expect(await definers(`r.rolname IN ('${EXEMPT.join("', '")}')`)).toEqual(EXEMPT_FUNCTIONS);
  });

  it('refuses a practice item\'s id in every column that points at work_items: each such key has its check', async () => {
    const keys = await names(
      `SELECT c.conrelid::regclass::text || '.' || a.attname AS n FROM pg_constraint c
        CROSS JOIN LATERAL unnest(c.conkey, c.confkey) AS u(ck, pk)
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.ck
         JOIN pg_attribute p ON p.attrelid = c.confrelid AND p.attnum = u.pk
        WHERE c.contype = 'f' AND c.confrelid = 'public.work_items'::regclass AND p.attname = 'id' AND c.conparentid = 0`,
    );
    const checked = await names(
      `SELECT t.tgrelid::regclass::text || '.' || substr(t.tgname, 12) AS n FROM pg_trigger t
        WHERE t.tgfoid = 'verify_refuse_practice_reference()'::regprocedure AND t.tgparentid = 0 AND t.tgenabled = 'O'`,
    );
    expect(keys.length).toBeGreaterThan(20);
    expect(checked).toEqual([...new Set(keys)]);
  });

  it('asks no right of any writing role: nobody but its owner and the migration owner may execute the check, which runs as its owner', async () => {
    expect(
      await names(`SELECT p.prosecdef::text || ':' || pg_get_userbyid(p.proowner) AS n FROM pg_proc p WHERE p.oid = 'verify_refuse_practice_reference()'::regprocedure`),
    ).toEqual(['true:verify_keeper']);
    expect(
      await names(
        `SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee)::text END AS n FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
          WHERE p.oid = 'verify_refuse_practice_reference()'::regprocedure AND a.grantee <> p.proowner`,
      ),
    ).toEqual(await names('SELECT current_user::text AS n'));
  });

  describe('with rows', () => {
    let client: PoolClient;
    let accountId: string;
    let userId: string;
    let practiceId: string;
    const run = randomUUID();
    let roles: string[];

    /** What `role` sees of the account's rows in each table, inside one transaction that is rolled back. `mark`: the run a request is marked with. */
    async function seen(role: string, mark: string | undefined, withRule: boolean): Promise<string[]> {
      await client.query('BEGIN');
      try {
        if (!withRule) for (const t of TABLES) await client.query(`DROP POLICY verify_practice_only ON ${t}`);
        await client.query("SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)", [accountId, userId]);
        if (mark !== undefined) await client.query("SELECT set_config('app.verify_run_id', $1, true)", [mark]);
        const out: string[] = [];
        for (const t of TABLES) {
          const may = await client.query<{ may: boolean }>("SELECT has_table_privilege($1, $2, 'SELECT') OR has_any_column_privilege($1, $2, 'SELECT') AS may", [role, t]);
          if (!may.rows[0]!.may) continue;
          // The ids themselves where the role may read them; a role granted other columns only can do no more than count.
          const ids = (await client.query<{ may: boolean }>("SELECT has_column_privilege($1, $2, 'id', 'SELECT') AS may", [role, t])).rows[0]!.may;
          await client.query(`SET LOCAL ROLE ${role}`);
          out.push(`${t}:${(await client.query<{ n: string }>(`SELECT count(*)::text${ids ? " || ' ' || coalesce(md5(string_agg(id::text, ',' ORDER BY id)), '')" : ''} AS n FROM ${t}`)).rows[0]!.n}`);
          await client.query('RESET ROLE');
        }
        return out;
      } finally {
        await client.query('ROLLBACK');
      }
    }

    beforeAll(async () => {
      client = await admin.connect();
      accountId = randomUUID();
      const refs = await seedAccount(client, accountId);
      userId = refs.userId;
      roles = (
        await client.query<{ n: string }>(
          `SELECT r.rolname AS n FROM pg_roles r WHERE NOT r.rolsuper AND r.rolname !~ '^pg_'
              AND EXISTS (SELECT 1 FROM unnest($1::text[]) t WHERE has_table_privilege(r.oid, t, 'SELECT') OR has_any_column_privilege(r.oid, t, 'SELECT'))`,
          [TABLES],
        )
      ).rows.map((r) => r.n);
    });
    afterAll(() => client.release());

    it('leaves every role seeing exactly the rows it saw, when there is no practice row', async () => {
      expect(roles).toContain('app_user');
      expect(roles).toContain('platform_ops');
      for (const role of roles) expect(await seen(role, undefined, true), role).toEqual(await seen(role, undefined, false));
    });

    it('hides a practice row from every role without the run\'s own mark, and never an ordinary row because of a wrong mark', async () => {
      const ordinary = new Map<string, string[]>();
      for (const role of roles) ordinary.set(role, await seen(role, undefined, true));
      practiceId = (await client.query<{ id: string }>(
        "INSERT INTO work_items (account_id, repo_id, kind, provenance, title, verify_run_id) SELECT account_id, repo_id, kind, provenance, 'practice', $2 FROM work_items WHERE account_id = $1 LIMIT 1 RETURNING id",
        [accountId, run],
      )).rows[0]!.id;
      for (const mark of [undefined, '', 'not-a-uuid', randomUUID(), run.toUpperCase()]) {
        for (const role of roles.filter((r) => !EXEMPT.includes(r))) expect(await seen(role, mark, true), `${role} ${mark}`).toEqual(ordinary.get(role));
      }
      // The run's own requests see it, through the same rules as every row.
      const before = Number(ordinary.get('app_user')![0]!.split(/[: ]/)[1]);
      expect((await seen('app_user', run, true))[0]).toContain(`work_items:${before + 1} `);
      // An update that would turn a person's row into a hidden one is refused, and so is one from outside on the practice row.
      await client.query('BEGIN');
      try {
        await client.query("SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)", [accountId, userId]);
        await client.query('SET LOCAL ROLE app_user');
        expect((await client.query('UPDATE work_items SET updated_at = now() WHERE id = $1', [practiceId])).rowCount).toBe(0);
        expect((await client.query('DELETE FROM work_items WHERE id = $1', [practiceId])).rowCount).toBe(0);
        await expect(client.query("INSERT INTO work_items (account_id, kind, provenance, verify_run_id) VALUES ($1, 'issue', 'internal', $2)", [accountId, randomUUID()])).rejects.toThrow(/row-level security/);
      } finally {
        await client.query('ROLLBACK');
      }
      // A key is checked without the row rule: the check on the column refuses the id from outside the run, and takes it from inside.
      const point = async (mark: string | undefined): Promise<void> => {
        await client.query('BEGIN');
        try {
          await client.query("SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true), set_config('app.verify_run_id', $3, true)", [accountId, userId, mark ?? '']);
          await client.query('UPDATE work_items SET stack_parent_id = $1 WHERE id = (SELECT id FROM work_items WHERE account_id = $2 AND verify_run_id IS NULL LIMIT 1)', [practiceId, accountId]);
        } finally {
          await client.query('ROLLBACK');
        }
      };
      await expect(point(undefined)).rejects.toMatchObject({ code: '23503' });
      await expect(point(randomUUID())).rejects.toMatchObject({ code: '23503' });

      // Every role that may write one of those columns, read from the database, saves through the same check though it has no right on the function: firing a
      // trigger asks for none. A probe table with the trigger stands in for the tables, inside a transaction that is rolled back.
      const writers = await names(
        `SELECT DISTINCT r.rolname AS n FROM pg_constraint c
          CROSS JOIN LATERAL unnest(c.conkey, c.confkey) AS u(ck, pk)
          JOIN pg_attribute p ON p.attrelid = c.confrelid AND p.attnum = u.pk
          JOIN pg_roles r ON NOT r.rolsuper AND r.rolname !~ '^pg_' AND (has_column_privilege(r.oid, c.conrelid, u.ck, 'INSERT') OR has_column_privilege(r.oid, c.conrelid, u.ck, 'UPDATE'))
         WHERE c.contype = 'f' AND c.confrelid = 'public.work_items'::regclass AND p.attname = 'id'`,
      );
      expect(writers).toContain('app_user');
      expect(writers).toContain('platform_ops');
      await client.query('BEGIN');
      try {
        await client.query('CREATE TABLE fx_probe (work_item_id uuid)');
        await client.query("CREATE TRIGGER verify_ref_work_item_id BEFORE INSERT ON fx_probe FOR EACH ROW WHEN (NEW.work_item_id IS NOT NULL AND current_user NOT IN ('verify_keeper', 'account_purger')) EXECUTE FUNCTION verify_refuse_practice_reference('work_item_id')");
        for (const role of writers) {
          await client.query(`GRANT INSERT ON fx_probe TO ${role}`);
          await client.query(`SET LOCAL ROLE ${role}`);
          await client.query('INSERT INTO fx_probe VALUES ($1)', [randomUUID()]);
          if (!EXEMPT.includes(role)) {
            await client.query('SAVEPOINT held');
            await expect(client.query('INSERT INTO fx_probe VALUES ($1)', [practiceId]), role).rejects.toMatchObject({ code: '23503' });
            await client.query('ROLLBACK TO SAVEPOINT held');
          }
          await client.query('RESET ROLE');
        }
      } finally {
        await client.query('ROLLBACK');
      }
    });
  });
});
