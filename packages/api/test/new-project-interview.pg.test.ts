import { forgeIntake } from "@fx/db/src/forgeIntake.js";
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { seedF2, type F2Fixture } from '@fx/db/test/helpers/members.js';
import { insertRunner } from '@fx/db/test/helpers/runnerFixtures.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { engineSettingsDeps } from '../src/routes/engine.js';
import { classify, type Facts } from '../src/routes/new-project-interview.js';
import { synthetic } from '../../interview/test/fixtures/syntheticManifest.js';

// These cases are about what the engine does; with nothing new taken (forgeIntake.ts) most could not begin.
forgeIntake.open = true;

type Vis = 'private' | 'public' | 'unknown';
type Newness = 'new' | 'existing' | 'unknown';
interface Res { status: number; json: { error?: { code: string; message: string }; data?: Record<string, unknown>; setup_id?: string; session?: { id: string; setup_id: string | null; status: string; rev: number }; project_draft_id?: string } }

/** D#291 FU-383 [pg]: Start for a new project, through the real dispatcher, the real confirm and the real definers. GitHub's visibility is the one stubbed port. */
describe('new project interview [pg]', () => {
  let adminPool: Pool, appPool: Pool, opsPool: Pool, admin: PoolClient, dir: string;
  let vis: Vis = 'private';
  let newness: Newness = 'new'; // GitHub's answer to "does this repo have a commit" (PH-4.9-F3); the picker creates repos empty
  let seq = 9_300_000 + Math.floor(Math.random() * 100_000);
  const accounts: F2Fixture[] = [];

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    opsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    process.env.FX_SESSION_SECRET = 's'.repeat(32);
    dir = mkdtempSync(path.join(tmpdir(), 'fu383-bundle-'));
    writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify([synthetic]));
    process.env.FX_INTERVIEW_MANIFESTS_FILE = path.join(dir, 'bundle.json');
    engineSettingsDeps.getVisibility = () => async () => vis;
    engineSettingsDeps.getIsNew = () => async () => newness;
  });
  afterAll(async () => {
    engineSettingsDeps.getVisibility = null;
    engineSettingsDeps.getIsNew = null;
    delete process.env.FX_INTERVIEW_MANIFESTS_FILE;
    for (const a of accounts) await admin.query('DELETE FROM engine_repo_quota WHERE account_id = $1', [a.accountId]);
    rmSync(dir, { recursive: true, force: true });
    admin.release();
    await Promise.all([adminPool.end(), appPool.end(), opsPool.end()]);
  });

  const q = async (sql: string, args: unknown[]) => (await admin.query(sql, args)).rows;
  async function world(machines = 1) {
    vis = 'private';
    newness = 'new';
    const a = await seedF2(admin);
    accounts.push(a);
    const repo = async (name = `r${seq}`): Promise<string> => {
      const id = randomUUID();
      await admin.query(`INSERT INTO repos (id, account_id, gh_repo_id, product, gh_owner, gh_name, execution_mode) VALUES ($1, $2, $3, 'team', 'acme', $4, 'sandbox')`, [id, a.accountId, ++seq, name]);
      return id;
    };
    const machine = async (): Promise<string> => {
      const id = await insertRunner(admin, a.accountId, a.o1);
      await admin.query(`UPDATE runners SET protocol_version = 22, model_auth_present = true, last_seen_at = now() WHERE id = $1`, [id]);
      await admin.query(`INSERT INTO runner_facts (runner_id, account_id, os, arch, mem_gb_bucket, cpus, sandbox_engine, host_mem_avail_mb, host_disk_free_mb, host_setups_running, host_load_at) VALUES ($1, $2, 'linux', 'x64', 16, 8, 'microvm', 9000, 50000, 0, now())`, [id, a.accountId]);
      return id;
    };
    const runners: string[] = [];
    for (let i = 0; i < machines; i++) runners.push(await machine());
    const setup = async (repoId: string, kind: string, phase: string, drafts: string[] = []): Promise<string> => {
      const id = (await q(`INSERT INTO project_setups (account_id, repo_id, kind, phase, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [a.accountId, repoId, kind, phase, a.o1]))[0].id;
      for (const [i, status] of drafts.entries()) {
        const done = status === 'draft' ? '' : status === 'approved' ? `, approved_by = '${a.o1}', approved_at = now(), final_at = now()` : ', final_at = now()';
        const d = (await q(`INSERT INTO project_drafts (account_id, repo_id, setup_id, source, version) VALUES ($1, $2, $3, 'interview', $4) RETURNING id`, [a.accountId, repoId, id, i + 1]))[0].id;
        if (done) await admin.query(`UPDATE project_drafts SET status = '${status}'${done} WHERE id = $1`, [d]);
      }
      return id;
    };
    return { a, repo, runners, setup };
  }
  type World = Awaited<ReturnType<typeof world>>;

  async function call(accountId: string, userId: string, method: string, p: string, body?: unknown): Promise<Res> {
    const h = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession({ accountId, userId })}` });
    if (body !== undefined) h.set('content-type', 'application/json');
    const res = await handleApiRequest(new Request(`http://localhost/api/v1${p}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), appPool, opsPool, ROUTES);
    return { status: res.status, json: (await res.json().catch(() => ({}))) as Res['json'] };
  }
  const go = (w: World, repoId: string, who: string = w.a.o1, body: Record<string, unknown> = {}) => call(w.a.accountId, who, 'POST', `/repos/${repoId}/new-project-interview`, { manifest_id: 'prd', manifest_version: '1', ...body });
  const counts = async (w: World) => (await q(`SELECT (SELECT count(*)::int FROM project_setups WHERE account_id = $1) AS setups, (SELECT count(*)::int FROM interview_sessions WHERE account_id = $1) AS sessions, (SELECT count(*)::int FROM project_placements WHERE account_id = $1) AS placements, (SELECT count(*)::int FROM engine_bridge_repos WHERE account_id = $1) AS ticks, (SELECT count(*)::int FROM agent_runs WHERE account_id = $1) AS runs`, [w.a.accountId]))[0];
  const refused = async (w: World, repoId: string, status: number, code: string, who?: string) => {
    const before = await counts(w);
    const r = await go(w, repoId, who);
    expect([r.status, r.json.error?.code]).toEqual([status, code]);
    expect(await counts(w)).toEqual(before);
    return r;
  };

  it('case A: a repo never set up gets one setup at plan, its placement and tick, one audit row, one event, and a linked interview; no survey, no run', async () => {
    const w = await world();
    const repo = await w.repo();
    const r = await go(w, repo);
    expect(r.status).toBe(201);
    const [setup] = await q(`SELECT id, kind, phase, runner_id FROM project_setups WHERE account_id = $1`, [w.a.accountId]);
    expect(setup).toMatchObject({ kind: 'new', phase: 'plan', runner_id: w.runners[0] });
    expect(r.json.setup_id).toBe(setup.id);
    expect(r.json.session).toMatchObject({ setup_id: setup.id, status: 'active' });
    expect(await counts(w)).toEqual({ setups: 1, sessions: 1, placements: 1, ticks: 1, runs: 0 });
    expect(await q(`SELECT 1 FROM audit_log WHERE account_id = $1 AND action = 'project.setup_started'`, [w.a.accountId])).toHaveLength(1);
    expect(await q(`SELECT 1 FROM domain_events WHERE account_id = $1 AND type = 'setup.changed'`, [w.a.accountId])).toHaveLength(1);
  });

  it('PH-4.9-F3: a repo that already has commits (or that GitHub cannot read) is refused before anything is written, and the other refusals keep their own codes', async () => {
    const w = await world();
    newness = 'existing';
    await refused(w, await w.repo(), 409, 'repo_not_new');
    const u = await world();
    newness = 'unknown';
    await refused(u, await u.repo(), 409, 'repo_new_unknown');
    const none = await world(0);
    await refused(none, await none.repo(), 409, 'no_eligible_machine');
  });

  it('case A refusals write nothing and keep the confirm\'s own code: no machine, no free engine (402), unknown visibility, account not active, no template bundle', async () => {
    const none = await world(0);
    await refused(none, await none.repo(), 409, 'no_eligible_machine');
    const full = await world(2);
    const other = await full.repo();
    await admin.query(`UPDATE accounts SET engine_quantity = 1, stripe_subscription_status = 'active' WHERE id = $1`, [full.a.accountId]);
    await admin.query(`INSERT INTO project_placements (account_id, repo_id, runner_id, placed_by) VALUES ($1, $2, $3, $4)`, [full.a.accountId, other, full.runners[0], 'person']);
    await refused(full, await full.repo(), 402, 'engine_quantity');
    const unknown = await world();
    vis = 'unknown';
    await refused(unknown, await unknown.repo(), 409, 'repo_visibility_unknown');
    const held = await world();
    await admin.query(`UPDATE accounts SET platform_hold_at = now() WHERE id = $1`, [held.a.accountId]);
    await refused(held, await held.repo(), 409, 'account_not_active');
    const w = await world();
    const bundle = process.env.FX_INTERVIEW_MANIFESTS_FILE;
    delete process.env.FX_INTERVIEW_MANIFESTS_FILE;
    try { await refused(w, await w.repo(), 503, 'interview_unconfigured'); } finally { process.env.FX_INTERVIEW_MANIFESTS_FILE = bundle; }
    expect((await go(w, await w.repo(), w.a.o1, { manifest_version: '9' })).json.error?.code).toBe('invalid_input');
    expect((await counts(w)).setups).toBe(0);
  });

  it('case A, the confirm stands when the start fails: the setup stays with no session, and the next Start reuses it', async () => {
    const w = await world();
    const repo = await w.repo();
    await admin.query(`CREATE OR REPLACE FUNCTION fu383_boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$`);
    await admin.query(`CREATE TRIGGER fu383_boom BEFORE INSERT ON interview_sessions FOR EACH ROW WHEN (NEW.account_id = '${w.a.accountId}') EXECUTE FUNCTION fu383_boom()`);
    try { expect((await go(w, repo)).status).toBe(500); } finally { await admin.query('DROP TRIGGER fu383_boom ON interview_sessions'); }
    expect(await counts(w)).toMatchObject({ setups: 1, sessions: 0, placements: 1 });
    const again = await go(w, repo);
    expect(again.status).toBe(201);
    expect(await counts(w)).toMatchObject({ setups: 1, sessions: 1, placements: 1 });
  });

  it('a setup the create finds past plan on its re-read is refused, not reused; another account\'s repo id is 404 and writes nothing in either account', async () => {
    const w = await world();
    const repo = await w.repo();
    await admin.query(`CREATE OR REPLACE FUNCTION fu383_moved() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE project_setups SET phase = 'install' WHERE id = NEW.id; RETURN NULL; END $$`);
    await admin.query(`CREATE TRIGGER fu383_moved AFTER INSERT ON project_setups FOR EACH ROW WHEN (NEW.account_id = '${w.a.accountId}') EXECUTE FUNCTION fu383_moved()`);
    try {
      const r = await go(w, repo);
      expect([r.status, r.json.error?.code]).toEqual([409, 'setup_past_plan']);
    } finally { await admin.query('DROP TRIGGER fu383_moved ON project_setups'); }
    expect((await counts(w)).sessions).toBe(0);
    const mine = await world();
    const theirs = await world();
    const foreign = await theirs.repo();
    await theirs.setup(foreign, 'new', 'plan');
    const [m0, t0] = [await counts(mine), await counts(theirs)];
    const r = await go(mine, foreign);
    expect([r.status, r.json.error?.code]).toEqual([404, 'not_found']);
    expect(JSON.stringify(r.json)).not.toContain(foreign);
    expect([await counts(mine), await counts(theirs)]).toEqual([m0, t0]);
  });

  it('case B: a waiting setup is reused (no second setup or placement); a live interview is answered 409 interview_exists; two parallel Starts make one session', async () => {
    const w = await world();
    const repo = await w.repo();
    const setup = await w.setup(repo, 'new', 'plan');
    const first = await go(w, repo);
    expect([first.status, first.json.setup_id, first.json.session?.setup_id]).toEqual([201, setup, setup]);
    expect(await counts(w)).toMatchObject({ setups: 1, sessions: 1, placements: 0 });
    const second = await go(w, repo);
    expect([second.status, second.json.error?.code, second.json.data]).toEqual([409, 'interview_exists', { session_id: first.json.session!.id }]);
    const w2 = await world();
    const r2 = await w2.repo();
    await w2.setup(r2, 'new', 'survey');
    const both = await Promise.all([go(w2, r2), go(w2, r2)]);
    expect(both.map((x) => x.status).sort()).toEqual([201, 409]);
    expect((await counts(w2)).sessions).toBe(1);
  });

  it('case C: an open blank, survey or interview draft refuses with plan_has_draft and the setup id; nothing is written', async () => {
    for (const source of ['blank', 'survey', 'interview']) {
      const w = await world();
      const repo = await w.repo();
      const setup = await w.setup(repo, 'new', 'plan', ['draft']);
      await admin.query(`UPDATE project_drafts SET source = $2 WHERE setup_id = $1`, [setup, source]);
      expect((await refused(w, repo, 409, 'plan_has_draft')).json.data).toEqual({ setup_id: setup });
    }
  });

  it('case D: a plan approved, a setup awaiting the merge, and a finished step all refuse with setup_past_plan', async () => {
    for (const [phase, drafts] of [['plan', ['approved']], ['await_merge', []], ['finish', []]] as const) {
      const w = await world();
      const repo = await w.repo();
      await w.setup(repo, 'new', phase, [...drafts]);
      await refused(w, repo, 409, 'setup_past_plan');
    }
  });

  it('case E: an existing project, a finished project on a machine, and a repo on a machine with no setup refuse by what they are: project_not_new, or project_placed when on a machine', async () => {
    const live = await world();
    const r1 = await live.repo();
    const before = await live.setup(r1, 'existing', 'survey');
    await refused(live, r1, 409, 'project_not_new');
    expect((await q(`SELECT phase FROM project_setups WHERE id = $1`, [before]))[0].phase).toBe('survey');
    const done = await world(2);
    const r2 = await done.repo();
    await done.setup(r2, 'existing', 'done');
    await admin.query(`INSERT INTO project_placements (account_id, repo_id, runner_id, placed_by) VALUES ($1, $2, $3, $4)`, [done.a.accountId, r2, done.runners[0], 'person']);
    await refused(done, r2, 409, 'project_placed');
    const bare = await world(2);
    const r3 = await bare.repo();
    await admin.query(`INSERT INTO project_placements (account_id, repo_id, runner_id, placed_by) VALUES ($1, $2, $3, $4)`, [bare.a.accountId, r3, bare.runners[0], 'person']);
    await refused(bare, r3, 409, 'project_placed');
  });

  it('case F: another project live in the account refuses with its name; its own repo is case B; another account\'s setups never count', async () => {
    const w = await world();
    const x = await w.repo('xray');
    const y = await w.repo('yankee');
    await w.setup(x, 'new', 'plan');
    expect((await refused(w, y, 409, 'another_setup_live')).json.error?.message).toContain('acme/xray');
    expect((await go(w, x)).status).toBe(201);
    const other = await world();
    await other.setup(await other.repo(), 'new', 'plan');
    const mine = await world();
    expect((await go(mine, await mine.repo())).status).toBe(201);
  });

  it('case G: a plain member is refused 403 whatever the members\' switch says; an owner and an admin pass', async () => {
    const w = await world();
    const repo = await w.repo();
    expect((await call(w.a.accountId, w.a.o1, 'PUT', '/interview-settings', { members_may_start: true })).status).toBe(200);
    expect((await refused(w, repo, 403, 'forbidden', w.a.m1)).json.error?.message).toBe('Ask an owner or admin to start a new project.');
    const w3 = await world();
    const waiting = await w3.repo();
    await w3.setup(waiting, 'new', 'plan');
    await refused(w3, waiting, 403, 'forbidden', w3.a.m1);
    expect((await go(w, repo, w.a.a1)).status).toBe(201);
    const w2 = await world();
    expect((await go(w2, await w2.repo(), w2.a.o1)).status).toBe(201);
  });

  it('a double click in case A makes one setup, one placement and one session; the loser is told where the winner\'s interview is', async () => {
    const w = await world(2);
    const repo = await w.repo();
    const both = await Promise.all([go(w, repo), go(w, repo)]);
    expect(both.map((x) => x.status).sort()).toEqual([201, 409]);
    const loser = both.find((x) => x.status === 409)!;
    expect(loser.json.error?.code).toBe('interview_exists');
    expect(loser.json.data).toEqual({ session_id: both.find((x) => x.status === 201)!.json.session!.id });
    expect(await counts(w)).toMatchObject({ setups: 1, sessions: 1, placements: 1 });
  });

  it('Finish for a session this route started moves the setup to a plan draft; once the plan is approved it answers 409 setup_moved and keeps the session open', async () => {
    const run = async (w: World, then?: (setupId: string) => Promise<void>) => {
      const s = (await go(w, await w.repo())).json.session!;
      let rev = s.rev;
      for (const id of ['alpha/alpha_one', 'beta/beta_one']) {
        rev = ((await call(w.a.accountId, w.a.o1, 'POST', `/interview-sessions/${s.id}/answer`, { rev, section_id: id.split('/')[0], question_id: id.split('/')[1], text: 'x' })).json as unknown as { rev: number }).rev;
      }
      await then?.(s.setup_id!);
      return { s, finish: await call(w.a.accountId, w.a.o1, 'POST', `/interview-sessions/${s.id}/finish`, { rev }) };
    };
    const ok = await world();
    const done = await run(ok);
    expect(done.finish.status).toBe(200);
    expect(await q(`SELECT source, status FROM project_drafts WHERE setup_id = $1`, [done.s.setup_id])).toEqual([{ source: 'interview', status: 'draft' }]);
    const gone = await world();
    const moved = await run(gone, async (id) => { await admin.query(`UPDATE project_setups SET phase = 'install' WHERE id = $1`, [id]); });
    expect([moved.finish.status, moved.finish.json.error?.code]).toEqual([409, 'setup_moved']);
    expect(await q(`SELECT status FROM interview_sessions WHERE id = $1`, [moved.s.id])).toEqual([{ status: 'active' }]);
  });
});

describe('classify (pure)', () => {
  const base: Facts = { repoName: 'acme/x', live: null, settled: false, placed: false, newest: null };
  const live = (o: Partial<NonNullable<Facts['live']>> = {}): NonNullable<Facts['live']> => ({ id: 's1', kind: 'new', phase: 'plan', drafts: [], ...o });
  it('reads every case of the Spec in order', () => {
    expect(classify(base)).toEqual({ act: 'create' });
    expect(classify({ ...base, live: live(), newest: { id: 's1', name: 'acme/x' } })).toEqual({ act: 'reuse', setupId: 's1' });
    expect(classify({ ...base, live: live({ phase: 'survey' }), newest: { id: 's1', name: null } })).toEqual({ act: 'reuse', setupId: 's1' });
    const code = (f: Facts) => (classify(f) as { code?: string }).code;
    expect(code({ ...base, live: live({ drafts: ['draft'] }) })).toBe('plan_has_draft');
    expect(code({ ...base, live: live({ drafts: ['discarded', 'draft'] }) })).toBe('plan_has_draft');
    for (const phase of ['install', 'await_merge', 'finish']) expect(code({ ...base, live: live({ phase }) })).toBe('setup_past_plan');
    expect(code({ ...base, live: live({ drafts: ['approved'] }) })).toBe('setup_past_plan');
    expect(code({ ...base, live: live({ kind: 'existing' }) })).toBe('project_not_new');
    expect(code({ ...base, settled: true })).toBe('project_not_new');
    // FU-478: on a machine is its own refusal, with its own words, whether or not a setup is live.
    expect(code({ ...base, settled: true, placed: true })).toBe('project_placed');
    expect(code({ ...base, live: live({ kind: 'existing' }), settled: true, placed: true })).toBe('project_placed');
    expect((classify({ ...base, settled: true, placed: true }) as { message: string }).message).toMatch(/placed on a machine.*remove it in Repos first/);
    expect((classify({ ...base, settled: true }) as { message: string }).message).not.toMatch(/placed on a machine/);
    expect(code({ ...base, newest: { id: 'other', name: 'acme/y' } })).toBe('another_setup_live');
    expect(code({ ...base, live: live(), newest: { id: 'newer', name: null } })).toBe('another_setup_live');
    expect(classify({ ...base, newest: { id: 'other', name: null } })).toMatchObject({ message: expect.not.stringMatching(/null|undefined/) });
    // FU-390: another project stuck at the finish step is named as still finishing, and the way out (Onboarding) is the one that exists.
    const fin = classify({ ...base, newest: { id: 'other', name: 'acme/y', phase: 'finish' } }) as { code?: string; message?: string };
    expect(fin.code).toBe('another_setup_live');
    expect(fin.message).toBe('acme/y is still finishing. Open Onboarding to retry it, or remove it in Repos.');
    expect((classify({ ...base, newest: { id: 'other', name: null, phase: 'finish' } }) as { message: string }).message).toMatch(/^The other project is still finishing/);
    expect((classify({ ...base, newest: { id: 'other', name: 'acme/y', phase: 'install' } }) as { message: string }).message).toContain('Finish or remove acme/y first');
  });
});
