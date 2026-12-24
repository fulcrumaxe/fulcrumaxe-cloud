import type { PoolClient } from 'pg';
import { SIGN_IN_WAIT_HOURS } from './rows.js';
import { readSignInReports, signInGate, type SignInReport } from './signIn.js';

/**
 * Whose turn it is to use a repository's staging app. The stage works one row at a time (one deploy, then one browser check, never two at once; verifyStage.ts), so every
 * unfinished row of a repository stands in one line. The line is derived on each read, never stored, and the stage and the item's card read the same one.
 *
 *  - A row parked for a sign-in only a runner can report (`hold_reason = needs_sign_in`, `pending` or `deploying`) whose gate still says `park` gives up its turn: it is not in the line and
 *    the rows behind it go on. It comes back into the line the moment a runner reports a good sign-in newer than its park (the same `signInGate` the stage and the starter use).
 *  - The line: a `running` row first (the tester has the app); then a `deploying` row with an open deploy order (a deploy is in flight); then a check between two parts that keeps its place
 *    (`PARTS_PLACE_HOURS`); then the other `deploying` rows (deployed, waiting for the app's commit or a check); then `pending` rows; then the rows that step back for now (`steps_back`).
 *    Inside each group the older row goes first (a row between two parts counts from when its last part ended). Only the head is acted on, so a deploy order is placed only when nothing is
 *    running and no deploy is in flight: two deploys never overlap and a deploy never starts under a running check. No deploy is made for a row a daily limit would hold today.
 */
export interface QueueRow {
  id: string;
  work_item_id: string;
  pr_number: number;
  status: 'pending' | 'deploying' | 'running';
  hold_reason: string | null;
  hold_since: Date | null;
  created_at: Date;
  /** D#6: when the row's last finished part ended, on a check made in parts. */
  part_ended_at?: Date | null;
  method?: string | null;
  /** True when the row has a deploy order that no runner has finished (`pending` or `claimed`). */
  open_order: boolean;
  /** A check between two parts that is not waiting for anything, its first part ended within `PARTS_PLACE_HOURS`: it goes before the rows that have not started. */
  keeps_place?: boolean;
  /** Waits behind the others for now: held for today's daily amount or count, or between parts and held for something else and not due another look. */
  steps_back?: boolean;
}

/** How long a check made in parts keeps its place at the head of the line, counted from the end of its first part and never longer. */
export const PARTS_PLACE_HOURS = 2;

/** How often the stage runs: the schedule of the cron that drives it (apps/web/vercel.json, `proposal-verify-sweep`; a test holds the two together). */
export const STAGE_TICK_MINUTES = 15;

/**
 * A row between parts that is held for something a person can solve (a sign-in, a setting) is behind the others for `HELD_BACK_MINUTES`, then has its own turn by
 * age for `HELD_TURN_MINUTES`, so that the stage looks at it and notices, and so on. The turn is longer than a tick, so that every turn has a tick in it, also one
 * that comes late. Derived from `hold_since`, which the sign-in wait's own limit also counts from and which therefore does not move.
 */
export const HELD_BACK_MINUTES = 2 * STAGE_TICK_MINUTES;
export const HELD_TURN_MINUTES = STAGE_TICK_MINUTES + 1;

export async function readUnfinishedRows(client: Pick<PoolClient, 'query'>, accountId: string, repoId: string): Promise<QueueRow[]> {
  const { rows } = await client.query<QueueRow>(
    `SELECT r.id, r.work_item_id, r.pr_number, r.status, r.method, r.hold_reason, r.hold_since, r.created_at, (r.parts -> -1 ->> 'at')::timestamptz AS part_ended_at,
            COALESCE(r.hold_reason IS NULL AND (r.parts -> 0 ->> 'at')::timestamptz > now() - make_interval(hours => $3::int), false) AS keeps_place,
            COALESCE(CASE
                       WHEN r.hold_reason IN ('daily_cap', 'daily_count') THEN (r.hold_since AT TIME ZONE 'UTC')::date = (now() AT TIME ZONE 'UTC')::date
                       WHEN r.hold_reason IS NOT NULL AND r.parts -> 0 IS NOT NULL THEN mod(GREATEST(floor(extract(epoch FROM now() - r.hold_since)), 0)::bigint, ($4::int + $5::int) * 60) < $4::int * 60
                     END, false) AS steps_back,
            EXISTS (SELECT 1 FROM verify_deploy_orders o WHERE o.account_id = r.account_id AND o.verify_row_id = r.id AND o.state IN ('pending', 'claimed')) AS open_order
       FROM verify_rows r
      WHERE r.account_id = $1 AND r.repo_id = $2 AND r.status IN ('pending', 'deploying', 'running')`,
    [accountId, repoId, PARTS_PLACE_HOURS, HELD_BACK_MINUTES, HELD_TURN_MINUTES],
  );
  return rows;
}

