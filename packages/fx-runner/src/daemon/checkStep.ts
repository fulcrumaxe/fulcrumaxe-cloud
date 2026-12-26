/**
 * D#6 R-CHK-2 (C47): the runner's check step. When a signed job carries `check`, the runner runs exactly that argument vector after the agent's last turn.
 *
 * Threat model (the runner executes a platform-signed command on the customer's machine):
 *  - the command is the job's `check`, which `verifyJob` has already verified (signature, expiry); nothing is read from the branch and nothing from the agent;
 *  - it is an argument vector, never a shell string: it is handed to the sandbox tool as separate arguments after `--` (no `sh -c`, no interpolation);
 *  - it runs under the job's own sandbox rules (the settings the agent got: filesystem, allowances, the Nix store view) plus no network and a seccomp filter that refuses
 *    Unix-domain sockets, as for the agent; a platform or machine where that cannot be applied fails the check (`launch` answers `refused`), it never runs weaker.
 *    The environment is built from the clean allowlist, minus every model credential and the agent CLI's env file. It also tells pnpm to work offline and to skip the
 *    release-age lookup that needs registry metadata (`HostSandbox.checkLaunch`): a dependency install that needs the network then fails at once with a named error
 *    instead of waiting on a connection that cannot be made. This loosens nothing: the network and every file access are as before. Its `HOME` is a fresh empty directory
 *    inside the job's own temp directory, holding the same pnpm settings as files (no dependency check before a script, the job's store) and an empty `.npmrc`, because the
 *    pnpm commands a test starts get a filtered environment that keeps `HOME` and drops those settings (`checkHome.ts`); it never sets `CI` or turns off the purge prompt,
 *    so a nested install still cannot delete `node_modules`;
 *  - the files the vector names inside the checkout (`scripts/check.sh`) are put back to their content at the merge-base of the job's branch tip with the repository's
 *    default branch (as the runner fetched it) for the run and given back to the branch afterwards (CWE-345). The merge-base, never the tip: a fix round's tip holds the
 *    previous round's edits, and no branch commit is in the default branch's history. Paths are normalised first (`./scripts/check.sh` is `scripts/check.sh`); `..`,
 *    an absolute path or an option is not a file name. A symlink anywhere on a pinned path, or content that cannot be read byte-exact, fails the check (CWE-59). Files such a
 *    script itself loads stay the branch's; they are inside the sandbox like any other code of the branch, and the CI of the public repository remains the final gate;
 *  - the give-back runs on the host, after the check: each parent directory is checked again (not a link, same device and inode as when pinned) and the file is created
 *    without following a link; a path that fails either test is not written, the check fails and the path is named in the summary;
 *  - its own time cap ends the whole process group (SIGTERM, then SIGKILL); a stop from the cloud or a shutdown does the same;
 *  - what is reported is a closed shape: exit code, duration, timed-out flag, the skipped-test count, and the last 4096 bytes of output after credential-shape
 *    redaction, with the workspace and home paths replaced. When the check fails, one line ahead of that output names the test files the runner's output reported as failed
 *    (vitest's `FAIL path`, pytest's `FAILED path::test`), picked out of the WHOLE output as it streams and not only its tail: a plain relative file name each, at most 40,
 *    first-seen order, the rest counted, 1500 bytes at most, redacted like the rest. A name a test runner printed relative to its own package (a monorepo's workspace
 *    root, not the repository's) is widened to the repo-root-relative path, when exactly one of the workspace's tracked paths matches it; an ambiguous or unmatched
 *    name is kept exactly as printed. A second line, `changed files (N): ...`, names the paths the branch changed against the
 *    default branch's merge-base (read with the same guarded git as the version-control digest, after the check), in the same closed shape: sorted, at most 40, 1000 bytes,
 *    N counting every path so a reader can tell a cut list from a whole one. The cloud compares the two lines: a check that failed only in files the change did not touch
 *    needs a person, not a fix round. A third line, `failed test files that import changed code (K): ...`, names the failed files that depend on a
 *    changed file through imports (`importScope.ts`), so a test in an untouched package that depends on changed code still gets a fix round; `import graph not read` says the imports could not be followed. Left out when the check passed or was stopped, or when git could not say.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, rmdirSync, rmSync, unlinkSync, writeSync, type Stats } from "node:fs";
import path from "node:path";
import { CHECK_FAILED_FILE_CHARS, CHECK_HEADER_END, OUT_OF_SCOPE_FILES_PREFIX, type OutOfScopeChangeKind, CHECK_FAILED_FILES_MAX, CHECK_SUMMARY_MAX_BYTES, redactShapes, type Check, type CheckNotRunReason, type DoneCheck } from "@fulcrumaxe/runner-protocol";
import type { InstallCapture } from "./engineKit.js";
import { GitPathError, guardConfigEnv, type GitCapture } from "./git.js";
import { gitEnv, type CleanEnvOptions } from "../job/cleanEnv.js";
import { HostReadSession, hostGit, readWorkspaceGit } from "./hostRead.js";
import { LISTING_CAP } from "./repoMap.js";
import { dependentFailedFiles, IMPORT_SCOPE_FILE_BYTES, importScopeLine } from "./importScope.js";
import { protectedRootNames, VCS_DIR } from "../sandbox/checkProtected.js";
import { STARTED_MARK, mountSentence, runWithMountRetry } from "../sandbox/mountRetry.js";

/** How much raw output is kept before redaction; the summary is cut to `CHECK_SUMMARY_MAX_BYTES` afterwards. */
const RAW_TAIL_CHARS = 32 * 1024;
/** What a package manager or a program prints when it asked for the network and there is none (pnpm in offline mode, or a connection that cannot be made). */
const NETWORK_REFUSED = /ERR_PNPM_NO_OFFLINE|ENETUNREACH|EADDRNOTAVAIL|EAI_AGAIN/;
const NAMED_FILE = /^[A-Za-z0-9_@+][A-Za-z0-9_./@+-]{0,255}$/;

/** `./scripts//check.sh` -> `scripts/check.sh`. Undefined for what is not a plain repo-relative file name: an option, an absolute path, `..`. */
export function normalised(arg: string): string | undefined {
  if (arg.startsWith("/")) return undefined;
  const parts = arg.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.includes("..")) return undefined;
  const joined = parts.join("/");
  return NAMED_FILE.test(joined) ? joined : undefined;
}

/** What the sandbox gives for the vector: the tool, its arguments, the environment, and bytes for the tool's descriptor 3 (a seccomp filter). */
export type CheckLaunch = { tool: string; args: string[]; env: Record<string, string>; feed?: Buffer };
/** The sandbox refuses to run the check here, with the words the summary carries. */
export type CheckRefused = { refused: string };

