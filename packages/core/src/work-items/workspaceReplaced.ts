/**
 * A round that was to continue in the workspace kept from the round before could not (the workspace was gone, or made for an earlier version of the sandbox), and
 * started in a new one. What was only in the old workspace (uncommitted files, commits never pushed, the agent's session) is not in the new one, so it is said out
 * loud: the run records this event and the activity list shows the sentence.
 */
export const WORKSPACE_REPLACED_EVENT = 'run.workspace_replaced';

/** The same event when the old workspace was removed and the round then got no new one: the loss is said all the same. */
export const WORKSPACE_REMOVED_SENTENCE =
  'The workspace kept from the earlier round was removed, and this round did not get a new one. Anything that had not been pushed to the branch was not carried over.';

export const WORKSPACE_REPLACED_SENTENCE =
  'The workspace kept from the earlier round could not be used, so this round started in a new one. Anything that had not been pushed to the branch was not carried over.';
