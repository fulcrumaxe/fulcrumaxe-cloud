/**
 * D#2 PREVIEW-RUNNER-EVENTS: the shallow clone a preview run starts from.
 *
 * Before the agent starts, the runner clones the preview repository into a fixed directory of the sandbox, so the
 * agent's file tools (and the progress feed built from them) work on real repository-relative paths.
 *
 * Credentials: none reach the sandbox. The clone goes to the plain GitHub URL; the sandbox firewall forwards GitHub
 * traffic to our gh-proxy with the platform's own OIDC token for this run, and the proxy resolves the run to its
 * installation and adds its GitHub credential itself, under its read-only policy (the upload-pack service only). The
 * command carries no token, no username and no header.
 *
 * Safety: the command is `sh -c <fixed script> fx-clone <url> <dir> <limit>`. The repository name and the directory
 * reach the script only as positional arguments (always quoted in the script), never as shell text, and are validated
 * first. Nothing here is built by string concatenation into a shell line.
 *
 * Bounds: a time limit (`CLONE_TIMEOUT_MS`, enforced by the port) and a size limit (`MAX_CLONE_KB`, enforced inside
 * the script while the clone runs and once more when it ends).
 */

import { GIT_NO_MAINTENANCE, GIT_NO_MAINTENANCE_CLONE } from "@fulcrumaxe/runner-protocol";
import { redactText } from "@fx/runtime/src/redact.js";

/** A clone that takes longer than this fails the run. Fits inside the preview's 9-minute cap. */
export const CLONE_TIMEOUT_MS = 90_000;
/** A repository over this many KiB on disk (checkout plus .git) fails the run. 200 MiB. */
export const MAX_CLONE_KB = 200 * 1024;
/** The script's exit code for "over the size limit". */
export const CLONE_EXIT_TOO_LARGE = 87;
/** The fixed directory a preview's repository is cloned into, and the agent works in. */
export const PREVIEW_WORKDIR = "/vercel/sandbox/repo";

export type CloneFailureReason = "clone_failed" | "clone_too_large" | "review_diff_unavailable";
/** The review checkout's exit code for "the reviewer could not see the change": no merge base with the base branch, or an empty diff. */
export const CLONE_EXIT_NO_DIFF = 91;

/** What a failed clone leaves for the operator: its exit code (null when it was killed at the time limit) and the redacted end of its output. */
export interface CloneFailureDetail {
  exitCode: number | null;
  tail: string;
}

/** Thrown by the launch when the clone did not produce a usable checkout. The message and `reason` are fixed; `detail` is for operator logs only. */
export class CloneError extends Error {
  constructor(
    public readonly reason: CloneFailureReason,
    public readonly detail?: CloneFailureDetail,
  ) {
    super(`repository clone failed: ${reason}`);
    this.name = "CloneError";
  }
}

/** How much clone output the port holds while the clone runs (the end of it). Redaction runs on this, then the tail is cut. */
export const CLONE_OUTPUT_BUFFER_CHARS = 4096;
/** The most of the (redacted) output a failure keeps. */
export const CLONE_TAIL_MAX_CHARS = 500;

/**
 * The redacted, length-capped end of a failed clone's output. `raw` is the held end of the output and `truncated` says
 * whether anything before it was dropped. Redaction runs first, over everything held, then the tail is cut, so a
 * credential is never cut in half and left half-visible; when the front was dropped, the first (possibly partial) line
 * is dropped too, since a token whose head was cut off no longer looks like one. `secrets` are values to remove exactly.
 */
export function redactedCloneTail(raw: string, truncated: boolean, secrets: readonly (string | undefined)[]): string {
  let text = raw;
  if (truncated) {
    const nl = text.indexOf("\n");
    text = nl === -1 ? "" : text.slice(nl + 1);
  }
  const redacted = redactText(text, secrets).trim();
  return redacted.length > CLONE_TAIL_MAX_CHARS ? redacted.slice(-CLONE_TAIL_MAX_CHARS) : redacted;
}

/**
 * `reviewAt`: a reviewer's run. After the default-branch clone and its dependency install, the platform puts the checkout on this commit, the one under
 * review; the agent is started only when HEAD is that commit and the change can be shown. It cannot be asked for without the branch the change is
 * compared with: the two come together or not at all.
 */
