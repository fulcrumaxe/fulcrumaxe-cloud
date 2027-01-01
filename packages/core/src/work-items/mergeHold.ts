import type { PoolClient } from 'pg';
import { HOLD_SEEN, LABEL_OFF_REASON, NO_DEQUEUE_REASON, PLATFORM_HOLD_CODE } from './driverEvents.js';
import { readMergeStartHold } from './heldStarts.js';
import { readRequestLeftOut } from './personObjection.js';
import { closingTakesBack, readClosingState } from './partContext.js';
import { readPrivateOnlyNeeds } from './privateNeeds.js';
import { readPersonRemovalHold, readUnconfirmedRemoval } from './queueRemovalHold.js';

/**
 * A hold against an armed merge: which stages are one, and what the card says about the arm. Read from the recorded facts only; nothing here asks GitHub.
 * The take-back itself is packages/worker/src/holdDisarm.ts.
 */

/** Stages a person or a review sends an item to that withdraw its merge. A halt (`halted_at`) is the other hold. */
export const HELD_STAGES: readonly string[] = ['changes_requested', 'closed', 'discussing', 'needs_human'];

export const MERGE_HOLD_SENTENCE = {
  takingBack: "Taking this back from GitHub's merge. It may still merge.",
  takenBack: "Taken back from GitHub's merge. We will not queue it again until the hold is lifted and the reviews run again.",
  queuedAgain: "This pull request was put in GitHub's merge queue again. It may still merge.",
  takenBackForPrivate: "Taken back from GitHub's merge: a person merges this one.",
  takenBackForParts: "Taken back from GitHub's merge: something left to another part of this change has not been checked. A person merges this one.",
  takenBackForCheck: "Taken back from GitHub's merge: a runner's check holds this change.",
  takenBackForSpec: "Taken back from GitHub's merge: no approval from before the build was given on the screen that shows the version of the Spec it would merge under. The merge check decides it again.",
  takenBackForStart: "Taken back from GitHub's merge. The merge check runs again once nothing holds this item.",
  takenBackForLabel: "Taken back from GitHub's merge: the pull request had the label do-not-merge or wip. It goes in again by itself once the label is off.",
  couldNot: 'We could not take this back. Open the pull request and remove it from the queue or turn off auto-merge.',
  couldNotLabel: "We could not take this back from GitHub's merge when the label was added, so the label does not hold it and it may still merge. Open the pull request and check its merge queue and auto-merge.",
  couldNotCheck: 'We could not check GitHub. Open the pull request and make sure it is not in the queue and auto-merge is off.',
  cannotTell: 'We can no longer tell whether GitHub still has this set to merge. Open the pull request to check.',
  personsOwn: 'Someone turned on auto-merge for this pull request on GitHub. GitHub may still merge it.',
  personsEntry: "Someone put this pull request in GitHub's merge queue. GitHub may still merge it.",
  personsBoth: 'Someone put this pull request in the merge queue and turned on auto-merge on GitHub. GitHub may still merge it.',
  ownerUnknown: 'We could not tell who set this pull request to merge on GitHub, so we left it. It may still merge: open the pull request and remove it from the queue or turn off auto-merge.',
  nothingArmed: 'GitHub shows nothing that can merge this now.',
  removed: 'GitHub removed this from its merge queue.',
  removedUnconfirmed: "We could not confirm that we took this out of GitHub's merge queue, so it stays out. Press Queue again to put it back in once nothing else holds it.",
  removedByPerson: "A person took this out of GitHub's merge queue, so it stays out. Press Queue again to put it back in once nothing else holds it.",
  alreadyMerged: 'GitHub had already merged this.',
  mergedWithoutRequest: 'Merged, and your request was not included: this was merged before the change you asked for was made. Use the revert on the receipt to reverse it.',
} as const;

/** Sentences that a person's removal replaces: they say the merge check decides again, or say nothing of the person's own hold. */
const ENDED_BY_PERSONS_REMOVAL: ReadonlySet<string> = new Set([
  MERGE_HOLD_SENTENCE.takenBack,
  MERGE_HOLD_SENTENCE.takenBackForCheck,
  MERGE_HOLD_SENTENCE.takenBackForSpec,
  MERGE_HOLD_SENTENCE.takenBackForStart,
  MERGE_HOLD_SENTENCE.takenBackForLabel,
  MERGE_HOLD_SENTENCE.removed,
  MERGE_HOLD_SENTENCE.nothingArmed,
]);

/** The window the sweep looks back over; after it, an arm nobody reported on is not known to be gone. */
export const ARM_WINDOW_DAYS = 7;

const persons = (reasons: readonly string[] | null): string => {
  const entry = reasons?.includes('arm_entry') === true;
  const auto = reasons?.includes('arm_auto') === true;
  return entry && auto ? MERGE_HOLD_SENTENCE.personsBoth : entry ? MERGE_HOLD_SENTENCE.personsEntry : MERGE_HOLD_SENTENCE.personsOwn;
};

