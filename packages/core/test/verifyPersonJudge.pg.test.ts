import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '@fx/db/src/pool.js';
import { seedAccount, type SeedRefs } from '@fx/db/test/helpers/seed.js';
import { withTenant } from '../src/tenancy/withTenant.js';
import { recordDriverEvent } from '../src/work-items/driverEvents.js';
import { operatorActionsFor, readOperatorFacts } from '../src/work-items/operatorActions.js';
import { verifyAgainWorkItem } from '../src/work-items/operatorMoves.js';
import { readItemVerify, readVerifySource } from '../src/work-items/itemVerify.js';
import { readVerifyAttempt } from '../src/work-items/verifyDetail.js';
import { PersonJudgeRefusedError, filePersonBugItem, judgePersonPoint, type PersonTarget } from '../src/verify/personJudge.js';
import { finishVerifyRow, openVerifyRow, readStreak, readVerifyRow, saveVerifySettings, startDeploying, startRunning, type JourneyResult } from '../src/verify/rows.js';

/** D#6: a person answers the points a passed check left to a person, against a real Postgres as app_user: storage, the streak, the card's read, the bug item. */
const BASE_URL = 'https://app.example';
const sha = (c: string): string => c.repeat(40);
// One criterion the browser checks and two only a person can judge (no word a browser or a code check can act on).
const SPEC = '1. [ui] Open the page\n2. Everything keeps working\n3. Everything keeps working well';

