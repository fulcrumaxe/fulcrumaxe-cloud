/**
 * Bug 136: a start request that no run or round ever followed. A press of "Check the merge" (or any stage button) is a `run_action_requests` row; it is
 * performed within seconds, and the run-action sweep takes a row that was missed within 30 minutes. A row still `accepted` or `claimed` well past that, with no
 * run of the item live, started nothing: reading it as "started" is a claim nothing backs, and a repeat press replays it (`run_action_request` answers the open
 * row instead of making a new one). This is derived at read time from the row's age and the item's runs, so an item already stuck needs no migration.
 */

/** Longer than the run-action sweep's 30-minute backstop plus a margin: past this the row was not taken up. */
export const START_STALE_MS = 35 * 60_000;

/** The closed code a stale start reads as (the Pipeline app has one sentence for it). */
export const START_STALE_CODE = 'start_stale';

/** The kinds whose request is a start the card reports as "Started". */
const START_KINDS: readonly string[] = ['advance_work_item', 'respec_work_item'];

export interface StartRow {
  kind: string;
  state: string;
  createdAt: Date;
}

/** Pure: true when the request is an old start, still open, with no live run of its target. */
export function isStaleStart(row: StartRow, liveRuns: number, now: Date): boolean {
  if (!START_KINDS.includes(row.kind)) return false;
  if (row.state !== 'accepted' && row.state !== 'claimed') return false;
  if (liveRuns > 0) return false;
  return now.getTime() - row.createdAt.getTime() > START_STALE_MS;
}
