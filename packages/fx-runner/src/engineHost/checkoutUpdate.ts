/**
 * D#587 bug 58: before the engine host starts (and before a crash restart), the repo checkout it runs in is brought up to date with the remote's default
 * branch, fast-forward only. Without this an engine update that merged into the customer's repo never reached the checkout: only an engine session start applies
 * a merged version, and a machine whose runner does not advertise `engine_session_v1` never gets one, so the host started again on the old engine code.
 *
 * Safety, in order. Every step that fails is a skip with one fixed reason, and the host starts anyway:
 *  - git is the runner's own `createGit` (guard config: no hooks, no `core.fsmonitor`, no `ext::` helper, fsck on fetch), so nothing the repo's config names runs;
 *  - the branch must be checked out (not detached), must have a configured remote (`branch.<name>.remote`), and must be that remote's default branch;
 *  - only that remote is fetched, never a URL, never all remotes, no tags, no submodules;
 *  - tracked files must be unmodified (`status --untracked-files=no`);
 *  - the move is `merge --ff-only --no-overwrite-ignore <sha>` (a merge that would overwrite an ignored or untracked local file is refused, `merge_refused`), and only when HEAD is an ancestor of the fetched tip. Local-ahead and diverged are skips. Nothing here checks out, resets, rebases or merges with conflicts;
 *  - the whole pass is bounded (`CHECKOUT_UPDATE_MAX_MS`); a pass that runs out of time is a skip, and a git still running is killed by its own per-call limit.
 */
import type { Git } from "../daemon/git.js";
import { GitPathError } from "../daemon/git.js";

/** The whole pass, from the first git call to the last. */
export const CHECKOUT_UPDATE_MAX_MS = 90_000;
const FETCH_MS = 60_000;
const NETWORK_MS = 20_000;
const LOCAL_MS = 10_000;

export type SkipReason = "not_a_branch" | "no_remote" | "default_branch_unknown" | "not_default_branch" | "dirty" | "fetch_failed" | "local_ahead" | "diverged" | "merge_refused" | "timeout" | "git_failed";
export type CheckoutUpdate =
  | { status: "updated"; from: string; to: string }
  | { status: "current"; head: string }
  | { status: "skipped"; reason: SkipReason; head?: string };

export const SKIP_WORDS: Record<SkipReason, string> = {
  not_a_branch: "the checkout is on a detached HEAD",
  no_remote: "the checked-out branch has no configured remote",
  default_branch_unknown: "the remote's default branch could not be found",
  not_default_branch: "the checked-out branch is not the remote's default branch",
  dirty: "tracked files in the checkout have local changes",
  fetch_failed: "the fetch from the remote failed",
  local_ahead: "the checkout has commits the remote does not have",
  diverged: "the checkout and the remote have each moved on",
  merge_refused: "the update would overwrite local files in the checkout, so it was not applied",
  timeout: "the update ran out of time",
  git_failed: "git could not read the checkout",
};

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const REMOTE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

class Skip extends Error {
  constructor(readonly reason: SkipReason) {
    super(reason);
  }
}

/** The one fixed line for a result, with 7-character commits. Never a path, a remote or a branch name. */
export function updateLine(result: CheckoutUpdate): string {
  const short = (sha: string): string => sha.slice(0, 7);
  if (result.status === "updated") return `engine checkout: updated ${short(result.from)} -> ${short(result.to)} (fast-forward from the remote's default branch)`;
  if (result.status === "current") return `engine checkout: already up to date at ${short(result.head)}`;
  return `engine checkout: not updated, ${SKIP_WORDS[result.reason]}${result.head === undefined ? "" : ` (staying at ${short(result.head)})`}; the engine host starts anyway`;
}

export interface UpdateOptions {
  git: Git;
  /** The engine checkout (the bridge state's `repo_checkout`, an absolute path). */
  root: string;
  /** Calls `fn` after `ms`; returns a canceller. The same timer the supervisor uses. */
  after: (ms: number, fn: () => void) => () => void;
  maxMs?: number;
}

