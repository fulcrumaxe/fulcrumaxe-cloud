/**
 * A build that changed no file. No pull request is opened for it and no review starts: a follow-up closes by itself, anything else a person approved goes to a person.
 * "Changed no file" is only ever decided from the cloud's own read of the branch; what the agent says is its reason, shown as text.
 */

/** The build failure code of an item that goes to a person (the transition reads `build_failed:no_change:<run>`). */
export const NO_CHANGE_FAILURE_CODE = 'no_change';
/** How the transition of an item closed for it begins. */
export const NO_CHANGE_CLOSE_REF_PREFIX = 'no_change:';
export const NOTHING_NEEDED_CHANGING = 'Nothing needed changing.';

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
