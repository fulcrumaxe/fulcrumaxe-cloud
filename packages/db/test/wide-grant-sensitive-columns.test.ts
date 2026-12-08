import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { createPool } from '../src/pool.js';
import { migrationFiles, type MigrationFile } from './support/migrationSql.js';

/**
 * Repo guard: a table-wide INSERT or UPDATE grant to app_user covers every
 * column the table ever gets. A migration that later ADDs a security-relevant
 * column (a token, an address, ciphertext, a retry cap, a provenance flag, a
 * "who did it" column) to such a table hands tenant SQL write access to it
 * unless that migration also swaps the table grant for a column list.
 *
 * "Security-relevant" is a name heuristic, not a proof: *_token*, *_ip*,
 * *_ipv4*, *secret*, *cipher*, *nonce*, manual_retry*, from_public and *_by.
 * Tables that really are meant to keep a wide grant on such a column go on the
 * list below with a reason, as `table.column`.
 */

const SENSITIVE_NAME = /(_token|_ip|_ipv4|secret|cipher|nonce)|^manual_retry|^from_public$|_by$/;

const WEBHOOK_SECRET_ROTATION = 'the secret-rotation route in packages/api writes the sealed previous-secret copy as the tenant user, so it needs the write; the values are ciphertext under a wrapped DEK';
const VERCEL_REFRESH_SEAL = 'the sign-in callback seals the Vercel refresh token as the tenant user (same envelope and same wide grant as the access token beside it, token_ciphertext); the values are ciphertext under a wrapped DEK';
const PARK_JOBS_OPEN = 'OPEN FINDING (PH-4.4-F1): the table-wide INSERT lets a member session write this column that the unpark definers are meant to own; fix by narrowing the INSERT grant to a column list and remove the entry';
const SETUP_RETRY_OPEN = 'OPEN FINDING (PH-4.4-F3): the DB-enforced retry cap is writable through the old table-wide UPDATE; fix by narrowing the grant and remove the entry';

/** `table.column` to a one-line reason the wide grant over it is acceptable (or the open finding it is tracked under). */
const ALLOWED_WIDE_COLUMNS: Record<string, string> = {
  'webhook_endpoints.previous_secret_ciphertext': WEBHOOK_SECRET_ROTATION,
  'webhook_endpoints.previous_secret_nonce': WEBHOOK_SECRET_ROTATION,
  'webhook_endpoints.previous_secret_wrapped_dek': WEBHOOK_SECRET_ROTATION,
  'webhook_endpoints.previous_secret_kek_version': WEBHOOK_SECRET_ROTATION,
  'webhook_endpoints.previous_secret_expires_at': WEBHOOK_SECRET_ROTATION,
  'vercel_connections.refresh_ciphertext': VERCEL_REFRESH_SEAL,
  'vercel_connections.refresh_nonce': VERCEL_REFRESH_SEAL,
  'managed_servers.kept_by':
    'the table has only a wide INSERT (updates are column-scoped, kept_by is on that list) and a CHECK ties kept_by to kept_at; NOT JUSTIFIED for insert: a member can insert a row already marked kept by any user id',
  'machine_park_jobs.new_server_ipv4': PARK_JOBS_OPEN,
  'machine_park_jobs.link_code_ciphertext': PARK_JOBS_OPEN,
  'machine_park_jobs.link_code_nonce': PARK_JOBS_OPEN,
  'machine_park_jobs.unpark_token_id': PARK_JOBS_OPEN,
  'project_drafts.from_public': 'OPEN FINDING (PH-4.4-F3): from_public is a DB-enforced control writable through the old table-wide grant; fix by narrowing the grant and remove the entry',
  'project_setups.manual_retry_at': SETUP_RETRY_OPEN,
  'project_setups.manual_retry_window_at': SETUP_RETRY_OPEN,
  'project_setups.manual_retry_count': SETUP_RETRY_OPEN,
};

interface AddedColumn {
  table: string;
  column: string;
  file: string;
}

/** Every `ALTER TABLE t ADD COLUMN c` in the migrations (a column made by CREATE TABLE is not "added later"). */
function addedColumns(files: MigrationFile[]): AddedColumn[] {
  const out: AddedColumn[] = [];
  const alter = /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:public\.)?"?(\w+)"?([^;]*)/gi;
  for (const f of files) {
    alter.lastIndex = 0;
    for (let m = alter.exec(f.sql); m; m = alter.exec(f.sql)) {
      for (const c of m[2]!.matchAll(/ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?"?(\w+)"?/gi)) {
        out.push({ table: m[1]!.toLowerCase(), column: c[1]!.toLowerCase(), file: f.name });
      }
    }
  }
  return out;
}