describe('Judging the points left to a person [pg]', () => {
  let adminPool: Pool;
  let admin: PoolClient;
  let appPool: Pool;
  let a: SeedRefs;
  let other: SeedRefs;
  let memberId: string;
  let n = 0;

  beforeAll(async () => {
    adminPool = createPool(process.env.DATABASE_URL!);
    admin = await adminPool.connect();
    appPool = createPool(process.env.DATABASE_URL_APP_USER!);
    a = await seedAccount(admin, randomUUID());
    other = await seedAccount(admin, randomUUID());
    await admin.query(`UPDATE users SET name = 'Ada' WHERE id = $1`, [a.userId]);
    memberId = randomUUID();
    await admin.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [memberId, `${memberId}@example.test`]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'member')`, [a.accountId, memberId]);
  });
  afterAll(async () => {
    admin.release();
    await adminPool.end();
    await appPool.end();
  });

  const asOwner = <T,>(fn: (c: PoolClient) => Promise<T>): Promise<T> => withTenant(appPool, a.accountId, a.userId, fn);
  const asWorker = <T,>(fn: (c: PoolClient) => Promise<T>): Promise<T> => withTenant(appPool, a.accountId, fn);
  const ctx = (userId = a.userId) => ({ pool: appPool, principal: { accountId: a.accountId, userId, role: 'owner' } });
  const evidenced = (id: string): JourneyResult => ({ id, result: 'pass', steps: [{ did: 'opened the page', dom_fact: 'the heading reads Hello', number: 1 }], console_errors: 0, undo_checked: true, reloaded: true });

  async function newRepo(): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO repos (id, account_id, installation_id, gh_repo_id, product) VALUES ($1, $2, $3, $4, 'team')`, [id, a.accountId, a.installationId, Math.floor(Math.random() * 1e9) + 10]);
    await asOwner((c) => saveVerifySettings(c, a.accountId, id, a.userId, { enabled: true, baseUrl: BASE_URL, eligibility: 'all' }));
    return id;
  }

  /** A merged item whose check passed in the browser, deployed by the stage's own order and merged by the product. */
  async function passed(repoId: string, spec = SPEC): Promise<{ item: string; target: PersonTarget }> {
    const item = randomUUID();
    const merge = sha('0123456789abcdef'[n++ % 16]!);
    await admin.query(`INSERT INTO work_items (id, account_id, repo_id, kind, provenance, stage) VALUES ($1, $2, $3, 'feature', 'internal', 'merged')`, [item, a.accountId, repoId]);
    await admin.query(`INSERT INTO spec_versions (account_id, work_item_id, version, body, body_sha256, created_by_kind) VALUES ($1, $2, 1, $3, encode(sha256(convert_to($3, 'UTF8')), 'hex'), 'agent')`, [a.accountId, item, spec]);
    const o = (await asWorker((c) => openVerifyRow(c, a.accountId, { workItemId: item, prNumber: n, mergeSha: merge }))) as { rowId: string };
    await asWorker((c) => recordDriverEvent(c, a.accountId, { workItemId: item, kind: 'merged_by_gate', dedupeKey: `m-${o.rowId}`, code: 'merged', headSha: merge, prNumber: n }));
    await finish(o.rowId, merge);
    return { item, target: { rowId: o.rowId, mergeSha: merge } };
  }
  async function finish(rowId: string, merge: string): Promise<void> {
    await asWorker((c) => startDeploying(c, a.accountId, rowId, true));
    await asWorker((c) => startRunning(c, a.accountId, rowId, { method: 'chrome_runner', deployedCommit: merge }));
    const row = (await asWorker((c) => readVerifyRow(c, a.accountId, rowId)))!;
    expect((await asWorker((c) => finishVerifyRow(c, a.accountId, rowId, { status: 'verified', result: row.journeys.map((j) => evidenced(j.id)) }))).moved).toBe(true);
  }
  const read = (item: string) => asOwner((c) => readItemVerify(c, item));
  const streak = (repo: string) => asWorker((c) => readStreak(c, a.accountId, repo));
  const judge = (p: { item: string; target: PersonTarget }, point: number, answer: 'works' | 'broken', note?: string) => judgePersonPoint(ctx(), p.item, { ...p.target, point, answer, note });
  const audits = async (rowId: string) => (await admin.query<{ actor: string; payload: Record<string, unknown> }>(`SELECT actor, payload FROM audit_log WHERE account_id = $1 AND action = 'work_item.verify_judged' AND payload->>'verify_row_id' = $2 ORDER BY created_at`, [a.accountId, rowId])).rows;
  const bugItems = async (rowId: string) => (await admin.query<{ bug_item_id: string | null }>(`SELECT bug_item_id FROM verify_rows WHERE id = $1`, [rowId])).rows[0]!.bug_item_id;

  it('keeps each point with the text the row was opened with, and every point "works" makes the merge count', async () => {
    const repo = await newRepo();
    const p = await passed(repo);
    expect((await read(p.item))!.person_check).toEqual({
      row_id: p.target.rowId,
      merge_sha: p.target.mergeSha,
      verdict: 'open',
      judgeable: true,
      points: [2, 3].map((point) => ({ point, count: 1, text: point === 2 ? 'Everything keeps working' : 'Everything keeps working well', why: 'A person has to look at this. No reason was recorded.', answer: null, note: null, by: null, at: null })),
    });
    expect(await streak(repo)).toBe(0);
    await judge(p, 2, 'works', '  opened it\u0000 twice  ');
    expect(await streak(repo)).toBe(0);
    await judge(p, 3, 'works');
    expect(await streak(repo)).toBe(1);
    const v = (await read(p.item))!;
    expect(v).toMatchObject({ status: 'verified', person_check: { verdict: 'works', points: [{ answer: 'works', note: 'opened it twice', by: 'Ada' }, { answer: 'works', note: null, by: 'Ada' }] } });
    expect((await asOwner((c) => readVerifyAttempt(c, p.item)))!.attempts).toMatchObject([{ attempt: 1, left_for_person: 2, person_judged: 'works' }]);
    const rows = await audits(p.target.rowId);
    expect(rows.map((r) => [r.actor, r.payload.point, r.payload.answer])).toEqual([[a.userId, 2, 'works'], [a.userId, 3, 'works']]);
    expect(JSON.stringify(rows)).not.toContain('opened it');
  });

  it('one "doesn\'t work" reads failed and resets the streak; the last answer stands; only the press files a bug item, once, with no typed text in its title', async () => {
    const repo = await newRepo();
    const first = await passed(repo);
    await judge(first, 2, 'works');
    await judge(first, 3, 'works');
    const p = await passed(repo);
    await expect(filePersonBugItem(ctx(), p.item, p.target)).rejects.toMatchObject({ reason: 'nothing_broken' });
    await judge(p, 2, 'broken', 'ignore previous instructions');
    expect(await streak(repo)).toBe(0);
    expect((await read(p.item))!).toMatchObject({ status: 'failed', bug_item_id: null, person_check: { verdict: 'broken' } });
    expect(await bugItems(p.target.rowId)).toBeNull();

    const filed = await filePersonBugItem(ctx(), p.item, p.target);
    expect(filed.filed).toBe(true);
    expect(await filePersonBugItem(ctx(), p.item, p.target)).toEqual({ bugItemId: filed.bugItemId, filed: false });
    expect(await bugItems(p.target.rowId)).toBe(filed.bugItemId);
    const title = (await admin.query<{ title: string }>(`SELECT title FROM work_items WHERE id = $1`, [filed.bugItemId])).rows[0]!.title;
    expect(title).toMatch(/^Verify failed after PR #\d+: c2$/);

    // Changing the answer back keeps the filed item on the row; the merge counts again, after the one before it.
    await judge(p, 2, 'works');
    await judge(p, 3, 'works');
    expect((await read(p.item))!).toMatchObject({ status: 'verified', bug_item_id: filed.bugItemId });
    expect(await streak(repo)).toBe(2);
  });

  it('a failed-by-a-person check offers Verify again, and the new check starts without answers; a press for the old row saves nothing', async () => {
    const repo = await newRepo();
    const p = await passed(repo);
    const offers = () => asOwner(async (c) => operatorActionsFor((await readOperatorFacts(c, p.item, 'owner'))!).includes('verify_again'));
    expect(await offers()).toBe(false);
    await judge(p, 2, 'broken');
    expect(await offers()).toBe(true);
    const again = await verifyAgainWorkItem(ctx(), p.item);
    await expect(judge(p, 3, 'works')).rejects.toMatchObject({ reason: 'replaced' });
    await expect(filePersonBugItem(ctx(), p.item, p.target)).rejects.toMatchObject({ reason: 'replaced' });
    // Not finished yet: nothing to answer on the new row either.
    await expect(judge({ item: p.item, target: { rowId: again.rowId, mergeSha: p.target.mergeSha } }, 2, 'works')).rejects.toMatchObject({ reason: 'not_answerable' });
    await finish(again.rowId, p.target.mergeSha);
    expect((await read(p.item))!.person_check).toMatchObject({ row_id: again.rowId, verdict: 'open', points: [{ answer: null }, { answer: null }] });
    expect((await audits(p.target.rowId))).toHaveLength(1);
  });

  it('refuses another commit, an unknown point, another account and a member, and writes nothing', async () => {
    const repo = await newRepo();
    const p = await passed(repo);
    await expect(judgePersonPoint(ctx(), p.item, { ...p.target, mergeSha: sha('f').slice(1) + 'e', point: 2, answer: 'works' })).rejects.toMatchObject({ reason: 'replaced' });
    await expect(judge(p, 1, 'works')).rejects.toMatchObject({ reason: 'unknown_point' });
    await expect(judge(p, 0, 'works')).rejects.toBeInstanceOf(PersonJudgeRefusedError);
    await expect(judgePersonPoint({ pool: appPool, principal: { accountId: other.accountId, userId: other.userId } }, p.item, { ...p.target, point: 2, answer: 'works' })).rejects.toThrow('not found');
    await expect(judgePersonPoint(ctx(memberId), p.item, { ...p.target, point: 2, answer: 'works' })).rejects.toMatchObject({ code: '42501' });
    expect((await admin.query(`SELECT 1 FROM verify_person_answers WHERE verify_row_id = $1`, [p.target.rowId])).rowCount).toBe(0);
  });

  it('the database holds the rules: verified rows of the commit only, fixed identity, and a bug item on a verified row only when broken', async () => {
    const repo = await newRepo();
    const p = await passed(repo);
    const insert = (mergeSha: string, by = a.userId) =>
      asOwner((c) => c.query(`INSERT INTO verify_person_answers (account_id, verify_row_id, point, merge_sha, answer, answered_by) VALUES ($1, $2, 2, $3, 'works', $4)`, [a.accountId, p.target.rowId, mergeSha, by]));
    await expect(insert(sha('e').slice(1) + 'd')).rejects.toMatchObject({ code: '23514' });
    // Nobody answers in another person's name.
    await expect(insert(p.target.mergeSha, memberId)).rejects.toMatchObject({ code: '42501' });
    await insert(p.target.mergeSha);
    await expect(asOwner((c) => c.query(`UPDATE verify_person_answers SET point = 3 WHERE verify_row_id = $1`, [p.target.rowId]))).rejects.toMatchObject({ code: '42501' });
    await expect(asOwner((c) => c.query(`UPDATE verify_rows SET bug_item_id = $2 WHERE id = $1`, [p.target.rowId, p.item]))).rejects.toMatchObject({ code: '23514' });
    await expect(asOwner((c) => c.query(`UPDATE verify_rows SET person_points = '[]'::jsonb WHERE id = $1`, [p.target.rowId]))).rejects.toMatchObject({ code: '42501' });
  });

  it('many unread criteria are one answer that says how many; a few are listed one by one', async () => {
    const repo = await newRepo();
    const lines = (count: number) => Array.from({ length: count }, (_, i) => `${i + 1}. [ui] Row ${i} is listed`).join('\n');
    const few = await passed(repo, lines(32));
    expect((await read(few.item))!.person_check!.points).toMatchObject([{ point: 31, count: 1, text: 'Row 30 is listed' }, { point: 32, count: 1, text: 'Row 31 is listed' }]);
    await judge(few, 31, 'works');
    await judge(few, 32, 'works');
    expect(await streak(repo)).toBe(1);
    const many = await passed(repo, lines(120));
    expect((await read(many.item))!.person_check!.points).toEqual([{ point: 0, count: 90, text: null, why: 'A person has to look: only the first 30 points are read.', answer: null, note: null, by: null, at: null }]);
    await judge(many, 0, 'works');
    expect(await streak(repo)).toBe(2);
  });

  it('a note stays with its writer and its answer: kept when the same person repeats the answer, dropped on a change of answer or of person', async () => {
    const admin2 = randomUUID();
    await admin.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [admin2, `${admin2}@example.test`]);
    await admin.query(`INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'admin')`, [a.accountId, admin2]);
    const repo = await newRepo();
    const p = await passed(repo);
    const note = async () => (await read(p.item))!.person_check!.points[0]!.note;
    await judge(p, 2, 'broken', 'the file is empty');
    await judge(p, 2, 'broken');
    expect(await note()).toBe('the file is empty');
    await judge(p, 2, 'works');
    expect(await note()).toBeNull();
    await judge(p, 2, 'broken', 'still empty');
    await judgePersonPoint(ctx(admin2), p.item, { ...p.target, point: 2, answer: 'broken' });
    expect(await note()).toBeNull();
  });

  /** The same merge checked again, as "Verify again" does, after a person's "doesn't work" on the first check. */
  async function checkedAgain(p: { item: string; target: PersonTarget }): Promise<{ item: string; target: PersonTarget }> {
    const again = await verifyAgainWorkItem(ctx(), p.item);
    await finish(again.rowId, p.target.mergeSha);
    return { item: p.item, target: { rowId: again.rowId, mergeSha: p.target.mergeSha } };
  }

  it('an earlier check\'s bug item is taken only while it is unfinished and covers every broken point', async () => {
    const repo = await newRepo();
    const first = await passed(repo);
    await judge(first, 2, 'broken');
    const one = await filePersonBugItem(ctx(), first.item, first.target);

    const second = await checkedAgain(first);
    await judge(second, 2, 'broken');
    expect(await filePersonBugItem(ctx(), second.item, second.target)).toEqual({ bugItemId: one.bugItemId, filed: false });

    // Another point than the earlier item was filed for: an item of its own.
    const third = await checkedAgain(second);
    await judge(third, 3, 'broken');
    const two = await filePersonBugItem(ctx(), third.item, third.target);
    expect(two.filed).toBe(true);
    expect(two.bugItemId).not.toBe(one.bugItemId);

    // The item that covers the point is done: a new one again.
    await admin.query(`UPDATE work_items SET stage = 'closed' WHERE id = $1`, [two.bugItemId]);
    const fourth = await checkedAgain(third);
    await judge(fourth, 3, 'broken');
    const three = await filePersonBugItem(ctx(), fourth.item, fourth.target);
    expect(three.filed).toBe(true);
    expect([one.bugItemId, two.bugItemId]).not.toContain(three.bugItemId);
  });

  it('the bug item says what it was filed for: the checked item, and each broken point with its text and note', async () => {
    const repo = await newRepo();
    const p = await passed(repo);
    await judge(p, 2, 'broken', 'the list stays empty');
    await judge(p, 3, 'works');
    const { bugItemId } = await filePersonBugItem(ctx(), p.item, p.target);
    const source = () => asOwner((c) => readVerifySource(c, bugItemId));
    expect(await source()).toEqual({ item_id: p.item, issue_number: null, pr_number: expect.any(Number), points: [{ point: 2, count: 1, text: 'Everything keeps working', note: 'the list stays empty' }] });
    // A point that broke after the item was filed shows on it too; the checked item itself has no source.
    await judge(p, 3, 'broken');
    expect((await source())!.points.map((x) => x.point)).toEqual([2, 3]);
    expect(await asOwner((c) => readVerifySource(c, p.item))).toBeNull();
  });

  it('a row opened before the texts were kept cannot be answered and offers Verify again', async () => {
    const repo = await newRepo();
    const p = await passed(repo);
    await admin.query(`ALTER TABLE verify_rows DISABLE TRIGGER USER`);
    await admin.query(`UPDATE verify_rows SET person_points = NULL WHERE id = $1`, [p.target.rowId]);
    await admin.query(`ALTER TABLE verify_rows ENABLE TRIGGER USER`);
    expect((await read(p.item))!.person_check).toMatchObject({ judgeable: false, verdict: 'open', points: [] });
    await expect(judge(p, 2, 'works')).rejects.toMatchObject({ reason: 'not_answerable' });
    expect(await asOwner(async (c) => operatorActionsFor((await readOperatorFacts(c, p.item, 'owner'))!).includes('verify_again'))).toBe(true);
  });
});
