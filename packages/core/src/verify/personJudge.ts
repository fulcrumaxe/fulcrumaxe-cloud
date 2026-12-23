import type { Pool, PoolClient } from 'pg';
import { NotFoundError } from '../tenancy/errors.js';
import { withTenant } from '../tenancy/withTenant.js';
import { TERMINAL_WORK_ITEM_STAGES } from '../work-items/stages.js';
import { cleanVerifyText } from './journeys.js';
import { insertAndAttach, BugItemNotAttachedError } from './bugItem.js';
import { PERSON_NOTE_MAX, requiredPoints, type PersonAnswer, type PersonRow } from './personAnswers.js';
import { attachBugItem } from './rows.js';
import { resolveVerifyHome } from './siblings.js';

/**
 * D#6: the two things a person does with the points a check left to them: answer one, and, after a "doesn't work", file the bug item. Both act on the row and the
 * merge commit the person was looking at: when the item's newest check is another one, nothing is written (`replaced`). Both run in one tenant transaction under the
 * lock "Verify again" takes for the merge, so an answer never lands on a row that is being replaced. Who may do this is the route's rule (a signed-in owner or admin);
 * the table's policies and the audit definer hold it again.
 */
export type PersonJudgeReason = 'replaced' | 'not_answerable' | 'unknown_point' | 'nothing_broken';

const MESSAGES: Record<PersonJudgeReason, string> = {
  replaced: 'this check has been replaced since you opened it; nothing was saved',
  not_answerable: 'this check has no point that can be answered',
  unknown_point: 'this check has no such point',
  nothing_broken: 'no point is answered "doesn\'t work"; no bug was filed',
};

export class PersonJudgeRefusedError extends Error {
  constructor(public readonly reason: PersonJudgeReason) {
    super(MESSAGES[reason]);
    this.name = 'PersonJudgeRefusedError';
  }
}

export interface PersonJudgeCtx {
  pool: Pool;
  principal: { accountId: string; userId: string };
}

/** The row and the merge commit the person was looking at. */
export interface PersonTarget {
  rowId: string;
  mergeSha: string;
}

interface JudgedRow extends PersonRow {
  status: string;
  pr_number: number;
  repo_id: string;
  work_item_id: string;
  bug_item_id: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The item's newest check, locked against "Verify again", when it is still the one the person named and it passed in the browser. */
async function namedRow(client: PoolClient, accountId: string, itemId: string, target: PersonTarget): Promise<JudgedRow> {
  if (!UUID_RE.test(itemId)) throw new NotFoundError('not found');
  const item = await client.query(`SELECT 1 FROM work_items WHERE id = $1::uuid AND account_id = $2`, [itemId, accountId]);
  if (item.rowCount === 0) throw new NotFoundError('not found');
  const home = (await resolveVerifyHome(client, itemId)).homeId;
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`verify_row:${home}:${target.mergeSha}`]);
  const { rows } = await client.query<JudgedRow>(
    `SELECT r.id, r.account_id, r.repo_id, r.work_item_id, r.pr_number, r.merge_sha, r.status, r.bug_item_id, r.person_criteria, r.unread_criteria, r.person_points
       FROM verify_rows r
       JOIN verify_settings s ON s.account_id = r.account_id AND s.repo_id = r.repo_id AND s.enabled
      WHERE r.account_id = $1 AND r.work_item_id = $2::uuid
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT 1`,
    [accountId, home],
  );
  const row = rows[0];
  if (row === undefined || row.id !== target.rowId.toLowerCase() || row.merge_sha !== target.mergeSha) throw new PersonJudgeRefusedError('replaced');
  if (row.status !== 'verified' || requiredPoints(row).length === 0) throw new PersonJudgeRefusedError('not_answerable');
  return row;
}

async function audit(client: PoolClient, payload: Record<string, unknown>): Promise<void> {
  await client.query('SELECT audit_write_work_item_action($1::text, $2::jsonb)', ['work_item.verify_judged', JSON.stringify(payload)]);
}

/**
 * Saves one answer (the last answer to a point stands) and the audit row. The note is kept on the answer only, never in the audit row. A note belongs to who wrote it
 * and to the answer it was written with: a press without one keeps it only when the same person gives the same answer again.
 */
