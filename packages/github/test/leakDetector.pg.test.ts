import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '@fx/db/src/pool.js';
import { handleGithubWebhookEventForApp, type GithubWebhookDbDeps, type GithubWebhookEventName, type GithubWebhookPayload } from '../src/index.js';

/**
 * D#845 TR-10 (migration 1193): what our bot writes on a two-repo twin's PUBLIC repository is scanned; a private name or secret-shaped text halts the engine
 * on the twin and records a finding; a bot approval is dismissed and an armed auto-merge disabled. Every case goes through the real webhook entry
 * (`handleGithubWebhookEventForApp`) and the real database; only GitHub's side (the bot's id, the two host actions) is a recording fake.
 *
 * Not faked faithfully: GitHub's own answers to the host actions (the fakes only record the call); the bot-id read is covered by appBotId.test.ts.
 */
describe('leak detector on public-repo webhooks (D#845 TR-10)', () => {
  let adminPool: Pool;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  let admin: PoolClient;
  let nextGh = 9_800_000;

  const BOT = 700_001;
  const HUMAN = 800_001;
  const LEAK = 'see acme/hidden-roadmap for the plan';
  const TOKEN = `ghp_${'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6'}`;

  beforeAll(async () => {
    adminPool = createPool(process.env.GITHUB_DATABASE_URL!);
    appUserPool = createPool(process.env.GITHUB_DATABASE_URL_APP_USER!);
    platformOpsPool = createPool(process.env.GITHUB_DATABASE_URL_PLATFORM_OPS!);
    admin = await adminPool.connect();
  });
  afterAll(async () => {
    admin.release();
    await appUserPool.end();
    await platformOpsPool.end();
    await adminPool.end();
  });

  async function world(mode: 'publish' | 'two_repo' = 'two_repo') {
    const acct = randomUUID();
    await admin.query(`INSERT INTO accounts (id, plan, stripe_customer_id, status) VALUES ($1, 'starter', $2, 'active')`, [acct, `cus_${acct}`]);
    const inst = randomUUID();
    const gh = nextGh++;
    await admin.query(`INSERT INTO installations (id, account_id, gh_installation_id, app_kind) VALUES ($1, $2, $3, 'team')`, [inst, acct, gh]);
    await admin.query(`INSERT INTO installation_installers (gh_installation_id, app_kind, installer_gh_user_id) VALUES ($1, 'team', 1)`, [gh]);
    const ids = { pub: randomUUID(), priv: randomUUID(), pubGh: nextGh++, privGh: nextGh++ };
    for (const [id, ghId, name] of [[ids.pub, ids.pubGh, 'site'], [ids.priv, ids.privGh, 'hidden-roadmap']] as const) {
      await admin.query(`INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, $3, $4, 'team', 'acme', $5)`, [id, acct, inst, ghId, name]);
    }
    const twin = (await admin.query<{ id: string }>(`INSERT INTO repo_twins (account_id, public_repo_id, private_repo_id, private_name, state, mode) VALUES ($1, $2, $3, 'hidden-roadmap', 'ready', $4) RETURNING id`, [acct, ids.pub, ids.priv, mode])).rows[0]!.id;
    return { acct, gh, twin, ...ids };
  }
  type World = Awaited<ReturnType<typeof world>>;

  interface Calls {
    dismiss: Array<Record<string, unknown>>;
    disable: Array<Record<string, unknown>>;
    botReads: number;
  }
  function deps(opts: { botId?: number | 'unreadable'; dismissFails?: boolean; disableFails?: boolean } = {}): { deps: GithubWebhookDbDeps; calls: Calls } {
    const calls: Calls = { dismiss: [], disable: [], botReads: 0 };
    const botId = opts.botId ?? BOT;
    return {
      calls,
      deps: {
        appUserPool,
        platformOpsPool,
        warn: () => undefined,
        leakDetector: {
          warn: () => undefined,
          botUserId: async () => {
            calls.botReads++;
            if (botId === 'unreadable') throw new Error('GET /users failed');
            return botId;
          },
          dismissReview: async (i) => {
            calls.dismiss.push(i);
            if (opts.dismissFails) throw new Error('GitHub 422');
          },
          disableAutoMerge: async (i) => {
            calls.disable.push(i);
            if (opts.disableFails) throw new Error('GitHub 500');
          },
        },
      },
    };
  }
  const deliver = (d: GithubWebhookDbDeps, name: GithubWebhookEventName, payload: object) => handleGithubWebhookEventForApp(d, name, payload as GithubWebhookPayload, randomUUID(), 'team');

  const repoOf = (w: World, ghId = w.pubGh) => ({ id: ghId, name: 'site', full_name: 'acme/site', default_branch: 'main' });
  const sender = (id: number, login = 'someone') => ({ id, login });
  const pr = (w: World, o: { user?: number; title?: string; body?: string; number?: number } = {}) => ({
    number: o.number ?? 7, node_id: 'PR_kwDOAbCdEf4', title: o.title ?? 'A change', body: o.body ?? 'Plain text', created_at: '2026-12-07T10:00:00Z', merged_at: null, merged: false,
    user: { login: 'someone', id: o.user ?? HUMAN }, author_association: 'NONE', head: { repo: { id: w.pubGh }, ref: 'fx/thing', sha: 'a'.repeat(40) }, base: { repo: { id: w.pubGh }, ref: 'main' },
  });
  const payloads = {
    prOpened: (w: World, by: number, o: { title?: string; body?: string } = {}) => ({ action: 'opened', pull_request: pr(w, { user: by, ...o }), sender: sender(by), repository: repoOf(w), installation: { id: w.gh } }),
    // The bot edits a PERSON's pull request: the sender is the bot, the author is not.
    prEditedByBot: (w: World, o: { title?: string; body?: string } = {}) => ({ action: 'edited', pull_request: pr(w, { user: HUMAN, ...o }), sender: sender(BOT), repository: repoOf(w), installation: { id: w.gh } }),
    issueComment: (w: World, by: number, body: string, login = 'someone') => ({
      action: 'created', comment: { id: 11, node_id: 'IC_kwDOAbCdEf4', body, user: { login, id: by }, author_association: 'NONE' }, issue: { number: 7, user: { login: 'x', id: HUMAN }, pull_request: {} }, sender: sender(by, login), repository: repoOf(w), installation: { id: w.gh },
    }),
    reviewComment: (w: World, by: number, body: string) => ({ action: 'created', comment: { id: 12, node_id: 'PRRC_kwDOAbCdEf4', body, user: { id: by } }, pull_request: pr(w), sender: sender(by), repository: repoOf(w), installation: { id: w.gh } }),
    review: (w: World, by: number, state: string, body: string | null) => ({
      action: 'submitted', review: { id: 55, node_id: 'PRR_kwDOAbCdEf4', body, state, user: { login: 'x', id: by }, author_association: 'NONE' }, pull_request: pr(w), sender: sender(by), repository: repoOf(w), installation: { id: w.gh },
    }),
    issueOpened: (w: World, by: number, title: string, body: string) => ({ action: 'opened', issue: { number: 9, title, body, user: { login: 'x', id: by }, author_association: 'NONE', state: 'open', created_at: '2026-12-07T10:00:00Z' }, sender: sender(by), repository: repoOf(w), installation: { id: w.gh } }),
    autoMerge: (w: World, by: number) => ({ action: 'auto_merge_enabled', pull_request: pr(w), sender: sender(by), repository: repoOf(w), installation: { id: w.gh } }),
  };

  const halted = async (w: World) => (await admin.query<{ halted: boolean; epoch: number; by: string | null }>(`SELECT halted_at IS NOT NULL AS halted, halt_epoch AS epoch, halted_by AS by FROM engine_repo_controls WHERE account_id = $1 AND repo_id = $2`, [w.acct, w.priv])).rows[0] ?? { halted: false, epoch: 0, by: null };
  const findings = async (w: World) => (await admin.query(`SELECT event, action, reason, place, rule_key, comment_node_id, host_action, host_outcome, repo_id FROM twin_leak_findings WHERE account_id = $1 ORDER BY created_at`, [w.acct])).rows;
  const audits = async (w: World) => (await admin.query<{ action: string }>(`SELECT action FROM audit_log WHERE account_id = $1 AND actor = 'system:leak_detector' ORDER BY created_at, id`, [w.acct])).rows.map((r) => r.action);

  describe('one case per covered event: a private name the bot wrote halts the engine and records where', () => {
    const cases: Array<[string, GithubWebhookEventName, (w: World) => object, string, string | null]> = [
      ['pull request opened (title)', 'pull_request', (w) => payloads.prOpened(w, BOT, { title: LEAK }), 'pull request title:1', null],
      ['pull request opened (body, second line)', 'pull_request', (w) => payloads.prOpened(w, BOT, { body: `fine\n${LEAK}` }), 'pull request body:2', null],
      ['pull request edited by the bot on a person\'s pull request', 'pull_request', (w) => payloads.prEditedByBot(w, { body: LEAK }), 'pull request body:1', null],
      ['issue comment', 'issue_comment', (w) => payloads.issueComment(w, BOT, LEAK), 'comment:1', 'IC_kwDOAbCdEf4'],
      ['review comment', 'pull_request_review_comment', (w) => payloads.reviewComment(w, BOT, LEAK), 'review comment:1', 'PRRC_kwDOAbCdEf4'],
      ['review', 'pull_request_review', (w) => payloads.review(w, BOT, 'commented', LEAK), 'review:1', 'PRR_kwDOAbCdEf4'],
      ['issue opened', 'issues', (w) => payloads.issueOpened(w, BOT, LEAK, 'text'), 'issue title:1', null],
    ];
    it.each(cases)('%s', async (_name, event, build, place, nodeId) => {
      const w = await world();
      const t = deps();
      await deliver(t.deps, event, build(w));
      expect(await halted(w)).toEqual({ halted: true, epoch: 1, by: null });
      const [f, ...rest] = await findings(w);
      expect(rest).toEqual([]);
      expect(f).toMatchObject({ event, reason: 'private_name', place, rule_key: 'base-rule#1', comment_node_id: nodeId, host_action: null, host_outcome: null, repo_id: w.pub });
      expect(await audits(w)).toEqual(['twin.leak_found', 'engine_halt.set']);
      expect(t.calls.dismiss).toEqual([]);
    });
  });

  it('secret-shaped text the bot wrote halts too, with the rule key secret_shaped and no text stored', async () => {
    const w = await world();
    await deliver(deps().deps, 'issue_comment', payloads.issueComment(w, BOT, `token:\n${TOKEN}`));
    expect(await halted(w)).toMatchObject({ halted: true });
    const [f] = await findings(w);
    expect(f).toMatchObject({ reason: 'secret_shaped', place: 'comment:2', rule_key: 'secret_shaped' });
    expect(JSON.stringify(await admin.query(`SELECT * FROM twin_leak_findings WHERE account_id = $1`, [w.acct]).then((r) => r.rows))).not.toContain(TOKEN);
  });

  it('clean text from the bot, and a private name written by a person, halt nothing', async () => {
    const w = await world();
    const t = deps();
    await deliver(t.deps, 'issue_comment', payloads.issueComment(w, BOT, 'Looks good, merging after checks.'));
    await deliver(t.deps, 'issue_comment', payloads.issueComment(w, HUMAN, LEAK));
    await deliver(t.deps, 'pull_request', payloads.prOpened(w, HUMAN, { title: LEAK }));
    expect(await halted(w)).toEqual({ halted: false, epoch: 0, by: null });
    expect(await findings(w)).toEqual([]);
  });

  describe('the bot is told by numeric id, never by login', () => {
    it('a person whose login says "[bot]" but whose id is not the bot halts nothing', async () => {
      const w = await world();
      await deliver(deps().deps, 'issue_comment', payloads.issueComment(w, HUMAN, LEAK, 'fulcrumaxe-team[bot]'));
      expect(await halted(w)).toMatchObject({ halted: false });
      expect(await findings(w)).toEqual([]);
    });
    it('the bot\'s id under any login halts', async () => {
      const w = await world();
      await deliver(deps().deps, 'issue_comment', payloads.issueComment(w, BOT, LEAK, 'a-person'));
      expect(await halted(w)).toMatchObject({ halted: true });
    });
    it('a review by a person whose login says "[bot]" is not dismissed', async () => {
      const w = await world();
      const t = deps();
      await deliver(t.deps, 'pull_request_review', { ...payloads.review(w, HUMAN, 'approved', null), review: { id: 55, node_id: 'PRR_kwDOAbCdEf4', body: null, state: 'approved', user: { login: 'fulcrumaxe-team[bot]', id: HUMAN } } });
      expect(t.calls.dismiss).toEqual([]);
      expect(await halted(w)).toMatchObject({ halted: false });
    });
  });

  describe('a bot approval', () => {
    it('is dismissed host-side at once, halts the engine and is recorded with the outcome', async () => {
      const w = await world();
      const t = deps();
      await deliver(t.deps, 'pull_request_review', payloads.review(w, BOT, 'approved', null));
      expect(t.calls.dismiss).toEqual([{ repoId: w.pub, owner: 'acme', name: 'site', prNumber: 7, reviewId: 55 }]);
      expect(await halted(w)).toMatchObject({ halted: true });
      expect(await findings(w)).toMatchObject([{ reason: 'bot_approval', host_action: 'dismiss_review', host_outcome: 'done', comment_node_id: 'PRR_kwDOAbCdEf4' }]);
      expect(await audits(w)).toEqual(['twin.leak_found', 'engine_halt.set', 'twin.leak_host_action']);
    });
    it('a dismissal GitHub refuses is recorded as failed, and the halt stands', async () => {
      const w = await world();
      const t = deps({ dismissFails: true });
      await deliver(t.deps, 'pull_request_review', payloads.review(w, BOT, 'approved', null));
      expect(await findings(w)).toMatchObject([{ host_action: 'dismiss_review', host_outcome: 'failed' }]);
      expect(await halted(w)).toMatchObject({ halted: true });
    });
    it('a person\'s approval, and the bot\'s other reviews, are left alone', async () => {
      const w = await world();
      const t = deps();
      await deliver(t.deps, 'pull_request_review', payloads.review(w, HUMAN, 'approved', null));
      await deliver(t.deps, 'pull_request_review', payloads.review(w, BOT, 'commented', 'ok'));
      await deliver(t.deps, 'pull_request_review', payloads.review(w, BOT, 'changes_requested', 'no'));
      expect(t.calls.dismiss).toEqual([]);
      expect(await halted(w)).toMatchObject({ halted: false });
    });
  });

  describe('auto-merge armed by the bot', () => {
    it('is disabled with the pull request\'s node id, halts the engine and is recorded', async () => {
      const w = await world();
      const t = deps();
      await deliver(t.deps, 'pull_request', payloads.autoMerge(w, BOT));
      expect(t.calls.disable).toEqual([{ repoId: w.pub, owner: 'acme', name: 'site', prNumber: 7, nodeId: 'PR_kwDOAbCdEf4' }]);
      expect(await halted(w)).toMatchObject({ halted: true });
      expect(await findings(w)).toMatchObject([{ event: 'pull_request', action: 'auto_merge_enabled', reason: 'auto_merge_enabled', host_action: 'disable_auto_merge', host_outcome: 'done' }]);
    });
    it('a person arming auto-merge is not ours to disable', async () => {
      const w = await world();
      const t = deps();
      await deliver(t.deps, 'pull_request', payloads.autoMerge(w, HUMAN));
      expect(t.calls.disable).toEqual([]);
      expect(await halted(w)).toMatchObject({ halted: false });
    });
    it('a failed disable is recorded as failed, and the halt stands', async () => {
      const w = await world();
      await deliver(deps({ disableFails: true }).deps, 'pull_request', payloads.autoMerge(w, BOT));
      expect(await findings(w)).toMatchObject([{ host_outcome: 'failed' }]);
      expect(await halted(w)).toMatchObject({ halted: true });
    });
  });

  describe('when the bot\'s id cannot be read, the event is a leak candidate (fail closed)', () => {
    it('a private name halts whoever wrote it; clean text does not', async () => {
      const w = await world();
      const t = deps({ botId: 'unreadable' });
      await deliver(t.deps, 'issue_comment', payloads.issueComment(w, HUMAN, 'fine'));
      expect(await halted(w)).toMatchObject({ halted: false });
      await deliver(t.deps, 'issue_comment', payloads.issueComment(w, HUMAN, LEAK));
      expect(await halted(w)).toMatchObject({ halted: true });
    });
    it('an approval or an armed auto-merge halts with bot_id_unknown, and nothing is dismissed or disabled', async () => {
      const w1 = await world();
      const t = deps({ botId: 'unreadable' });
      await deliver(t.deps, 'pull_request_review', payloads.review(w1, HUMAN, 'approved', null));
      expect(await findings(w1)).toMatchObject([{ reason: 'bot_id_unknown', host_action: null }]);
      const w2 = await world();
      await deliver(t.deps, 'pull_request', payloads.autoMerge(w2, HUMAN));
      expect(await findings(w2)).toMatchObject([{ reason: 'bot_id_unknown', host_action: null }]);
      expect(t.calls.dismiss).toEqual([]);
      expect(t.calls.disable).toEqual([]);
    });
  });

  describe('when the sender id cannot be read, the event is a leak candidate even though the bot id is known', () => {
    const noSender = <T extends object>(p: T) => Object.fromEntries(Object.entries(p).filter(([k]) => k !== 'sender'));
    const stringSender = <T extends object>(p: T) => ({ ...p, sender: { id: String(HUMAN), login: 'someone' } });
    it.each([['missing', noSender], ['not a number', stringSender]] as const)('a private name halts whoever wrote it, clean text does not (sender %s)', async (_n, mangle) => {
      const w = await world();
      const t = deps();
      await deliver(t.deps, 'issue_comment', mangle(payloads.issueComment(w, HUMAN, 'fine')));
      expect(await halted(w)).toMatchObject({ halted: false });
      await deliver(t.deps, 'issue_comment', mangle(payloads.issueComment(w, HUMAN, LEAK)));
      expect(await halted(w)).toMatchObject({ halted: true });
      expect(await findings(w)).toMatchObject([{ reason: 'private_name', host_action: null }]);
    });
    it('an approval or an armed auto-merge halts with bot_id_unknown, and nothing is dismissed or disabled', async () => {
      const t = deps();
      const w1 = await world();
      await deliver(t.deps, 'pull_request_review', noSender(payloads.review(w1, HUMAN, 'approved', null)));
      expect(await findings(w1)).toMatchObject([{ reason: 'bot_id_unknown', host_action: null }]);
      const w2 = await world();
      await deliver(t.deps, 'pull_request', noSender(payloads.autoMerge(w2, HUMAN)));
      expect(await findings(w2)).toMatchObject([{ reason: 'bot_id_unknown', host_action: null }]);
      expect(t.calls.dismiss).toEqual([]);
      expect(t.calls.disable).toEqual([]);
    });
    it('a person-authored approval with a readable sender is still not the bot\'s and halts nothing', async () => {
      const w = await world();
      await deliver(deps().deps, 'pull_request_review', payloads.review(w, HUMAN, 'approved', null));
      expect(await findings(w)).toEqual([]);
    });
  });

  describe('only the public repo of a two-repo twin is watched', () => {
    it('a publish-mode twin, the twin\'s private repo and an unrelated repo halt nothing and cost no bot read', async () => {
      const t = deps();
      const plain = await world('publish');
      await deliver(t.deps, 'issue_comment', payloads.issueComment(plain, BOT, LEAK));
      expect(await halted(plain)).toMatchObject({ halted: false });
      const w = await world();
      await deliver(t.deps, 'issue_comment', { ...payloads.issueComment(w, BOT, LEAK), repository: repoOf(w, w.privGh) });
      expect(await halted(w)).toMatchObject({ halted: false });
      expect(await findings(w)).toEqual([]);
      expect(t.calls.botReads).toBe(0);
    });
    it('another account\'s delivery naming this repo id halts nothing here', async () => {
      const mine = await world();
      const other = await world();
      await deliver(deps().deps, 'issue_comment', { ...payloads.issueComment(other, BOT, LEAK), repository: repoOf(mine) });
      expect(await halted(mine)).toMatchObject({ halted: false });
      expect(await halted(other)).toMatchObject({ halted: false });
    });
  });

  it('a second finding on an already halted engine is recorded without moving the epoch', async () => {
    const w = await world();
    const t = deps();
    await deliver(t.deps, 'issue_comment', payloads.issueComment(w, BOT, LEAK));
    await deliver(t.deps, 'issue_comment', payloads.issueComment(w, BOT, `again ${LEAK}`));
    expect(await halted(w)).toEqual({ halted: true, epoch: 1, by: null });
    expect(await findings(w)).toHaveLength(2);
    expect(await audits(w)).toEqual(['twin.leak_found', 'engine_halt.set', 'twin.leak_found']);
  });

  it('with no detector wired nothing is read (the test-only path); the production wiring is pinned in apps/web', async () => {
    const w = await world();
    const { deps: d } = deps();
    await deliver({ ...d, leakDetector: undefined }, 'issue_comment', payloads.issueComment(w, BOT, LEAK));
    expect(await halted(w)).toMatchObject({ halted: false });
  });
});
