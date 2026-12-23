/**
 * The file scope a runner's executor run may change, and the matcher that holds a pull request's changed paths to it. One copy, shared by the cloud's Spec writer, the Spec store, the `done`
 * check and the local runner (which tests the paths its own run changed before it spends a check on them): this file moved here from `@fx/core`, which re-exports it. In the cloud the scope is
 * read from its own database (`spec_versions.frontmatter.acceptance_files` of the run's spec version), never from the runner, which is the party being checked; a job's signed `scope` carries the same
 * list, already parsed, only so the runner can look early.
 *
 * Three entry forms are understood, and no others, so there is no glob library to trust (brace groups are expanded FIRST, so each expanded pattern must be one of these three):
 *   - an exact path:        `web/src/page.ts`
 *   - everything below one directory:  `web/**`   (at least one more segment; never the directory itself)
 *   - `*` inside one segment: `web/src/*.ts`      (`*` matches any run of characters except `/`, including none)
 * A brace group is `{a,b,...}`: at least two alternatives, each non-empty and free of `/ { } , * ? [ ] ( )`, no nesting, and not inside
 * a `(...)` or `[...]` segment. An entry may hold several groups (the expansion is every combination, in any segment). At most
 * `MAX_ENTRY_PATTERNS` patterns come from one entry and `MAX_SCOPE_PATTERNS` from the whole list; over either, the scope is `unknown`.
 * Round and square brackets are literal characters of a path, so a Next.js route such as `app/(group)/[id]/page.tsx` is an exact path;
 * a bracket or parenthesis is accepted only as a WHOLE segment of the Next.js kind (`(name)`, `[name]`, `[...name]`, `[[...name]]`,
 * name = `[A-Za-z0-9_-]+`), compared byte for byte, never as a character class. An entry of any other shape (an unbalanced or nested
 * brace, a one-alternative group, `?`, a bracket or parenthesis anywhere else, a lone `**`, `**` anywhere but the last segment, a leading `/`, a `.` or `..`
 * segment, a backslash, a control character, an empty or over-long string) makes the WHOLE scope unreadable, never a partly
 * checked one: the answer is then `unknown`, and the caller fails the run `scope_unknown` and opens no pull request. The same goes
 * for an absent or empty list, a value that is not an array of strings, more than `MAX_SCOPE_ENTRIES` entries, and a run with no
 * spec version.
 */

import { compileOverlay } from "./overlayPaths.js";

/** `reason` is set only by a loader that read the database (runner-cloud `loadAcceptanceScope`): `absent` is no list or an empty one, `unreadable` is anything else. The parser never sets it. */
export type AcceptanceScope = { kind: "known"; entries: readonly string[] } | { kind: "unknown"; reason?: "absent" | "unreadable" };

export const MAX_SCOPE_ENTRIES = 500;
export const MAX_ENTRY_PATTERNS = 64;
export const MAX_SCOPE_PATTERNS = 1024;
const MAX_ENTRY_LENGTH = 512;
const UNKNOWN: AcceptanceScope = Object.freeze({ kind: "unknown" });

