import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { withTenant } from '@fx/db/src/withTenant.js';
import { seedF2, type F2Fixture } from '@fx/db/test/helpers/members.js';
import { planDataWith, restorePlanData, usePlanData } from '../../core/test/assistantConversation.support.js';
import { ACCOUNT_DAY_USD, INTERVIEW_MAX_TURNS, USER_CALLS_PER_MINUTE, accountDaySpentMicroUsd, admitTurn, releaseTurn, settleTurn, startSession, type LedgerCtx } from '../src/index.js';

/**
 * PI-4b: every turn bound is decided INSIDE the charge (migration 1132), under the database's own locks, never on a snapshot the caller took. Each test below calls
 * `admitTurn` directly, so the caller-side pre-checks in `requestFollowUp` cannot be what holds the line. The races use two real connections.
 * Test rates: 7 micro-USD an input token and 13 an output token; the turn below holds 100 * 17 + 100 * 13 = 3000.
 */
const TURN = { model: 'sonnet-5', inputTokensEstimate: 100, maxOutputTokens: 100 };
const HELD = 3000;
const DAY = (paid: boolean) => (paid ? ACCOUNT_DAY_USD.paid : ACCOUNT_DAY_USD.unpaid) * 1_000_000;
const ROUNDS = 8;
/** 10 input and 10 output tokens at the test rates. */
const SETTLED = 10 * 7 + 10 * 13;

