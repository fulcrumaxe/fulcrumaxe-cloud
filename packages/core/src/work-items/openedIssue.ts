import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';

/**
 * The GitHub issue a person has the platform open for a work item with none (migration 1276). Only a person's press opens one, never twice for one item, and
 * the text is exactly what the person confirmed: no footer and no marker is added. So an issue is known as ours by two things together: our own app opened it
 * and its text is the confirmed text, or its number is the stored one. Every function needs a `withTenant` transaction.
 */

/** A press holding an item this long with no answer stored may be taken again: the client gives GitHub far less. */
export const POSTING_LOST_AFTER_MS = 2 * 60 * 1000;

/** GitHub's list may not show a new issue for a while: an empty search this soon after a post proves nothing, so nothing is posted. */
export const SEARCH_LAG_MS = 10 * 60 * 1000;

/** GitHub keeps line endings as they were typed in a browser; both sides are compared with `\n` and without outer space. */
// NUL cannot be stored in Postgres, and another author's title may hold one.
export const issueText = (text: string): string => text.replace(/\u0000/g, '').replace(/\r\n?/g, '\n').trim();
export const issueBodySha = (body: string): string => createHash('sha256').update(issueText(body), 'utf8').digest('hex');

export type OpenedIssueClaim =
  | { outcome: 'claimed'; at: Date }
  /** An earlier press never got its answer: the caller looks for that issue on GitHub before posting again. */
  | { outcome: 'lost'; since: Date; title: string; bodySha: string }
  | { outcome: 'exists'; number: number }
  | { outcome: 'busy' }
  | { outcome: 'not_offered' };

/** Takes the one press of an item. Two at once: the row lock lets one through. */
export async function claimOpenedIssue(client: PoolClient, accountId: string, workItemId: string, text: { title: string; body: string }, now: Date = new Date()): Promise<OpenedIssueClaim> {
  const { rows } = await client.query<{ gh_number: string | null; state: string | null; number: number | null; at: Date | null; posted: Date | null; title: string | null; sha: string | null }>(
    `SELECT gh_number::text AS gh_number, opened_issue_state AS state, opened_issue_number AS number, opened_issue_at AS at, opened_issue_posted_at AS posted, opened_issue_title AS title, opened_issue_body_sha256 AS sha
       FROM work_items WHERE account_id = $1 AND id = $2 FOR UPDATE`,
    [accountId, workItemId],
  );
  const item = rows[0];
  if (item === undefined || item.gh_number !== null) return { outcome: 'not_offered' };
  if (item.number !== null) return { outcome: 'exists', number: item.number };
  if (item.state === 'posting') {
    if (now.getTime() - item.at!.getTime() < POSTING_LOST_AFTER_MS) return { outcome: 'busy' };
    // Taken over under the same row lock, so one press looks and posts.
    await client.query('UPDATE work_items SET opened_issue_at = $3 WHERE account_id = $1 AND id = $2', [accountId, workItemId, now]);
    return { outcome: 'lost', since: item.posted!, title: item.title!, bodySha: item.sha! };
  }
  await client.query(`UPDATE work_items SET opened_issue_state = 'posting', opened_issue_at = $3, opened_issue_posted_at = $3, opened_issue_title = $4, opened_issue_body_sha256 = $5 WHERE account_id = $1 AND id = $2`, [
    accountId,
    workItemId,
    now,
    issueText(text.title),
    issueBodySha(text.body),
  ]);
  return { outcome: 'claimed', at: now };
}

/** A press that took a lost one over and posted nothing gives it back, so the next press looks again at once instead of being told it is being created. */
export async function giveBackLostIssue(client: PoolClient, accountId: string, workItemId: string, now: Date): Promise<void> {
  await client.query(`UPDATE work_items SET opened_issue_at = $3 WHERE account_id = $1 AND id = $2 AND opened_issue_state = 'posting' AND opened_issue_at = $4`, [
    accountId,
    workItemId,
    new Date(now.getTime() - POSTING_LOST_AFTER_MS),
    now,
  ]);
}

/** A lost press whose search found no issue posts the text confirmed now; only here does the time the next search starts from move. False where the item is no
 * longer waiting for that issue (its delivery arrived meanwhile and stored the number): nothing is to be posted then. */
export async function retextOpenedIssue(client: PoolClient, accountId: string, workItemId: string, text: { title: string; body: string }, now: Date): Promise<boolean> {
  const { rowCount } = await client.query(`UPDATE work_items SET opened_issue_title = $3, opened_issue_body_sha256 = $4, opened_issue_posted_at = $5 WHERE account_id = $1 AND id = $2 AND opened_issue_state = 'posting'`, [
    accountId,
    workItemId,
    issueText(text.title),
    issueBodySha(text.body),
    now,
  ]);
  return rowCount === 1;
}