/** The characters an entry may hold. A control character, a backslash or a space would be read differently by Git than by us. */
const ENTRY_CHARS = /^[A-Za-z0-9_.@+=,:*()[\]{}/-]+$/;
/** A whole segment of the Next.js kind: `(name)`, `[name]`, `[...name]`, `[[...name]]`. Any other segment holding a bracket or parenthesis is not a form we understand. */
const NEXT_SEGMENT = /^(?:\([A-Za-z0-9_-]+\)|\[[A-Za-z0-9_-]+\]|\[\.\.\.[A-Za-z0-9_-]+\]|\[\[\.\.\.[A-Za-z0-9_-]+\]\])$/;
/** What an alternative of a brace group may not hold (`{`, `}` and `,` cannot occur by construction). */
const ALTERNATIVE_FORBIDDEN = /[/*?[\]()]/;

/**
 * Expands the brace groups of one entry into every combination, or null when the entry's braces are not well formed (unclosed or
 * stray, nested, fewer than two alternatives, an empty or forbidden alternative, a group inside a `(...)` or `[...]` segment) or
 * the expansion would pass `MAX_ENTRY_PATTERNS`. An entry with no brace is its own single expansion.
 */
function expandBraces(entry: string): string[] | null {
  const literals: string[] = [""];
  const groups: string[][] = [];
  let open = 0;
  for (let i = 0; i < entry.length; i++) {
    const ch = entry[i]!;
    if (ch === "}") return null;
    if (ch !== "{") {
      literals[literals.length - 1] += ch;
      continue;
    }
    const close = entry.indexOf("}", i + 1);
    if (close < 0) return null;
    const alternatives = entry.slice(i + 1, close).split(",");
    if (alternatives.some((a) => a.includes("{"))) return null;
    if (alternatives.length < 2 || alternatives.some((a) => a.length === 0 || ALTERNATIVE_FORBIDDEN.test(a))) return null;
    // A group inside a `[...]` or `(...)` is a brace inside a Next.js segment name: never allowed.
    const before = literals.join("");
    open = (before.match(/[[(]/g)?.length ?? 0) - (before.match(/[\])]/g)?.length ?? 0);
    if (open > 0) return null;
    groups.push(alternatives);
    literals.push("");
    i = close;
  }
  let count = 1;
  for (const g of groups) {
    count *= g.length;
    if (count > MAX_ENTRY_PATTERNS) return null;
  }
  let out = [literals[0]!];
  groups.forEach((g, n) => {
    out = out.flatMap((prefix) => g.map((alt) => prefix + alt + literals[n + 1]!));
  });
  return out;
}

interface Compiled {
  segments: readonly string[];
  /** `dir/**`: everything strictly below `segments`. */
  subtree: boolean;
}

function compile(entry: string): Compiled | null {
  if (entry.length === 0 || entry.length > MAX_ENTRY_LENGTH || !ENTRY_CHARS.test(entry)) return null;
  if (entry.startsWith("/") || entry.endsWith("/")) return null;
  const segments = entry.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
  if (segments.some((s) => /[[\]()]/.test(s) && !NEXT_SEGMENT.test(s))) return null;
  const subtree = segments[segments.length - 1] === "**";
  const body = subtree ? segments.slice(0, -1) : segments;
  if (subtree && body.length === 0) return null;
  // `**` anywhere but the last segment, or mixed with other characters, is a form we do not understand.
  if (body.some((s) => s.includes("**"))) return null;
  return { segments: body, subtree };
}

function segmentMatches(pattern: string, segment: string): boolean {
  if (!pattern.includes("*")) return pattern === segment;
  const parts = pattern.split("*");
  // Anchored: the first part is a prefix, the last a suffix, and the middle parts appear in order between them.
  let at = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (i === 0) {
      if (!segment.startsWith(part)) return false;
      at = part.length;
    } else if (i === parts.length - 1) {
      return segment.length - part.length >= at && segment.endsWith(part);
    } else {
      const found = segment.indexOf(part, at);
      if (found < 0) return false;
      at = found + part.length;
    }
  }
  return true;
}

/**
 * D#6 CHECK-FIX-SCOPE: a plain repo-relative file path a check-fix round may add to its job's scope: letters, digits and `_ . @ + = -` in each segment, segments joined by single `/`, no `.` or `..`
 * segment, no leading `/`, no glob, brace, bracket, parenthesis or space. It is the one test both the cloud's reader of a failed check's summary and the job issuer apply, so a path that
 * passes is an exact entry the matcher reads as itself.
 */
export function isPlainScopeFile(path: unknown): path is string {
  if (typeof path !== "string" || path.length === 0 || path.length > 255) return false;
  if (!/^[A-Za-z0-9_@+][A-Za-z0-9_.@+=-]*(?:\/[A-Za-z0-9_.@+=-]+)*$/.test(path)) return false;
  return path.split("/").every((seg) => seg !== "." && seg !== "..");
}

/**
 * D#6 CHECK-FIX-SCOPE: a test-file shape: a `test`, `tests` or `__tests__` directory segment, or `.test.` / `.spec.` in the file name; and never a `*.config.*` file (a test runner's own config is
 * not a test). Plain source files do not match.
 */
export function isTestShapedFile(path: string): boolean {
  const segments = path.split("/");
  const name = segments[segments.length - 1] ?? "";
  if (/\.config\./.test(name)) return false;
  return segments.slice(0, -1).some((s) => s === "test" || s === "tests" || s === "__tests__") || /\.(test|spec)\./.test(name);
}

/** Bug 150: a line of the summary of a check the runner did not run for `out_of_scope`: `out of scope files (N): modified a.test.ts, added b.ts (and K more)`. N counts every out-of-scope path. */
export const OUT_OF_SCOPE_FILES_PREFIX = "out of scope files (";
/** The change kinds the line may name; anything else the runner saw (deleted, type change) is counted but never named. */
export const OUT_OF_SCOPE_CHANGE_KINDS = ["modified", "added"] as const;
export type OutOfScopeChangeKind = (typeof OUT_OF_SCOPE_CHANGE_KINDS)[number];

/**
 * Bug 150: the ONE rule for a path an automatic widening may allow: a test file by `isTestShapedFile`, and not under any `.github` directory (workflow changes are opt-in, never automatic; any case, any depth).
 * The runner names only such paths on the out-of-scope line and the cloud widens only a set made of them. (Submodule entries and symbolic links are excluded by change kind where it is read, on the runner.)
 */
export function isWidenableTestFile(path: string): boolean {
  return isTestShapedFile(path) && !path.split("/").some((seg) => seg.toLowerCase() === ".github");
}

/** The most files one check-fix round may add to its job's scope, over every round of its chain. Equal to the check's own failed-files cap. */
export const CHECK_FIX_SCOPE_EXTRA_MAX = 20;

/**
 * D#6 CHECK-FIX-SCOPE: the one filter for files added beyond the Spec's list: plain repo-relative paths of test-file shape, not already held (`held`), without repeats, sorted, at most `max`
 * (default the cap above). The cloud's reader, the job issuer and `done` all use this one function, so they agree on what a widening may hold.
 */
