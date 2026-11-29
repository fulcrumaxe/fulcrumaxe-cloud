import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { worstCaseMicroUsd } from '@fx/core/src/assistant/conversations.js';
import { insertApiToken } from '@fx/core/src/tokens/service.js';
import { inputTokensUpperBound } from '@fx/interview';
import { pricedModelOf } from '@fx/model-call';
import { FakeProvider } from '../../model-call/test/helpers/fakeProvider.js';
import { synthetic } from '../../interview/test/fixtures/syntheticManifest.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { assistantDeps } from '../src/routes/assistant.js';
import { interviewTurnDeps } from '../src/routes/interview-turn.js';
import { generateToken } from '../src/tokens/format.js';
import { hashToken } from '../src/tokens/resolve.js';
import { captureReports } from './helpers/captureReports.js';
import { fakeKey, planData, startWorld, usePlanData, type Person } from './helpers/assistantWorld.js';

const A1 = 'We sell handmade candles to small shops, and they reorder every month.';
const A2 = 'The shops are run by one or two people and they hate invoicing software.';
const reply = (o: { status?: string; follow_up?: string | null; conflicts_with?: string | null } = {}, usage = { prompt_tokens: 1000, completion_tokens: 200 }) => ({
  choices: [{ message: { content: JSON.stringify({ status: o.status ?? 'thin', follow_up: o.follow_up === undefined ? 'Which shops, exactly?' : o.follow_up, conflicts_with: o.conflicts_with ?? null }) } }],
  usage,
});
const SETTLED = 1000 * 7 + 200 * 13;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