/** Which of these issue numbers an item of this repository already has, as the one it came from or the one we opened: a search for a lost issue passes over them. */
export async function storedIssueNumbers(client: PoolClient, accountId: string, repoId: string, numbers: readonly number[]): Promise<Set<number>> {
  const { rows } = await client.query<{ n: number }>(
    'SELECT l.n FROM unnest($3::int[]) AS l(n) WHERE EXISTS (SELECT 1 FROM work_items w WHERE w.account_id = $1 AND w.repo_id = $2 AND (w.opened_issue_number = l.n OR w.gh_number = l.n))',
    [accountId, repoId, numbers],
  );
  return new Set(rows.map((r) => r.n));
}

/** GitHub said no, so no issue was made: the item is as before and can be pressed again. */
export async function releaseOpenedIssue(client: PoolClient, accountId: string, workItemId: string): Promise<void> {
  await client.query(
    `UPDATE work_items SET opened_issue_state = NULL, opened_issue_at = NULL, opened_issue_posted_at = NULL, opened_issue_title = NULL, opened_issue_body_sha256 = NULL
      WHERE account_id = $1 AND id = $2 AND opened_issue_state = 'posting'`,
    [accountId, workItemId],
  );
}

/** The issue exists. A second writer of the same number (its own webhook) changes nothing. */
export async function recordOpenedIssue(client: PoolClient, accountId: string, workItemId: string, number: number): Promise<void> {
  await client.query(`UPDATE work_items SET opened_issue_state = 'open', opened_issue_number = $3, updated_at = now() WHERE account_id = $1 AND id = $2 AND opened_issue_state = 'posting'`, [
    accountId,
    workItemId,
    number,
  ]);
}

/**
 * Which of a discovery's listed issues are ours. The listing carries no body, so while a number is not stored yet the confirmed title alone holds it back;
 * the claim is committed before GitHub is asked, so a listing that can show the issue is read after the claim can be seen here.
 */
export async function openedIssuesAmong(client: PoolClient, accountId: string, repoId: string, listed: ReadonlyArray<{ number: number; title: string }>): Promise<Set<number>> {
  const { rows } = await client.query<{ n: number }>(
    `SELECT l.n FROM unnest($3::int[], $4::text[]) AS l(n, title)
      WHERE EXISTS (SELECT 1 FROM work_items w WHERE w.account_id = $1 AND w.repo_id = $2
                      AND (w.opened_issue_number = l.n OR (w.opened_issue_state = 'posting' AND w.opened_issue_title = l.title)))`,
    [accountId, repoId, listed.map((i) => i.number), listed.map((i) => issueText(i.title))],
  );
  return new Set(rows.map((r) => r.n));
}

/**
 * Whether an issue of this repository is one we opened for an item, so nothing takes it in as new work. By its stored number; or, while the number is not
 * stored yet, because our own app opened it (`byOurApp`, which the caller takes from GitHub's own author field) with a held item's confirmed text, and then
 * its number is stored here. An issue somebody else wrote with the same words is not ours.
 */
export async function isOpenedIssue(client: PoolClient, accountId: string, repoId: string, issue: { number: number; title: string; body: string | null; byOurApp: () => Promise<boolean> }): Promise<boolean> {
  const known = await client.query('SELECT 1 FROM work_items WHERE account_id = $1 AND repo_id = $2 AND opened_issue_number = $3', [accountId, repoId, issue.number]);
  if (known.rows.length > 0) return true;
  // Our app's logins are read only when a press of this very title is waiting for its number.
  const waiting = await client.query("SELECT 1 FROM work_items WHERE account_id = $1 AND repo_id = $2 AND opened_issue_state = 'posting' AND opened_issue_title = $3", [accountId, repoId, issueText(issue.title)]);
  if (waiting.rows.length === 0 || !(await issue.byOurApp())) return false;
  const held = await client.query<{ id: string }>(
    `SELECT id FROM work_items WHERE account_id = $1 AND repo_id = $2 AND opened_issue_state = 'posting' AND opened_issue_title = $3 AND opened_issue_body_sha256 = $4 ORDER BY opened_issue_at LIMIT 1 FOR UPDATE`,
    [accountId, repoId, issueText(issue.title), issueBodySha(issue.body ?? '')],
  );
  if (held.rows.length === 0) return false;
  await recordOpenedIssue(client, accountId, held.rows[0]!.id, issue.number);
  return true;
}
