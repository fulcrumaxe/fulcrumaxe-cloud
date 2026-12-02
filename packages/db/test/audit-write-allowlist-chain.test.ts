import { describe, expect, it } from 'vitest';
import { migrationFiles, type MigrationFile } from './support/migrationSql.js';

/**
 * Repo guard: every migration that redefines an `audit_write*` function keeps
 * that function's action allowlist a superset of the previous definition's.
 *
 * audit-write-engine-actions.test.ts pins named pairs (1008 to 1133). This one
 * walks the whole chain in file order for every `audit_write*` function, so a
 * restate in migration 1150 or 2000 that drops an action is caught without
 * anyone adding a pair. Silently dropping an action makes every caller that
 * still sends it fail at runtime with `action is not on the allowlist`.
 */

const FUNCTION_START = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:public\.)?(audit_write\w*)\s*\(/gi;

/** Allowlist literals of the `p_action = ANY (ARRAY[...])` form inside the dollar-quoted body that follows `from`. */
function bodyOf(sql: string, from: number): string | null {
  const open = /\$(\w*)\$/.exec(sql.slice(from));
  if (!open) return null;
  const bodyStart = from + open.index + open[0].length;
  const close = sql.indexOf(open[0], bodyStart);
  return close < 0 ? null : sql.slice(bodyStart, close);
}

interface Definition {
  fn: string;
  file: string;
  /** null when the body has no `ANY (ARRAY[...])` allowlist at all. */
  actions: string[] | null;
}

function auditWriteDefinitions(files: MigrationFile[]): Definition[] {
  const out: Definition[] = [];
  for (const f of files) {
    FUNCTION_START.lastIndex = 0;
    for (let m = FUNCTION_START.exec(f.sql); m; m = FUNCTION_START.exec(f.sql)) {
      const body = bodyOf(f.sql, m.index + m[0].length);
      const list = body === null ? null : /ANY\s*\(\s*ARRAY\s*\[([\s\S]*?)\]\s*\)/.exec(body);
      out.push({ fn: m[1]!.toLowerCase(), file: f.name, actions: list ? [...list[1]!.matchAll(/'([^']*)'/g)].map((x) => x[1]!) : null });
    }
  }
  return out;
}

/** One line per broken link of every chain; an empty array means every restate keeps what the one before it accepted. */
function allowlistChainViolations(defs: Definition[]): string[] {
  const problems: string[] = [];
  const last = new Map<string, Definition>();
  for (const d of defs) {
    const prev = last.get(d.fn);
    if (prev?.actions) {
      if (!d.actions) {
        problems.push(
          `${d.file} redefines ${d.fn}() without a parsable \`p_action = ANY (ARRAY['...'])\` allowlist, but ${prev.file} had one. Keep the allowlist in that exact form, carrying every action of ${prev.file} forward, so this guard can read it.`,
        );
      } else {
        const now = new Set(d.actions);
        const dropped = prev.actions.filter((a) => !now.has(a));
        if (dropped.length > 0) {
          problems.push(
            `${d.file} redefines ${d.fn}() and drops ${dropped.map((a) => `'${a}'`).join(', ')} that ${prev.file} accepted. Add them back to the ARRAY (copy the full list from the latest definition, then append your new actions). A caller still sending a dropped action fails at runtime.`,
          );
        }
      }
    }
    if (d.actions || !prev) last.set(d.fn, d);
    else last.set(d.fn, prev);
  }
  return problems;
}

describe('audit_write* allowlists only grow across migrations', () => {
  const defs = auditWriteDefinitions(migrationFiles());

  it('finds the audit_write chain it is meant to guard (parser sanity)', () => {
    const chain = defs.filter((d) => d.fn === 'audit_write' && d.actions);
    expect(chain.length).toBeGreaterThan(15);
    expect(chain[0]!.file).toBe('0008_audit_log_append_only.sql');
    expect(chain.at(-1)!.actions!.length).toBeGreaterThan(60);
    expect(chain.at(-1)!.actions).toContain('engine_halt.set');
  });

  it('every restate of every audit_write* function is a superset of the definition before it', () => {
    expect(allowlistChainViolations(defs)).toEqual([]);
  });

  describe('the check itself', () => {
    const def = (fn: string, file: string, actions: string[] | null): Definition => ({ fn, file, actions });

    it('refuses a restate that drops an action, naming the action and both files', () => {
      const out = allowlistChainViolations([def('audit_write', '2001_a.sql', ['a', 'b']), def('audit_write', '2002_b.sql', ['a'])]);
      expect(out).toHaveLength(1);
      expect(out[0]).toContain("'b'");
      expect(out[0]).toContain('2002_b.sql');
      expect(out[0]).toContain('2001_a.sql');
    });

    it('refuses a restate whose allowlist can no longer be parsed', () => {
      expect(allowlistChainViolations([def('audit_write', '2001_a.sql', ['a']), def('audit_write', '2002_b.sql', null)])).toHaveLength(1);
    });

    it('compares each restate against the nearest earlier parsable one and keeps functions apart', () => {
      const out = allowlistChainViolations([
        def('audit_write', '2001_a.sql', ['a', 'b']),
        def('audit_write_other', '2002_x.sql', ['z']),
        def('audit_write', '2003_c.sql', ['a', 'b', 'c']),
        def('audit_write_other', '2004_y.sql', ['z', 'y']),
      ]);
      expect(out).toEqual([]);
    });
  });
});
