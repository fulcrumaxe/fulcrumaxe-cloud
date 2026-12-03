import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_MIGRATIONS_DIR } from '../../src/migrate.js';

/**
 * Static helpers for the repo guard tests that read the migration files
 * themselves (audit-write-allowlist-chain, wide-grant-sensitive-columns,
 * hot-table-index-guard). They look only at file text, so they stay fast and
 * need no database.
 */

export interface MigrationFile {
  /** Four-digit prefix as a number. */
  number: number;
  name: string;
  /** SQL with `--` line comments removed (string literals holding `--` are not special-cased). */
  sql: string;
}

/** Every `NNNN_name.sql` file in migrations/, in apply order. */
export function migrationFiles(dir: string = DEFAULT_MIGRATIONS_DIR): MigrationFile[] {
  return readdirSync(dir)
    .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
    .sort()
    .map((name) => ({
      number: Number(name.slice(0, 4)),
      name,
      sql: stripLineComments(readFileSync(path.join(dir, name), 'utf8')),
    }));
}

export function stripLineComments(sql: string): string {
  return sql
    .split('\n')
    .map((line) => {
      const at = line.indexOf('--');
      return at < 0 ? line : line.slice(0, at);
    })
    .join('\n');
}

/** Splits comment-free SQL into statements on `;`. Dollar-quoted bodies split too, which is fine for the keyword scans that use this. */
export function statements(sql: string): string[] {
  return sql.split(';');
}