describe('interview turn bounds, inside the charge (PI-4b) [pg]', () => {
  const saved = process.env.FX_PLAN_DATA;
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let A: F2Fixture;
  let B: F2Fixture;

  const ctx = (f: F2Fixture, userId: string): LedgerCtx => ({ pool: appPool, principal: { accountId: f.accountId, userId } });
  const manifests = () => ({ id: 'prd', version: '1', sections: [] });
  async function begin(f: F2Fixture, user: string): Promise<string> {
    const s = await startSession({ ...ctx(f, user), manifests }, { manifestId: 'prd', manifestVersion: '1' });
    await admin.query('UPDATE interview_sessions SET cap_micro_usd = 2000000000 WHERE id = $1', [s.id]);
    return s.id;
  }
  const paid = async (f: F2Fixture): Promise<boolean> => (await admin.query('SELECT hosted_plan_paid FROM accounts WHERE id = $1', [f.accountId])).rows[0].hosted_plan_paid;
  const turnsOf = async (id: string) => (await admin.query('SELECT turn_count FROM interview_sessions WHERE id = $1', [id])).rows[0].turn_count as number;
  const clearInFlight = (id: string) => admin.query('UPDATE interview_sessions SET turn_in_flight_until = NULL WHERE id = $1', [id]);
  /** A settled hold of `micro` (and its turn row, `ageSeconds` old) the way an earlier turn would have left it. */
  async function past(f: F2Fixture, sessionId: string, micro: number, o: { ageSeconds?: number; seq?: number; section?: string } = {}): Promise<void> {
    const { rows } = await admin.query(
      `INSERT INTO interview_session_holds (account_id, session_id, held_micro_usd, section_id) VALUES ($1, $2, $3, $4) RETURNING hold_id`,
      [f.accountId, sessionId, micro, o.section ?? null],
    );
    await admin.query(`UPDATE interview_session_holds SET settled_at = now(), settled_micro_usd = $2 WHERE hold_id = $1`, [rows[0].hold_id, micro]);
    await admin.query(`INSERT INTO interview_turns (account_id, session_id, seq, hold_id, created_at) VALUES ($1, $2, $3, $4, now() - make_interval(secs => $5))`, [f.accountId, sessionId, o.seq ?? 1000 + Math.floor(Math.random() * 1e6), rows[0].hold_id, o.ageSeconds ?? 5]);
  }
  const ask = (f: F2Fixture, user: string, sessionId: string, sectionId?: string) => admitTurn(ctx(f, user), { sessionId, ...TURN, ...(sectionId ? { sectionId } : {}) });
  const wiped = () => admin.query('DELETE FROM interview_sessions WHERE account_id = ANY($1)', [[A.accountId, B.accountId]]);

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    A = await seedF2(admin);
    B = await seedF2(admin);
    await admin.query(`INSERT INTO account_interview_settings (account_id, members_may_start, updated_by) SELECT id, true, gen_random_uuid() FROM accounts WHERE id = ANY($1)`, [[A.accountId, B.accountId]]);
    usePlanData(planDataWith(2));
  });
  beforeEach(wiped);
  afterAll(async () => {
    await wiped();
    restorePlanData(saved);
    admin.release();
    await Promise.all([adminPool.end(), appPool.end()]);
  });

  it('the 31st call is refused by the charge itself, whatever the caller thought the count was', async () => {
    const id = await begin(A, A.m1);
    await admin.query('UPDATE interview_sessions SET turn_count = $2 WHERE id = $1', [id, INTERVIEW_MAX_TURNS]);
    expect(await ask(A, A.m1, id, 'alpha')).toEqual({ admitted: false, code: 'budget_reached' });
    expect(await turnsOf(id)).toBe(INTERVIEW_MAX_TURNS);
    await admin.query('UPDATE interview_sessions SET turn_count = $2 WHERE id = $1', [id, INTERVIEW_MAX_TURNS - 1]);
    expect((await ask(A, A.m1, id, 'alpha')).admitted).toBe(true);
    expect(await turnsOf(id)).toBe(INTERVIEW_MAX_TURNS);
  });

  it('two turns racing for the 30th call: exactly one is admitted', async () => {
    for (let i = 0; i < ROUNDS; i += 1) {
      await wiped();
      const id = await begin(A, A.m1);
      await admin.query('UPDATE interview_sessions SET turn_count = $2 WHERE id = $1', [id, INTERVIEW_MAX_TURNS - 1]);
      const [x, y] = await Promise.all([ask(A, A.m1, id, 'alpha'), ask(A, A.m1, id, 'beta')]);
      expect([x.admitted, y.admitted].filter(Boolean), `round ${i}`).toHaveLength(1);
      expect(await turnsOf(id)).toBe(INTERVIEW_MAX_TURNS);
    }
  });

  it('a section already holding a follow-up is refused in the charge; another section is not', async () => {
    const id = await begin(A, A.m1);
    await admin.query(`UPDATE interview_sessions SET followups = '{"alpha": {"status": "thin", "text": "Which?", "conflicts_with": null, "at": "2026-11-28T00:00:00Z"}}' WHERE id = $1`, [id]);
    expect(await ask(A, A.m1, id, 'alpha')).toEqual({ admitted: false, code: 'already_asked' });
    expect((await ask(A, A.m1, id, 'beta')).admitted).toBe(true);
  });

  it('a section with a turn still open is refused even when the in-flight mark has run out; a settled free one is not', async () => {
    const id = await begin(A, A.m1);
    const first = await ask(A, A.m1, id, 'alpha');
    expect(first.admitted).toBe(true);
    await clearInFlight(id);
    expect(await ask(A, A.m1, id, 'alpha')).toEqual({ admitted: false, code: 'already_asked' });
    if (first.admitted) await settleTurn(ctx(A, A.m1), { sessionId: id, holdId: first.holdId, model: TURN.model, usage: { inputTokens: 0, outputTokens: 0 } });
    // The first turn cost nothing and stored nothing: the section may be asked again.
    expect((await ask(A, A.m1, id, 'alpha')).admitted).toBe(true);
  });

  it('two turns racing for the same section: exactly one is admitted', async () => {
    for (let i = 0; i < ROUNDS; i += 1) {
      await wiped();
      const id = await begin(A, A.m1);
      const [x, y] = await Promise.all([ask(A, A.m1, id, 'alpha'), ask(A, A.m1, id, 'alpha')]);
      expect([x.admitted, y.admitted].filter(Boolean), `round ${i}`).toHaveLength(1);
    }
  });

  it("the account's day is bounded by the charge, to the micro-dollar, and its figure is what the holds say", async () => {
    const id = await begin(A, A.m1);
    const limit = DAY(await paid(A));
    await past(A, id, limit - HELD + 1);
    expect(await ask(A, A.m1, id, 'alpha')).toEqual({ admitted: false, code: 'account_day_limit' });
    await admin.query('DELETE FROM interview_session_holds WHERE session_id = $1', [id]);
    await past(A, id, limit - HELD);
    expect((await ask(A, A.m1, id, 'alpha')).admitted).toBe(true);
    expect(await accountDaySpentMicroUsd(ctx(A, A.m1))).toBe(limit);
  });

  it("two sessions of one account racing for the last of the day: exactly one is admitted", async () => {
    const limit = DAY(await paid(A));
    for (let i = 0; i < ROUNDS; i += 1) {
      await wiped();
      const one = await begin(A, A.m1);
      const two = await begin(A, A.m2);
      await past(A, one, limit - HELD);
      const [x, y] = await Promise.all([ask(A, A.m1, one, 'alpha'), ask(A, A.m2, two, 'alpha')]);
      expect([x.admitted, y.admitted].filter(Boolean), `round ${i}`).toHaveLength(1);
    }
  });

  it("the day sum counts an open hold at its worst case, a settled one at its real cost and a released one at its worst case too, and only this account's last 24 hours", async () => {
    const mine = await begin(A, A.m1);
    const theirs = await begin(B, B.m1);
    const open = await ask(A, A.m1, mine, 'alpha');
    expect(await accountDaySpentMicroUsd(ctx(A, A.m1))).toBe(HELD);
    if (open.admitted) await settleTurn(ctx(A, A.m1), { sessionId: mine, holdId: open.holdId, model: TURN.model, usage: { inputTokens: 10, outputTokens: 10 } });
    expect(await accountDaySpentMicroUsd(ctx(A, A.m1))).toBe(SETTLED);
    await past(A, mine, 5_000_000);
    await admin.query(`UPDATE interview_session_holds SET created_at = now() - interval '25 hours' WHERE session_id = $1 AND held_micro_usd = 5000000`, [mine]);
    await past(B, theirs, 7_000_000);
    expect(await accountDaySpentMicroUsd(ctx(A, A.m1))).toBe(SETTLED);
    expect(await accountDaySpentMicroUsd(ctx(B, B.m1))).toBe(7_000_000);
    await clearInFlight(mine);
    const dead = await ask(A, A.m1, mine, 'beta');
    expect(dead.admitted).toBe(true);
    await admin.query(`UPDATE interview_session_holds SET released_at = now() WHERE session_id = $1 AND settled_at IS NULL`, [mine]);
    // A hold released without a settle has an unknown cost, and unknown is never zero.
    expect(await accountDaySpentMicroUsd(ctx(A, A.m1))).toBe(SETTLED + HELD);
  });

  const sessionRow = async (id: string) => (await admin.query('SELECT spent_micro_usd::int AS spent, reserved_micro_usd::int AS reserved FROM interview_sessions WHERE id = $1', [id])).rows[0] as { spent: number; reserved: number };
  /** The state a platform kill leaves: the turn was admitted, the function died before the settle, and the hold is now past its TTL. */
  async function deadTurn(f: F2Fixture, user: string, sessionId: string, section: string) {
    const dead = await ask(f, user, sessionId, section);
    if (!dead.admitted) throw new Error('setup: the first turn must be admitted');
    await admin.query(`UPDATE interview_session_holds SET created_at = now() - interval '21 minutes' WHERE hold_id = $1`, [dead.holdId]);
    await clearInFlight(sessionId);
    return dead.holdId;
  }

  it('a hold the TTL released counts at its held worst case in the day sum and moves into the session spent, never to zero', async () => {
    const id = await begin(A, A.m1);
    await deadTurn(A, A.m1, id, 'alpha');
    expect(await accountDaySpentMicroUsd(ctx(A, A.m1))).toBe(HELD);
    // The next charge of the session releases the dead hold; its worst case stays in the day sum, and the day bound sees it.
    const next = await ask(A, A.m1, id, 'beta');
    expect(next.admitted).toBe(true);
    expect((await admin.query('SELECT count(*)::int AS n FROM interview_session_holds WHERE session_id = $1 AND released_at IS NOT NULL AND settled_at IS NULL', [id])).rows[0].n).toBe(1);
    expect(await accountDaySpentMicroUsd(ctx(A, A.m1))).toBe(2 * HELD);
    // The session keeps the dead turn in spent (not lost) and only the live hold in reserved.
    expect(await sessionRow(id)).toEqual({ spent: HELD, reserved: HELD });
  });

  it('a TTL-released turn cannot escape the day bound: its worst case still leaves less room', async () => {
    const id = await begin(A, A.m1);
    const limit = DAY(await paid(A));
    await past(A, id, limit - 2 * HELD);
    await deadTurn(A, A.m1, id, 'alpha');
    expect(await ask(A, A.m1, id, 'beta')).toMatchObject({ admitted: true });
    await clearInFlight(id);
    // limit - 2*HELD of past turns + the released HELD + the live HELD = limit: nothing more fits. Counted at zero, the released one would leave room for another.
    expect(await ask(A, A.m1, id, 'gamma')).toEqual({ admitted: false, code: 'account_day_limit' });
  });

  it('a late settle of a released hold replaces its booked worst case with the real cost, once', async () => {
    const id = await begin(A, A.m1);
    const holdId = await deadTurn(A, A.m1, id, 'alpha');
    expect((await ask(A, A.m1, id, 'beta')).admitted).toBe(true);
    expect(await sessionRow(id)).toEqual({ spent: HELD, reserved: HELD });
    const spent = await settleTurn(ctx(A, A.m1), { sessionId: id, holdId, model: TURN.model, usage: { inputTokens: 10, outputTokens: 10 } });
    expect(spent).toBe(SETTLED);
    expect(await sessionRow(id)).toEqual({ spent: SETTLED, reserved: HELD });
    expect(await accountDaySpentMicroUsd(ctx(A, A.m1))).toBe(SETTLED + HELD);
    await expect(settleTurn(ctx(A, A.m1), { sessionId: id, holdId, model: TURN.model, usage: null })).rejects.toThrow();
    expect(await sessionRow(id)).toEqual({ spent: SETTLED, reserved: HELD });
  });

  it('a free provider refusal settles at zero, not by release: it counts nothing in the day sum and in the session', async () => {
    const id = await begin(A, A.m1);
    const free = await ask(A, A.m1, id, 'alpha');
    if (!free.admitted) throw new Error('setup: the turn must be admitted');
    expect(await accountDaySpentMicroUsd(ctx(A, A.m1))).toBe(HELD);
    await releaseTurn(ctx(A, A.m1), { sessionId: id, holdId: free.holdId });
    expect(await accountDaySpentMicroUsd(ctx(A, A.m1))).toBe(0);
    expect(await sessionRow(id)).toEqual({ spent: 0, reserved: 0 });
    expect((await admin.query('SELECT released_at, settled_micro_usd::int AS s FROM interview_session_holds WHERE hold_id = $1', [free.holdId])).rows[0]).toMatchObject({ released_at: null, s: 0 });
  });

  it("the person's calls a minute are bounded by the charge; another person's, another account's and older ones do not count", async () => {
    const mine = await begin(A, A.m1);
    const other = await begin(A, A.m2);
    const foreign = await begin(B, B.m1);
    for (let i = 0; i < USER_CALLS_PER_MINUTE; i += 1) {
      await past(A, other, 0);
      await past(B, foreign, 0);
      await past(A, mine, 0, { ageSeconds: 120 });
    }
    expect((await ask(A, A.m1, mine, 'alpha')).admitted).toBe(true);
    await clearInFlight(mine);
    for (let i = 0; i < USER_CALLS_PER_MINUTE - 1; i += 1) await past(A, mine, 0);
    expect(await ask(A, A.m1, mine, 'beta')).toEqual({ admitted: false, code: 'too_many_requests' });
  });

  it('two sessions of one person racing for the last call of the minute: exactly one is admitted', async () => {
    for (let i = 0; i < ROUNDS; i += 1) {
      await wiped();
      const one = await begin(A, A.m1);
      const two = await begin(A, A.m1);
      for (let k = 0; k < USER_CALLS_PER_MINUTE - 1; k += 1) await past(A, one, 0);
      const [x, y] = await Promise.all([ask(A, A.m1, one, 'alpha'), ask(A, A.m1, two, 'alpha')]);
      expect([x.admitted, y.admitted].filter(Boolean), `round ${i}`).toHaveLength(1);
    }
  });

  /** Runs `fn` as the app login on the admin connection with row security OFF on the interview tables, then rolls everything back: what the explicit account predicates alone keep out. */
  async function withoutRowSecurity<T>(f: F2Fixture, user: string, fn: () => Promise<T>): Promise<T> {
    await admin.query('BEGIN');
    try {
      for (const t of ['interview_session_holds', 'interview_turns', 'interview_sessions']) await admin.query(`ALTER TABLE ${t} DISABLE ROW LEVEL SECURITY`);
      await admin.query('SET LOCAL SESSION AUTHORIZATION app_user');
      await admin.query(`SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)`, [f.accountId, user]);
      return await fn();
    } finally {
      await admin.query('ROLLBACK');
    }
  }

  it("another account's holds and turns stay out of the day sum and the minute count even with row security off (a person in two accounts)", async () => {
    const x = randomUUID();
    await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [x, `${x}@example.test`]);
    await admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member'), ($3, $2, 'member')", [A.accountId, x, B.accountId]);
    await admin.query(`INSERT INTO account_interview_settings (account_id, members_may_start, updated_by) VALUES ($1, true, $2) ON CONFLICT DO NOTHING`, [A.accountId, x]);
    const mine = await begin(A, x);
    const theirs = await begin(B, x);
    await past(B, theirs, 9_000_000);
    for (let i = 0; i < USER_CALLS_PER_MINUTE; i += 1) await past(B, theirs, 0);
    expect(await withoutRowSecurity(A, x, async () => Number((await admin.query('SELECT interview_account_day_spent() AS v')).rows[0].v))).toBe(0);
    const r = await withoutRowSecurity(A, x, async () => (await admin.query('SELECT * FROM interview_turn_charge($1, $2, $3)', [mine, HELD, 'alpha'])).rows[0]);
    expect(r.out_refused).toBeNull();
    expect(r.out_hold).toBeTruthy();
  });

  it('the two-argument charge of 1126 cannot skip a bound', async () => {
    const id = await begin(A, A.m1);
    await admin.query('UPDATE interview_sessions SET turn_count = $2 WHERE id = $1', [id, INTERVIEW_MAX_TURNS]);
    const r = await withTenant(appPool, A.accountId, A.m1, (c) => c.query('SELECT * FROM interview_turn_charge($1, $2)', [id, HELD]));
    expect(r.rows[0]).toEqual({ out_hold: null, out_refused: 'max_turns' });
  });

  it('settle books the real cost on the hold, once', async () => {
    const id = await begin(A, A.m1);
    const r = await ask(A, A.m1, id, 'alpha');
    if (!r.admitted) throw new Error('expected admission');
    await settleTurn(ctx(A, A.m1), { sessionId: id, holdId: r.holdId, model: TURN.model, usage: { inputTokens: 100, outputTokens: 50 } });
    const h = (await admin.query('SELECT held_micro_usd::int AS held, settled_micro_usd::int AS settled, section_id FROM interview_session_holds WHERE hold_id = $1', [r.holdId])).rows[0];
    expect(h).toEqual({ held: HELD, settled: 100 * 7 + 50 * 13, section_id: 'alpha' });
  });
});
