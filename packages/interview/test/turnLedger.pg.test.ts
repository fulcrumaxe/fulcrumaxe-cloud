import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { withTenant } from '@fx/db/src/withTenant.js';
import { seedF2, type F2Fixture } from '@fx/db/test/helpers/members.js';
import { planDataWith, restorePlanData, usePlanData } from '../../core/test/assistantConversation.support.js';
import { InterviewHoldRefusedError, NotFoundError, admitTurn, releaseTurn, runMeteredTurn, settleTurn, startSession, type LedgerCtx } from '../src/index.js';

/**
 * PI-2b: the interview's turn ledger, against a real Postgres. Test rates are 7 micro-USD per input token and 13 per output token and 17 per
 * cache-write token, so the turn below (100 in, 100 out) holds ceil(100*17 + 100*13) = 3000.
 */
const TURN = { model: 'sonnet-5', inputTokensEstimate: 100, maxOutputTokens: 100 };
const HELD = 3000;

describe('interview turn ledger (PI-2b) [pg]', () => {
  const saved = process.env.FX_PLAN_DATA;
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let A: F2Fixture;
  let B: F2Fixture;

  const ctx = (f: F2Fixture, userId: string): LedgerCtx => ({ pool: appPool, principal: { accountId: f.accountId, userId } });
  const manifests = () => ({ id: 'prd', version: '1', sections: [] });
  async function begin(f: F2Fixture, user: string, capMicro = 10_000): Promise<string> {
    const s = await startSession({ ...ctx(f, user), manifests }, { manifestId: 'prd', manifestVersion: '1' });
    await admin.query('UPDATE interview_sessions SET cap_micro_usd = $2 WHERE id = $1', [s.id, capMicro]);
    return s.id;
  }
  const row = async (id: string) =>
    (await admin.query('SELECT status, cap_micro_usd::int AS cap, spent_micro_usd::int AS spent, reserved_micro_usd::int AS reserved, turn_count, turn_in_flight_until, spent_usd::float AS spent_usd FROM interview_sessions WHERE id = $1', [id])).rows[0];
  const holds = async (id: string) => (await admin.query('SELECT hold_id, held_micro_usd::int AS held, settled_at, released_at FROM interview_session_holds WHERE session_id = $1 ORDER BY created_at', [id])).rows;
  const clearInFlight = (id: string) => admin.query('UPDATE interview_sessions SET turn_in_flight_until = NULL WHERE id = $1', [id]);
  async function admit(c: LedgerCtx, sessionId: string) {
    const r = await admitTurn(c, { sessionId, ...TURN });
    if (!r.admitted) throw new Error(`expected admission, got ${r.code}`);
    return r;
  }

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    A = await seedF2(admin);
    B = await seedF2(admin);
    // These tests start sessions as plain members, so the members' switch (off by default, 1128) is on for their accounts.
    await admin.query(`INSERT INTO account_interview_settings (account_id, members_may_start, updated_by) SELECT id, true, gen_random_uuid() FROM accounts WHERE id = ANY($1)`, [[A.accountId, B.accountId]]);
    usePlanData(planDataWith(2));
  });
  // Unpaid accounts allow two live sessions a user, so each test starts clean.
  beforeEach(() => admin.query('DELETE FROM interview_sessions WHERE account_id = ANY($1)', [[A.accountId, B.accountId]]));
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    restorePlanData(saved);
    admin.release();
    await Promise.all([adminPool.end(), appPool.end()]);
  });

  describe('admission holds the worst case', () => {
    it('holds the priced worst case, counts the turn, marks it in flight and links a turn row; an unpaid account may take it', async () => {
      await admin.query('UPDATE accounts SET hosted_plan_paid = false WHERE id = $1', [A.accountId]);
      const id = await begin(A, A.m1);
      const h = await admit(ctx(A, A.m1), id);
      expect(h.heldMicroUsd).toBe(HELD);
      expect(await row(id)).toMatchObject({ reserved: HELD, spent: 0, turn_count: 1 });
      expect((await row(id)).turn_in_flight_until).not.toBeNull();
      expect(await holds(id)).toMatchObject([{ held: HELD, settled_at: null, released_at: null }]);
      expect((await admin.query('SELECT seq, hold_id, input_tokens FROM interview_turns WHERE session_id = $1', [id])).rows).toEqual([{ seq: 1, hold_id: h.holdId, input_tokens: null }]);
      await settleTurn(ctx(A, A.m1), { sessionId: id, holdId: h.holdId, model: TURN.model, usage: { inputTokens: 1, outputTokens: 1 } });
      expect((await row(id)).spent).toBe(20);
    });

    it('a model with no price makes no hold', async () => {
      const id = await begin(A, A.m1);
      expect(await admitTurn(ctx(A, A.m1), { sessionId: id, ...TURN, model: 'no-such-model' })).toEqual({ admitted: false, code: 'interview_unpriced' });
      expect(await holds(id)).toHaveLength(0);
    });

    it('a turn in flight blocks a second; once settled the next is admitted', async () => {
      const id = await begin(A, A.m1);
      const h = await admit(ctx(A, A.m1), id);
      expect(await admitTurn(ctx(A, A.m1), { sessionId: id, ...TURN })).toEqual({ admitted: false, code: 'turn_in_flight' });
      expect(await holds(id)).toHaveLength(1);
      await settleTurn(ctx(A, A.m1), { sessionId: id, holdId: h.holdId, model: TURN.model, usage: { inputTokens: 10, outputTokens: 10 } });
      expect((await row(id)).turn_in_flight_until).toBeNull();
      await admit(ctx(A, A.m1), id);
    });

    it('is refused at the cap: settled spend plus open holds plus the worst case must fit', async () => {
      const id = await begin(A, A.m1, 5000);
      await admit(ctx(A, A.m1), id);
      await clearInFlight(id);
      expect(await admitTurn(ctx(A, A.m1), { sessionId: id, ...TURN })).toEqual({ admitted: false, code: 'budget_reached' });
      expect(await row(id)).toMatchObject({ reserved: HELD, turn_count: 1 });
    });

    it('exactly at the cap is allowed; one micro-USD over is not', async () => {
      const exact = await begin(A, A.m1, HELD);
      await admit(ctx(A, A.m1), exact);
      const over = await begin(A, A.m1, HELD - 1);
      expect(await admitTurn(ctx(A, A.m1), { sessionId: over, ...TURN })).toEqual({ admitted: false, code: 'budget_reached' });
    });

    it('two turns racing for the last room: exactly one passes', async () => {
      const id = await begin(A, A.m1, 4000);
      const results = await Promise.all([admitTurn(ctx(A, A.m1), { sessionId: id, ...TURN }), admitTurn(ctx(A, A.m1), { sessionId: id, ...TURN })]);
      expect(results.filter((r) => r.admitted)).toHaveLength(1);
      expect(await holds(id)).toHaveLength(1);
      expect((await row(id)).reserved).toBe(HELD);
    });

    it('two turns racing with room for both: still exactly one (a turn is in flight)', async () => {
      const id = await begin(A, A.m1, 1_000_000);
      const results = await Promise.all([admitTurn(ctx(A, A.m1), { sessionId: id, ...TURN }), admitTurn(ctx(A, A.m1), { sessionId: id, ...TURN })]);
      expect(results.map((r) => (r.admitted ? 'in' : r.code)).sort()).toEqual(['in', 'turn_in_flight']);
      expect(await holds(id)).toHaveLength(1);
    });

    it('a session that is not active takes no turn', async () => {
      const id = await begin(A, A.m1);
      await admin.query("UPDATE interview_sessions SET status = 'abandoned' WHERE id = $1", [id]);
      expect(await admitTurn(ctx(A, A.m1), { sessionId: id, ...TURN })).toEqual({ admitted: false, code: 'session_not_active' });
      expect(await holds(id)).toHaveLength(0);
    });
  });

  describe('settling', () => {
    it('books the real cost once, frees exactly that hold, and refuses a second settle with no change', async () => {
      const id = await begin(A, A.m1);
      const h = await admit(ctx(A, A.m1), id);
      const spent = await settleTurn(ctx(A, A.m1), { sessionId: id, holdId: h.holdId, model: TURN.model, usage: { inputTokens: 50, outputTokens: 20 } });
      expect(spent).toBe(50 * 7 + 20 * 13);
      expect(await row(id)).toMatchObject({ spent: 610, reserved: 0, spent_usd: 0.00061 });
      expect((await admin.query('SELECT input_tokens, output_tokens FROM interview_turns WHERE hold_id = $1', [h.holdId])).rows[0]).toEqual({ input_tokens: 50, output_tokens: 20 });
      await expect(settleTurn(ctx(A, A.m1), { sessionId: id, holdId: h.holdId, model: TURN.model, usage: { inputTokens: 1, outputTokens: 1 } })).rejects.toBeInstanceOf(InterviewHoldRefusedError);
      await expect(releaseTurn(ctx(A, A.m1), { sessionId: id, holdId: h.holdId })).rejects.toBeInstanceOf(InterviewHoldRefusedError);
      expect(await row(id)).toMatchObject({ spent: 610, reserved: 0 });
    });

    it('a real cost above the hold is booked in full, and the next turn is refused', async () => {
      const id = await begin(A, A.m1, 10_000);
      const h = await admit(ctx(A, A.m1), id);
      await settleTurn(ctx(A, A.m1), { sessionId: id, holdId: h.holdId, model: TURN.model, usage: { inputTokens: 1000, outputTokens: 1000 } });
      expect(await row(id)).toMatchObject({ spent: 20_000, reserved: 0 });
      expect(await admitTurn(ctx(A, A.m1), { sessionId: id, ...TURN })).toEqual({ admitted: false, code: 'budget_reached' });
    });

    it('no usage books the held worst case; a release books nothing', async () => {
      const id = await begin(A, A.m1);
      const a = await admit(ctx(A, A.m1), id);
      await settleTurn(ctx(A, A.m1), { sessionId: id, holdId: a.holdId, model: TURN.model, usage: null });
      expect(await row(id)).toMatchObject({ spent: HELD, reserved: 0 });
      const b = await admit(ctx(A, A.m1), id);
      await releaseTurn(ctx(A, A.m1), { sessionId: id, holdId: b.holdId });
      expect(await row(id)).toMatchObject({ spent: HELD, reserved: 0 });
    });

    it('settles a turn whose session was finished meanwhile', async () => {
      const id = await begin(A, A.m1);
      const h = await admit(ctx(A, A.m1), id);
      await admin.query("UPDATE interview_sessions SET status = 'finished', finished_at = now() WHERE id = $1", [id]);
      expect(await settleTurn(ctx(A, A.m1), { sessionId: id, holdId: h.holdId, model: TURN.model, usage: { inputTokens: 1, outputTokens: 1 } })).toBe(20);
    });

    it('a hold of another session of the same account is refused and nothing moves', async () => {
      const one = await begin(A, A.m1);
      const two = await begin(A, A.m1);
      const h = await admit(ctx(A, A.m1), one);
      await expect(settleTurn(ctx(A, A.m1), { sessionId: two, holdId: h.holdId, model: TURN.model, usage: null })).rejects.toBeInstanceOf(InterviewHoldRefusedError);
      expect(await row(one)).toMatchObject({ spent: 0, reserved: HELD });
      expect(await row(two)).toMatchObject({ spent: 0, reserved: 0 });
    });
  });

  describe('a crashed turn', () => {
    it('is released by the next charge after the TTL, its worst case moving into spent; a late settle replaces that with its real cost once and frees nothing twice', async () => {
      const id = await begin(A, A.m1, 7000);
      const dead = await admit(ctx(A, A.m1), id);
      await admin.query("UPDATE interview_session_holds SET created_at = now() - interval '21 minutes' WHERE hold_id = $1", [dead.holdId]);
      await clearInFlight(id);
      const next = await admit(ctx(A, A.m1), id); // spent 3000 (the dead turn, cost unknown) + reserved 3000 fits under 7000
      expect((await holds(id)).map((r) => [r.released_at !== null, r.settled_at !== null])).toEqual([[true, false], [false, false]]);
      expect(await row(id)).toMatchObject({ spent: HELD, reserved: HELD, turn_count: 2 });
      await settleTurn(ctx(A, A.m1), { sessionId: id, holdId: dead.holdId, model: TURN.model, usage: { inputTokens: 10, outputTokens: 10 } });
      expect(await row(id)).toMatchObject({ spent: 200, reserved: HELD });
      expect((await row(id)).turn_in_flight_until).not.toBeNull(); // the late settle did not free the newer turn
      await expect(settleTurn(ctx(A, A.m1), { sessionId: id, holdId: dead.holdId, model: TURN.model, usage: null })).rejects.toBeInstanceOf(InterviewHoldRefusedError);
      await settleTurn(ctx(A, A.m1), { sessionId: id, holdId: next.holdId, model: TURN.model, usage: { inputTokens: 1, outputTokens: 1 } });
      expect(await row(id)).toMatchObject({ spent: 220, reserved: 0 });
    });

    it('a released turn keeps counting at its worst case against the session cap until it settles', async () => {
      const id = await begin(A, A.m1, 5000);
      await admit(ctx(A, A.m1), id);
      await admin.query("UPDATE interview_session_holds SET created_at = now() - interval '21 minutes' WHERE session_id = $1", [id]);
      await clearInFlight(id);
      // 3000 of unknown cost + 3000 more would pass 5000: the dead turn is not free room.
      expect(await admitTurn(ctx(A, A.m1), { sessionId: id, ...TURN })).toEqual({ admitted: false, code: 'budget_reached' });
      expect(await row(id)).toMatchObject({ spent: HELD, reserved: 0 });
      expect((await holds(id))[0]!.released_at).not.toBeNull();
    });

    it('an open hold younger than the TTL is not released', async () => {
      const id = await begin(A, A.m1, 5000);
      await admit(ctx(A, A.m1), id);
      await admin.query("UPDATE interview_session_holds SET created_at = now() - interval '19 minutes' WHERE session_id = $1", [id]);
      await clearInFlight(id);
      expect(await admitTurn(ctx(A, A.m1), { sessionId: id, ...TURN })).toEqual({ admitted: false, code: 'budget_reached' });
      expect((await holds(id))[0]!.released_at).toBeNull();
    });
  });

  describe('who may use it', () => {
    it('answers not-found (never a refusal) to another member, an owner, and another account; nothing is charged', async () => {
      const id = await begin(A, A.m1);
      const h = await admit(ctx(A, A.m1), id);
      for (const c of [ctx(A, A.m2), ctx(A, A.o1), ctx(B, B.m1), ctx(B, A.m1)]) {
        await expect(admitTurn(c, { sessionId: id, ...TURN })).rejects.toBeInstanceOf(NotFoundError);
        await expect(settleTurn(c, { sessionId: id, holdId: h.holdId, model: TURN.model, usage: null })).rejects.toBeInstanceOf(NotFoundError);
        await expect(releaseTurn(c, { sessionId: id, holdId: h.holdId })).rejects.toBeInstanceOf(NotFoundError);
      }
      expect(await row(id)).toMatchObject({ spent: 0, reserved: HELD, turn_count: 1 });
      expect(await holds(id)).toHaveLength(1);
    });

    it("a second account's own session is unaffected by the first's, and an account with a second session keeps each ledger apart", async () => {
      const a1 = await begin(A, A.m1);
      const a2 = await begin(A, A.m1);
      const b1 = await begin(B, B.m1);
      await admit(ctx(A, A.m1), a1);
      await admit(ctx(B, B.m1), b1);
      expect([(await row(a1)).reserved, (await row(a2)).reserved, (await row(b1)).reserved]).toEqual([HELD, 0, HELD]);
      expect((await admin.query('SELECT count(*)::int AS n FROM interview_session_holds WHERE account_id = $1 AND session_id = $2', [B.accountId, a1])).rows[0].n).toBe(0);
    });

    it("a person who belongs to two accounts cannot reach one account's session through the other", async () => {
      const x = randomUUID();
      await admin.query('INSERT INTO users (id, email) VALUES ($1, $2)', [x, `${x}@example.test`]);
      await admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member'), ($3, $2, 'member')", [A.accountId, x, B.accountId]);
      const id = await begin(A, x);
      const h = await admit(ctx(A, x), id);
      await expect(admitTurn(ctx(B, x), { sessionId: id, ...TURN })).rejects.toBeInstanceOf(NotFoundError);
      await expect(settleTurn(ctx(B, x), { sessionId: id, holdId: h.holdId, model: TURN.model, usage: null })).rejects.toBeInstanceOf(NotFoundError);
      expect(await row(id)).toMatchObject({ spent: 0, reserved: HELD, turn_count: 1 });
    });

    it('a deleted account takes no turn', async () => {
      const id = await begin(B, B.m2);
      await admin.query('UPDATE accounts SET deleted_at = now() WHERE id = $1', [B.accountId]);
      try {
        await expect(admitTurn(ctx(B, B.m2), { sessionId: id, ...TURN })).rejects.toBeInstanceOf(NotFoundError);
      } finally {
        await admin.query('UPDATE accounts SET deleted_at = NULL WHERE id = $1', [B.accountId]);
      }
      expect(await holds(id)).toHaveLength(0);
    });

    it('app_user cannot write a money column, read or write a hold, or forge a turn row; a bad id is not found', async () => {
      const id = await begin(A, A.m1);
      const h = await admit(ctx(A, A.m1), id);
      const as = <T>(fn: (c: PoolClient) => Promise<T>) => withTenant(appPool, A.accountId, A.m1, fn);
      for (const col of ['spent_micro_usd', 'reserved_micro_usd', 'cap_micro_usd']) {
        await expect(as((c) => c.query(`UPDATE interview_sessions SET ${col} = 1 WHERE id = $1`, [id]))).rejects.toMatchObject({ code: '42501' });
      }
      await expect(as((c) => c.query('SELECT hold_id FROM interview_session_holds'))).rejects.toMatchObject({ code: '42501' });
      await expect(as((c) => c.query('UPDATE interview_session_holds SET settled_at = now()'))).rejects.toMatchObject({ code: '42501' });
      await expect(as((c) => c.query('INSERT INTO interview_session_holds (account_id, session_id, held_micro_usd) VALUES ($1, $2, 0)', [A.accountId, id]))).rejects.toMatchObject({ code: '42501' });
      await expect(as((c) => c.query('INSERT INTO interview_turns (account_id, session_id, seq, hold_id) VALUES ($1, $2, 9, $3)', [A.accountId, id, h.holdId]))).rejects.toMatchObject({ code: '42501' });
      await expect(settleTurn(ctx(A, A.m1), { sessionId: id, holdId: 'not-a-uuid', model: TURN.model, usage: null })).rejects.toBeInstanceOf(InterviewHoldRefusedError);
      await expect(admitTurn(ctx(A, A.m1), { sessionId: randomUUID().replace(/.$/, 'z'), ...TURN })).rejects.toBeInstanceOf(NotFoundError);
      expect(await row(id)).toMatchObject({ spent: 0, reserved: HELD });
    });
  });

  describe('a turn row always carries a hold', () => {
    // The migration role is the only one that can write turns directly (app_user has no INSERT), so these run on the admin client.
    it('refuses a turn inserted without a hold, and refuses clearing the hold of a turn that has one', async () => {
      const id = await begin(A, A.m1);
      const h = await admit(ctx(A, A.m1), id);
      await expect(admin.query('INSERT INTO interview_turns (account_id, session_id, seq, hold_id) VALUES ($1, $2, 2, NULL)', [A.accountId, id])).rejects.toMatchObject({
        code: '23514',
        constraint: 'interview_turns_hold_required',
      });
      await expect(admin.query('UPDATE interview_turns SET hold_id = NULL WHERE session_id = $1 AND seq = 1', [id])).rejects.toMatchObject({
        code: '23514',
        constraint: 'interview_turns_hold_required',
      });
      expect((await admin.query('SELECT seq, hold_id FROM interview_turns WHERE session_id = $1', [id])).rows).toEqual([{ seq: 1, hold_id: h.holdId }]);
    });
  });

  describe('runMeteredTurn: no model call outside a hold', () => {
    const okCall = (usage: { inputTokens: number; outputTokens: number } | null) => vi.fn(async () => ({ value: 'reply', usage }));

    it('runs the call only while its hold is open, then settles that hold once at the real cost', async () => {
      const id = await begin(A, A.m1);
      let seenOpen: unknown[] = [];
      const call = vi.fn(async (hold: { holdId: string }) => {
        seenOpen = (await holds(id)).filter((r) => r.hold_id === hold.holdId && r.settled_at === null);
        return { value: 'reply', usage: { inputTokens: 10, outputTokens: 5 } };
      });
      const out = await runMeteredTurn(ctx(A, A.m1), { sessionId: id, ...TURN }, call);
      expect(out).toEqual({ ran: true, value: 'reply', spentMicroUsd: 135 });
      expect(call).toHaveBeenCalledTimes(1);
      expect(seenOpen).toHaveLength(1);
      expect((await holds(id)).map((r) => r.settled_at !== null)).toEqual([true]);
      expect(await row(id)).toMatchObject({ spent: 135, reserved: 0 });
    });

    it.each([
      ['over the cap', 100, 'budget_reached'],
      ['an unpriced model', 10_000, 'interview_unpriced'],
    ])('never runs the call %s, and leaves no hold', async (_name, cap, code) => {
      const id = await begin(A, A.m1, cap);
      const call = okCall(null);
      const model = code === 'interview_unpriced' ? 'no-such-model' : TURN.model;
      expect(await runMeteredTurn(ctx(A, A.m1), { sessionId: id, ...TURN, model }, call)).toEqual({ ran: false, code });
      expect(call).not.toHaveBeenCalled();
      expect(await holds(id)).toHaveLength(0);
    });

    it('never runs the call while another turn is in flight, or for a foreign session', async () => {
      const id = await begin(A, A.m1);
      await admit(ctx(A, A.m1), id);
      const call = okCall(null);
      expect(await runMeteredTurn(ctx(A, A.m1), { sessionId: id, ...TURN }, call)).toEqual({ ran: false, code: 'turn_in_flight' });
      await expect(runMeteredTurn(ctx(B, B.m1), { sessionId: id, ...TURN }, call)).rejects.toBeInstanceOf(NotFoundError);
      expect(call).not.toHaveBeenCalled();
    });

    it('a call that throws is settled once at the held worst case, or at zero when the provider refused it, and its error is rethrown', async () => {
      const id = await begin(A, A.m1);
      const boom = new Error('provider timeout');
      await expect(runMeteredTurn(ctx(A, A.m1), { sessionId: id, ...TURN }, async () => { throw boom; })).rejects.toBe(boom);
      expect(await row(id)).toMatchObject({ spent: HELD, reserved: 0 });
      const refused = new Error('401');
      await expect(runMeteredTurn(ctx(A, A.m1), { sessionId: id, ...TURN }, async () => { throw refused; }, () => 'free')).rejects.toBe(refused);
      expect(await row(id)).toMatchObject({ spent: HELD, reserved: 0 });
      expect((await holds(id)).map((r) => r.settled_at !== null)).toEqual([true, true]);
    });
  });
});