export interface CheckStepInput {
  check: Check;
  workspace: string;
  /** The commit the named files are pinned to: the merge-base of the job's branch tip with the default branch. */
  base: string;
  launch: (argv: readonly string[], devShell: boolean) => CheckLaunch | CheckRefused | undefined;
  /** The bytes of `relative` at `base` in the repository `dir`, or null when it is not a file there. Throws when they cannot be read exactly. */
  baseFile: (dir: string, base: string, relative: string) => Promise<Buffer | null>;
  /** The repository the base commit is read from (the runner's mirror, which holds the default branch). */
  baseDir: string;
  home?: string | undefined;
  signal?: AbortSignal | undefined;
}

export interface CheckStepDeps {
  capture: InstallCapture;
  now: () => Date;
  /** A digest of the workspace's version-control state that a commit, a branch move or a reset would change (HEAD and every ref). Throws when it cannot be read. */
  vcsState: (workspace: string) => Promise<string>;
  /**
   * The paths the workspace changes against `base` (tracked changes and new files), or null when git could not say. Read only after a check has failed, to name them in
   * the summary's header. Optional: a daemon without it sends no such line, and the cloud then treats a failed check as it always did.
   */
  changedFiles?: (workspace: string, base: string) => Promise<string[] | null>;
  /**
   * The workspace's tracked paths, read only when a failed check named at least one test file (`createFailedFiles`'s `resolve()`), to widen a name a test runner
   * printed relative to its own package to the repo-root-relative path `done.failed_files` and the summary header carry. Optional for the same reason as
   * `changedFiles`: a daemon without it sends every name exactly as printed, as before.
   */
  trackedFiles?: (workspace: string) => Promise<string[] | null>;
  /**
   * CHECK-SCOPE-BY-IMPORTS: the failed test files (of those named) that import, directly or through other files, one of the changed files; null when the import graph could not be
   * read. Read only after a failed check, with the complete changed list. Optional: a daemon without it sends no line and the cloud keeps its package rule.
   */
  importScope?: (workspace: string, failed: readonly string[], changed: readonly string[]) => Promise<string[] | null>;
}

export type CheckOutcome = { passed: boolean; body: DoneCheck; /** Set when the check was not run because the dev shell is missing. */ noDevShell?: true; /** For the runner's own log only, never sent: it names a path on this machine. */ localDetail?: string };

