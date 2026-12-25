import type { PoolClient } from 'pg';
import { cleanVerifyText, type PersonPoint } from './journeys.js';
import { personWhy } from './why.js';

/**
 * D#6: what a person answered about the points a verified row left to a person (migration 1242). A point is a criterion's number; point 0 is the one answer for every
 * criterion past the ones the check reads, when there are too many to list. The note is a person's free text: stored cleaned, shown as text, never put in a prompt.
 */
export const PERSON_NOTE_MAX = 500;
export const PERSON_ANSWERS = ['works', 'broken'] as const;
export type PersonAnswer = (typeof PERSON_ANSWERS)[number];
/** `open`: some point is unanswered. `works`: every point is. `broken`: at least one point does not work. */
export type PersonVerdict = 'open' | 'works' | 'broken';

export interface PersonCheckPoint {
  point: number;
  /** How many criteria this one answer covers: above 1 only for point 0. */
  count: number;
  /** The criterion's text as the row was opened with it; null for point 0. */
  text: string | null;
  /** D#6: why a person has to look, as one sentence in our words. */
  why?: string;
  answer: PersonAnswer | null;
  note: string | null;
  /** Who answered last, by name; null when nobody has, or the account that did is gone or nameless. */
  by: string | null;
  at: string | null;
}

export interface PersonCheck {
  row_id: string;
  merge_sha: string;
  verdict: PersonVerdict;
  /** False for a row opened before the criteria's texts were kept: nothing can be answered on it, and "Verify again" opens one that can. */
  judgeable: boolean;
  points: PersonCheckPoint[];
  /** Set by the activity read: whether the reader may answer (owner or admin). */
  can_answer?: boolean;
}

/** The part of a row the points come from. */
export interface PersonRow {
  id: string;
  account_id: string;
  merge_sha: string;
  person_criteria: number[] | null;
  unread_criteria: number | null;
  person_points: PersonPoint[] | null;
}

/** The points of a row that can be answered, without their answers. Empty when the row cannot be judged or left nothing to a person. */
export function requiredPoints(row: Pick<PersonRow, 'person_criteria' | 'unread_criteria' | 'person_points'>): { point: number; count: number; text: string | null }[] {
  if (!Array.isArray(row.person_points)) return [];
  const listed = row.person_points.filter((p) => Number.isInteger(p?.n) && p.n >= 1 && p.n <= 999 && typeof p.text === 'string').map((p) => ({ point: p.n, count: 1, text: p.text }));
  const unread = row.unread_criteria ?? 0;
  return unread > 0 && !listed.some((p) => p.point > 30) ? [...listed, { point: 0, count: unread, text: null }] : listed;
}

/** The row's person check: its points, each with the last answer. Null when the row left nothing to a person. */
export async function readPersonCheck(client: Pick<PoolClient, 'query'>, row: PersonRow): Promise<PersonCheck | null> {
  const left = (row.person_criteria?.length ?? 0) + (row.unread_criteria ?? 0);
  if (left === 0) return null;
  const { rows } = await client.query<{ point: number; answer: PersonAnswer; note: string | null; name: string | null; answered_at: Date }>(
    `SELECT a.point, a.answer, a.note, COALESCE(NULLIF(u.name, ''), NULLIF(u.github_login, '')) AS name, a.answered_at
       FROM verify_person_answers a LEFT JOIN users u ON u.id = a.answered_by
      WHERE a.account_id = $1 AND a.verify_row_id = $2`,
    [row.account_id, row.id],
  );
  const answers = new Map(rows.map((a) => [a.point, a]));
  const points = requiredPoints(row).map((p) => {
    const why = personWhy(p.point, row.person_points?.find((s) => s.n === p.point)?.why);
    const a = answers.get(p.point);
    const note = a === undefined || a.note === null ? '' : cleanVerifyText(a.note, PERSON_NOTE_MAX);
    const name = a === undefined || a.name === null ? '' : cleanVerifyText(a.name, 100);
    return { ...p, why, answer: a?.answer ?? null, note: note === '' ? null : note, by: name === '' ? null : name, at: a === undefined ? null : a.answered_at.toISOString() };
  });
  const judgeable = Array.isArray(row.person_points);
  const verdict: PersonVerdict = points.some((p) => p.answer === 'broken') ? 'broken' : points.length > 0 && points.every((p) => p.answer === 'works') ? 'works' : 'open';
  return { row_id: row.id, merge_sha: row.merge_sha, verdict, judgeable, points };
}
