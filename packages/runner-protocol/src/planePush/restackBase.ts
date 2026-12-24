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

/** Runs one git command and answers its trimmed output; rejects on any failure (`merge-tree` rejects on a conflict). With `raw` the output is read in that encoding and left untrimmed. */
export type RestackGit = (args: string[], env?: Record<string, string>, raw?: "utf8" | "latin1") => Promise<string>;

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

/** Text diffs with no context, the same whatever the repository's settings and attributes say (`--text`: a `-diff` attribute in the branch cannot hide a file's lines). */
const LINE_DIFF = ["--text", "--no-ext-diff","--no-textconv", "--no-color", "--diff-algorithm=myers", "--indent-heuristic", "-U0"];
/** Renames followed however many files changed. */
const RENAMES = ["-M", "-l0"];
/** `git ls-tree` of a file that is not there, as `git log --raw` writes it. */
const NO_FILE = `000000 ${"0".repeat(40)}`;
const HISTORY = ["log", "--first-parent", "--diff-merges=first-parent", "--format="];

/** Every name `file` goes by across the rename pairs, itself included. More names than one history needs only ever sends more to a person. */
function namesOf(file: string, pairs: ReadonlyArray<readonly [string, string]>): string[] {
  const names = new Set([file]);
  // A set's walk reaches the entries added during it.
  for (const name of names) for (const [from, to] of pairs) if (from === name || to === name) names.add(from).add(to);
  return [...names];
}

/** The `old, new` pairs of a `--name-status -z` listing of renames. */
function renamePairs(listing: string): Array<readonly [string, string]> {
  const tokens = listing.split("\0");
  const pairs: Array<readonly [string, string]> = [];
  for (let i = 0; i + 2 < tokens.length; i++) if (/R[0-9]+$/.test(tokens[i]!)) pairs.push([tokens[++i]!, tokens[++i]!]);
  return pairs;
}

/** The lines a patch adds and takes away, blank ones left out and trailing space ignored. */
function changedLines(patch: string): { plus: Set<string>; minus: Set<string> } {
  const plus = new Set<string>();
  const minus = new Set<string>();
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) inHunk = false;
    else if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && (line.startsWith("+") || line.startsWith("-"))) {
      const text = line.slice(1).replace(/[ \t\r\f\v]+$/, "");
      if (text !== "") (line.startsWith("+") ? plus : minus).add(text);
    }
  }
  return { plus, minus };
}

/**
 * True when the diff from `base` to `head` would publish, as the piece's own, something the default branch did to the parent's work. That is a line the diff takes away that the parent (`held`) added and a commit of
 * the default branch, among those the piece has taken (up to `seen`), took away again; or the same the other way round for a line the parent removed and the default branch put back. A parent the default branch has
 * not had yet, or still has, gives none. A file renamed by the parent, on the default branch or in the piece is looked for under each of its names. A file with no changed lines to read (binary: a changed
 * line holds a NUL; empty; mode only) is compared whole: refused when the piece holds the default branch's version of it and the default branch once held the parent's version and no longer does.
 * Lines are compared byte for byte.
 */
export async function undoneOnDefault(git: RestackGit, at: { head: string; held: string; seen: string; base: string }): Promise<boolean> {
  const fork = await onlyMergeBase(git, at.held, at.seen);
  if (fork === null) return true;
  // Listings are read untrimmed: a name may start or end with a space.
  const files = (await git(["diff", "--name-only", "--no-renames", "-z", at.base, at.head], undefined, "utf8")).split("\0").filter(Boolean);
  if (files.length === 0) return false;
  const listed = ["--diff-filter=R", "--name-status", "-z", ...RENAMES];
  const pairs = renamePairs(await git([...HISTORY, ...listed, `${fork}..${at.seen}`], undefined, "utf8"));
  for (const [from, to] of [[fork, at.held], [fork, at.seen], [at.seen, at.head], [at.base, at.head]] as const) pairs.push(...renamePairs(await git(["diff", ...listed, from, to], undefined, "utf8")));
  const entry = async (commit: string, file: string): Promise<string> => {
    const [mode, , id] = (await git(["ls-tree", commit, "--", file])).split(/\s+/);
    return id === undefined ? NO_FILE : `${mode} ${id}`;
  };
  // Lines are read byte for byte: two different byte sequences never read as one line.
  const patch = (args: string[]): Promise<string> => git(args, undefined, "latin1");
  for (const file of files) {
    const only = `:(literal)${file}`;
    const names = namesOf(file, pairs);
    const all = ["--", ...names.map((n) => `:(literal)${n}`)];
    const own = await patch(["diff", "--no-renames", ...LINE_DIFF, at.base, at.head, "--", only]);
    const piece = changedLines(own);
    if (own.includes("\0") || (piece.plus.size === 0 && piece.minus.size === 0)) {
      if ((await git(["diff", "--name-only", "--no-renames", at.seen, at.head, "--", only])) !== "") continue;
      for (const name of names) {
        const parents = await entry(at.held, name);
        if (parents === (await entry(fork, name)) || parents === (await entry(at.seen, name))) continue;
        const raw = await git([...HISTORY, "--raw", "--no-abbrev", "--no-renames", `${fork}..${at.seen}`, "--", `:(literal)${name}`]);
        if (raw.split("\n").map((line) => line.split(/\s+/)).some((f) => `${f[1]} ${f[3]}` === parents)) return true;
      }
      continue;
    }
    const parent = changedLines(await patch(["diff", ...RENAMES, ...LINE_DIFF, fork, at.held, ...all]));
    if (parent.plus.size === 0 && parent.minus.size === 0) continue;
    const main = changedLines(await patch([...HISTORY, "-p", ...RENAMES, ...LINE_DIFF, `${fork}..${at.seen}`, ...all]));
    if ([...piece.minus].some((l) => parent.plus.has(l) && main.minus.has(l))) return true;
    if ([...piece.plus].some((l) => parent.minus.has(l) && main.plus.has(l))) return true;
  }
  return false;
}