export async function judgePersonPoint(ctx: PersonJudgeCtx, itemId: string, input: PersonTarget & { point: number; answer: PersonAnswer; note?: string | null }): Promise<void> {
  const { accountId, userId } = ctx.principal;
  const note = cleanVerifyText(input.note ?? '', PERSON_NOTE_MAX);
  await withTenant(ctx.pool, accountId, userId, async (client) => {
    const row = await namedRow(client, accountId, itemId, input);
    if (!requiredPoints(row).some((p) => p.point === input.point)) throw new PersonJudgeRefusedError('unknown_point');
    await client.query(
      `INSERT INTO verify_person_answers (account_id, verify_row_id, point, merge_sha, answer, note, answered_by) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (verify_row_id, point) DO UPDATE SET answer = EXCLUDED.answer,
         note = CASE WHEN EXCLUDED.note IS NULL AND verify_person_answers.answered_by = EXCLUDED.answered_by AND verify_person_answers.answer = EXCLUDED.answer THEN verify_person_answers.note ELSE EXCLUDED.note END,
answered_by = EXCLUDED.answered_by, answered_at = now()`,
      [accountId, row.id, input.point, row.merge_sha, input.answer, note === '' ? null : note, userId],
    );
    await audit(client, { work_item_id: row.work_item_id, verify_row_id: row.id, merge_sha: row.merge_sha, point: input.point, answer: input.answer });
  });
}

/**
 * The bug item for a check a person failed: the same item a failed check files (title of ids only, so no typed or Spec text reaches a later prompt), attached to the
 * row once; the item's own card reads the failed points from the row (itemVerify.ts). A second press answers with the item the row already has. An earlier check's item
 * for the same merge is taken only while it is unfinished and was filed for every point that is broken now; otherwise a new one is filed.
 */
export async function filePersonBugItem(ctx: PersonJudgeCtx, itemId: string, target: PersonTarget): Promise<{ bugItemId: string; filed: boolean }> {
  const { accountId, userId } = ctx.principal;
  return withTenant(ctx.pool, accountId, userId, async (client) => {
    const row = await namedRow(client, accountId, itemId, target);
    const broken = await client.query<{ point: number }>(`SELECT point FROM verify_person_answers WHERE account_id = $1 AND verify_row_id = $2 AND answer = 'broken' ORDER BY point`, [accountId, row.id]);
    if (broken.rows.length === 0) throw new PersonJudgeRefusedError('nothing_broken');
    if (row.bug_item_id !== null) return { bugItemId: row.bug_item_id, filed: false };
    const ids = broken.rows.map((b) => (b.point === 0 ? 'unread' : `c${b.point}`));
    const earlier = await client.query<{ bug_item_id: string }>(
      `SELECT r.bug_item_id FROM verify_rows r JOIN work_items w ON w.account_id = r.account_id AND w.id = r.bug_item_id
        WHERE r.account_id = $1 AND r.work_item_id = $2 AND r.merge_sha = $3 AND r.id <> $4 AND COALESCE(w.stage, '') <> ALL($5::text[])
          AND $6::text[] <@ ARRAY(
            SELECT CASE WHEN a.point = 0 THEN 'unread' ELSE 'c' || a.point END FROM verify_rows o JOIN verify_person_answers a ON a.account_id = o.account_id AND a.verify_row_id = o.id AND a.answer = 'broken'
              WHERE o.account_id = r.account_id AND o.bug_item_id = r.bug_item_id
            UNION SELECT j->>'id' FROM verify_rows o, jsonb_array_elements(COALESCE(o.result, '[]'::jsonb)) j WHERE o.account_id = r.account_id AND o.bug_item_id = r.bug_item_id AND j->>'result' = 'fail')
        ORDER BY r.created_at, r.id LIMIT 1`,
      [accountId, row.work_item_id, row.merge_sha, row.id, [...TERMINAL_WORK_ITEM_STAGES], ids],
    );
    let bugItemId = earlier.rows[0]?.bug_item_id;
    const filed = bugItemId === undefined;
    if (bugItemId === undefined) {
      bugItemId = await insertAndAttach(client, accountId, row.id, row, ids);
    } else if (!(await attachBugItem(client, accountId, row.id, bugItemId))) {
      throw new BugItemNotAttachedError();
    }
    await audit(client, { work_item_id: row.work_item_id, verify_row_id: row.id, merge_sha: row.merge_sha, bug_item_id: bugItemId });
    return { bugItemId, filed };
  });
}
