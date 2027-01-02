/**
 * A code reviewer or acceptance tester may edit its checkout to try a case, and is asked to put every file back. The platform looks once the run is over and, for now,
 * only says what it found: a line on the run. It voids no verdict and no gate, review or merge decision reads it. What it reads comes from inside the sandbox.
 * A missing line never means "clean" (the look can fail, and a runner on a person's own machine takes none), so nothing may be decided by it.
 */
export const TREE_CHANGED_EVENT = 'review.tree_changed';

export interface TreeChanges {
  /** `git status --porcelain` paths: what differs from the checked-out commit, untracked files included, ignored ones not. */
  changed: readonly string[];
  /** Folders inside the checkout that are repositories of their own (the recorded change does not see into them). */
  nested: readonly string[];
}

// A name is the reviewed code's or the reviewer's to choose: only a plain one is shown, the rest are counted.
const PLAIN = /^[A-Za-z0-9._/@+ ()[\]-]{1,80}$/;

const named = (paths: readonly string[]): string => {
  const shown = paths.filter((p) => PLAIN.test(p)).slice(0, 3);
  if (shown.length === 0) return '';
  // In quotation marks: a name can read like part of the sentence around it.
  return ` (${shown.map((p) => `"${p}"`).join(', ')}${paths.length > shown.length ? ', and more' : ''})`;
};

/** The line for the run, or null when the checkout was as the commit has it. */
export function treeChangedSentence({ changed, nested }: TreeChanges): string | null {
  if (changed.length === 0 && nested.length === 0) return null;
  const parts = [
    changed.length > 0 ? `${changed.length} ${changed.length === 1 ? 'path differs' : 'paths differ'} from the commit${named(changed)}` : '',
    nested.length > 0 ? `${nested.length} ${nested.length === 1 ? 'repository is' : 'repositories are'} inside the checkout${named(nested)}` : '',
  ].filter((p) => p !== '');
  return `The reviewer did not leave its checkout clean: ${parts.join('; ')}. This is recorded only: the verdict stands.`;
}