export function checkFixScopeExtra(candidates: Iterable<unknown>, held: ReadonlySet<string> | readonly string[] = [], max: number = CHECK_FIX_SCOPE_EXTRA_MAX): string[] {
  const skip = held instanceof Set ? held : new Set(held);
  const out = new Set<string>();
  for (const c of candidates) if (isPlainScopeFile(c) && isTestShapedFile(c) && !skip.has(c)) out.add(c);
  return [...out].sort().slice(0, Math.max(0, max));
}

/** The scope a `spec_versions.frontmatter.acceptance_files` value stands for. `value` is whatever the database held. */
export function parseAcceptanceScope(value: unknown): AcceptanceScope {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SCOPE_ENTRIES) return UNKNOWN;
  // `entries` holds the EXPANDED patterns, each one of the three forms, so the matcher never sees a brace.
  const entries: string[] = [];
  for (const entry of value as unknown[]) {
    if (typeof entry !== "string" || entry.length === 0 || entry.length > MAX_ENTRY_LENGTH || !ENTRY_CHARS.test(entry)) return UNKNOWN;
    const expanded = expandBraces(entry);
    if (expanded === null || entries.length + expanded.length > MAX_SCOPE_PATTERNS) return UNKNOWN;
    for (const pattern of expanded) {
      if (compile(pattern) === null) return UNKNOWN;
      entries.push(pattern);
    }
  }
  return { kind: "known", entries: Object.freeze(entries) };
}

/**
 * The workspace lockfiles our runner installs from (the cloud runner's dependency install: pnpm first, then npm), at the repository root.
 * A lockfile is derived from the package manifests, so it follows them into scope (see `pathInScope`).
 */
export const WORKSPACE_LOCKFILES: readonly string[] = Object.freeze(["pnpm-lock.yaml", "package-lock.json"]);

/**
 * Whether the scope can change at least one package manifest: an entry whose last segment is exactly `package.json`. A wildcard
 * that merely happens to match the name (`*`, `apps/web/*`) and a directory subtree do not count: the Spec has to name the manifest.
 */
function scopeIncludesManifest(scope: AcceptanceScope): boolean {
  if (scope.kind !== "known") return false;
  return scope.entries.some((entry) => {
    const c = compile(entry);
    if (c === null) return false;
    return !c.subtree && c.segments[c.segments.length - 1] === "package.json";
  });
}

/**
 * Whether `path` (a changed file's path, as GitHub reports it) is inside the scope. An unknown scope holds nothing. One extra rule:
 * a root workspace lockfile (`WORKSPACE_LOCKFILES`) is in scope whenever the scope includes a package manifest, because a
 * dependency change to a manifest cannot be installed without the lockfile moving with it, or when an entry names it. A wildcard does not.
 */
export function pathInScope(scope: AcceptanceScope, path: string): boolean {
  if (scope.kind !== "known" || typeof path !== "string" || path.length === 0) return false;
  const parts = path.split("/");
  if (parts.some((s) => s === "" || s === "." || s === "..")) return false;
  // A root lockfile is never taken in by a wildcard: it follows a listed manifest, or an entry names it.
  const lockfile = WORKSPACE_LOCKFILES.includes(path);
  if (lockfile && scopeIncludesManifest(scope)) return true;
  return scope.entries.some((entry) => {
    const c = compile(entry);
    if (c === null) return false;
    if (lockfile) return !c.subtree && c.segments.length === 1 && c.segments[0] === path;
    if (c.subtree ? parts.length <= c.segments.length : parts.length !== c.segments.length) return false;
    return c.segments.every((pattern, i) => segmentMatches(pattern, parts[i]!));
  });
}

/** The changed paths that fall outside the scope, in the order given. With an unknown scope, every path does. */
export function pathsOutsideScope(scope: AcceptanceScope, paths: readonly string[]): string[] {
  return paths.filter((p) => !pathInScope(scope, p));
}

/**
 * Paired repositories (a private repository whose changes are published to a public one): the changed paths that sit on the repository's private-only (overlay) list and are not
 * allowed. The public push refuses every such path, so a build that edits one can never be published. A private-only edit is allowed only when the Spec lists it in `private_files`
 * (same three entry forms as `acceptance_files`, read by `parsePrivateFiles`); listing a path in `acceptance_files` alone does not allow it. Returns the paths in the order given.
 * An overlay list that does not compile covers nothing here: the push route refuses it on its own.
 */
export function privateOnlyEditsNotAllowed(overlayGlobs: readonly string[], privateFiles: AcceptanceScope, paths: readonly string[]): string[] {
  const overlay = compileOverlay(overlayGlobs);
  if ("error" in overlay) return [];
  return paths.filter((p) => overlay.match(p) && !pathInScope(privateFiles, p));
}

/** The Spec's optional `private_files`: absent, empty or unreadable is an unknown scope, which allows no private-only edit. */
export function parsePrivateFiles(value: unknown): AcceptanceScope {
  return parseAcceptanceScope(value);
}
