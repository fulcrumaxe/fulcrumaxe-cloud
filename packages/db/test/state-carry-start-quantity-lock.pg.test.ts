import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/pool.js';

const MIGRATIONS = join(__dirname, '..', 'migrations');

/** The text of the CREATE OR REPLACE of state_carry_start_issue in one migration file: from its CREATE line to the `$f$;` that closes it. */
function issuerBody(file: string): string[] {
  const lines = readFileSync(join(MIGRATIONS, file), 'utf8').split('\n');
  const from = lines.findIndex((l) => l.includes('CREATE OR REPLACE FUNCTION public.state_carry_start_issue'));
  expect(from, `${file} restates the issuer`).toBeGreaterThanOrEqual(0);
  const to = lines.findIndex((l, i) => i > from && l.trim() === '$f$;');
  expect(to, `${file} closes the issuer`).toBeGreaterThan(from);
  return lines.slice(from, to + 1);
}

/** FU-374 (migration 1140): the carry start's issuer restates 1130's body with one line more, the engine count lock, in the documented order. */
describe('state_carry_start_issue takes the engine count lock [pg]', () => {
  let pool: Pool;
  beforeAll(() => {
    pool = createPool(process.env.DATABASE_URL!);
  });
  afterAll(async () => {
    await pool.end();
  });

  it("1140 restates 1130's issuer byte for byte, apart from the lock and the comment that names it", () => {
    const before = issuerBody('1130_engine_start_version.sql');
    const after = issuerBody('1140_state_carry_start_quantity_lock.sql');
    const extra = after.filter((l) => !before.includes(l));
    expect(extra).toHaveLength(2);
    expect(extra[0]).toContain("-- Then the account's engine count lock");
    expect(extra[1]).toContain("PERFORM pg_advisory_xact_lock(hashtextextended('engine_quantity:' || p_account::text, 0));");
    expect(before.filter((l) => !after.includes(l))).toEqual([]);
    // the same sequence once the two new lines are taken out
    expect(after.filter((l) => before.includes(l))).toEqual(before);
  });

  it('1220 is the newest definition (it carries the lock and 1202\'s re-issue forward and adds the halt check): a later restate must carry all of them forward, and then moves this pin', () => {
    const restaters = readdirSync(MIGRATIONS)
      .filter((f) => f.endsWith('.sql'))
      .filter((f) => readFileSync(join(MIGRATIONS, f), 'utf8').includes('CREATE OR REPLACE FUNCTION public.state_carry_start_issue'))
      .sort();
    expect(restaters.at(-1)).toBe('1220_engine_start_halt_gate.sql'); // 1220 carries 1202's body forward with the halt check after its locks
  });

  it('the live definition takes engine_session, then engine_bridge, then engine_quantity, before it reads the carry, the placement or the plan', async () => {
    const def = (await pool.query<{ d: string }>("SELECT pg_get_functiondef('public.state_carry_start_issue(uuid, uuid, uuid, uuid, jsonb, timestamptz, timestamptz)'::regprocedure) AS d")).rows[0]!.d;
    const at = (needle: string): number => {
      const i = def.indexOf(needle);
      expect(i, needle).toBeGreaterThan(-1);
      return i;
    };
    const session = at("'engine_session:'");
    const bridge = at("'engine_bridge:'");
    const quantity = at("'engine_quantity:' || p_account::text");
    expect(session).toBeLessThan(bridge);
    expect(bridge).toBeLessThan(quantity);
    expect(quantity).toBeLessThan(at('FROM public.state_carries'));
    expect(quantity).toBeLessThan(at('FROM public.project_placements pl'));
    expect(quantity).toBeLessThan(at('engine_start_covered(p_account, p_repo)'));
    expect(def.split("'engine_quantity:'")).toHaveLength(2);
  });

  it('keeps the owner, the pinned search_path and the grants of 1130: platform_ops alone may run it', async () => {
    const r = (await pool.query(
      `SELECT p.prosecdef, p.proowner::regrole::text AS owner, p.proconfig, has_function_privilege('platform_ops', p.oid, 'EXECUTE') AS ops, has_function_privilege('app_user', p.oid, 'EXECUTE') AS app, has_function_privilege('public', p.oid, 'EXECUTE') AS pub
         FROM pg_proc p WHERE p.oid = 'public.state_carry_start_issue(uuid, uuid, uuid, uuid, jsonb, timestamptz, timestamptz)'::regprocedure`)).rows[0];
    expect(r).toEqual({ prosecdef: true, owner: 'engine_start_definer', proconfig: ['search_path=pg_catalog, public, pg_temp'], ops: true, app: false, pub: false });
  });
});