export type CloneTarget = CloneRepository & ({ reviewAt?: undefined; reviewBase?: undefined } | { reviewAt: string; /** The pull request's base branch; empty: none is known, and the checkout refuses. */ reviewBase: string });

interface CloneRepository {
  owner: string;
  name: string;
  /**
   * D#483 S4-b2a: check out exactly this commit (40 hex) instead of the default branch's tip. The proposal verifier's run reads the tree its
   * cites are re-read at; other callers leave it unset and keep the default-branch clone.
   */
  sha?: string;
}

/** GitHub owner and repository names: letters, digits, dot, dash and underscore only. */
const GITHUB_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
const WORKDIR_RE = /^\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

const validName = (value: unknown): value is string => typeof value === "string" && GITHUB_NAME_RE.test(value) && value !== "." && value !== "..";
export const SHA_RE = /^[0-9a-f]{40}$/;

/**
 * The script. Every value arrives as `$1` (url), `$2` (directory) or `$3` (limit in KiB) and is always quoted.
 * Shallow (depth 1), single branch (the remote's default branch, since no branch is named), no tags, no submodules,
 * symlinks written as plain files (so a link in the repository cannot point the agent outside it), never a prompt.
 *
 * `push.negotiate` is written into the checkout's own config, so every later `git push` from it first asks the server which
 * commits it has. Without that, once the base branch moves no advertised ref is in this one-commit checkout, git packs the
 * whole tree, and past 1 MiB it sends a probe POST with no ref update, which the proxy refuses. The base commit is unchanged.
 * The pinned script below needs none of this: it adds no remote and its one caller does not push.
 */
/** The clone script's exit code for "the clone finished but holds no commit". Any non-zero code other than too-large reads as `clone_failed`. */
export const CLONE_EXIT_EMPTY = 89;
/**
 * The deepening script's exit code for "over the limit, but the checkout could not be removed", so a checkout is left on disk.
 * Only the agent runs that script (the conflict prompt hands it the command), so no code of ours observes this exit code: the prompt tells the
 * agent to report it, and the agent's summary is where it surfaces. It is never a success.
 */
export const CLONE_EXIT_NOT_REMOVED = 90;

export const CLONE_SCRIPT = [
  // A persistent sandbox (the executor's, named for the issue) keeps the checkout of an earlier attempt. "Build again" is a
  // fresh start in that same sandbox, and a clone refuses a directory that is not empty, so a leftover CHECKOUT (a directory
  // holding a .git) is removed first. Anything that is not a checkout is left alone, and the clone then fails as it always did.
  'if [ -d "$2/.git" ]; then rm -rf "$2"; fi',
  // No automatic maintenance here or in any later fetch of this checkout, the agent's own included (the switch is kept in its config).
  `git -c core.symlinks=false clone --depth 1 --single-branch --no-tags -c push.negotiate=true --quiet ${GIT_NO_MAINTENANCE_CLONE} -- "$1" "$2" &`,
  "pid=$!",
  'while kill -0 "$pid" 2>/dev/null; do',
  '  kb=$(du -sk "$2" 2>/dev/null | cut -f1)',
  `  if [ "\${kb:-0}" -gt "$3" ]; then kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; rm -rf "$2"; exit ${CLONE_EXIT_TOO_LARGE}; fi`,
  "  sleep 1",
  "done",
  'wait "$pid" || exit $?',
  'kb=$(du -sk "$2" 2>/dev/null | cut -f1)',
  `if [ "\${kb:-0}" -gt "$3" ]; then rm -rf "$2"; exit ${CLONE_EXIT_TOO_LARGE}; fi`,
  // A clone that exits 0 can still hold no commit (an empty advertisement, an empty repository). That is a failed clone, never a run on nothing.
  `git -C "$2" rev-parse --verify --quiet HEAD >/dev/null || { rm -rf "$2"; exit ${CLONE_EXIT_EMPTY}; }`,
].join("\n");

/** The script's exit code for "the checkout is not the pinned commit". */
export const CLONE_EXIT_NOT_PINNED = 88;