/** The base the restack of `head` onto `onto` is measured from, or null when it cannot be told without guessing. A combined base is a commit made here, never referenced. */
export async function restackBase(git: RestackGit, head: string, onto: string, parentHead: string, who: Record<string, string>): Promise<{ held: string; base: string } | null> {
  const held = await onlyMergeBase(git, head, parentHead);
  const seen = await onlyMergeBase(git, head, onto);
  if (held === null || seen === null || (await onlyMergeBase(git, held, seen)) === null) return null;
  if (await isAncestor(git, seen, held)) return { held, base: held };
  try {
    const tree = await git(["-c", "merge.renames=true", "merge-tree", "--write-tree", "--no-messages", held, seen]);
    const base = await git(["commit-tree", tree, "-p", held, "-p", seen, "-m", "restack base"], who);
    return (await undoneOnDefault(git, { head, held, seen, base })) ? null : { held, base };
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
    // The same rule as `undoneOnDefault`, file by file.
    // Bytes, not characters: a line that is not valid UTF-8 counts like any other. A NUL is kept as another byte, which a capture would drop.
    `  lines() { LC_ALL=C sed -n '/^@@/,/^diff --git/s/^'"$1"'//p' | LC_ALL=C sed 's/[[:space:]]*$//' | LC_ALL=C grep -a -v '^$' | LC_ALL=C sort -u || true; }`,
    `  text="git diff ${LINE_DIFF.join(" ")}"`,
    `  history="git ${HISTORY.join(" ")}"`,
    '  entry() { local found; found=$(git ls-tree "$1" -- "$2" | awk \'{print $1" "$3}\'); printf \'%s\' "${found:-' + NO_FILE + '}"; }',
    "  renames=()",
    "  while IFS= read -r -d '' status; do",
    '    if [[ $status =~ R[0-9]+$ ]]; then IFS= read -r -d \'\' from; IFS= read -r -d \'\' to; renames+=("$from" "$to"); fi',
    `  done < <($history --diff-filter=R --name-status -z ${RENAMES.join(" ")} "$fork..$seen"; for pair in "$fork $held" "$fork $seen" "$seen HEAD" "$base HEAD"; do git diff --diff-filter=R --name-status -z ${RENAMES.join(" ")} $pair; done)`,
    "  while IFS= read -r -d '' file; do",
    '    only=":(literal)$file"',
    // Every name the file goes by, as `namesOf`.
    '    names=("$file")',
    "    for ((i = 0; i < ${#names[@]}; i++)); do",
    "      for ((j = 0; j < ${#renames[@]}; j++)); do",
    '        if [ "${renames[j]}" = "${names[i]}" ]; then',
    '          other=${renames[j ^ 1]}; known=',
    '          for n in "${names[@]}"; do if [ "$n" = "$other" ]; then known=1; fi; done',
    '          if [ -z "$known" ]; then names+=("$other"); fi',
    "        fi",
    "      done",
    "    done",
    '    specs=(); for n in "${names[@]}"; do specs+=(":(literal)$n"); done',
    `    nuls=$($text --no-renames "$base" HEAD -- "$only" | tr -dc '\\000' | wc -c)`,
    `    piece=$($text --no-renames "$base" HEAD -- "$only" | tr '\\000' '\\001')`,
    `    if [ "$nuls" -gt 0 ] || [ -z "$(lines '[-+]' <<<"$piece")" ]; then`,
    '      if [ -n "$(git diff --name-only --no-renames "$seen" HEAD -- "$only")" ]; then continue; fi',
    '      for n in "${names[@]}"; do',
    '        parents=$(entry "$held" "$n")',
    '        if [ "$parents" = "$(entry "$fork" "$n")" ] || [ "$parents" = "$(entry "$seen" "$n")" ]; then continue; fi',
    '        had=$($history --raw --no-abbrev --no-renames "$fork..$seen" -- ":(literal)$n" | awk \'{print $2" "$4}\')',
    '        if grep -qxF "$parents" <<<"$had"; then echo "STOP: a file is as main has it, without work of the parent that main has since taken out"; exit 1; fi',
    "      done",
    "      continue",
    "    fi",
    `    parent=$($text ${RENAMES.join(" ")} "$fork" "$held" -- "\${specs[@]}" | tr '\\000' '\\001')`,
    `    main=$($history -p ${[...RENAMES, ...LINE_DIFF].join(" ")} "$fork..$seen" -- "\${specs[@]}" | tr '\\000' '\\001')`,
    "    for pair in '- +' '+ -'; do",
    '      read -r was had <<<"$pair"',
    `      both=$(LC_ALL=C comm -12 <(lines "$was" <<<"$piece") <(lines "$had" <<<"$parent"))`,
    `      [ -z "$(LC_ALL=C comm -12 <(printf '%s' "$both") <(lines "$was" <<<"$main"))" ] || { echo "STOP: main has taken out work of the parent that this branch holds as taken out"; exit 1; }`,
    "    done",
    '  done < <(git diff --name-only --no-renames -z "$base" HEAD)',
    "fi",
    `onto_side=$(${ontoSide})`,
    `head_side=$(${headSide})`,
    `tree=$(${merge} "$onto_side" "$head_side" | head -n 1)`,
    `git merge --ff-only "$(git commit-tree "$tree" -p HEAD -p ${onto} -m "Restack onto main")"`,
    ")",
  ].join("\n");
}