/** D#291 PI-4b: the interview's follow-up route through the real dispatcher, real Postgres and a loopback provider (no model, no network beyond 127.0.0.1). */
describe('interview follow-up route [pg]', () => {
  let world: Awaited<ReturnType<typeof startWorld>>;
  let dir: string;
  const fake = new FakeProvider();
  /** What the database showed at the moment each provider request arrived. */
  const during: Array<{ open: number; spentRows: number }> = [];

  const call = async (who: Person | { bearer: string } | null, method: string, p: string, body?: unknown) => {
    const h = new Headers();
    if (who && 'cookie' in who) h.set('cookie', who.cookie);
    if (who && 'bearer' in who) h.set('authorization', `Bearer ${who.bearer}`);
    if (body !== undefined) h.set('content-type', 'application/json');
    const res = await handleApiRequest(new Request(`http://localhost/api/v1${p}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), world.app, world.ops, ROUTES);
    return { status: res.status, json: (await res.json().catch(() => ({}))) as Json };
  };
  const open = async (p: Person, o: { answers?: string[] } = {}): Promise<{ id: string; rev: number }> => {
    const s = await call(p, 'POST', '/interview-sessions', { manifest_id: 'prd', manifest_version: '1', repo_id: p.repoId });
    expect(s.status).toBe(201);
    let rev = s.json.rev as number;
    for (const [i, t] of (o.answers ?? [A1, A2]).entries()) {
      const a = await call(p, 'POST', `/interview-sessions/${s.json.id}/answer`, { rev, section_id: 'alpha', question_id: ['alpha_one', 'alpha_two'][i], text: t });
      expect(a.status).toBe(200);
      rev = a.json.rev;
    }
    return { id: s.json.id as string, rev };
  };
  const ask = (p: Person | { bearer: string } | null, id: string, rev: number, section = 'alpha') => call(p, 'POST', `/interview-sessions/${id}/follow-up`, { rev, section_id: section });
  const holds = async (id: string) => Number((await world.admin.query('SELECT count(*) AS n FROM interview_session_holds WHERE session_id = $1', [id])).rows[0].n);
  const sess = async (id: string) => (await world.admin.query('SELECT followups, rev, spent_micro_usd::int AS spent, reserved_micro_usd::int AS reserved, turn_count FROM interview_sessions WHERE id = $1', [id])).rows[0];
  const calls = () => fake.seen.length;

  beforeAll(async () => {
    world = await startWorld();
    await fake.start();
    dir = mkdtempSync(path.join(tmpdir(), 'fx-interview-turn-'));
    writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify([synthetic]));
    process.env.FX_INTERVIEW_MANIFESTS_FILE = path.join(dir, 'bundle.json');
    const real = fake.fetchImpl();
    interviewTurnDeps.kek = assistantDeps.kek;
    interviewTurnDeps.platformOpsPool = world.ops;
    interviewTurnDeps.fetchImpl = (async (...a: Parameters<typeof fetch>) => {
      // Recorded before the request leaves: a call may only run under an open hold.
      const open = Number((await world.admin.query('SELECT count(*) AS n FROM interview_session_holds WHERE settled_at IS NULL AND released_at IS NULL')).rows[0].n);
      during.push({ open, spentRows: 0 });
      return real(...a);
    }) as typeof fetch;
  });
  afterAll(async () => {
    delete interviewTurnDeps.kek;
    delete interviewTurnDeps.fetchImpl;
    delete interviewTurnDeps.platformOpsPool;
    delete process.env.FX_INTERVIEW_MANIFESTS_FILE;
    usePlanData(undefined);
    rmSync(dir, { recursive: true, force: true });
    await fake.stop();
    await world.stop();
  });
  afterEach(() => {
    fake.seen.length = 0;
    fake.requestedHosts.length = 0;
    during.length = 0;
    vi.restoreAllMocks();
  });
  const priced = () => usePlanData(planData({ cap: null }));

  it('asks once under an open hold, with thinking off, stores the follow-up at the rev, and bills the real cost', async () => {
    priced();
    const p = await world.person();
    const s = await open(p);
    fake.reply(reply());
    const r = await ask(p, s.id, s.rev);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ outcome: 'followup', follow_up: { status: 'thin', text: 'Which shops, exactly?', conflicts_with: null }, spent_micro_usd: SETTLED, thin_question_ids: [], reason: null });
    expect(calls()).toBe(1);
    expect(during).toEqual([{ open: 1, spentRows: 0 }]);
    const sent = JSON.parse(fake.seen[0]!.body) as Json;
    expect(sent.reasoning).toEqual({ enabled: false });
    expect(fake.seen[0]!.path).toBe('/v1/chat/completions');
    const row = await sess(s.id);
    expect(row.followups.alpha).toMatchObject({ status: 'thin', text: 'Which shops, exactly?' });
    expect(r.json.rev).toBe(row.rev);
    expect(row.rev).toBe(s.rev + 1);
    expect(row).toMatchObject({ spent: SETTLED, reserved: 0, turn_count: 1 });
    // The model's wording is never in an answer (and so never in the PRD body).
    expect((await call(p, 'GET', `/interview-sessions/${s.id}`)).json.answers.alpha.alpha_one.text).toBe(A1);
    // A second ask of the same section is told so, and calls nothing.
    const again = await ask(p, s.id, row.rev);
    expect(again.json).toMatchObject({ outcome: 'skipped', reason: 'already_asked', follow_up: null });
    expect(calls()).toBe(1);
  });

  it('the hold is priced as the model that is called: one source for both', async () => {
    priced();
    const p = await world.person();
    const s = await open(p);
    fake.reply(reply({ status: 'ok', follow_up: null }));
    const r = await ask(p, s.id, s.rev);
    expect(r.json).toMatchObject({ outcome: 'checked', follow_up: null });
    const sent = JSON.parse(fake.seen[0]!.body) as { model: string; messages: Array<{ role: string; content: string }>; max_tokens: number };
    const key = pricedModelOf('ai_gateway', sent.model);
    expect(key).toBe('sonnet-5.5');
    const [system, ...rest] = sent.messages;
    const expected = worstCaseMicroUsd(key!, inputTokensUpperBound({ system: system!.content, messages: rest }), sent.max_tokens);
    const held = Number((await world.admin.query('SELECT held_micro_usd FROM interview_session_holds WHERE session_id = $1', [s.id])).rows[0].held_micro_usd);
    expect(held).toBe(expected);
    // An "ok" check stores nothing, so the section may be checked again after the answers change.
    expect((await sess(s.id)).followups).toEqual({});
  });

  it('answers 401 with no credential and 403 to a token, and a token makes no call and takes no hold', async () => {
    priced();
    const p = await world.person();
    const s = await open(p);
    const plaintext = generateToken();
    await insertApiToken(world.app, { accountId: p.accountId, createdBy: p.userId, tokenHash: hashToken(plaintext), displayHint: 'fxat_...test', scopes: ['read', 'work_items:write'], expiresAt: new Date(Date.now() + 86_400_000) });
    expect((await ask(null, s.id, s.rev)).status).toBe(401);
    expect((await ask({ bearer: plaintext }, s.id, s.rev)).status).toBe(403);
    expect(calls()).toBe(0);
    expect(await holds(s.id)).toBe(0);
  });

  it("is the caller's own interview only: another member's, another account's and an unknown one are all 404, with no call and no hold", async () => {
    priced();
    const p = await world.person();
    const other = await world.person();
    const colleague = await world.addMember(p, 'admin');
    const s = await open(p);
    for (const who of [colleague, other]) {
      const r = await ask(who, s.id, s.rev);
      expect([r.status, r.json.error?.code], who.userId).toEqual([404, 'not_found']);
    }
    expect((await ask(p, randomUUID(), 1)).status).toBe(404);
    expect(calls()).toBe(0);
    expect(await holds(s.id)).toBe(0);
    expect((await sess(s.id)).followups).toEqual({});
  });

  it('a stale rev is 409 before any spend; a closed interview is 409 session_not_active', async () => {
    priced();
    const p = await world.person();
    const s = await open(p);
    const stale = await ask(p, s.id, s.rev - 1);
    expect([stale.status, stale.json.error.code, stale.json.data]).toEqual([409, 'stale_rev', { current_rev: s.rev }]);
    expect(await holds(s.id)).toBe(0);
    const closed = await call(p, 'POST', `/interview-sessions/${s.id}/abandon`, { rev: s.rev });
    const r = await ask(p, s.id, closed.json.rev);
    expect([r.status, r.json.error.code]).toEqual([409, 'session_not_active']);
    expect(calls()).toBe(0);
  });

  it('a session that moves during the call keeps no follow-up, is billed what it used, and says stale_rev', async () => {
    priced();
    const p = await world.person();
    const s = await open(p);
    fake.reply(reply());
    const inner = interviewTurnDeps.fetchImpl!;
    interviewTurnDeps.fetchImpl = (async (...a: Parameters<typeof fetch>) => {
      await call(p, 'POST', `/interview-sessions/${s.id}/skip`, { rev: s.rev, section_id: 'beta', question_id: 'beta_one' });
      return inner(...a);
    }) as typeof fetch;
    try {
      const r = await ask(p, s.id, s.rev);
      expect([r.status, r.json.error.code]).toEqual([409, 'stale_rev']);
    } finally {
      interviewTurnDeps.fetchImpl = inner;
    }
    const row = await sess(s.id);
    expect(row.followups).toEqual({});
    expect(row).toMatchObject({ spent: SETTLED, reserved: 0 });
  });

  it('too-thin answers are marked with no model call; an unknown section is 422; no key is a plain skip', async () => {
    priced();
    const p = await world.person();
    const thin = await open(p, { answers: ['idk', 'tbd'] });
    expect((await ask(p, thin.id, thin.rev)).json).toMatchObject({ outcome: 'thin', thin_question_ids: ['alpha_one', 'alpha_two'] });
    const s = await open(await world.person());
    const bad = await ask(p, thin.id, thin.rev, 'omega');
    expect([bad.status, bad.json.error.code, bad.json.details]).toEqual([422, 'invalid_input', [{ path: 'section_id', code: 'unknown_section' }]]);
    const keyless = await world.person({ provider: null });
    const k = await open(keyless);
    expect((await ask(keyless, k.id, k.rev)).json).toMatchObject({ outcome: 'skipped', reason: 'no_key' });
    expect(calls()).toBe(0);
    expect(await holds(thin.id)).toBe(0);
    expect(await holds(k.id)).toBe(0);
    expect(s.id).toBeTruthy();
  });

  it('refuses before any call, in plain words: the interview cap, a turn in flight, an unpriced model, the account day and the minute', async () => {
    priced();
    const p = await world.person();
    const s = await open(p);
    const words = (r: { json: Json }) => r.json.error.message as string;
    await world.admin.query('UPDATE interview_sessions SET cap_micro_usd = 10 WHERE id = $1', [s.id]);
    const cap = await ask(p, s.id, s.rev);
    expect([cap.status, cap.json.error.code]).toEqual([409, 'budget_reached']);
    expect(words(cap)).toMatch(/Finish with what you have/);
    await world.admin.query('UPDATE interview_sessions SET cap_micro_usd = 2000000, turn_in_flight_until = now() + interval \'30 seconds\' WHERE id = $1', [s.id]);
    expect([(await ask(p, s.id, s.rev)).status, (await ask(p, s.id, s.rev)).json.error.code]).toEqual([409, 'turn_in_flight']);
    await world.admin.query('UPDATE interview_sessions SET turn_in_flight_until = NULL WHERE id = $1', [s.id]);

    const paid = (await world.admin.query('SELECT hosted_plan_paid FROM accounts WHERE id = $1', [p.accountId])).rows[0].hosted_plan_paid as boolean;
    await world.admin.query(`INSERT INTO interview_session_holds (account_id, session_id, held_micro_usd, settled_at, settled_micro_usd) VALUES ($1, $2, 1, now(), $3)`, [p.accountId, s.id, (paid ? 40 : 10) * 1_000_000]);
    const day = await ask(p, s.id, s.rev);
    expect([day.status, day.json.error.code]).toEqual([429, 'account_day_limit']);
    expect(words(day)).toMatch(/used today's interview help/);
    await world.admin.query('DELETE FROM interview_session_holds WHERE session_id = $1', [s.id]);

    await world.admin.query(`INSERT INTO interview_session_holds (account_id, session_id, held_micro_usd, settled_at, settled_micro_usd) SELECT $1, $2, 0, now(), 0 FROM generate_series(1, 10)`, [p.accountId, s.id]);
    await world.admin.query(`INSERT INTO interview_turns (account_id, session_id, seq, hold_id) SELECT $1, $2, 100 + row_number() OVER (), hold_id FROM interview_session_holds WHERE session_id = $2`, [p.accountId, s.id]);
    const fast = await ask(p, s.id, s.rev);
    expect([fast.status, fast.json.error.code]).toEqual([429, 'too_many_requests']);
    expect(words(fast)).toMatch(/going a little fast/);
    await world.admin.query('DELETE FROM interview_session_holds WHERE session_id = $1', [s.id]);

    usePlanData(planData({ cap: null, priced: false }));
    const unpriced = await ask(p, s.id, s.rev);
    expect([unpriced.status, unpriced.json.error.code]).toEqual([409, 'interview_unpriced']);
    priced();
    expect(calls()).toBe(0);
  });

  it('an empty reply is 502 empty_reply and billed at what it used; a refused key is a plain 502 that holds nothing back', async () => {
    priced();
    const p = await world.person();
    const s = await open(p);
    fake.reply({ choices: [{ message: { content: '' } }], usage: { prompt_tokens: 1000, completion_tokens: 200 } });
    const empty = await ask(p, s.id, s.rev);
    expect([empty.status, empty.json.error.code]).toEqual([502, 'empty_reply']);
    expect(await sess(s.id)).toMatchObject({ spent: SETTLED, reserved: 0 });
    expect((await sess(s.id)).followups).toEqual({});
    fake.reply({ error: { message: 'bad key' } }, 401);
    const refused = await ask(p, s.id, s.rev);
    expect([refused.status, refused.json.error.code, refused.json.data]).toEqual([502, 'interview_model_unavailable', { reason: 'key_rejected' }]);
    expect(refused.json.error.message).toMatch(/refused your key/);
    expect(await sess(s.id)).toMatchObject({ spent: SETTLED, reserved: 0 });
  });

  it('logs neither the prompt, the answers nor the key, even when the provider echoes them back', async () => {
    priced();
    const reports = captureReports();
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
    const p = await world.person({ tag: 'logcheck' });
    const s = await open(p);
    fake.reply({ error: { message: `echo ${p.key} ${A1} You help a person write a short product requirements document` } }, 500);
    const r = await ask(p, s.id, s.rev);
    expect(r.status).toBe(502);
    const seen = [reports.everything(), JSON.stringify(r.json), ...spies.flatMap((x) => x.mock.calls.map((c) => JSON.stringify(c)))].join('\n');
    for (const secret of [p.key, fakeKey('logcheck'), A1, A2, 'You help a person write']) expect(seen, secret).not.toContain(secret);
  });
});