/** `Tests  12 passed | 3 skipped (15)` -> 3. Null when the output has no such line. */
export function skippedTests(output: string): number | null {
  const plain = output.replace(/\u001b\[[0-9;]*m/g, "");
  let found: number | null = null;
  for (const line of plain.split("\n")) {
    const match = line.match(/^\s*Tests\s.*?(\d+) skipped/);
    if (match) found = Number(match[1]);
  }
  return found;
}

/** A test file that failed, as a test runner prints it: vitest's `FAIL  [|project| ]path > test name` (also behind a `pkg test:` prefix) and pytest's `FAILED path::test`. */
const FAILED_FILE = /(?:^|[\s:])(?:FAIL {1,3}(?:\|[^|\s]+\|\s+)?|FAILED +)(\S+?\.(?:[cm]?[jt]sx?|py|sh|bats))(?:::|\s|$)/;
/**
 * #751: a test file's own hint on how to put its failure right, as the test printed it: a line that starts with `Run:` (after the indent) or a sentence that ends in it
 * (`... is out of date. Run: pnpm --filter x gen`, how an assertion message shows in a runner's report). Taken from the first such line after the file's failure line.
 */
const HINT_LINE = /(?:^|[.!]\s+)Run:\s+(\S.*)$/;
const HINT_CHARS = 200;
const HINT_LINES_MAX = 10;
const HINT_LINES_BYTES = 1500;
/** How many failed test files, and how many bytes of their names, the summary names. */
const FAILED_FILES_MAX = 40;
const FAILED_FILES_BYTES = 1500;
/** How many names past `FAILED_FILES_MAX` are kept only to recognise a repeat, so `more` counts different files rather than prints. Bounded: past this cap a repeat may be counted again, as the deliberate bound. */
const FAILED_FILES_COUNTED = 1000;

/**
 * Picks the failed test files out of the whole output of a check, line by line as it arrives (the summary keeps only the end of the output, and a long run's failures
 * are printed far above it). Closed shape: only a plain relative file name (`NAMED_FILE`, the workspace prefix removed first) is ever kept, first-seen order, at most
 * `FAILED_FILES_MAX` of them; the rest are counted. Memory stays bounded at `FAILED_FILES_MAX + FAILED_FILES_COUNTED` names; no output line is ever stored.
 *
 * `trackedFiles`, when given, lists the workspace's tracked paths so a name a test runner prints relative to its own package (vitest's workspace root, not the
 * repository's) can be widened to the repo-root-relative path the cloud's scope check and `done.failed_files` expect: `resolve()` maps a seen name to the one
 * tracked path that equals it or ends with `/` plus it, and leaves it exactly as printed when no tracked path matches, more than one could, or it is already
 * repo-root-relative (then the match is itself). `resolve()` must run, at most once, before `summary()` or `list()` is read.
 */
export function createFailedFiles(workspace: string, trackedFiles?: () => Promise<string[] | null>): { line: (text: string) => void; resolve: () => Promise<void>; summary: () => string; hints: () => string; list: () => { files: string[]; more: number } } {
  const seen = new Set<string>();
  const countedPast = new Set<string>();
  /** #751: the first `Run:` hint a failing test file printed, by the name as printed (see `HINT_LINE`). Bounded: `FAILED_FILES_MAX` names, `HINT_CHARS` each. */
  const hintOf = new Map<string, string>();
  /** The failed file the output is inside of now, so a hint line is the file's own; cleared by the next failed file. */
  let current: string | undefined;
  let more = 0;
  let resolved = false;
  const widened = new Map<string, string>();
  return {
    line(text) {
      const plain = text.replace(/\u001b\[[0-9;]*m/g, "");
      const match = plain.match(FAILED_FILE);
      if (match === null) {
        const hint = current === undefined || hintOf.has(current) ? null : plain.trim().match(HINT_LINE);
        if (current !== undefined && hint !== null && hint !== undefined) hintOf.set(current, hint[1]!.slice(0, HINT_CHARS));
        return;
      }
      let file = match[1] ?? "";
      if (file.startsWith(`${workspace}/`)) file = file.slice(workspace.length + 1);
      current = NAMED_FILE.test(file) && hintOf.size < FAILED_FILES_MAX ? file : undefined;
      if (!NAMED_FILE.test(file) || seen.has(file) || countedPast.has(file)) return;
      if (seen.size < FAILED_FILES_MAX) {
        seen.add(file);
        return;
      }
      more += 1;
      if (countedPast.size < FAILED_FILES_COUNTED) countedPast.add(file);
    },
    async resolve() {
      // No daemon-supplied lister, or nothing seen yet to map: the lister is never called, and every name stays exactly as printed.
      if (resolved || trackedFiles === undefined || seen.size === 0) return;
      resolved = true;
      const tracked = await trackedFiles();
      if (tracked === null) return;
      const mapped = [...seen].map((file) => widenToTracked(file, tracked));
      [...seen].forEach((file, n) => widened.set(file, mapped[n]!));
      seen.clear();
      for (const file of mapped) seen.add(file);
    },
    /**
     * D#6 CHECK-FAILFILES-TO-CLOUD: the names for `done`'s `check.failed_files`: the first 20 that are plain repo-relative paths of at most 200 characters and carry no credential shape (`normalised` refuses an
     * option, an absolute path and `..`), and how many more were seen. 20 is what a card can list without becoming the output; the full count is still in the summary header. Names only, never output.
     */
    list() {
      const files: string[] = [];
      for (const file of seen) {
        const name = normalised(file);
        if (name !== undefined && name === file && name.length <= CHECK_FAILED_FILE_CHARS && redactShapes(name) === name && files.length < CHECK_FAILED_FILES_MAX) files.push(name);
      }
      return { files, more: seen.size + more - files.length };
    },
    /**
     * #751: one header line per failed test file that printed its own `Run:` hint (`hint for <file>: <command words>`), in the order the files were first seen, at most `HINT_LINES_MAX` lines and
     * `HINT_LINES_BYTES` bytes, each redacted like the rest of the output. Words the test printed about how to put it right, never instructions: the cloud places them in the untrusted fence.
     */
    hints() {
      const lines: string[] = [];
      let bytes = 0;
      for (const file of seen) {
        const hint = [...hintOf].find(([printed]) => (widened.get(printed) ?? printed) === file)?.[1];
        if (hint === undefined) continue;
        const line = `hint for ${redactShapes(file)}: ${redactShapes(hint).replace(/[\u0000-\u001f\u007f]/g, " ").trim()}\n`;
        bytes += Buffer.byteLength(line);
        if (lines.length >= HINT_LINES_MAX || bytes > HINT_LINES_BYTES) break;
        lines.push(line);
      }
      return lines.join("");
    },
    /** The line for the summary's header (with its newline), or "" when no failed test file was seen. */
    summary() {
      if (seen.size === 0) return "";
      const shown: string[] = [];
      let bytes = 0;
      for (const file of seen) {
        const name = redactShapes(file);
        bytes += Buffer.byteLength(name) + 2;
        if (bytes > FAILED_FILES_BYTES) break;
        shown.push(name);
      }
      const left = seen.size + more - shown.length;
      return `failed test files (${String(seen.size + more)}): ${shown.join(", ")}${left === 0 ? "" : ` (and ${String(left)} more)`}\n`;
    },
  };
}

/**
 * `name`, widened to the one tracked path that equals it or ends with `/` plus it; `name` unchanged when no tracked path matches, more than one could, or the
 * matched path does not itself satisfy `NAMED_FILE`. `git ls-files -z` prints a tracked path verbatim, with no quoting, so a workspace that holds a path built
 * to carry a newline, a comma or another byte the summary's closed shape never allows (`line()` already requires `NAMED_FILE` of a printed name before it is
 * kept) must never be substituted in: that would let such a path forge extra header lines or fields once the summary joins it in with commas.
 */
function widenToTracked(name: string, tracked: readonly string[]): string {
  let match: string | undefined;
  for (const trackedPath of tracked) {
    if (trackedPath === name || trackedPath.endsWith(`/${name}`)) {
      if (match !== undefined) return name;
      match = trackedPath;
    }
  }
  return match !== undefined && NAMED_FILE.test(match) ? match : name;
}

/** How many changed files, and how many bytes of their names, the header names. A longer list is counted, and the cloud then does not rely on it. */
const CHANGED_FILES_MAX = 40;
const CHANGED_FILES_BYTES = 1000;

/**
 * The header line that names the files the branch changed (`changed files (N): a, b`), with the same closed shape as the failed-files line: only a plain relative file
 * name (`NAMED_FILE`) is ever named, in sorted order, at most `CHANGED_FILES_MAX` of them and `CHANGED_FILES_BYTES` bytes; every other path (an odd name, or past a
 * cap) is counted in `(and K more)`. N is the count of all of them, so a reader can tell a complete list from a cut one. "" when nothing changed or git could not say.
 */
export function changedFilesLine(files: readonly string[] | null): string {
  if (files === null) return "";
  const all = [...new Set(files)].sort();
  if (all.length === 0) return "";
  const shown: string[] = [];
  let bytes = 0;
  for (const file of all) {
    if (!NAMED_FILE.test(file) || shown.length >= CHANGED_FILES_MAX) continue;
    const name = redactShapes(file);
    bytes += Buffer.byteLength(name) + 2;
    if (bytes > CHANGED_FILES_BYTES) break;
    shown.push(name);
  }
  const left = all.length - shown.length;
  return `changed files (${String(all.length)}): ${shown.join(", ")}${left === 0 ? "" : `${shown.length === 0 ? "" : " "}(and ${String(left)} more)`}\n`;
}

/** What the runner knows of a changed path: `modified` (it exists at the base and still does), `added` (it is new), anything else (deleted, a type change) is only counted. */
export type ChangeKinds = ReadonlyMap<string, OutOfScopeChangeKind | "other">;

/**
 * Bug 150: the summary line naming the out-of-scope paths of a check the runner did not run: `out of scope files (N): modified a.test.ts, added b.ts (and K more)`. The same closed shape as
 * `changedFilesLine`: only a plain name (`NAMED_FILE`) of a path (bug 162: any path, not only a test file, so a person can see which file to add to the Spec; the cloud widens a scope only for test files) that survives redaction unchanged and whose kind is `modified` or `added` is named, sorted, at most `CHANGED_FILES_MAX` of them and
 * `CHANGED_FILES_BYTES` bytes; every other path is counted in `(and K more)`, N counting all of them. A path whose redacted form differs from itself is never named (a name the cloud could not match).
 * "" when there is nothing outside.
 */
export function outOfScopeFilesLine(outside: readonly string[], kinds: ChangeKinds | null): string {
  const all = [...new Set(outside)].sort();
  if (all.length === 0) return "";
  const shown: string[] = [];
  let bytes = 0;
  for (const file of all) {
    const kind = kinds?.get(file);
    if ((kind !== "modified" && kind !== "added") || !NAMED_FILE.test(file) || shown.length >= CHANGED_FILES_MAX || redactShapes(file) !== file) continue;
    bytes += Buffer.byteLength(file) + kind.length + 3;
    if (bytes > CHANGED_FILES_BYTES) break;
    shown.push(`${kind} ${file}`);
  }
  const left = all.length - shown.length;
  return `${OUT_OF_SCOPE_FILES_PREFIX}${String(all.length)}): ${shown.join(", ")}${left === 0 ? "" : `${shown.length === 0 ? "" : " "}(and ${String(left)} more)`}\n`;
}

/**
 * Bug 150: reads `git diff --raw -z --no-renames` into change kinds: `:OLDMODE NEWMODE OLDSHA NEWSHA STATUS` NUL PATH NUL, repeated. A submodule entry (mode 160000) or a symbolic link (120000) on either side is
 * `other`, so it is counted and never named (a workspace holding a nested repository is refused by the guarded git before this is reached; this keeps a gitlink out of a widening even so). M is modified, A added.
 */
export function parseRawChangeKinds(raw: string): Map<string, OutOfScopeChangeKind | "other"> {
  const out = new Map<string, OutOfScopeChangeKind | "other">();
  const parts = raw.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const header = parts[i]!.match(/^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/);
    const name = parts[i + 1]!;
    if (header === null || name === "") continue;
    const special = [header[1]!, header[2]!].some((mode) => mode === "160000" || mode === "120000");
    out.set(name, special ? "other" : header[3] === "M" ? "modified" : header[3] === "A" ? "added" : "other");
  }
  return out;
}

/**
 * Bug 150: how each changed path stands against `base` (`git diff --raw`: M modified, A added; an untracked new file is added; D, T, a submodule entry and a symbolic link are `other`), read with the daemon's guarded git like
 * `createChangedFiles`. Null when a call fails, times out or its listing may be cut. A path the base holds and the workspace still holds is `modified`: "existing" is the merge-base's own answer.
 */
export function createChangeKinds(capture: GitCapture, envOptions: CleanEnvOptions): (workspace: string, base: string) => Promise<ChangeKinds | null> {
  return async (workspace, base) => {
    const session = new HostReadSession();
    const tracked = await readWorkspaceGit(capture, envOptions, workspace, hostGit("diff", "--raw", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", base, "--"), 30_000, session);
    const fresh = await readWorkspaceGit(capture, envOptions, workspace, hostGit("ls-files", "-z", "--others", "--exclude-standard"), 30_000, session);
    if (tracked.code !== 0 || tracked.timedOut || fresh.code !== 0 || fresh.timedOut) return null;
    if (tracked.stdout.length >= LISTING_CAP_GUARD || fresh.stdout.length >= LISTING_CAP_GUARD) return null;
    const out = parseRawChangeKinds(tracked.stdout);
    for (const name of fresh.stdout.split("\0")) if (name !== "") out.set(name, "added");
    return out;
  };
}

/** The workspace's changed paths against `base`, read with the daemon's guarded git (the same guard as `createVcsState`). Null when a call fails or its listing was cut. */
export function createChangedFiles(capture: GitCapture, envOptions: CleanEnvOptions): NonNullable<CheckStepDeps["changedFiles"]> {
  return async (workspace, base) => {
    // `--no-renames`: a rename names both paths. The untracked listing is the files the agent made and has not committed (ignored files are not changes).
    // Both reads go through `readWorkspaceGit`: the git folder's shape is checked first, and a shape it does not know throws `workspace_git_refused`.
    const session = new HostReadSession(); // the two reads walk the worktree for nested repositories once
    const tracked = await readWorkspaceGit(capture, envOptions, workspace, hostGit("diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", base, "--"), 30_000, session);
    const fresh = await readWorkspaceGit(capture, envOptions, workspace, hostGit("ls-files", "-z", "--others", "--exclude-standard"), 30_000, session);
    if (tracked.code !== 0 || tracked.timedOut || fresh.code !== 0 || fresh.timedOut) return null;
    // A listing as long as the capture keeps could have been cut: the list is then not complete, and not offered.
    if (tracked.stdout.length >= LISTING_CAP_GUARD || fresh.stdout.length >= LISTING_CAP_GUARD) return null;
    return [...tracked.stdout.split("\0"), ...fresh.stdout.split("\0")].filter((name) => name !== "");
  };
}

/**
 * A listing at least this long is treated as possibly cut. Both `createChangedFiles` and `createTrackedFiles` run their reads through the `capture` the
 * daemon hands them, which in production is always the engine's `captureLarge` (8 MiB, `LISTING_CAP` in `repoMap.ts`, the same cap `readRepoMap` guards its
 * own big listing against); a smaller guard here would call an ordinary repository's whole tracked-path listing "possibly cut" and silently stop
 * `createTrackedFiles` from ever widening a name.
 */
const LISTING_CAP_GUARD = LISTING_CAP;

/**
 * The workspace's tracked paths (`git ls-files -z`), read with the same guarded git, clean environment, 30 s timeout and cut-listing guard as `createChangedFiles`,
 * for `createFailedFiles`'s `resolve()` to widen a failed test file's printed name to its repo-root-relative path. Null when the read failed, timed out or could
 * have been cut; `resolve()` then leaves every name exactly as printed.
 */
export function createTrackedFiles(capture: GitCapture, envOptions: CleanEnvOptions): NonNullable<CheckStepDeps["trackedFiles"]> {
  return async (workspace) => {
    const listing = await readWorkspaceGit(capture, envOptions, workspace, hostGit("ls-files", "-z"), 30_000);
    if (listing.code !== 0 || listing.timedOut || listing.stdout.length >= LISTING_CAP_GUARD) return null;
    return listing.stdout.split("\0").filter((name) => name !== "");
  };
}

/**
 * CHECK-SCOPE-BY-IMPORTS: reads a tracked file of the workspace for the import graph: a plain name, a regular file (never a link: the agent made this tree) whose real path lies
 * inside the real workspace, at most `IMPORT_SCOPE_FILE_BYTES`. Null when the file is gone (a deleted file); a throw for anything else that cannot be read exactly. The text is only
 * searched for import specifiers, never copied into the summary.
 */
export function readWorkspaceSource(workspace: string, relative: string): string | null {
  if (!NAMED_FILE.test(relative) || relative.split("/").includes("..")) throw new Error("not a plain name");
  const full = path.join(workspace, relative);
  // The folders on the path are checked first (a link out of the workspace is refused); the file itself is opened without following a link and without blocking on a pipe, and
  // everything after that goes through the open handle (type and size by asking the handle, bytes read off the handle), never through the path again, so a swap in between changes nothing.
  let fd: number;
  try {
    const root = realpathSync(workspace);
    const folder = realpathSync(path.dirname(full));
    if (folder !== root && !folder.startsWith(`${root}${path.sep}`)) throw new Error("outside the workspace");
    fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    // fx-swallow-ok: a file that is not there is the answer wanted (a deleted file); every other failure, a link included (ELOOP), is rethrown
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > IMPORT_SCOPE_FILE_BYTES) throw new Error("not a readable regular file");
    const bytes = Buffer.alloc(stat.size);
    let got = 0;
    while (got < bytes.length) {
      const n = readSync(fd, bytes, got, bytes.length - got, got);
      if (n === 0) break;
      got += n;
    }
    return bytes.toString("utf8", 0, got);
  } finally {
    closeSync(fd);
  }
}

/**
 * CHECK-SCOPE-BY-IMPORTS: the `importScope` dependency: follows the imports of the failed test files through the workspace's tracked source (listed with the same guarded git as
 * `createTrackedFiles`, read as plain regular files inside the workspace) and names those that reach a changed file. Null when the tracked list is missing or the graph could not be read.
 */
export function createImportScope(trackedFiles: NonNullable<CheckStepDeps["trackedFiles"]>): NonNullable<CheckStepDeps["importScope"]> {
  return async (workspace, failed, changed) => {
    const tracked = await trackedFiles(workspace);
    if (tracked === null) return null;
    return dependentFailedFiles({ failed, changed, tracked, read: (relative) => readWorkspaceSource(workspace, relative) });
  };
}

/**
 * #751: the bytes of `relative` in the workspace's HEAD commit, read from the object database (`rev-parse HEAD:<path>`, then `cat-file blob`, digest-checked like `createBaseFile`), never through
 * the index or the working tree, both of which the agent can make say what it likes. Null when HEAD holds no blob at that path; throws when the blob cannot be read exactly or the path is not a
 * plain name. Every call goes through `readWorkspaceGit`, so the pin, the git-folder shape and the config-key refusals apply.
 */
export function createHeadBlob(capture: GitCapture, envOptions: CleanEnvOptions): (workspace: string, relative: string) => Promise<Buffer | null> {
  return async (workspace, relative) => {
    if (!NAMED_FILE.test(relative)) throw new Error("not a plain name");
    const named = await readWorkspaceGit(capture, envOptions, workspace, hostGit("rev-parse", "--verify", "--quiet", `HEAD:${relative}`), 30_000);
    const oid = named.stdout.trim();
    if (named.timedOut) throw new Error("head blob unreadable");
    if (named.code !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) return null;
    const kind = await readWorkspaceGit(capture, envOptions, workspace, hostGit("cat-file", "-t", oid), 30_000);
    if (kind.code !== 0 || kind.timedOut || kind.stdout.trim() !== "blob") return null;
    const blob = await readWorkspaceGit(capture, envOptions, workspace, hostGit("cat-file", "blob", oid), 30_000);
    if (blob.code !== 0 || blob.timedOut) throw new Error("head blob unreadable");
    const bytes = Buffer.from(blob.stdout, "utf8");
    const digest = createHash(oid.length === 64 ? "sha256" : "sha1").update(`blob ${String(bytes.length)}\0`).update(bytes).digest("hex");
    if (digest !== oid) throw new Error("head blob is not byte-exact");
    return bytes;
  };
}

/**
 * #751: whether the repository can show the runner a history or a tree other than the one a push sends. True when any of these holds, and a tree that has one is never called clean:
 *   - the index hides working-tree changes: an entry `ls-files -v` tags assume-unchanged (a lowercase letter) or skip-worktree (`S`), which `git diff` and `git status` trust;
 *   - a replacement ref exists (`refs/replace/*`): git would read the replacement in place of a commit or tree, but a push sends the real objects (every host read also runs with replacement
 *     off, `GIT_NO_REPLACE_OBJECTS` in the neutral environment, so the ref is not honoured even if the listing missed it);
 *   - a grafts file exists (`info/grafts`), the older way to the same end.
 * Null: git could not say or a listing was cut.
 */
export function createIndexHidesChanges(capture: GitCapture, envOptions: CleanEnvOptions): (workspace: string) => Promise<boolean | null> {
  return async (workspace) => {
    const listing = await readWorkspaceGit(capture, envOptions, workspace, hostGit("ls-files", "-v", "-z"), 30_000);
    if (listing.code !== 0 || listing.timedOut || listing.stdout.length >= LISTING_CAP_GUARD) return null;
    if (listing.stdout.split("\0").some((entry) => entry !== "" && /^(?:[a-z]|S)/.test(entry))) return true;
    const replaced = await readWorkspaceGit(capture, envOptions, workspace, hostGit("for-each-ref", "--count=1", "--format=%(refname)", "refs/replace/"), 30_000);
    if (replaced.code !== 0 || replaced.timedOut) return null;
    if (replaced.stdout.trim() !== "") return true;
    try {
      lstatSync(path.join(workspace, ".git", "info", "grafts"));
      return true;
    } catch (error) {
      // fx-swallow-ok: a missing grafts file is the answer wanted; any other failure to look is "cannot say"
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : null;
    }
  };
}

/** The last `max` bytes of `text`, without a broken character at the start. */
function lastBytes(text: string, max: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= max) return text;
  return bytes.subarray(bytes.length - max).toString("utf8").replace(/^�+/, "");
}

interface Dir {
  path: string;
  /** Device and inode when pinned; undefined for a directory this step made. */
  id: string | undefined;
}
interface Held {
  rel: string;
  file: string;
  dirs: Dir[];
  original: { kind: "none" } | { kind: "file"; bytes: Buffer; mode: number };
}

const idOf = (stat: { dev: number | bigint; ino: number | bigint }): string => `${String(stat.dev)}:${String(stat.ino)}`;

type Probe = { kind: "missing" } | { kind: "unreadable" } | { kind: "found"; stat: Stats };

/** `lstat`, with the failure classified: a missing path and an unreadable one are different answers, and every caller acts on both. */
function probe(target: string): Probe {
  try {
    return { kind: "found", stat: lstatSync(target) };
  } catch (error) {
    // fx-swallow-ok: the error is turned into the returned kind ("missing" or "unreadable"), which each caller acts on (an unreadable path fails the check)
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
  }
}

/** The parents of `rel` under `root`, from the root down, as they are now: undefined where one is missing, `bad` where one is a link or not a directory. */
function chainOf(root: string, rel: string): { dirs: Dir[]; missingFrom: number; bad: boolean } {
  const parts = rel.split("/").slice(0, -1);
  const dirs: Dir[] = [];
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]!);
    const seen = probe(current);
    if (seen.kind === "missing") return { dirs, missingFrom: i, bad: false };
    if (seen.kind === "unreadable" || seen.stat.isSymbolicLink() || !seen.stat.isDirectory()) return { dirs, missingFrom: -1, bad: true };
    dirs.push({ path: current, id: idOf(seen.stat) });
  }
  return { dirs, missingFrom: -1, bad: false };
}

