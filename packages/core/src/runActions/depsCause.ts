/**
 * Why a cloud run's dependencies can never be installed from this commit: the same answer every time, so a reviewer is not run on it (no model is called)
 * and is not run again. Each code is both the run's failure reason and a stage row beside `deps_install_failed`. The Runs app keeps a copy of the words.
 */
export const DEPS_CAUSE_WORDS = Object.freeze({
  deps_yarn: "this project uses yarn, which isn't supported yet",
  deps_bun: "this project uses bun, which isn't supported yet",
  deps_shrinkwrap: "this project uses npm-shrinkwrap.json, which isn't supported yet",
  deps_lockfile_subfolder: "this project's only lockfile is in a subfolder, which isn't supported yet",
  deps_lockfile_linked: "this project's lockfile is a link, which isn't used",
  deps_lockfile_oversized: "this project's lockfile is too large to install from",
  deps_lockfile_missing: 'the lockfile is missing or empty',
  deps_project_unchecked: 'the whole project could not be checked for dependencies (it is too large or deep to search, or a package.json in it is a link, over 1 MB or could not be read)',
  // Not a dependency cause: the same rules apply to it (no second paid review of this commit, and a person with the reason).
  review_commit_unconfirmed: "the reviewer's checkout could not be confirmed to be on the commit under review when it answered, so the answer does not count",
} as const);

/** The one cause found only after the model has run. */
export const afterModelCause = (cause: string): boolean => cause === 'review_commit_unconfirmed';

export type DepsCause = keyof typeof DEPS_CAUSE_WORDS;

export const isDepsCause = (code: unknown): code is DepsCause => typeof code === 'string' && Object.hasOwn(DEPS_CAUSE_WORDS, code);

/** The fixed cause among a stop's reason codes (role, how its run ended, per reviewer), or undefined. Another run of the reviewers would end the same way. */
export const depsCauseOf = (reasons: readonly string[]): DepsCause | undefined => reasons.find(isDepsCause);

/** What helps, said after the cause. */
export const depsCauseHelp = (cause: DepsCause): string =>
  cause === 'deps_lockfile_missing'
    ? 'Commit a pnpm-lock.yaml or package-lock.json in the root folder to the pull request, or review it yourself and merge or close it on GitHub.'
    : 'Review it yourself and merge or close it on GitHub.';