/** Never throws. */
export async function updateEngineCheckout(options: UpdateOptions): Promise<CheckoutUpdate> {
  const progress: { head?: string } = {};
  let cancel: (() => void) | undefined;
  const deadline = new Promise<CheckoutUpdate>((resolve) => {
    cancel = options.after(options.maxMs ?? CHECKOUT_UPDATE_MAX_MS, () => resolve({ status: "skipped", reason: "timeout", ...(progress.head === undefined ? {} : { head: progress.head }) }));
  });
  try {
    return await Promise.race([run(options, progress), deadline]);
  } finally {
    cancel?.();
  }
}

async function run({ git, root }: UpdateOptions, progress: { head?: string }): Promise<CheckoutUpdate> {
  const g = (args: readonly string[], ms: number = LOCAL_MS): Promise<string> => git.run("workspace_failed", ["-C", root, ...args], undefined, ms);
  const line = async (args: readonly string[], ms?: number): Promise<string> => (await g(args, ms)).trim();
  try {
    const head = await line(["rev-parse", "--verify", "HEAD^{commit}"]).catch(() => {
      throw new Skip("git_failed");
    });
    if (!SHA.test(head)) throw new Skip("git_failed");
    progress.head = head;
    const branch = await line(["symbolic-ref", "-q", "--short", "HEAD"]).catch(() => {
      throw new Skip("not_a_branch");
    });
    if (!BRANCH.test(branch)) throw new Skip("not_a_branch");
    const remote = await line(["config", "--get", `branch.${branch}.remote`]).catch(() => "");
    if (!REMOTE.test(remote)) throw new Skip("no_remote");
    // The default branch: the remote's own HEAD as last recorded, else asked of that remote by name (read-only).
    let def = (await line(["symbolic-ref", "-q", "--short", `refs/remotes/${remote}/HEAD`]).catch(() => "")).replace(`${remote}/`, "");
    if (def === "") {
      const listed = await line(["ls-remote", "--symref", remote, "HEAD"], NETWORK_MS).catch(() => "");
      def = listed.match(/^ref: refs\/heads\/(\S+)\s+HEAD$/m)?.[1] ?? "";
    }
    if (!BRANCH.test(def)) throw new Skip("default_branch_unknown");
    if (branch !== def) throw new Skip("not_default_branch");
    if ((await line(["status", "--porcelain", "--untracked-files=no"]).catch(() => "x")) !== "") throw new Skip("dirty");
    await g(["fetch", "--no-tags", "--no-recurse-submodules", "--quiet", remote, `+refs/heads/${def}:refs/remotes/${remote}/${def}`], FETCH_MS).catch(() => {
      throw new Skip("fetch_failed");
    });
    const tip = await line(["rev-parse", "--verify", `refs/remotes/${remote}/${def}^{commit}`]).catch(() => {
      throw new Skip("fetch_failed");
    });
    if (!SHA.test(tip)) throw new Skip("fetch_failed");
    if (tip === head) return { status: "current", head };
    // `merge-base --is-ancestor A B` exits 0 when A is an ancestor of B, 1 when it is not, anything else on an error.
    const ancestor = async (a: string, b: string): Promise<boolean> => {
      try {
        await g(["merge-base", "--is-ancestor", a, b]);
        return true;
      } catch (error) {
        if (error instanceof GitPathError && error.exitCode === 1) return false;
        throw new Skip("git_failed");
      }
    };
    if (!(await ancestor(head, tip))) throw new Skip((await ancestor(tip, head)) ? "local_ahead" : "diverged");
    // `--no-overwrite-ignore`: without it a fast-forward silently replaces an ignored local file (a `.env`) that the new commit tracks. Untracked files are refused by git itself.
    await g(["merge", "--ff-only", "--no-overwrite-ignore", "--quiet", "--no-edit", tip]).catch(() => {
      throw new Skip("merge_refused");
    });
    const after = await line(["rev-parse", "--verify", "HEAD^{commit}"]).catch(() => "");
    return after === tip ? { status: "updated", from: head, to: tip } : { status: "skipped", reason: "git_failed", head: after || head };
  } catch (error) {
    // fx-swallow-ok: every failure is a closed skip reason; no git output or error text is kept
    return { status: "skipped", reason: error instanceof Skip ? error.reason : "git_failed", ...(progress.head === undefined ? {} : { head: progress.head }) };
  }
}
