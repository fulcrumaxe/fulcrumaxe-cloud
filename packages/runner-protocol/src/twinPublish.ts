/**
 * D#845 ON-27c2: what a private twin's publish shares between the cloud and the runner.
 *
 * TWIN_FIXED_PRIVATE is the one list of paths that are private on every twin (the fixed engine roots and the secret defaults); the cloud's twin paths module imports it from here.
 *
 * buildTwinPublishText is the fixed template of a publish pull request, a PURE function of a count, a date and the list of paths that are published. The paths go public with the commit anyway; nothing else is an input,
 * so no private pull request title, Discussion number, repository name or twin name can reach the public text. The runner builds it from what it computed itself, and the route scans it with the commit.
 * GitHub turns `@name` and `#12` into notifications and links, so the paths sit in a code fence, where it does not; a path with a backtick or a control character is counted but not listed.
 */
export const TWIN_FIXED_PRIVATE: readonly string[] = [".autonomous-team/**", ".fulcrumaxe/engine/**","**/.claude/**", "**/CLAUDE.md", "**/CLAUDE.project.md", "docs/PRD.md", "epics/**", "**/.env", "**/.env.*", "**/CLAUDE.local.md", "**/.mcp.json", "**/*.pem", "**/*.key",
  // Secret files at any depth.
  "**/.npmrc", "**/*.tfstate*", "**/*.tfvars", "**/id_rsa*", "**/id_ed25519*", "**/*.p12", "**/*.pfx", "**/credentials.json", "**/.envrc",
  // Agent instruction files. The sync pull request is merged by the engine, so a public change to one of these must never be carried in by it, and a private one is not published: a person copies it by hand when they mean to.
  "**/AGENTS.md", "**/.cursorrules", "**/.cursor/**", ".github/copilot-instructions.md"];

/**
 * An exact install path as an overlay entry. The overlay compiler refuses a bracket expression and a backslash, so a path with `[` or `]` (a route folder such as `app/[id]/page.tsx`) cannot be listed as it is: each
 * bracket becomes `?`, one any character. The entry still matches the path itself and can only cover a few more files, never fewer, so a private file is never published (stricter, never looser).
 */
export const installPathGlob = (path: string): string => path.replace(/[[\]]/g, "?");

/** The list the publish and the parity check compile as the twin's private set: the fixed roots, the person's globs and the install's exact paths. The one place it is put together. */
export const twinPrivateOverlay = (set: { overlayGlobs: readonly string[]; installPaths: readonly string[] }): string[] => [...TWIN_FIXED_PRIVATE, ...set.overlayGlobs, ...set.installPaths.map(installPathGlob)];

/** The most paths the body lists; the rest are counted. */
export const TWIN_PUBLISH_MAX_LISTED = 200;
export const TWIN_PUBLISH_FOOTER = "Opened by the publisher. The files above are already public on this pull request's branch; merging puts them on main. Nothing else from the private working copy is in this change.";
const UNLISTABLE = /[`\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export interface TwinPublishText {
  title: string;
  body: string;
}

export function buildTwinPublishText(input: { commits: number; date: string; paths: readonly string[] }): TwinPublishText {
  if (!Number.isSafeInteger(input.commits) || input.commits < 1) throw new TypeError("buildTwinPublishText: commits must be a positive integer");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new TypeError("buildTwinPublishText: date must be YYYY-MM-DD");
  const listable = input.paths.filter((p) => !UNLISTABLE.test(p));
  const shown = listable.slice(0, TWIN_PUBLISH_MAX_LISTED);
  const hidden = input.paths.length - shown.length;
  const title = `Publish ${input.commits} merged ${input.commits === 1 ? "change" : "changes"} from fulcrumaxe (${input.date})`;
  const list = shown.length === 0 ? "" : `\n\n\`\`\`\n${shown.join("\n")}\n\`\`\``;
  const more = hidden > 0 ? `\n\nand ${hidden} more not listed here` : "";
  return { title, body: `Files: ${input.paths.length}${list}${more}\n\n${TWIN_PUBLISH_FOOTER}` };
}

/**
 * F2: the base name rules the cloud signs into every twin publish, so a twin with no declared rule file still has a name scan. `names` are the PRIVATE repository's owner-qualified forms (`owner/name`,
 * `owner-name`, `owner_name`, `owner.name`); `words` is its bare name, matched as a whole word, kept only when it is at least 5 characters and neither the public repository's name nor its owner contains it
 * (a short or shared word would refuse ordinary text); `mask` is the public repository's own owner-qualified forms, which the scan consumes first so the public repo's own name can still be published when a
 * private form sits inside it (private `acme/widgets` beside public `acme/widgets-public`).
 */
export interface TwinBaseRules {
  names: string[];
  words: string[];
  mask: string[];
}
export function twinBaseRules(privateRepo: { owner: string; name: string }, publicRepo: { owner: string; name: string }): TwinBaseRules {
  const forms = (r: { owner: string; name: string }): string[] => [`${r.owner}/${r.name}`, `${r.owner}-${r.name}`, `${r.owner}_${r.name}`, `${r.owner}.${r.name}`].map((f) => f.toLowerCase());
  const names = [...new Set(forms(privateRepo))].filter((f) => f.length >= 3 && f.length <= 200);
  const bare = privateRepo.name.toLowerCase();
  const words = bare.length >= 5 && bare.length <= 100 && !publicRepo.name.toLowerCase().includes(bare) && !publicRepo.owner.toLowerCase().includes(bare) ? [bare] : [];
  const mask = [...new Set(forms(publicRepo))].filter((f) => f.length >= 3 && f.length <= 200 && !names.includes(f));
  return { names, words, mask };
}

/** True when the twin has at least one rule to scan with: a declared rule file, or a cloud name rule. A publish with none checks nothing and is refused, whoever asks for it. */
export const twinHasScanRules = (rules: TwinBaseRules, set: { identifier_rules_path: string | null; plan_data_rules_path: string | null }): boolean =>
  rules.names.length + rules.words.length > 0 || set.identifier_rules_path !== null || set.plan_data_rules_path !== null;