/**
 * Puts each file the vector names back to its base content and remembers what the branch had (pushing to `held` as it goes, so a failure part-way is still given back).
 * A file the branch added (absent at the base) is taken away for the run. Returns the paths that cannot be pinned safely (a link on the path, a name that is not a file).
 */
async function pinned(input: CheckStepInput, held: Held[], changed: string[]): Promise<string[]> {
  const problems: string[] = [];
  const root = path.resolve(input.workspace);
  const names = new Set<string>();
  for (const arg of input.check.argv) {
    const rel = normalised(arg);
    if (rel !== undefined) names.add(rel);
  }
  for (const rel of names) {
    const file = path.join(root, rel);
    const chain = chainOf(root, rel);
    if (chain.bad) {
      problems.push(rel);
      continue;
    }
    let now: Held["original"];
    const here = probe(file);
    if (here.kind === "unreadable" || (here.kind === "found" && !here.stat.isFile())) {
      problems.push(rel);
      continue;
    }
    if (here.kind === "found") {
      const bytes = readOrNull(file);
      if (bytes === null) {
        problems.push(rel);
        continue;
      }
      now = { kind: "file", bytes, mode: here.stat.mode & 0o777 };
    } else now = { kind: "none" };
    if (chain.missingFrom >= 0 && now.kind === "file") {
      problems.push(rel);
      continue;
    }
    const at = await input.baseFile(input.baseDir, input.base, rel);
    if (at === null && now.kind === "none") continue;
    if (at !== null && now.kind === "file" && now.bytes.equals(at)) continue;
    changed.push(rel);
    const entry: Held = { rel, file, dirs: chain.dirs, original: now };
    held.push(entry);
    if (now.kind === "file") unlinkSync(file);
    if (at !== null) {
      if (chain.missingFrom >= 0) makeDirs(root, rel, chain.missingFrom, entry);
      writeNew(file, at, now.kind === "file" ? now.mode : 0o755);
    }
  }
  return problems;
}

