/**
 * D#519 MQ2: the queue's policy constants. They live in code, not in the environment, so there is no new setting to configure
 * (the Spec's "Required settings"). MQ3 (refresh, CI wait) and MQ4 (fix rounds) read the rest; MQ2 itself reads the lease and
 * the round bound.
 */
import { CONFLICT_ROUNDS_MAX } from "@fx/core/src/work-items/conflictRound.js";

/**
 * How long a holder of the merge slot keeps it without renewing. Every queue step renews it, so a step may sleep for less than this
 * between renewals (MQ3's durable sleeps stay well under it); a crashed step lets it lapse and the sweep returns the entry to the
 * queue. Long enough for a slow GitHub call, short enough that a crash costs the repo's queue a few minutes, not an hour.
 */
export const MERGE_QUEUE_LEASE_SECONDS = 300;

/** The longest an entry waits for CI on a refreshed head inside the slot, before it releases with `ci_not_green` (MQ3). */
export const MERGE_QUEUE_CI_WAIT_MINUTES = 60;

/** Refreshes without a merge before the entry stops with `branch_behind` (MQ3). */
export const MAX_REFRESHES = 5;

/**
 * Conflict and renumber fix rounds per entry (MQ4, MQ5), separate from review's MAX_FIX_ROUNDS. A `renumber` round counts against the
 * same bound as a `conflict` round; a `delta_review` round does not count.
 */
export const MAX_CONFLICT_ROUNDS = CONFLICT_ROUNDS_MAX;

/** The repos one sweep looks at (the database function clamps it to 200). */
export const MERGE_QUEUE_SWEEP_LIMIT = 100;

/**
 * How long a plan write-back entry yields to work items (D#598 R-598-P5b-3). While any work item's entry in the same repo is eligible,
 * a write-back does not take the slot, so its CI run and the main-moving merge land in the quiet moments of the queue. After this
 * many minutes since the platform first pushed its head (`approved_at`), it takes its turn by stamp like any other entry.
 */
export const WRITEBACK_YIELD_MINUTES = 120;

/**
 * The longest an entry waits in `awaiting_work` for its delta review (MQ3-b-2b). Past it the runs are cancelled and the entry returns to
 * `in_review` with the fixed event code `delta_review_timeout`: a review that never ends must not hold an approved entry out of the queue forever.
 */
export const MERGE_QUEUE_DELTA_REVIEW_MAX_MINUTES = 120;

/**
 * D#694 B6-4: the reconcile behind a lost merge-queue webhook. An entry waiting in the host's queue is read from GitHub only once it has waited this long (a webhook is
 * normally minutes), then at most once per read interval per entry; one sweep makes at most the per-sweep number of reads across all repositories. Past the no-answer
 * limit with the pull request still in the host's queue (or unreadable) the item goes to a person.
 */
export const MERGE_QUEUE_RECONCILE_AFTER_MINUTES = 20;
export const MERGE_QUEUE_RECONCILE_READ_INTERVAL_MINUTES = 10;
export const MERGE_QUEUE_RECONCILE_NO_ANSWER_HOURS = 6;
export const MERGE_QUEUE_RECONCILE_READS_PER_SWEEP = 20;

/**
 * D#519 MQ4-c: the longest a merge-conflict fix round may run. Past it the round's run is cancelled and the entry stops as `merge_conflict` (outcome
 * `round_timeout`): a run that never ends must not hold a queued entry out of the queue for ever.
 */
export const MERGE_QUEUE_CONFLICT_ROUND_MAX_MINUTES = 120;