/** The size watch over a background git command (`$pid`), shared by both scripts. */
const SIZE_WATCH = [
  "pid=$!",
  'while kill -0 "$pid" 2>/dev/null; do',
  '  kb=$(du -sk "$2" 2>/dev/null | cut -f1)',
  `  if [ "\${kb:-0}" -gt "$3" ]; then kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; rm -rf "$2"; exit ${CLONE_EXIT_TOO_LARGE}; fi`,
  "  sleep 1",
  "done",
  'wait "$pid" || exit $?',
];
const SIZE_CHECK = ['kb=$(du -sk "$2" 2>/dev/null | cut -f1)', `if [ "\${kb:-0}" -gt "$3" ]; then rm -rf "$2"; exit ${CLONE_EXIT_TOO_LARGE}; fi`];

/**
 * D#483 S4-b2a: the pinned clone. `$4` is the commit (40 hex, validated first). An empty repository is made, that one commit is fetched by
 * sha (depth 1, no tags, links as plain files: `core.symlinks=false` is set in the repository and on every command) and checked out
 * detached, and `HEAD` must then equal it, or the script exits `CLONE_EXIT_NOT_PINNED`. A commit the remote does not serve fails the fetch,
 * so the launch fails: the run never falls back to another tree. Same leftover-checkout rule and size bounds as `CLONE_SCRIPT`.
 */
export const CLONE_PINNED_SCRIPT = [
  'if [ -d "$2/.git" ]; then rm -rf "$2"; fi',
  'git -c init.defaultBranch=fx init --quiet "$2" || exit $?',
  'git -C "$2" config core.symlinks false || exit $?',
  // Kept in the checkout's config too, so that a later fetch by anyone in it starts no maintenance either.
  'git -C "$2" config maintenance.auto false && git -C "$2" config gc.auto 0 || exit $?',
  `git -C "$2" ${GIT_NO_MAINTENANCE} -c core.symlinks=false fetch --depth 1 --no-tags --quiet "$1" "$4" &`,
  ...SIZE_WATCH,
  'git -C "$2" -c core.symlinks=false -c advice.detachedHead=false checkout --quiet --detach "$4" || exit $?',
  `[ "$(git -C "$2" rev-parse --verify HEAD)" = "$4" ] || exit ${CLONE_EXIT_NOT_PINNED}`,
  ...SIZE_CHECK,
].join("\n");

/**
 * Puts a checkout on the commit under review (`$4`), detached. It runs once, AFTER the dependency install of the default branch, so no script of the
 * change has run when the review starts and `.git` has not been in the change's hands. Tracked files the install changed are put back; untracked ones
 * (`node_modules`) stay. The commit is fetched only when the checkout does not hold it, from `$1` and never from a remote the checkout names. No hook
 * runs, and nothing is measured or removed: the clone's size limit is the clone's, and the installed tree would count against it. HEAD must then be
 * `$4`, or the script exits `CLONE_EXIT_NOT_PINNED`: the run never starts on another tree.
 */