function readOrNull(file: string): Buffer | null {
  try {
    return readFileSync(file);
  } catch {
    // fx-swallow-ok: the caller treats null as "cannot be pinned" and fails the check naming the path
    return null;
  }
}

function makeDirs(root: string, rel: string, from: number, entry: Held): void {
  const parts = rel.split("/").slice(0, -1);
  let current = path.join(root, ...parts.slice(0, from));
  for (let i = from; i < parts.length; i++) {
    current = path.join(current, parts[i]!);
    mkdirSync(current, { mode: 0o755 });
    entry.dirs.push({ path: current, id: undefined });
  }
}

/** Creates `file` exclusively and without following a link at its last component. */
function writeNew(file: string, bytes: Buffer, mode: number): void {
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    let written = 0;
    while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
  } finally {
    closeSync(fd);
  }
}

/** Gives the branch its files back. Returns the paths that were not written: a parent changed or became a link, or the file is not a plain file any more. */
function giveBack(held: readonly Held[]): string[] {
  const refused: string[] = [];
  for (const entry of [...held].reverse()) {
    try {
      for (const dir of entry.dirs) {
        const stat = lstatSync(dir.path);
        if (stat.isSymbolicLink() || !stat.isDirectory() || (dir.id !== undefined && idOf(stat) !== dir.id)) throw new Error("parent changed");
      }
      const now = probe(entry.file);
      if (now.kind === "unreadable" || (now.kind === "found" && !now.stat.isFile())) throw new Error("not a file");
      if (now.kind === "found") unlinkSync(entry.file);
      if (entry.original.kind === "file") writeNew(entry.file, entry.original.bytes, entry.original.mode);
      else
        for (const dir of [...entry.dirs].reverse()) {
          if (dir.id !== undefined) break;
          rmdirSync(dir.path);
        }
    } catch {
      // fx-swallow-ok: the refusal is returned as the path's name; the caller fails the check and the summary names it
      refused.push(entry.rel);
    }
  }
  return refused;
}

