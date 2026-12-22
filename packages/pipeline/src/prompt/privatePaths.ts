/**
 * A repository paired with a public one has private-only paths. The build agent is told not to edit them (the public push refuses a change that does),
 * so every other prompt that judges, fixes or writes the work for it says the same rule: the Spec writer, the reviewers and the fix round.
 * The globs come from the pairing (validated path characters); they are listed as data. An unpaired repository (no list) gets no line at all.
 */

/** Every path, never a cut list: a path left out would be judged, or edited, as a public one. A pairing holds at most 100 short patterns, well inside a prompt's limit. */
const listed = (paths: readonly string[]): string => paths.map((p) => `\`${p}\``).join(", ");

const opening = (paths: readonly string[]): string => `This repository is paired with a public one. These paths are private-only and are never published: ${listed(paths)}.`;

/** The builder. */
export const privatePathsLine = (paths: readonly string[]): string =>
  `${opening(paths)} Do not create, change or delete a file under them; if the Spec seems to need that, leave it out and say so in your summary.`;

/** Every reviewer of the change. It lifts only the work that can be done nowhere else: the rest of the Spec is judged as usual. */
export const reviewerPrivatePathsLine = (paths: readonly string[]): string =>
  `${opening(paths)} The builder was not allowed to create, change or delete a file under them, whatever the Spec says. Work the Spec asks for under these paths, or a criterion (or part of one) that can only be met by changing a file there, is not missing from this change: do not list it as a finding, and do not answer needs-fix, fail or unverifiable because of it. Judge everything else in the Spec as usual, including anything that can be done outside these paths. Name what was left out in your \`summary\`, under "Left for a person", with the criterion and the path, so the owner can do it by hand. Do not add it to \`follow_ups\`: an automatic build could not do it either.`;

/**
 * A fix round. Only the round that answers a refused publish is told to put such files back: in any other round a file under these paths may be one a
 * person added by hand, and it is not the agent's to remove.
 */
export const fixPrivatePathsLine = (paths: readonly string[], publishRefused: boolean): string =>
  `${opening(paths)} Do not create, change or delete a file under them, even if a finding or the Spec asks for it: say in your summary that it is left for a person.${publishRefused ? " The one exception: if this pull request's own commits changed a file under them, put that file back as it is on the base branch, because the change cannot be published while it is there." : ""}`;

/** The Spec writer, so the work is split before a build is paid for. */
export const specPrivatePathsLines = (paths: readonly string[]): string[] => [
  `${opening(paths)} The build agent is not allowed to create, change or delete any file under them.`,
  "Do not list them in `acceptance_files` and do not write an acceptance criterion that needs a change there. If the request needs such a change, write it after the numbered criteria as a plain paragraph that starts \"Left for a person (private paths, not built here):\" and names the files and what to do in them.",
];