/** Added columns that look security-relevant, on a table in `wide`, still present, and not on the allowlist. */
function violations(added: AddedColumn[], wide: Map<string, string>, present: Set<string>, allowed: Record<string, string>): string[] {
  return added
    .filter((a) => SENSITIVE_NAME.test(a.column) && wide.has(a.table) && present.has(`${a.table}.${a.column}`) && !(`${a.table}.${a.column}` in allowed))
    .map(
      (a) =>
        `${a.file} adds ${a.table}.${a.column}, but app_user holds a table-wide ${wide.get(a.table)} grant on ${a.table}, which covers the new column. In the same migration: REVOKE ${wide.get(a.table)} ON ${a.table} FROM app_user, then GRANT back only the columns the app writes, for example GRANT ${wide.get(a.table)!.split(', ').map((c) => `${c} (<columns>)`).join(', ')} ON ${a.table} TO app_user. If tenant SQL really may write it, add '${a.table}.${a.column}' to ALLOWED_WIDE_COLUMNS in this file with a one-line reason.`,
    );
}

describe('table-wide app_user write grants and later-added sensitive columns', () => {
  let pool: Pool;
  const wide = new Map<string, string>();
  const present = new Set<string>();

  beforeAll(async () => {
    pool = createPool(process.env.DATABASE_URL!);
    const tables = await pool.query<{ relname: string; ins: boolean; upd: boolean }>(
      `SELECT c.relname::text, has_table_privilege('app_user', c.oid, 'INSERT') AS ins, has_table_privilege('app_user', c.oid, 'UPDATE') AS upd
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')`,
    );
    for (const t of tables.rows) if (t.ins || t.upd) wide.set(t.relname, t.ins && t.upd ? 'INSERT, UPDATE' : t.ins ? 'INSERT' : 'UPDATE');
    const cols = await pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name::text, column_name::text FROM information_schema.columns WHERE table_schema = 'public'`,
    );
    for (const c of cols.rows) present.add(`${c.table_name}.${c.column_name}`);
  });
  afterAll(async () => {
    await pool.end();
  });

  it('reads table-wide grants from the migrated chain (sanity)', () => {
    expect(wide.size).toBeGreaterThan(40);
    expect(wide.has('webhook_endpoints')).toBe(true);
    expect(wide.has('audit_log')).toBe(false);
  });

  it('no security-relevant column was added to a table where app_user has a table-wide INSERT or UPDATE grant, unless listed with a reason', () => {
    expect(violations(addedColumns(migrationFiles()), wide, present, ALLOWED_WIDE_COLUMNS)).toEqual([]);
  });

  it('every allowlist entry names a column that exists today and carries a real reason', () => {
    for (const [key, reason] of Object.entries(ALLOWED_WIDE_COLUMNS)) {
      expect(present.has(key), `${key} no longer exists: remove its entry`).toBe(true);
      expect(reason.trim().length, key).toBeGreaterThan(30);
    }
  });

  describe('the check itself', () => {
    const wideOf = new Map([['t', 'INSERT']]);
    const all = (cols: string[]) => new Set(cols.map((c) => `t.${c}`));

    it('matches exactly the heuristic names', () => {
      for (const name of ['api_token_hash', 'x_ip', 'public_ipv4', 'client_secret', 'link_code_ciphertext', 'row_nonce', 'manual_retry_count', 'from_public', 'kept_by']) {
        expect(SENSITIVE_NAME.test(name), name).toBe(true);
      }
      for (const name of ['name', 'status', 'ipc_mode', 'by_user', 'public_flag', 'retry_count']) expect(SENSITIVE_NAME.test(name), name).toBe(false);
    });

    it('parses single and multi-column ALTERs, with IF NOT EXISTS and schema prefixes', () => {
      const f: MigrationFile = {
        number: 9000,
        name: '9000_x.sql',
        sql: 'ALTER TABLE public.t ADD COLUMN IF NOT EXISTS a_token text, ADD COLUMN b int;\nALTER TABLE ONLY u ADD COLUMN c_secret text;',
      };
      expect(addedColumns([f])).toEqual([
        { table: 't', column: 'a_token', file: '9000_x.sql' },
        { table: 't', column: 'b', file: '9000_x.sql' },
        { table: 'u', column: 'c_secret', file: '9000_x.sql' },
      ]);
    });

    it('flags a sensitive column on a wide table, naming the fix, and ignores narrow tables, plain columns, dropped columns and listed ones', () => {
      const added: AddedColumn[] = [
        { table: 't', column: 'a_token', file: '9000_x.sql' },
        { table: 't', column: 'plain', file: '9000_x.sql' },
        { table: 'narrow', column: 'b_secret', file: '9000_x.sql' },
        { table: 't', column: 'gone_secret', file: '9000_x.sql' },
        { table: 't', column: 'ok_nonce', file: '9000_x.sql' },
      ];
      const out = violations(added, wideOf, all(['a_token', 'plain', 'ok_nonce']), { 't.ok_nonce': 'x'.repeat(40) });
      expect(out).toHaveLength(1);
      expect(out[0]).toContain('t.a_token');
      expect(out[0]).toContain('REVOKE INSERT ON t FROM app_user');
    });
  });
});