type Saved = { kind: "absent" } | { kind: "file"; bytes: Buffer; mode: number } | { kind: "other" };
interface Snapshot {
  files: Map<string, Saved>;
  vcs: string;
}

function savedOf(file: string): Saved {
  const seen = probe(file);
  if (seen.kind === "missing") return { kind: "absent" };
  if (seen.kind === "unreadable" || !seen.stat.isFile()) return { kind: "other" };
  const bytes = readOrNull(file);
  return bytes === null ? { kind: "other" } : { kind: "file", bytes, mode: seen.stat.mode & 0o777 };
}

const sameSaved = (a: Saved, b: Saved): boolean => a.kind === b.kind && (a.kind !== "file" || (b.kind === "file" && a.mode === b.mode && a.bytes.equals(b.bytes)));

/** The bytes and mode of every protected file, and a digest of the version-control state (HEAD, every ref, the index file), before or after the check. */
async function snapshotOf(workspace: string, names: readonly string[], deps: CheckStepDeps): Promise<Snapshot> {
  const files = new Map<string, Saved>();
  for (const name of names) files.set(name, savedOf(path.join(workspace, name)));
  const index = savedOf(path.join(workspace, VCS_DIR, "index"));
  const indexDigest = index.kind === "file" ? createHash("sha256").update(index.bytes).digest("hex") : index.kind;
  return { files, vcs: `${await deps.vcsState(workspace)}\n${indexDigest}` };
}

/**
 * Compares the protected paths with how they were. A protected file the check changed, created or removed is put back from the snapshot (never committed); the names go to
 * the summary. Version-control state that moved cannot be put back from here: it fails the check by name (the folder is also bound read-only for the check).
 */
async function guardProtected(workspace: string, before: Snapshot, deps: CheckStepDeps): Promise<{ changed: string[]; unrestored: string[] }> {
  const names = new Set<string>([...before.files.keys(), ...protectedRootNames(workspace)]);
  const after = await snapshotOf(workspace, [...names], deps);
  const changed: string[] = [];
  const unrestored: string[] = [];
  for (const name of names) {
    const was = before.files.get(name) ?? ({ kind: "absent" } as Saved);
    const now = after.files.get(name)!;
    if (sameSaved(was, now)) continue;
    changed.push(name);
    const file = path.join(workspace, name);
    try {
      if (now.kind !== "absent") rmSync(file, { recursive: true, force: true });
      if (was.kind === "file") writeNew(file, was.bytes, was.mode);
    } catch {
      // fx-swallow-ok: the path is returned in `unrestored`, which fails the check and is named in the summary
      unrestored.push(name);
    }
  }
  if (after.vcs !== before.vcs) {
    changed.push(VCS_DIR);
    unrestored.push(VCS_DIR);
  }
  return { changed, unrestored };
}

