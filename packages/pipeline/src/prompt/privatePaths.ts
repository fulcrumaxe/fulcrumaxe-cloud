import { privateOnlyNeeds } from "@fx/core/src/work-items/privateNeeds.js";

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
  "Classify every private-only path your answer names, in two lists beside `acceptance_files`: `private_files` for each path that needs a change there, and `private_mentioned` for each path you only mention (to read, or to say it stays as it is). A path in neither list holds the change for a person.",
];

export interface PrivateLists {
  /** The answer's `private_files`: paths that need a change. Stored as the Spec's `private_work`, which holds the merge and allows no edit. */
  privateWork: string[];
  privateMentioned: string[];
}

/** Path characters only, cut and counted: these are model text. A value that is not a list of texts still counts as an entry, so it can never read as "nothing to do". */
const pathList = (value: unknown): string[] =>
  (Array.isArray(value) ? value : value === undefined || value === null || value === "" ? [] : [value])
    .slice(0, 50)
    .map((e) => (typeof e === "string" ? e.replace(/[^A-Za-z0-9._@+*[\]/-]/g, "?").slice(0, 200) : "?"))
    .filter((e) => e !== "");

export function privateListsOf(answer: unknown): PrivateLists {
  const own = (key: string): unknown => (answer !== null && typeof answer === "object" && Object.hasOwn(answer, key) ? (answer as Record<string, unknown>)[key] : undefined);
  return { privateWork: pathList(own("private_files")), privateMentioned: pathList(own("private_mentioned")) };
}

/** The lists of every answer to one ask: a second answer that drops a path the first one listed must not drop the hold it made. */
export function mergedPrivateLists(...answers: unknown[]): PrivateLists {
  const lists = answers.map(privateListsOf);
  const privateWork = [...new Set(lists.flatMap((l) => l.privateWork))];
  return { privateWork, privateMentioned: [...new Set(lists.flatMap((l) => l.privateMentioned))].filter((p) => !privateWork.includes(p)) };
}

/** The private paths an answer's Spec names and puts in no list: the reason to send it back once. */
export function unclassifiedPrivatePaths(overlayGlobs: readonly string[], answer: unknown, acceptanceFiles: readonly string[]): string[] {
  const o = answer !== null && typeof answer === "object" ? (answer as Record<string, unknown>) : {};
  const body = [o.summary, o.spec].filter((t): t is string => typeof t === "string").join("\n");
  const lists = privateListsOf(answer);
  return privateOnlyNeeds({ overlayGlobs, body, acceptanceFiles, privateFiles: lists.privateWork, privateMentioned: lists.privateMentioned }).unclear;
}

/** The two lists as the person reads them in the Spec they approve. Written by the pipeline; nothing when both are empty. */
export function privateListsSection(lists: PrivateLists): string[] {
  if (lists.privateWork.length === 0 && lists.privateMentioned.length === 0) return [];
  const shown = (paths: readonly string[]) => (paths.length === 0 ? ["- none"] : paths.map((p) => `- \`${p}\``));
  return ["", "### Private repository", "", "These paths are private-only. This change does not edit them.", "", "Needs a change (left for a person):", ...shown(lists.privateWork), "", "Mentioned only:", ...shown(lists.privateMentioned)];
}