/** How long a stop's take-back may still be on its way before the card says it did not happen. */
const TAKING_BACK_MS = 5 * 60_000;

const hhmm = (at: Date): string => at.toISOString().slice(11, 16);

export function mergedBeforeHoldSentence(mergedAt: Date, heldAt: Date): string {
  return `GitHub merged this before the hold could take effect (merged ${hhmm(mergedAt)}, held ${hhmm(heldAt)} UTC). Nothing was undone; use the revert on the receipt to reverse it.`;
}

/** A runner's check holds, by the newest word on it: the gate's last answer, or a take-back made for it since. */
async function checkHoldStands(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string): Promise<boolean> {
  const newest = (
    await client.query<{ kind: string; reasons: string[] | null }>(
      `SELECT kind, reasons FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2
          AND (kind = 'merge_gate' OR (kind IN ('merge_dequeued', 'platform_check') AND 'hold_check' = ANY(reasons))) ORDER BY seq DESC LIMIT 1`,
      [accountId, workItemId],
    )
  ).rows[0];
  return newest !== undefined && (newest.kind !== 'merge_gate' || (newest.reasons ?? []).some((r) => r.startsWith('check_')));
}

/** A label holds, by the newest word on it since the newest arm: the gate's last answer, or what a take-back made for it recorded. What was said of an earlier arm is over. */
async function labelHoldStands(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string): Promise<boolean> {
  const newest = (
    await client.query<{ kind: string; reasons: string[] | null }>(
      `SELECT kind, reasons FROM work_item_driver_events WHERE account_id = $1 AND work_item_id = $2
          AND seq > COALESCE((SELECT max(e.seq) FROM work_item_driver_events e WHERE e.account_id = $1 AND e.work_item_id = $2 AND e.kind = 'merge_enqueued'), 0)
          AND (kind = 'merge_gate' OR (kind IN ('merge_dequeued', 'platform_check') AND 'hold_label' = ANY(reasons))) ORDER BY seq DESC LIMIT 1`,
      [accountId, workItemId],
    )
  ).rows[0];
  if (newest === undefined) return false;
  return newest.kind === 'merge_gate' ? (newest.reasons ?? []).includes('label_hold') : newest.reasons?.includes(LABEL_OFF_REASON) !== true;
}

/** The card's line for a hold's take-back. Where a person's own removal holds the merge as well, the line says so: only their press ends that. */
export async function readMergeHoldSentence(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string, now: Date = new Date()): Promise<string | null> {
  const sentence = await readTakeBackSentence(client, accountId, workItemId, now);
  if (sentence === null || !ENDED_BY_PERSONS_REMOVAL.has(sentence)) return sentence;
  const by = await readPersonRemovalHold(client, accountId, workItemId);
  return by === 'you' || by === 'person' ? MERGE_HOLD_SENTENCE.removedByPerson : sentence;
}