/** Pure: is this row parked, out of the line, for a sign-in that has not been reported yet? */
export function isParkedForSignIn(row: Pick<QueueRow, 'status' | 'hold_reason' | 'hold_since' | 'method'>, reports: readonly SignInReport[]): boolean {
  // D#6 P5: a sandbox check parked for a new session waits for no runner: it keeps its turn and runs again.
  if (row.method === 'playwright_sandbox') return false;
  if (row.status === 'running' || row.hold_reason !== 'needs_sign_in' || row.hold_since === null) return false;
  return signInGate(reports, { since: row.hold_since }) === 'park';
}

/** Has a sign-in wait stood longer than the stage allows? (Such a row ends `unverified: sign_in_expired`.) */
export function signInWaitExpired(row: Pick<QueueRow, 'hold_since'>, nowMs: number): boolean {
  return row.hold_since !== null && nowMs - row.hold_since.getTime() > SIGN_IN_WAIT_HOURS * 3_600_000;
}

/** Running, then a deploy in flight, then a check between parts that keeps its place, then deployed, then waiting, then those that step back. */
const groupOf = (r: QueueRow): number => (r.status === 'running' ? 0 : r.status === 'deploying' && r.open_order ? 1 : r.steps_back ? 5 : r.keeps_place ? 2 : r.status === 'deploying' ? 3 : 4);

/** Without its place, a row between two parts stands where a row opened when its last part ended would: every row already waiting gets its turn first. */
const since = (r: QueueRow): number => (r.part_ended_at ?? r.created_at).getTime();

/** Pure: the rows in the line, in turn order, with the parked ones left out. */
export function lineOf(rows: readonly QueueRow[], parkedIds: ReadonlySet<string>): QueueRow[] {
  return rows
    .filter((r) => !parkedIds.has(r.id))
    .sort((a, b) => groupOf(a) - groupOf(b) || since(a) - since(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export interface VerifyTurn {
  /** Rows whose turn is given up for a sign-in, oldest first. */
  parked: QueueRow[];
  /** The line, head first. */
  line: QueueRow[];
}

export function turnOf(rows: readonly QueueRow[], reports: readonly SignInReport[]): VerifyTurn {
  const parked = rows.filter((r) => isParkedForSignIn(r, reports)).sort((a, b) => a.created_at.getTime() - b.created_at.getTime());
  return { parked, line: lineOf(rows, new Set(parked.map((r) => r.id))) };
}

export async function readVerifyTurn(client: Pick<PoolClient, 'query'>, accountId: string, repoId: string): Promise<VerifyTurn> {
  const [rows, reports] = await Promise.all([readUnfinishedRows(client, accountId, repoId), readSignInReports(client, accountId)]);
  return turnOf(rows, reports);
}

/**
 * The item a row waits behind, for its card: the row at the head of the line when it is not this one. Null when this row is the head, is parked (it shows its own hold), or is not in the line.
 * Returns the head row's pull request number and its item's issue number (null when the item has none).
 */
export async function readWaitsFor(client: Pick<PoolClient, 'query'>, accountId: string, repoId: string, rowId: string): Promise<{ pr_number: number; issue_number: number | null } | null> {
  const { line } = await readVerifyTurn(client, accountId, repoId);
  const head = line[0];
  if (head === undefined || head.id === rowId || !line.some((r) => r.id === rowId)) return null;
  const issue = await client.query<{ gh_number: string | null }>(`SELECT gh_number FROM work_items WHERE account_id = $1 AND id = $2`, [accountId, head.work_item_id]);
  const n = issue.rows[0]?.gh_number;
  return { pr_number: head.pr_number, issue_number: n === null || n === undefined ? null : Number(n) };
}
