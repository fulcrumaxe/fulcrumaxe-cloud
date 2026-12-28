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
  // The install failed and the project's own files name a package server a run cannot reach. The host is kept beside the stage row (`shownPackageHost`).
  deps_other_server: "this project's packages come from a server the run cannot reach",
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
export const depsCauseHelp = (cause: DepsCause): string => {
  if (cause === 'deps_lockfile_missing') return 'Commit a pnpm-lock.yaml or package-lock.json in the root folder to the pull request, or review it yourself and merge or close it on GitHub.';
  if (cause === 'deps_other_server') return 'Make them installable from registry.npmjs.org, or review the change yourself and merge or close it on GitHub.';
  return 'Review it yourself and merge or close it on GitHub.';
};

/** The longest package server name that is stored or shown. */
export const PACKAGE_HOST_MAX = 100;
const PACKAGE_HOST_RE = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * A package server's name read from a customer's project: a plain host name (no scheme, port, path, user, wildcard or address), or null. It is only ever
 * shown as text: never opened, linked or added to a list of open hosts. The length is checked before the pattern.
 */
export const shownPackageHost = (value: unknown): string | null => (typeof value === 'string' && value.length <= PACKAGE_HOST_MAX && PACKAGE_HOST_RE.test(value) ? value : null);

/** The cause's words with the server named, where the host is known. */
export const depsCauseWords = (cause: DepsCause, host?: unknown): string => {
  const named = cause === 'deps_other_server' ? shownPackageHost(host) : null;
  return named === null ? DEPS_CAUSE_WORDS[cause] : `this project's packages come from ${named}, a server the run cannot reach`;
};

/** The stage beside `deps_install_failed` when only open servers are named and the public one did not answer. Not a cause: a later try can do better. */
export const DEPS_SERVER_DOWN_STAGE = 'deps_server_down';
export const DEPS_SERVER_DOWN_WORDS = 'The public package server did not answer. Try again later.';

/** What the install of one run left for the sentences: the server it could not reach, or that the public one did not answer. */
export interface InstallNote {
  host?: string | null;
  serverDown?: boolean | null;
}

/** SQL, the unreachable server's name recorded for the run, or NULL. Read it through `shownPackageHost`. */
export const depsHostSql = (accountId: string, runId: string): string =>
  `(SELECT h.payload ->> 'host' FROM run_events h WHERE h.account_id = ${accountId} AND h.run_id = ${runId} AND h.kind = 'run.stage' AND h.payload ->> 'stage' = 'deps_other_server' LIMIT 1)`;

/** SQL, whether the run recorded that the public package server did not answer. */
export const depsServerDownSql = (accountId: string, runId: string): string =>
  `EXISTS (SELECT 1 FROM run_events d WHERE d.account_id = ${accountId} AND d.run_id = ${runId} AND d.kind = 'run.stage' AND d.payload ->> 'stage' = '${DEPS_SERVER_DOWN_STAGE}')`;