export const REVIEW_CHECKOUT_SCRIPT = [
  'git -C "$2" config core.symlinks false || exit $?',
  // A fetch starts git's automatic maintenance in the background and does not wait for it. It rewrites `.git/shallow` and the packs while the next fetch
  // here deepens them, which fails that fetch ("shallow file has changed since we read it"). So no fetch of this script starts it.
  `git -C "$2" cat-file -e "$4^{commit}" 2>/dev/null || git -C "$2" ${GIT_NO_MAINTENANCE} -c core.symlinks=false -c core.hooksPath=/dev/null fetch --no-tags --quiet "$1" "$4" || exit $?`,
  'git -C "$2" -c core.symlinks=false -c core.hooksPath=/dev/null -c advice.detachedHead=false checkout --quiet --force --detach "$4" || exit $?',
  `[ "$(git -C "$2" rev-parse --verify HEAD)" = "$4" ] || exit ${CLONE_EXIT_NOT_PINNED}`,
  // The reviewer sees the change with `git diff origin/<base>...<sha>`. The clone holds one commit of the default branch, so once that branch moved
  // past the point the change started from there is no merge base, and a stacked change's base is not there at all. `FX_REVIEW_BASE` is the base branch
  // (none: no start). It is fetched and deepened until the merge base is there, and the reviewer starts only where that diff answers and is not empty.
  // Every such exit says which of its reasons it was, in fixed words: no address, no name from the repository.
  `no() { echo "review checkout: $1" >&2; exit ${CLONE_EXIT_NO_DIFF}; }`,
  `base="\${FX_REVIEW_BASE:-}"; [ -n "$base" ] || no "no base branch given"`,
  'url=$1; dir=$2; max=$3; sha=$4',
  `pull() { git -C "$dir" ${GIT_NO_MAINTENANCE} -c core.hooksPath=/dev/null fetch --no-tags --quiet "$@" "$url" "+refs/heads/$base:refs/remotes/origin/$base"; }`,
  // A fetch that fails is tried once more: one dropped connection does not stop a review.
  `get() { pull "$@" || pull "$@" || no "fetch of the base branch failed (\${*:-first fetch}, git exit $?)"; kb=$(du -sk "$dir/.git" 2>/dev/null | cut -f1); [ "\${kb:-0}" -le "$max" ] || exit ${CLONE_EXIT_TOO_LARGE}; }`,
  'joined() { git -C "$dir" merge-base "refs/remotes/origin/$base" "$sha" >/dev/null 2>&1; }',
  // Nothing is fetched where the diff can already be read, so a second pass needs no remote.
  "joined || get",
  'for more in 50 500 5000; do joined && break; get --deepen="$more"; done',
  'if ! joined && [ -f "$dir/.git/shallow" ]; then get --unshallow; fi',
  // Measured once more whether or not anything was fetched here: the review commit's own fetch is inside the limit too.
  `kb=$(du -sk "$dir/.git" 2>/dev/null | cut -f1); [ "\${kb:-0}" -le "$max" ] || exit ${CLONE_EXIT_TOO_LARGE}`,
  'git -C "$dir" diff --no-ext-diff --no-textconv --quiet "refs/remotes/origin/$base...$sha"',
  'rc=$?',
  `if [ $rc -eq 0 ]; then no "nothing differs from the base branch"; fi`,
  `if [ $rc -ne 1 ]; then if joined; then no "git diff failed (git exit $rc)"; else no "no common history with the base branch (git exit $rc)"; fi; fi`,
].join("\n");

