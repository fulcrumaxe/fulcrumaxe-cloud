/**
 * Git's automatic maintenance, turned off for every shallow clone and fetch we run. A fetch starts it in the background and does not wait for it; it
 * rewrites `.git/shallow` and the packs, and the next fetch that deepens the checkout then fails ("shallow file has changed since we read it").
 */

/** For one command: `git ${GIT_NO_MAINTENANCE} fetch ...`. */
export const GIT_NO_MAINTENANCE = "-c maintenance.auto=false -c gc.auto=0";

/** For a clone: also written into the new checkout's own configuration, so a later fetch by anyone in it starts none either. */
export const GIT_NO_MAINTENANCE_CLONE = "--config maintenance.auto=false --config gc.auto=0";
