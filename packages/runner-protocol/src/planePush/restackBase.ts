/**
 * Restack: the definition of the base a restack commit is measured from, used by the publish hook and written into the restack round's prompt as the same steps in shell. A restack lays the piece's own changes on a
 * commit of the default branch (`onto`). "Its own" is what differs from a base that holds everything the piece took from elsewhere:
 *
 *   held  the parent's commit the piece holds: merge-base(piece head, parent head).
 *   seen  the newest default-branch work the piece holds: merge-base(piece head, onto).
 *
 * The base is the two combined (`held` itself when `seen` is behind it). Whether `seen` already holds the merged parent is never guessed from which files changed: where the two disagree, the combination conflicts.
 * More than one possible base, or a combination that conflicts, is refused: nothing is guessed.
 */

/** Runs one git command and answers its trimmed output; rejects on any failure (`merge-tree` rejects on a conflict). */
export type RestackGit = (args: string[], env?: Record<string, string>) => Promise<string>;

const SHA = /^[0-9a-f]{40}$/;

const isAncestor = async (git: RestackGit, commit: string, of: string): Promise<boolean> => {
  try {
    await git(["merge-base", "--is-ancestor", commit, of]);
    return true;
  } catch {
    // fx-swallow-ok: "no" only ever makes the base combine more, or refuse
    return false;
  }
};
/** The one merge base of two commits, or null when there is none or more than one. */
export async function onlyMergeBase(git: RestackGit, a: string, b: string): Promise<string | null> {
  try {
    const found = await git(["merge-base", "--all", a, b]);
    return SHA.test(found) ? found : null;
  } catch {
    // fx-swallow-ok: no merge base is the answer "none"
    return null;
  }
}

/** The base the restack of `head` onto `onto` is measured from, or null when it cannot be told without guessing. A combined base is a commit made here, never referenced. */
export async function restackBase(git: RestackGit, head: string, onto: string, parentHead: string, who: Record<string, string>): Promise<{ held: string; base: string } | null> {
  const held = await onlyMergeBase(git, head, parentHead);
  const seen = await onlyMergeBase(git, head, onto);
  if (held === null || seen === null || (await onlyMergeBase(git, held, seen)) === null) return null;
  if (await isAncestor(git, seen, held)) return { held, base: held };
  try {
    const tree = await git(["-c", "merge.renames=true", "merge-tree", "--write-tree", "--no-messages", held, seen]);
    return { held, base: await git(["commit-tree", tree, "-p", held, "-p", seen, "-m", "restack base"], who) };
  } catch {
    // fx-swallow-ok: the two cannot be combined without choosing, which is refused
    return null;
  }
}

/** The two sides of the restack merge, each made a child of the base, so git measures both from exactly that commit. `head` and `onto` are commit names; the answers are the arguments of `git commit-tree`. */
export const restackSides = (head: string, onto: string, base: string): [string[], string[]] => [
  ["commit-tree", `${onto}^{tree}`, "-p", base, "-m", "restack onto"],
  ["commit-tree", `${head}^{tree}`, "-p", base, "-m", "restack head"],
];

/**
 * The same steps as a shell block for the restack round (bash). Each `echo STOP` is a case the publish hook refuses. It makes the commit and fast-forwards the branch to it. A branch already holding a merge git did not
 * make by itself (an earlier restack, or one settled by hand) is stopped: a piece is restacked once.
 */
export function restackScript(parentHead: string, onto: string): string {
  const merge = "git -c merge.renames=true merge-tree --write-tree --no-messages";
  const [ontoSide, headSide] = restackSides("HEAD", onto, "$base").map((args) => `git ${args.map((a) => `"${a}"`).join(" ")}`);
  return [
    "(",
    "set -e",
    'one() { if [ -z "$1" ] || [ "$(printf \'%s\\n\' "$1" | wc -l)" -ne 1 ]; then echo "STOP: $2"; exit 1; fi; }',
    `git fetch -q origin ${parentHead}`,
    `for c in $(git rev-list --merges HEAD ^${onto} ^${parentHead}); do`,
    `  plain=$(${merge} "$c^1" "$c^2") || plain=`,
    `  [ "$plain" = "$(git rev-parse "$c^{tree}")" ] || { echo "STOP: this branch already holds a commit that moved it, or a merge settled by hand"; exit 1; }`,
    "done",
    `held=$(git merge-base --all HEAD ${parentHead}); one "$held" "more than one possible base with the parent"`,
    `seen=$(git merge-base --all HEAD ${onto}); one "$seen" "more than one possible base with main"`,
    'fork=$(git merge-base --all "$held" "$seen"); one "$fork" "more than one possible base between the parent and main"',
    'if git merge-base --is-ancestor "$seen" "$held"; then base=$held',
    "else",
    `  combined=$(${merge} "$held" "$seen") || { echo "STOP: the parent's work this branch holds and the newer main work it holds cannot be combined without choosing"; exit 1; }`,
    '  base=$(git commit-tree "$combined" -p "$held" -p "$seen" -m "restack base")',
    "fi",
    `onto_side=$(${ontoSide})`,
    `head_side=$(${headSide})`,
    `tree=$(${merge} "$onto_side" "$head_side" | head -n 1)`,
    `git merge --ff-only "$(git commit-tree "$tree" -p HEAD -p ${onto} -m "Restack onto main")"`,
    ")",
  ].join("\n");
}
