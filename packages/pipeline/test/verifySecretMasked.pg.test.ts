import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { seedAccount, type SeedRefs } from '@fx/db/test/helpers/seed.js';
import { withTenant } from '@fx/core/src/tenancy/withTenant.js';
import { finishVerifyRow, openVerifyRow, saveVerifySettings, startDeploying, startRunning, type JourneyResult } from '@fx/core/src/verify/rows.js';
import { readVerifyAttempt } from '@fx/core/src/work-items/verifyDetail.js';
import { parseEnvelope } from '../src/verify/envelope.js';

/** [pg] D#749: a tester's answer read by `parseEnvelope`, stored and read back as a member: a secret on the page is masked all the way. */
const sha = (c: string): string => c.repeat(40);
const SPEC = '1. [ui] First thing works\n2. [ui] Second thing works';
const ev = (id: string, result: JourneyResult['result'] = 'pass'): JourneyResult => ({ id, result, steps: [{ did: 'opened the page', dom_fact: 'the heading reads Hello', number: 1 }], console_errors: 0, undo_checked: true, reloaded: true });

describe('a secret on a checked page [pg]', { timeout: 120_000 }, () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let a: SeedRefs;
  let memberId: string;

  beforeAll(async () => {
    adminPool = createPool(process.env.PIPELINE_DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.PIPELINE_DATABASE_URL_APP_USER!);
    a = await seedAccount(admin, randomUUID());
    memberId = randomUUID();
    await admin.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [memberId, `${memberId}@example.test`]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')`, [a.accountId, memberId]);
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await appPool.end();
  });

  const owner = <T,>(fn: (c: PoolClient) => Promise<T>): Promise<T> => withTenant(appPool, a.accountId, a.userId, fn);
  const asMember = <T,>(fn: (c: PoolClient) => Promise<T>): Promise<T> => withTenant(appPool, a.accountId, memberId, fn);

  async function newRepo(on = true, label: string | null = null): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product) VALUES ($1, $2, $3, $4, 'team')`, [id, a.accountId, a.installationId, Math.floor(Math.random() * 1e9) + 10]);
    if (on) await owner((c) => saveVerifySettings(c, a.accountId, id, a.userId, { enabled: true, baseUrl: 'https://app.example', eligibility: 'all', ...(label === null ? {} : { testAccountLabel: label }) }));
    return id;
  }
  async function newItem(repoId: string): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage) VALUES ($1, $2, $3, 'feature', 'internal', 'merged')`, [id, a.accountId, repoId]);
    await admin.query(`INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, $3, encode(sha256(convert_to($3, 'UTF8')), 'hex'), 'agent')`, [a.accountId, id, SPEC]);
    return id;
  }
  async function open(itemId: string, mergeSha = sha('a'), pr = 57): Promise<string> {
    const o = await withTenant(appPool, a.accountId, (c) => openVerifyRow(c, a.accountId, { workItemId: itemId, prNumber: pr, mergeSha }));
    if (!o.opened) throw new Error(`not opened: ${o.reason}`);
    return o.rowId;
  }
  const worker = <T,>(fn: (c: PoolClient) => Promise<T>): Promise<T> => withTenant(appPool, a.accountId, fn);
  async function toRunning(rowId: string, method: 'chrome_runner' | 'playwright_runner' = 'playwright_runner'): Promise<void> {
    await worker(async (c) => {
      await startDeploying(c, a.accountId, rowId, true);
      await startRunning(c, a.accountId, rowId, { method, deployedCommit: sha('a') });
    });
  }
  const read = (itemId: string, attempt?: number) => asMember((c) => readVerifyAttempt(c, itemId, attempt));
  const finish = (row: string, input: Parameters<typeof finishVerifyRow>[3]) => worker((c) => finishVerifyRow(c, a.accountId, row, input));

  it('a secret on the page is masked in the sentence and in the note', async () => {
    const item = await newItem(await newRepo(true));
    const row = await open(item);
    await toRunning(row);
    // Put together here so that no scanner reads this file as holding a key.
    const key = 'ghp_' + 'a1B2'.repeat(9);
    const fact = `the page prints ${key.slice(0, 10)}\u200b${key.slice(10)}`;
    const parsed = parseEnvelope({ journeys: [ev('c1'), { id: 'c2', result: 'fail', steps: [{ did: 'opened the page', dom_fact: fact }], console_errors: 0, undo_checked: false, reloaded: false }] });
    if (!parsed.ok) throw new Error(parsed.rejection);
    await finish(row, { status: 'failed', result: parsed.journeys });
    const stored = await admin.query<{ result: string }>(`SELECT result::text AS result FROM verify_rows WHERE id = $1`, [row]);
    expect(stored.rows[0]!.result).not.toContain(key.slice(10, 22));
    const failed = (await read(item))!.journeys[1]!;
    expect(failed.why).toMatch(/^Failed: the page showed "the page prints /);
    expect(JSON.stringify(failed)).not.toContain(key.slice(10, 22));
  });
});