/** A branch name that is safe to put in a refspec: it reaches the script as one quoted argument. */
export const BRANCH_RE =/^(?![-/.])(?!.*(\.\.|\/\/|@\{))[^\x00-\x20~^:?*[\\\x7f]{1,200}(?<![/.])$/;

/** `buildCloneCommand`'s companion for a reviewer's checkout: the same checks on the name, directory and commit. */
export function buildReviewCheckoutCommand(target: CloneTarget, workdir: string, maxKb: number = MAX_CLONE_KB): { cmd: string; args: string[]; env: Record<string, string> } {
  if (target.reviewAt === undefined) throw new Error("repository clone: no commit under review");
  // No head commit or no base branch (empty), or a base that is not a branch name: the reviewer never starts. Asked before the commit is checked as a
  // commit, which would fail an empty one with no reason the card can say.
  if (target.reviewAt === "" || !BRANCH_RE.test(target.reviewBase)) throw new CloneError("review_diff_unavailable");
  const { args } = buildCloneCommand({ owner: target.owner, name: target.name, sha: target.reviewAt }, workdir, maxKb);
  // The base branch is an environment variable of this one command: it is not in the run's environment, so the reviewer's session never has it.
  return { cmd: "sh", args: ["-c", REVIEW_CHECKOUT_SCRIPT, "fx-checkout", ...args.slice(3)], env: { FX_REVIEW_BASE: target.reviewBase } };
}

/**
 * CX7-FOLLOWUPS: the conflict round deepens the clone to full history after the clone's own size watch has ended. This is the same watch (`SIZE_WATCH` and `SIZE_CHECK` above) over
 * that fetch, as one line an agent can run with `sh -c`: `$1` is the limit in KiB, the rest are the fetch's refspecs (a limit that is not 1 to 15 digits exits 2 before anything is fetched). Over the limit the fetch is killed, the checkout is removed and the
 * exit code is `CLONE_EXIT_TOO_LARGE`, as for an oversize clone. No single quote may appear in it: the prompt wraps it in single quotes.
 */
export const DEEPEN_SCRIPT = [
  'dir=$(git rev-parse --show-toplevel) || exit $?',
  'max=$1',
  // The limit must be plain digits, at most 15 of them: anything else would make the `-gt` tests below fail or error, and a size watch that cannot trip is no watch.
  'case "$max" in ""|*[!0-9]*|????????????????*) exit 2 ;; esac',
  'shift',
  // The checkout is removed, once more if the first try fails, and a checkout that is still there then is a distinct failure (`CLONE_EXIT_NOT_REMOVED`), never a quiet "too large".
  `gone() { rm -rf "$dir" 2>/dev/null; [ ! -e "$dir" ] || rm -rf "$dir" 2>/dev/null; [ ! -e "$dir" ] || exit ${CLONE_EXIT_NOT_REMOVED}; }`,
  // Job control gives the fetch its own process group, so an oversize kill reaches git's helpers (index-pack, the transport) too: killed alone, the parent leaves them writing into the checkout while `rm -rf` walks it, and the removal fails with "Directory not empty".
  'set -m 2>/dev/null',
  // `--` ends the options, so a refspec that starts with a dash is a refspec (git then refuses it) and never an option such as `--upload-pack`.
  // No automatic maintenance: it would rewrite `.git/shallow` and the packs under this fetch or the agent's next one, and it outlives the size watch.
  `git ${GIT_NO_MAINTENANCE} fetch --depth=2147483647 -- origin "$@" &`,
  'pid=$!',
  // However this shell ends (a signal to it, or a normal exit), the fetch's group goes with it. `-s KILL` is the spelling dash accepts for a negative pid.
  'trap "exit 143" TERM INT HUP',
  'trap "kill -s KILL -- -$pid 2>/dev/null" EXIT',
  'while kill -0 "$pid" 2>/dev/null; do kb=$(du -sk "$dir" 2>/dev/null | cut -f1); if [ "${kb:-0}" -gt "$max" ]; then kill -s KILL -- "-$pid" 2>/dev/null; wait "$pid" 2>/dev/null; gone; exit ' +
    `${CLONE_EXIT_TOO_LARGE}; fi; sleep 1; done`,
  'wait "$pid" || exit $?',
  'kb=$(du -sk "$dir" 2>/dev/null | cut -f1)',
  'if [ "${kb:-0}" -gt "$max" ]; then gone; exit ' + `${CLONE_EXIT_TOO_LARGE}; fi`,
].join("; ").replace("&; ", "& ");

/** The command to run in the sandbox, as a program and an argument array. Throws on a name, directory or commit that is not plain. */
export function buildCloneCommand(target: CloneTarget, workdir: string, maxKb: number = MAX_CLONE_KB): { cmd: string; args: string[] } {
  if (!validName(target.owner) || !validName(target.name)) throw new Error("repository clone: not a GitHub repository name");
  if (typeof workdir !== "string" || !WORKDIR_RE.test(workdir) || workdir.split("/").some((s) => s === "." || s === "..")) {
    throw new Error("repository clone: the directory must be a plain absolute path");
  }
  if (!Number.isSafeInteger(maxKb) || maxKb <= 0) throw new Error("repository clone: the size limit must be a positive integer");
  if (target.sha !== undefined) {
    if (typeof target.sha !== "string" || !SHA_RE.test(target.sha)) throw new Error("repository clone: the commit must be a full sha");
    return {
      cmd: "sh",
      args: ["-c", CLONE_PINNED_SCRIPT, "fx-clone", `https://github.com/${target.owner}/${target.name}.git`, workdir, String(maxKb), target.sha],
    };
  }
  return {
    cmd: "sh",
    args: ["-c", CLONE_SCRIPT, "fx-clone", `https://github.com/${target.owner}/${target.name}.git`, workdir, String(maxKb)],
  };
}
