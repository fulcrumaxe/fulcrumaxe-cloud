import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '@fx/db/src/pool.js';
import { handleGithubWebhookEventForApp, type GithubWebhookDbDeps, type GithubWebhookPayload } from '../src/index.js';

/** D#845 TR-1: `repository` and `repository_ruleset` deliveries (and an installation's repository change) mark a two-repo twin's check due; nothing else is touched. */
describe('two-repo check due mark from webhooks (D#845 TR-1)', () => {
  let adminPool: Pool;
  let appUserPool: Pool;
  let platformOpsPool: Pool;
  let admin: PoolClient;
  let nextGh = 9_400_000;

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

  async function world(mode: 'publish' | 'two_repo') {
    const acct = randomUUID();
    await admin.query(`INSERT INTO accounts (id, plan, stripe_customer_id, status) VALUES ($1, 'starter', $2, 'active')`, [acct, `cus_${acct}`]);
    const inst = randomUUID();
    const gh = nextGh++;
    await admin.query(`INSERT INTO installations (id, account_id, gh_installation_id, app_kind) VALUES ($1, $2, $3, 'team')`, [inst, acct, gh]);
    await admin.query(`INSERT INTO installation_installers (gh_installation_id, app_kind, installer_gh_user_id) VALUES ($1, 'team', 1)`, [gh]);
    const ids = { pub: randomUUID(), priv: randomUUID(), pubGh: nextGh++, privGh: nextGh++ };
    for (const [id, ghId, name] of [[ids.pub, ids.pubGh, 'site'], [ids.priv, ids.privGh, 'site-private']] as const) {
      await admin.query(`INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product, gh_owner, gh_name) VALUES ($1, $2, $3, $4, 'team', 'acme', $5)`, [id, acct, inst, ghId, name]);
    }
    const twin = (await admin.query<{ id: string }>(`INSERT INTO repo_twins (account_id, public_repo_id, private_repo_id, private_name, state, mode) VALUES ($1, $2, $3, 'site-private', 'ready', $4) RETURNING id`, [acct, ids.pub, ids.priv, mode])).rows[0]!.id;
    await admin.query(`INSERT INTO twin_two_repo_checks (twin_id, account_id, result, checked_at) VALUES ($1, $2, '{"ok":true}', now())`, [twin, acct]);
    return { acct, gh, twin, ...ids };
  }
  const due = async (twin: string) => (await admin.query<{ due: boolean }>('SELECT due FROM twin_two_repo_checks WHERE twin_id = $1', [twin])).rows[0]!.due;
  const deps = (): GithubWebhookDbDeps => ({ appUserPool, platformOpsPool });
  const deliver = (name: 'repository' | 'repository_ruleset' | 'branch_protection_rule' | 'branch_protection_configuration' | 'installation_repositories', payload: object) => handleGithubWebhookEventForApp(deps(), name, payload as GithubWebhookPayload, randomUUID(), 'team');

  it.each(['repository_ruleset', 'repository', 'branch_protection_rule', 'branch_protection_configuration'] as const)('%s marks the twin due, whichever side of the pair it names', async (name) => {
    const w = await world('two_repo');
    expect(await due(w.twin)).toBe(false);
    await deliver(name, { action: 'edited', installation: { id: w.gh }, repository: { id: w.pubGh, name: 'site', full_name: 'acme/site' } });
    expect(await due(w.twin)).toBe(true);
    await admin.query('UPDATE twin_two_repo_checks SET due = false WHERE twin_id = $1', [w.twin]);
    await deliver(name, { action: 'edited', installation: { id: w.gh }, repository: { id: w.privGh, name: 'site-private', full_name: 'acme/site-private' } });
    expect(await due(w.twin)).toBe(true);
  });

  it('an installation_repositories removal of either repository marks it due too', async () => {
    const w = await world('two_repo');
    await deliver('installation_repositories', { action: 'removed', installation: { id: w.gh }, repositories_removed: [{ id: w.pubGh }] });
    expect(await due(w.twin)).toBe(true);
  });

  it('a twin in publish mode is never marked, and a delivery with no usable repository id writes nothing', async () => {
    const plain = await world('publish');
    for (const ev of ['repository_ruleset', 'branch_protection_rule', 'branch_protection_configuration'] as const) await deliver(ev, { action: 'edited', installation: { id: plain.gh }, repository: { id: plain.pubGh, name: 'site', full_name: 'acme/site' } });
    expect(await due(plain.twin)).toBe(false);
    const w = await world('two_repo');
    await deliver('repository_ruleset', { action: 'edited', installation: { id: w.gh }, repository: { name: 'site', full_name: 'acme/site' } });
    expect(await due(w.twin)).toBe(false);
  });

  it("another account's delivery for a repository id it does not own marks nothing", async () => {
    const mine = await world('two_repo');
    const other = await world('two_repo');
    await deliver('repository_ruleset', { action: 'edited', installation: { id: other.gh }, repository: { id: mine.pubGh, name: 'site', full_name: 'acme/site' } });
    expect(await due(mine.twin)).toBe(false);
  });
});
