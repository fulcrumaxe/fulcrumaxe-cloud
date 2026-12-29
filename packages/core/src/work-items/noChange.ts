/**
 * A build that changed no file. No pull request is opened for it and no review starts: a follow-up closes by itself, anything else a person approved goes to a person.
 * "Changed no file" is only ever decided from the cloud's own read of the branch; what the agent says is its reason, shown as text.
 */

/** The build failure code of an item that goes to a person (the transition reads `build_failed:no_change:<run>`). */
export const NO_CHANGE_FAILURE_CODE = 'no_change';
/** How the transition of an item closed for it begins. */
export const NO_CHANGE_CLOSE_REF_PREFIX = 'no_change:';
export const NOTHING_NEEDED_CHANGING = 'Nothing needed changing.';
/** How the transition of a follow-up begins that was closed because it can only be done once something else exists. */
export const WAITS_CLOSE_REF_PREFIX = 'waits_for:';

export type NotFeasibleKind = 'nothing_to_change' | 'waits_for';

/**
 * Which of the two "nothing to do now" answers a short Spec run gave, from its own fixed field. Never read from its prose: any other value, a missing field, or an
 * answer that did not say `feasible: false` is null, and the item then waits for a person.
 */
export function notFeasibleKind(envelope: unknown): NotFeasibleKind | null {
  const e = envelope !== null && typeof envelope === 'object' && !Array.isArray(envelope) ? (envelope as Record<string, unknown>) : {};
  return e.feasible === false && (e.not_feasible_kind === 'nothing_to_change' || e.not_feasible_kind === 'waits_for') ? e.not_feasible_kind : null;
}

/** The card's words for a follow-up closed to wait. `reason` is already made safe for display, or null. */
export function waitsSentence(reason: string | null): string {
  const what = 'This can only be done once something the project does not have yet exists, so it was closed. Reopen it once that exists.';
  return reason === null ? what : `${what} The agent's reason: ${reason}`;
}

/** The agent's own reason: the field it was asked for, else its summary; null when it gave neither. Model text. */
export function noChangeReason(envelope: unknown): string | null {
  const e = envelope !== null && typeof envelope === 'object' && !Array.isArray(envelope) ? (envelope as Record<string, unknown>) : {};
  for (const v of [e.no_change, e.summary]) if (typeof v === 'string' && v.trim() !== '') return v.trim();
  return null;
}

/** The card's words. `reason` is already made safe for display, or null. */
export function noChangeSentence(stage: 'closed' | 'needs_human', reason: string | null): string {
  const what = stage === 'closed' ? `${NOTHING_NEEDED_CHANGING} No pull request was opened and this was closed. Reopen it if that is wrong.` : `${NOTHING_NEEDED_CHANGING} No pull request was opened. Press Build again, or close this.`;
  return reason === null ? what : `${what} The agent's reason: ${reason}`;
}