/** The git state digest the daemon uses: HEAD and every ref, read with the guarded git of its other workspace calls. Throws when a call fails. */
export function createVcsState(capture: GitCapture, envOptions: CleanEnvOptions): CheckStepDeps["vcsState"] {
  return async (workspace) => {
    // A refused shape throws here; the check step turns a throw from this read into `protected_unreadable` (the check is not run).
    const refs = await readWorkspaceGit(capture, envOptions, workspace, hostGit("for-each-ref", "--format=%(objectname) %(refname)"), 30_000);
    const head = await readWorkspaceGit(capture, envOptions, workspace, hostGit("rev-parse", "--verify", "HEAD"), 30_000);
    const symbolic = await readWorkspaceGit(capture, envOptions, workspace, hostGit("symbolic-ref", "-q", "HEAD"), 30_000);
    if (refs.code !== 0 || refs.timedOut || head.code !== 0 || head.timedOut) throw new Error("version-control state unreadable");
    return `${head.stdout.trim()}\n${symbolic.stdout.trim()}\n${refs.stdout}`;
  };
}

/**
 * Reads a file at a commit from the runner's mirror with the daemon's own guarded git. The text the capture returns is checked against the object's own hash, so a blob
 * that is not valid text (or was cut) is refused rather than written back changed.
 */
export function createBaseFile(capture: GitCapture, envOptions: CleanEnvOptions): CheckStepInput["baseFile"] {
  const env = (): Record<string, string> => ({ ...gitEnv(envOptions), ...guardConfigEnv() });
  return async (dir, base, relative) => {
    const named = await capture("git", ["-C", dir, "rev-parse", "--verify", "--quiet", `${base}:${relative}`], env(), 30_000);
    const oid = named.stdout.trim();
    if (named.code !== 0 || named.timedOut || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) return null;
    const kind = await capture("git", ["-C", dir, "cat-file", "-t", oid], env(), 30_000);
    if (kind.code !== 0 || kind.stdout.trim() !== "blob") return null;
    const blob = await capture("git", ["-C", dir, "cat-file", "blob", oid], env(), 30_000);
    if (blob.code !== 0 || blob.timedOut) throw new Error("base file unreadable");
    const bytes = Buffer.from(blob.stdout, "utf8");
    const digest = createHash(oid.length === 64 ? "sha256" : "sha1").update(`blob ${String(bytes.length)}\0`).update(bytes).digest("hex");
    if (digest !== oid) throw new Error("base file is not byte-exact");
    return bytes;
  };
}

/** The plain sentence when the workspace's git folder is not the one the runner made (see `hostRead.ts`). */
const GIT_FOLDER_CHANGED = "the workspace's git folder was changed in a way the runner will not read";