async function readTakeBackSentence(client: Pick<PoolClient, 'query'>, accountId: string, workItemId: string, now: Date): Promise<string | null> {
  const item = (
    await client.query<{ stage: string; halted_at: Date | null; execution_mode: string | null; dial_off: boolean }>(
      `SELECT w.stage, w.halted_at, r.execution_mode, COALESCE(r.settings->'autoMerge', 'false'::jsonb) <> 'true'::jsonb AS dial_off
         FROM work_items w LEFT JOIN repos r ON r.id = w.repo_id AND r.account_id = w.account_id WHERE w.account_id = $1 AND w.id = $2`,
      [accountId, workItemId],
    )
  ).rows[0];
  if (!item) return null;
  if (item.stage === 'merged' && (await readRequestLeftOut(client as PoolClient, accountId, workItemId))) return MERGE_HOLD_SENTENCE.mergedWithoutRequest;
  const facts = (
    await client.query<{ kind: string; code: string | null; reasons: string[] | null; at: Date }>(
      `SELECT kind, code, reasons, created_at AS at FROM work_item_driver_events
        WHERE account_id = $1 AND work_item_id = $2 AND (kind IN ('merge_enqueued', 'merged_via_queue', 'merge_dequeued') OR (kind = 'platform_check' AND code = ANY($3))) ORDER BY seq`,
      [accountId, workItemId, Object.values(HOLD_SEEN)],
    )
  ).rows;
  const armAt = facts.map((f) => f.kind).lastIndexOf('merge_enqueued');
  const arm = armAt === -1 ? null : facts[armAt]!;
  const since = facts.slice(armAt + 1);
  const merged = since.find((f) => f.kind === 'merged_via_queue');
  if (merged) return item.halted_at !== null && item.halted_at <= merged.at ? mergedBeforeHoldSentence(merged.at, item.halted_at) : null;
  // Said before and after the hold is lifted: only a press ends this.
  if (arm !== null && item.stage !== 'merged' && since.some((f) => f.kind === 'merge_dequeued') && (await readUnconfirmedRemoval(client, accountId, workItemId))) return MERGE_HOLD_SENTENCE.removedUnconfirmed;
  const held =
    item.halted_at !== null ||
    HELD_STAGES.includes(item.stage) ||
    (arm !== null && item.stage !== 'merged' && item.dial_off) ||
    (arm !== null && item.stage === 'review_passed' && (await readPrivateOnlyNeeds(client, accountId, workItemId)) !== null) ||
    (arm !== null && item.stage === 'review_passed' && (await readMergeStartHold(client as PoolClient, accountId, workItemId)) !== null) ||
    (arm !== null && item.stage === 'review_passed' && (await checkHoldStands(client, accountId, workItemId))) ||
    (arm !== null && item.stage === 'review_passed' && (await labelHoldStands(client, accountId, workItemId))) ||
    (arm !== null && item.stage === 'review_passed' && closingTakesBack(await readClosingState(client as PoolClient, accountId, workItemId)));
  const taken = since.filter((f) => f.code === PLATFORM_HOLD_CODE).pop();
  const takenSentence =
    taken === undefined ? null : taken.reasons?.includes('hold_private') ? MERGE_HOLD_SENTENCE.takenBackForPrivate : taken.reasons?.includes('hold_check') ? MERGE_HOLD_SENTENCE.takenBackForCheck : taken.reasons?.includes('hold_start') ? MERGE_HOLD_SENTENCE.takenBackForStart : taken.reasons?.includes('hold_spec') ? MERGE_HOLD_SENTENCE.takenBackForSpec : taken.reasons?.includes('hold_label') ? MERGE_HOLD_SENTENCE.takenBackForLabel : taken.reasons?.includes('hold_parts') ? MERGE_HOLD_SENTENCE.takenBackForParts : MERGE_HOLD_SENTENCE.takenBack;
  // Shown after the hold is lifted too, until something is armed again.
  if (!held) return since.some((f) => f.code === HOLD_SEEN.queuedAgain) ? null : takenSentence;
  // The newest word on the arm. A removal after our own take-back is GitHub reporting it; one found before a Stop says nothing about what Stop found.
  const dequeued = taken !== undefined && taken.reasons?.includes(NO_DEQUEUE_REASON) !== true;
  let last = since.filter((f) => !(dequeued && f.kind === 'merge_dequeued' && f.code !== PLATFORM_HOLD_CODE)).pop();
  if (last !== undefined && last.code !== PLATFORM_HOLD_CODE && item.halted_at !== null && last.at < item.halted_at) last = undefined;
  // What a label left standing says nothing about a hold that came after it.
  if (last?.code === HOLD_SEEN.stillArmed) last = undefined;
  if (last !== undefined) {
    if (last.code === PLATFORM_HOLD_CODE) return takenSentence;
    if (last.kind === 'merge_dequeued') return MERGE_HOLD_SENTENCE.removed;
    if (last.code === HOLD_SEEN.personLeft) return persons(last.reasons);
    if (last.code === HOLD_SEEN.ownerUnknown) return MERGE_HOLD_SENTENCE.ownerUnknown;
    if (last.code === HOLD_SEEN.nothingArmed) return MERGE_HOLD_SENTENCE.nothingArmed;
    if (last.code === HOLD_SEEN.merged) return MERGE_HOLD_SENTENCE.alreadyMerged;
    if (last.code === HOLD_SEEN.queuedAgain) return MERGE_HOLD_SENTENCE.queuedAgain;
    // A label's take-back that GitHub refused or did not answer says so at once (a merge under way looks like this): never that the label holds it. An unanswered one is tried again, a refused one is not; the line ends when the label comes off.
    if (last.reasons?.includes('hold_label')) return MERGE_HOLD_SENTENCE.couldNotLabel;
    if (last.code === HOLD_SEEN.couldNot) return arm === null ? MERGE_HOLD_SENTENCE.couldNotCheck : MERGE_HOLD_SENTENCE.couldNot;
    return now.getTime() - last.at.getTime() > TAKING_BACK_MS ? MERGE_HOLD_SENTENCE.couldNot : MERGE_HOLD_SENTENCE.takingBack;
  }
  if (arm === null) return null;
  if (item.execution_mode === 'runner_local' || (item.halted_at !== null && now.getTime() - item.halted_at.getTime() > TAKING_BACK_MS)) return MERGE_HOLD_SENTENCE.couldNot;
  if (now.getTime() - arm.at.getTime() > ARM_WINDOW_DAYS * 86_400_000) return MERGE_HOLD_SENTENCE.cannotTell;
  return MERGE_HOLD_SENTENCE.takingBack;
}
