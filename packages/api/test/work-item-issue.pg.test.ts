import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { SESSION_COOKIE_NAME, signSession } from '@fx/core/src/auth/session.js';
import { POSTING_LOST_AFTER_MS, SEARCH_LAG_MS } from '@fx/core/src/work-items/openedIssue.js';
import { handleApiRequest } from '../src/handler.js';
import { ROUTES } from '../src/routes/index.js';
import { workItemIssueDeps } from '../src/routes/work-item-issue.js';
import { seedAccountWithMember, seedUser } from './helpers/seed.js';

type Who = { accountId: string; userId: string };
type Sent = { method: string; path: string; query?: Record<string, string | number>; body?: unknown };
const BOT = 'fx-team[bot]';

/** The button's two routes through the real dispatcher on real Postgres; GitHub is a fake behind the route's own seam (the client's allowlist has its own test). */
describe('a GitHub issue for a work item with none [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appUserPool: Pool;
  let platformOpsPool: Pool;

  /** What the fake repository holds and how it answers. */
  let hidden: boolean;
  let issues: { number: number; title: string; body: string }[];
  let sent: Sent[];
  let post: (made: { title: string; body: string }) => Promise<{ status: number; body: unknown }>;
  let repoAnswers: boolean;
  let clock: number;

  const create = async (made: { title: string; body: string }) => {
    const issue = { number: 100 + issues.length, ...made };
    issues.push(issue);
    return { status: 201, body: issue };
  };
  const posts = () => sent.filter((r) => r.method === 'POST');

  beforeAll(async () => {
    adminPool = createPool(process.env.API_DATABASE_URL!);
    admin = await adminPool.connect();
    appUserPool = createPool(process.env.API_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.API_DATABASE_URL_PLATFORM_OPS!);
    process.env.FX_SESSION_SECRET = 's'.repeat(32);
    workItemIssueDeps.botLogins = async () => [BOT];
    workItemIssueDeps.now = () => new Date(clock);
    workItemIssueDeps.open = async () => ({
      async request(req) {
        sent.push(req);
        if (req.method === 'POST') return post(req.body as { title: string; body: string });
        if (req.path.endsWith('/issues')) return { status: 200, body: issues };
        if (!repoAnswers) throw new Error('no answer');
        return { status: 200, body: { private: hidden } };
      },
    });
  });
  beforeEach(() => {
    hidden = true;
    issues = [];
    sent = [];
    post = create;
    repoAnswers = true;
    clock = Date.now();
  });
  afterAll(async () => {
    delete process.env.FX_SESSION_SECRET;
    workItemIssueDeps.open = null;
    admin.release();
    await adminPool.end();
    await platformOpsPool.end();
    await appUserPool.end();
  });

  async function call(who: Who, method: 'GET' | 'POST', id: string, body?: unknown) {
    const h = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${await signSession(who)}` });
    if (body !== undefined) h.set('content-type', 'application/json');
    const res = await handleApiRequest(new Request(`http://localhost/api/v1/work-items/${id}/github-issue`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), appUserPool, platformOpsPool, ROUTES);
    const json = (await res.json()) as Record<string, unknown> & { error?: { code: string } };
    return { status: res.status, code: json.error?.code, json };
  }

  async function item(o: { gh?: number; stage?: string } = {}) {
    const who = await seedAccountWithMember(admin, { role: 'owner' });
    const installationId = randomUUID();
    const repoId = randomUUID();
    await admin.query('INSERT INTO installations (id, account_id, app_kind, gh_installation_id) VALUES ($1, $2, $3, $4)', [installationId, who.accountId, 'team', Math.floor(Math.random() * 1e12)]);
    await admin.query("INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, $3, $4, 'team', 'acme', 'widgets')", [repoId, who.accountId, installationId, Math.floor(Math.random() * 1e12)]);
    const id = (await admin.query<{ id: string }>("INSERT INTO work_items (account_id, repo_id, kind, provenance, title, stage, gh_number) VALUES ($1, $2, 'feature', 'internal', 'Add a retry', $3, $4) RETURNING id", [who.accountId, repoId, o.stage ?? 'triaged', o.gh ?? null])).rows[0]!.id;
    return { who: who as Who, id };
  }
  const row = async (id: string) => (await admin.query('SELECT gh_number, stage, opened_issue_state AS state, opened_issue_number AS number FROM work_items WHERE id = $1', [id])).rows[0];
  const TEXT = { title: 'Add a retry', body: 'It can time out.\nRetry once.', public: false };

  it('the preview says what would be posted and whether the repository is public, and posts nothing', async () => {
    const { who, id } = await item();
    expect((await call(who, 'GET', id)).json).toEqual({ state: 'offered', number: null, url: null, public: false, title: 'Add a retry', body: '' });
    hidden = false;
    expect((await call(who, 'GET', id)).json).toMatchObject({ public: true });
    repoAnswers = false;
    expect((await call(who, 'GET', id)).json).toMatchObject({ state: 'offered', public: null });
    expect(posts()).toEqual([]);
    expect(await row(id)).toMatchObject({ state: null });
  });

  it('a press posts exactly the confirmed title and body, keeps the number apart from gh_number, and a second press posts nothing', async () => {
    const { who, id } = await item();
    const res = await call(who, 'POST', id, { ...TEXT, body: 'It can time out.\r\nRetry once.' });
    expect([res.status, res.json]).toEqual([200, { state: 'open', number: 100, url: 'https://github.com/acme/widgets/issues/100', public: null, title: null, body: '' }]);
    expect(posts()).toEqual([{ method: 'POST', path: '/repos/acme/widgets/issues', body: { title: TEXT.title, body: TEXT.body } }]);
    expect(await row(id)).toEqual({ gh_number: null, stage: 'triaged', state: 'open', number: 100 });
    expect((await call(who, 'POST', id, TEXT)).json).toMatchObject({ state: 'open', number: 100 });
    expect((await call(who, 'GET', id)).json).toMatchObject({ state: 'open', number: 100 });
    expect(posts()).toHaveLength(1);
  });

  it('two presses at once make one issue', async () => {
    const { who, id } = await item();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let arrived!: () => void;
    const atGitHub = new Promise<void>((resolve) => (arrived = resolve));
    post = async (made) => {
      arrived();
      await held;
      return create(made);
    };
    const first = call(who, 'POST', id, TEXT);
    await atGitHub;
    expect(await call(who, 'POST', id, TEXT)).toMatchObject({ status: 409, code: 'issue_busy' });
    expect((await call(who, 'GET', id)).json).toMatchObject({ state: 'posting' });
    release();
    expect((await first).json).toMatchObject({ state: 'open', number: 100 });
    expect(posts()).toHaveLength(1);
  });

  it('no answer from GitHub: the press is held, and the next one finds the issue that was made instead of posting again', async () => {
    const { who, id } = await item();
    post = async (made) => {
      await create(made);
      throw new Error('timed out');
    };
    expect(await call(who, 'POST', id, TEXT)).toMatchObject({ status: 502, code: 'github_unavailable' });
    expect(await row(id)).toMatchObject({ stage: 'triaged', state: 'posting', number: null });
    expect(await call(who, 'POST', id, TEXT)).toMatchObject({ status: 409, code: 'issue_busy' });
    clock += POSTING_LOST_AFTER_MS + 1000;
    post = create;
    // The person changed the words meanwhile: the issue already there is the earlier press's, and it is the one.
    expect((await call(who, 'POST', id, { ...TEXT, title: 'Other words' })).json).toMatchObject({ state: 'open', number: 100 });
    expect(posts()).toHaveLength(1);
    expect(sent.find((r) => r.path.endsWith('/issues') && r.method === 'GET')?.query).toMatchObject({ state: 'all', creator: BOT });
  });

  it('a search that failed does not move the time the next one searches from, so the first issue is still found', async () => {
    const { who, id } = await item();
    const made: number[] = [];
    let down = false;
    const open = workItemIssueDeps.open!;
    // GitHub as it answers `since`: only what was updated from then on.
    workItemIssueDeps.open = async (target) => {
      const http = await open(target);
      return {
        async request(req) {
          if (req.method === 'GET' && req.path.endsWith('/issues')) {
            sent.push(req);
            if (down) return { status: 503, body: null };
            const since = Date.parse(String(req.query?.since));
            return { status: 200, body: issues.filter((_, i) => made[i]! >= since) };
          }
          return http.request(req);
        },
      };
    };
    try {
      post = async (m) => {
        made.push(clock);
        await create(m);
        throw new Error('timed out');
      };
      expect(await call(who, 'POST', id, TEXT)).toMatchObject({ status: 502 });
      clock += 10 * 60_000;
      down = true;
      expect(await call(who, 'POST', id, TEXT)).toMatchObject({ status: 502 });
      clock += POSTING_LOST_AFTER_MS + 1000;
      down = false;
      post = create;
      expect((await call(who, 'POST', id, TEXT)).json).toMatchObject({ state: 'open', number: 100 });
      expect(posts()).toHaveLength(1);
    } finally {
      workItemIssueDeps.open = open;
    }
  });

  it('two items with the same words: a lost press passes over the issue the other item has, and posts its own', async () => {
    const { who, id } = await item();
    const twin = (await admin.query<{ id: string }>("INSERT INTO work_items (account_id, repo_id, kind, provenance, title, stage) SELECT account_id, repo_id, kind, provenance, title, stage FROM work_items WHERE id = $1 RETURNING id", [id])).rows[0]!.id;
    expect((await call(who, 'POST', id, TEXT)).json).toMatchObject({ number: 100 });
    post = async () => ({ status: 503, body: null });
    expect(await call(who, 'POST', twin, TEXT)).toMatchObject({ status: 502 });
    clock += SEARCH_LAG_MS + 1000;
    post = create;
    const res = await call(who, 'POST', twin, TEXT);
    expect([res.status, res.json.number]).toEqual([200, 101]);
    expect(await row(id)).toMatchObject({ number: 100 });
  });

  it('an issue with the same words that another item came from is passed over', async () => {
    const { who, id } = await item();
    await admin.query("INSERT INTO work_items (account_id, repo_id, kind, provenance, title, stage, gh_number) SELECT account_id, repo_id, kind, provenance, title, stage, 100 FROM work_items WHERE id = $1", [id]);
    post = async (made) => {
      await create(made);
      return { status: 503, body: null };
    };
    expect(await call(who, 'POST', id, TEXT)).toMatchObject({ status: 502 });
    clock += SEARCH_LAG_MS + 1000;
    post = create;
    expect((await call(who, 'POST', id, TEXT)).json).toMatchObject({ state: 'open', number: 101 });
  });

  it('no answer and no issue made: nothing is posted while GitHub may not list the first one, and later the text confirmed then', async () => {
    const { who, id } = await item();
    post = async () => ({ status: 503, body: null });
    expect(await call(who, 'POST', id, TEXT)).toMatchObject({ status: 502 });
    clock += POSTING_LOST_AFTER_MS + 1000;
    post = create;
    expect(await call(who, 'POST', id, TEXT)).toMatchObject({ status: 409, code: 'issue_not_listed_yet' });
    // Pressed again at once: the same answer, not "being created now", which nothing is.
    expect(await call(who, 'POST', id, TEXT)).toMatchObject({ status: 409, code: 'issue_not_listed_yet' });
    expect(posts()).toHaveLength(1);
    expect(await row(id)).toMatchObject({ state: 'posting', number: null });
    clock += SEARCH_LAG_MS;
    expect((await call(who, 'POST', id, { ...TEXT, title: 'Other words' })).json).toMatchObject({ state: 'open', number: 100 });
    expect(issues.map((i) => i.title)).toEqual(['Other words']);
  });

  it("the first issue's delivery stores its number while a later press is searching: that press posts nothing", async () => {
    const { who, id } = await item();
    post = async () => ({ status: 503, body: null });
    expect(await call(who, 'POST', id, TEXT)).toMatchObject({ status: 502 });
    clock += SEARCH_LAG_MS + 1000;
    post = create;
    const open = workItemIssueDeps.open!;
    workItemIssueDeps.open = async (repo) => {
      const http = await open(repo);
      return {
        async request(req) {
          // The list read that finds nothing is the moment the delivery's write lands.
          if (req.method === 'GET' && req.path.endsWith('/issues')) await admin.query("UPDATE work_items SET opened_issue_state = 'open', opened_issue_number = 77 WHERE id = $1", [id]);
          return http.request(req);
        },
      };
    };
    try {
      expect((await call(who, 'POST', id, TEXT)).json).toMatchObject({ state: 'open', number: 77 });
    } finally {
      workItemIssueDeps.open = open;
    }
    expect(posts()).toHaveLength(1);
  });

  it('GitHub refuses: the item is as before and can be pressed again', async () => {
    const { who, id } = await item();
    post = async () => ({ status: 410, body: { message: 'Issues are disabled for this repo' } });
    expect(await call(who, 'POST', id, TEXT)).toMatchObject({ status: 409, code: 'github_refused' });
    expect(await row(id)).toEqual({ gh_number: null, stage: 'triaged', state: null, number: null });
    post = create;
    expect((await call(who, 'POST', id, TEXT)).status).toBe(200);
  });

  it('nothing is posted when the repository is not what the person was told, GitHub does not say, or a public text holds a secret', async () => {
    const { who, id } = await item();
    const secret = { ...TEXT, body: `token ghp_${'a1B2'.repeat(9)}` };
    hidden = false;
    expect(await call(who, 'POST', id, TEXT)).toMatchObject({ status: 409, code: 'issue_visibility_changed' });
    expect(await call(who, 'POST', id, { ...secret, public: true })).toMatchObject({ status: 422, code: 'issue_text_refused' });
    repoAnswers = false;
    expect(await call(who, 'POST', id, TEXT)).toMatchObject({ status: 502, code: 'github_unavailable' });
    expect(posts()).toEqual([]);
    expect(await row(id)).toMatchObject({ state: null });
    // A private repository takes the person's text as it is.
    hidden = true;
    repoAnswers = true;
    expect((await call(who, 'POST', id, secret)).status).toBe(200);
  });

  it('only an owner or admin, only an item with no issue that is not finished', async () => {
    const { who, id } = await item();
    const userId = randomUUID();
    await seedUser(admin, userId);
    await admin.query("INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')", [who.accountId, userId]);
    expect(await call({ accountId: who.accountId, userId }, 'POST', id, TEXT)).toMatchObject({ status: 403 });
    const other = await item();
    expect(await call(other.who, 'POST', id, TEXT)).toMatchObject({ status: 404 });
    for (const o of [{ gh: 7 }, { stage: 'merged' }, { stage: 'closed' }]) {
      const x = await item(o);
      expect((await call(x.who, 'GET', x.id)).json).toMatchObject({ state: 'not_offered' });
      expect(await call(x.who, 'POST', x.id, TEXT)).toMatchObject({ status: 409, code: 'issue_not_offered' });
    }
    expect(posts()).toEqual([]);
  });
});