export function createCheckStep(deps: CheckStepDeps): (input: CheckStepInput) => Promise<CheckOutcome> {
  return async (input) => {
    const started = deps.now().getTime();
    const failed = (reason: CheckNotRunReason, summary: string): CheckOutcome => ({ passed: false, body: { exit_code: null, duration_ms: Math.max(0, deps.now().getTime() - started), timed_out: false, skipped_tests: null, summary: lastBytes(summary, CHECK_SUMMARY_MAX_BYTES), reason } });
    const launch = input.launch(input.check.argv, input.check.dev_shell);
    if (launch === undefined) return failed("sandbox_unavailable", "the sandbox could not start the check");
    if ("refused" in launch) return failed("sandbox_refused", launch.refused);
    const held: Held[] = [];
    const changed: string[] = [];
    let problems: string[];
    try {
      problems = await pinned(input, held, changed);
    } catch {
      // fx-swallow-ok: a checkout that cannot be pinned is not checked; the error text could hold a path
      const lost = giveBack(held);
      return failed("pin_failed", `the check was not run: its files could not be pinned to the default branch${lost.length === 0 ? "" : `; not given back: ${lost.join(", ")}`}`);
    }
    if (problems.length > 0) {
      const lost = giveBack(held);
      return failed("pin_failed", `the check was not run: these files could not be pinned (a link or a non-file on the path): ${problems.join(", ")}${lost.length === 0 ? "" : `; not given back: ${lost.join(", ")}`}`);
    }
    // The protected paths as they are now, to be compared after the check; one that cannot be read means the check is not run.
    const names = protectedRootNames(input.workspace);
    let before: Snapshot;
    try {
      before = await snapshotOf(input.workspace, names, deps);
    } catch (error) {
      // fx-swallow-ok: a workspace whose protected state cannot be read is not checked; the failure is the returned outcome
      const lost = giveBack(held);
      const why = error instanceof GitPathError && error.code === "workspace_git_refused" ? GIT_FOLDER_CHANGED : "the workspace's protected files could not be read";
      return failed("protected_unreadable", `the check was not run: ${why}${lost.length === 0 ? "" : `; not given back: ${lost.join(", ")}`}`);
    }
    let out: Awaited<ReturnType<InstallCapture>>;
    let mount: string | undefined;
    const failedFiles = createFailedFiles(input.workspace, deps.trackedFiles === undefined ? undefined : () => deps.trackedFiles!(input.workspace));
    try {
      // A mount that goes away while bubblewrap binds it is tried once more, with the same arguments, and only when the check's command did not start (`mountRetry.ts`).
      // Without it the check reads as failed and the work goes back for something that is not its fault.
      const tried = await runWithMountRetry(launch.args, async (args) => {
        const ran = await deps.capture(launch.tool, args, launch.env, input.workspace, input.check.timeout_s * 1000, RAW_TAIL_CHARS, input.signal, launch.feed, failedFiles.line);
        // A tail that filled its window has lost its start, and the mark with it, so it is not read: a command that printed that much did start.
        return { ran, code: ran.timedOut || ran.aborted ? null : ran.code, stderr: ran.tail.length < RAW_TAIL_CHARS ? ran.tail : "" };
      });
      mount = tried.mount;
      // After two lost mounts there is no output of the check, only bubblewrap's line naming the mount: none of it goes into the summary.
      out = { ...tried.outcome.ran, tail: mount === undefined ? tried.outcome.ran.tail.replace(`${STARTED_MARK}\n`, "") : "" };
    } catch {
      // fx-swallow-ok: a check that could not be started did not pass; the error text could hold a path
      const lost = giveBack(held);
      return failed("start_failed", `the check could not be started${lost.length === 0 ? "" : `; not given back: ${lost.join(", ")}`}`);
    }
    let guard: { changed: string[]; unrestored: string[] };
    let gitFolderChanged = false;
    try {
      guard = await guardProtected(input.workspace, before, deps);
    } catch (error) {
      // fx-swallow-ok: if the protected state cannot be compared the check cannot pass; the failure is named below
      guard = { changed: ["(could not be compared)"], unrestored: ["(could not be compared)"] };
      // The version-control digest is read through `readWorkspaceGit`, which re-checks the pinned git folder after the check's processes have ended.
      if (error instanceof GitPathError && error.code === "workspace_git_refused") gitFolderChanged = true;
    }
    const lost = giveBack(held);
    if (gitFolderChanged) return failed("protected_changed", `the check did not pass: ${GIT_FOLDER_CHANGED}${lost.length === 0 ? "" : `; not given back: ${lost.join(", ")}`}`);
    // Both tries ended before the check began: it is the sandbox that did not start, not a check that failed.
    if (mount !== undefined && guard.changed.length === 0 && guard.unrestored.length === 0) {
      // The summary goes to the cloud, so it names no path; the mount is named in the runner's own log.
      const said = `the check was not run: the sandbox could not start: a mount on this computer went away twice while it was being set up, and the runner's log names it${lost.length === 0 ? "" : `; not given back: ${lost.join(", ")}`}`;
      return { ...failed("sandbox_unavailable", said), localDetail: mountSentence(mount) };
    }
    const skipped = skippedTests(out.tail);
    let shown = redactShapes(out.tail);
    shown = shown.split(input.workspace).join("<workspace>");
    if (input.home !== undefined && input.home !== "/") shown = shown.split(input.home).join("<home>");
    shown = shown.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001a\u001c-\u001f\u007f]/g, " ");
    // A check that stopped on something it asked the network for (it has none) says so in a line of its own, so the cause is not buried in the output's tail.
    const needsNetwork = out.code !== 0 && !out.timedOut && !out.aborted && NETWORK_REFUSED.test(out.tail);
    const unpinned = input.check.argv.filter((arg) => /\s/.test(arg)).map((arg) => (arg.length > 40 ? `${arg.slice(0, 40)}...` : arg));
    // The files the branch changed, for a failed check only (the cloud compares them with the failed test files). After the files are given back, so the workspace is the
    // agent's own state; a read that fails or is not offered leaves the line out, and the cloud then keeps its fix round.
    let changedLine = "";
    let changedAll: string[] | null = null;
    if (out.code !== 0 && !out.timedOut && !out.aborted && deps.changedFiles !== undefined) {
      try {
        changedAll = await deps.changedFiles(input.workspace, input.base);
        changedLine = changedFilesLine(changedAll);
      } catch {
        // fx-swallow-ok: a changed-files read that failed leaves the header line out; the check's result does not depend on it
        changedLine = "";
        changedAll = null;
      }
    }
    // Widens a package-relative failed-file name to its repo-root-relative path before the summary header and `done.failed_files` are built from it (resolve() is a
    // no-op without a lister or with nothing seen, so a daemon without one, or a passing check, never reads the workspace's tracked paths). `trackedFiles` reads
    // through the same `readWorkspaceGit` as `changedFiles` above and can throw `GitPathError("workspace_git_refused")` the same way; a throw here must not
    // escape and be mistaken for the check never having run, so it is swallowed exactly like the `changedFiles` read, leaving every name exactly as printed.
    try {
      await failedFiles.resolve();
    } catch {
      // fx-swallow-ok: a tracked-files read that failed leaves every failed-file name exactly as printed; the check's result does not depend on it
    }
    // A failed check names its failing test files on `done` (protocol 13); a pass, a timeout or an abort names none, and nothing is sent when none were seen.
    const named = out.code !== 0 && !out.timedOut && !out.aborted ? failedFiles.list() : { files: [], more: 0 };
    const failedList = named.files.length === 0 ? {} : { failed_files: named.files, ...(named.more === 0 ? {} : { failed_files_more: named.more }) };
    // CHECK-SCOPE-BY-IMPORTS: which failed test files depend, through their imports, on a file the change touched. Only when both lists exist; a graph that cannot be read
    // is said so on a line of its own, and the cloud then runs a fix round. A daemon without the dependency, or a change list git could not give, sends no line (as before).
    let scopeLine = "";
    if (changedAll !== null && changedAll.length > 0 && named.files.length > 0 && deps.importScope !== undefined) {
      try {
        scopeLine = importScopeLine(await deps.importScope(input.workspace, named.files, changedAll));
      } catch {
        // fx-swallow-ok: a graph read that threw is "not read"; the check's result does not depend on it
        scopeLine = importScopeLine(null);
      }
    }
    const header = [
      out.code !== 0 ? failedFiles.summary() : "",
      out.code !== 0 ? failedFiles.hints() : "",
      changedLine,
      scopeLine,
      needsNetwork ? "the check needed the network, which it does not have: a package it asked for is not in this repository's package store on the runner (the runner installs dependencies before the check)\n" : "",
      changed.length === 0 ? "" : `check files changed by this branch: ${changed.join(", ")}\n`,
      lost.length === 0 ? "" : `check files not given back to the branch: ${lost.join(", ")}\n`,
      guard.changed.length === 0 ? "" : `the check changed paths it may not (put back where possible): ${guard.changed.join(", ")}\n`,
      guard.unrestored.length === 0 ? "" : `not put back: ${guard.unrestored.join(", ")}\n`,
      unpinned.length === 0 ? "" : `not pinned (a string with spaces is not a file name): ${unpinned.join(" | ")}\n`,
      // D#6 CHECK-FIX-SCOPE: the header ends here, always, before any output: the cloud reads header lines only above this one. The header is built above from our own values, so test output cannot sit before it.
      `${CHECK_HEADER_END}\n`,
    ].join("");
    const summary = `${header}${lastBytes(shown, CHECK_SUMMARY_MAX_BYTES - Buffer.byteLength(header))}`;
    // The check ran, but it touched protected paths or its files could not be given back: its result does not count, and the reason says so (a plain failing exit carries none).
    const reason: CheckNotRunReason | undefined = guard.changed.length > 0 || guard.unrestored.length > 0 ? "protected_changed" : lost.length > 0 ? "not_restored" : undefined;
    const body: DoneCheck = { exit_code: out.timedOut || out.aborted ? null : out.code, duration_ms: Math.max(0, deps.now().getTime() - started), timed_out: out.timedOut, skipped_tests: skipped, summary: lastBytes(summary, CHECK_SUMMARY_MAX_BYTES).replace(/\u0000/g, ""), ...(reason === undefined ? {} : { reason }), ...failedList };
    return { passed: out.code === 0 && !out.timedOut && !out.aborted && lost.length === 0 && guard.changed.length === 0, body };
  };
}
