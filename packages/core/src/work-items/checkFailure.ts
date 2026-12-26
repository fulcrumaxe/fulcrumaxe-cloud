/**
 * A failed check that is not the build's fault, read from the check's own summary.
 *
 * The runner's summary starts with a few header lines it wrote itself (before the output tail): `failed test files (N): a, b` names the test files the output
 * reported as failed, and `changed files (M): x, y` names the files the branch changed against the default branch. When every failed test file lies in a package (apps/<x>, packages/<y>, scripts/<z>) that holds NO changed
 * file, a fix round cannot help: the agent is asked to change code that the failure does not come from (the environment, or code already on the default branch), and
 * the round only spends an attempt. The item goes to Needs a person instead. A failure in a package the change touched, or anything this reader cannot be sure of, keeps today's
 * behaviour (a fix round).
 *
 * A package-level match is too coarse in one direction: a test in an untouched package can import a changed file (a worker test that imports `getUsage` from `@fx/spend`). The runner follows
 * the imports of the failed test files (it alone can read the repository) and names those that reach a changed file on `failed test files that import changed code (K): ...`; such a file
 * is inside the change. `import graph not read` means the runner could not follow them, and that is a fix round too. A runner that sends neither line behaves as before.
 *
 * The change is the one the chain's FIRST failed check saw: a later round's check is judged against that first list of changed files, so the files a fix round edited in a package the
 * change never touched do not make that package part of the change (and a failure there still goes to a person). Fail closed toward the fix round: a missing line, a line that was cut, a list that is shorter than its count (`and K more`), a name that is not a plain relative path,
 * or no failed file at all is "not decided here". Only the header at the very top of the summary is read, never the output tail below it. (A test script can print
 * those lines in the tail, but the tail is not read; and even if it were, the only effect of such text is to send the item to a person, never to hide a failure.)
 */
import { CHECK_FIX_SCOPE_EXTRA_MAX, CHECK_HEADER_END, OUT_OF_SCOPE_CHANGE_KINDS, OUT_OF_SCOPE_FILES_PREFIX, checkFixScopeExtra, isPlainScopeFile, isWidenableTestFile, type OutOfScopeChangeKind } from '@fulcrumaxe/runner-protocol';

export const CHECK_FAILED_OUTSIDE_CHANGE = 'check_failed_outside_change';

const PACKAGE_ROOTS = ['apps', 'packages', 'scripts'];

/** `apps/ops/test/a.ts` -> `apps/ops`; null for a path that maps to no package (the repo root, or a name relative to a project). */
function packageOf(path: string): string | null {
  const parts = path.split('/');
  return parts.length >= 3 && PACKAGE_ROOTS.includes(parts[0]!) ? `${parts[0]}/${parts[1]}` : null;
}

/**
 * A run whose check the runner did not run because the files it changed fall outside the Spec's file list (`run_checks.reason = 'out_of_scope'`). A fix round would resume the same
 * agent with the same list, so it would only ask for another change outside it: the item goes to a person and no round starts, on every round.
 */
export const CHECK_NOT_RUN_OUT_OF_SCOPE = 'check_not_run_out_of_scope';

export const CHECK_NOT_RUN_OUT_OF_SCOPE_SENTENCE =
  "The check was not run: the last change touched files outside the Spec's file list, so the check did not run. Nothing was started. Build again starts a new build from the same Spec and list. If the extra files are needed, Close this item and file the work again so a new Spec can list them.";

/**
 * A run whose check the runner did not run because its computer could not start the sandbox (`run_checks.reason = 'sandbox_unavailable'`, after the runner's own second try).
 * Nothing about the work was judged, so no fix round starts, nothing is run again by itself and the run counts against no limit: the item waits for a person. Three codes, one
 * per button that does the same thing again: a build (Build again), a fix round the reviewers asked for (Continue the review), one a person asked for (Request changes).
 */
export const CHECK_NOT_RUN_SANDBOX = 'check_not_run_sandbox';
export const CHECK_NOT_RUN_SANDBOX_FIX = 'check_not_run_sandbox_fix';
export const CHECK_NOT_RUN_SANDBOX_CHANGES = 'check_not_run_sandbox_changes';
const NO_SANDBOX = 'The check could not run because this computer could not start the closed-off area it runs in.';
export const CHECK_NOT_RUN_SANDBOX_SENTENCE = `${NO_SANDBOX} The work itself was not judged. Build again starts the work once more, and costs about as much as before.`;
/** A fix round the pipeline asked for: the press that does it again is the review button of the stage the item stands at. */
const REVIEW_BUTTONS: Readonly<Record<string, string>> = Object.freeze({ pr_opened: 'Approve and review', changes_requested: 'Continue the review', review_passed: 'Check the merge' });
export const checkNotRunSandboxFixSentence = (stage: string): string | undefined =>
  Object.hasOwn(REVIEW_BUTTONS, stage) ? `${NO_SANDBOX} The change itself was not judged. ${REVIEW_BUTTONS[stage]} takes it up again from where it stands, and costs about as much as before.` : undefined;
export const CHECK_NOT_RUN_SANDBOX_CHANGES_SENTENCE = `${NO_SANDBOX} The change you asked for was not judged. Request changes asks for it again, and costs about as much as before.`;

export const CHECK_FAILED_OUTSIDE_CHANGE_SENTENCE =
  "The check failed in parts of the repo this change didn't touch, so a fix round would not help: the failure comes from the environment or from code that is already on the base branch. Nothing was started. Look at the check's output in the run, then press Build again if it was a one-off, or fix the base branch.";

/** CHECK-SCOPE-BY-IMPORTS: the runner's line naming the failed test files that import (directly or through other files) a file the change touched, and its "could not follow the imports" line. */
const IMPORT_LINE = 'failed test files that import changed code (';
const IMPORT_NOT_READ = 'import graph not read';

/** The header lines the runner writes before the output tail. Anything else ends the header. */
const HEADER_PREFIXES = [
  'failed test files (',
  'hint for ',
  'changed files (',
  IMPORT_LINE,
  IMPORT_NOT_READ,
  'the check needed the network',
  'check files changed by this branch:',
  'check files not given back',
  'the check changed paths it may not',
  'not put back:',
  'not pinned (',
] as const;

/** A plain relative file name, the runner's own `NAMED_FILE` rule. Anything else was counted but not named. */
const NAMED_FILE = /^[A-Za-z0-9_@+][A-Za-z0-9_./@+-]{0,255}$/;

interface FileLine {
  count: number;
  files: Set<string>;
  /** The line names every file it counts: nothing cut, nothing "and K more", nothing unnamed. */
  complete: boolean;
}

function readFileLine(line: string, prefix: string): FileLine | null {
  if (!line.startsWith(prefix)) return null;
  const match = line.slice(prefix.length).match(/^(\d{1,6})\): (.*)$/);
  if (match === null) return null;
  const count = Number(match[1]);
  let rest = match[2] ?? '';
  let cut = false;
  const more = rest.match(/ \(and (\d{1,6}) more\)$/);
  if (more !== null) {
    cut = true;
    rest = rest.slice(0, rest.length - more[0].length);
  }
  const names = rest === '' ? [] : rest.split(', ');
  const files = new Set<string>();
  let plain = true;
  for (const name of names) {
    if (NAMED_FILE.test(name)) files.add(name);
    else plain = false;
  }
  return { count, files, complete: !cut && plain && count > 0 && files.size === count && names.length === count };
}

/**
 * CHECK-FIX-SCOPE: `marked` is true when the runner's end-of-header line was found; header lines are then read only above it (output below it is never header, however it looks). A summary without
 * the line is from a runner that did not write one: its header is read as before (the classification below only chooses between a fix round and a person, so a forged line can at worst send an item to
 * a person), but `marked` is false and nothing that widens a job's scope trusts it.
 */
function readHeader(summary: string | null | undefined): { failed: FileLine | null; changed: FileLine | null; importing: FileLine | null; importsNotRead: boolean; marked: boolean } {
  let failed: FileLine | null = null;
  let changed: FileLine | null = null;
  let importing: FileLine | null = null;
  let importsNotRead = false;
  let marked = false;
  if (typeof summary !== 'string' || summary === '') return { failed, changed, importing, importsNotRead, marked };
  for (const line of summary.split('\n')) {
    if (line === CHECK_HEADER_END) {
      marked = true;
      break;
    }
    if (!HEADER_PREFIXES.some((p) => line.startsWith(p))) break;
    failed ??= readFileLine(line, 'failed test files (');
    changed ??= readFileLine(line, 'changed files (');
    importing ??= readFileLine(line, IMPORT_LINE);
    if (line === IMPORT_NOT_READ) importsNotRead = true;
  }
  return { failed, changed, importing, importsNotRead, marked };
}

/**
 * True when the summary's header proves that the check failed only in test files the change did not touch. False in every other case, including every case this
 * reader cannot be sure of.
 */
export function failedOutsideChange(summary: string | null | undefined, chainRootSummary?: string | null): boolean {
  const now = readHeader(summary);
  if (now.failed === null || !now.failed.complete) return false;
  // The change is what the chain's FIRST failed check saw. A fix round's own edits are not the change: an agent told to start with the failing files edits them, and a package it
  // touched that way would otherwise count as part of the change, so a failure there could never be "outside" and the rounds would not stop. When the first check's list is unreadable
  // (or this is the first check), the change is read from the summary at hand, as it always was.
  const root = chainRootSummary === undefined || chainRootSummary === null ? null : readHeader(chainRootSummary).changed;
  const changed = root !== null && root.complete ? root : now.changed;
  const failed = now.failed;
  if (changed === null || !changed.complete) return false;
  // CHECK-SCOPE-BY-IMPORTS: the runner followed the imports of the failed test files. A graph it could not read, or a line that names files but is cut or oddly shaped, is "not decided
  // here" (a fix round); a failed file the runner says imports changed code is inside the change, whichever package it sits in. The line is the current check's own: it is computed
  // against everything the branch changed so far, so a file that depends only on a fix round's edit also gets another round (bounded by the round caps).
  if (now.importsNotRead) return false;
  if (now.importing !== null && !now.importing.complete) return false;
  const importing = now.importing?.files ?? null;
  // Package level: a failed test file is outside the change only when its package holds no changed file. A package is the first two path segments under apps/,
  // packages/ or scripts/. A name outside those (the repo root, or a name a runner printed relative to its own project, which cannot be mapped) is ambiguous, and
  // an ambiguous name keeps the fix round.
  const touched = new Set<string>();
  for (const path of changed.files) touched.add(packageOf(path) ?? '.');
  // A file the later check itself lists as changed is inside the change too: a fix round that regenerated a file in an untouched package (a generated client, say) put it there,
  // so that file failing again is the round's own doing, not the environment's. Read only when that later list is complete; otherwise only the first list decides.
  const laterChanged = now.changed !== null && now.changed.complete ? now.changed.files : null;
  for (const file of failed.files) {
    const pkg = packageOf(file);
    if (pkg === null || touched.has(pkg) || laterChanged?.has(file) === true || importing?.has(file) === true) return false;
  }
  return true;
}

/**
 * D#6 CHECK-FIX-SCOPE: the failed test files a check-fix round may add to its job's scope: exactly the files this summary names as failed that the same header says import changed code
 * (the set `failedOutsideChange` counts as inside the change). Empty when the graph was not read, the importing line is missing or cut, no failed file is named, or a name is not a plain
 * repo-relative path (`..`, absolute, glob characters). Sorted, at most `max` (the caller passes the check's own failed-files cap).
 */
export function importLinkedFailedFiles(summary: string | null | undefined, max: number): string[] {
  const now = readHeader(summary);
  if (!now.marked || now.importsNotRead || now.failed === null || now.importing === null || !now.importing.complete) return [];
  const linked = [...now.failed.files].filter((f) => now.importing!.files.has(f));
  return checkFixScopeExtra(linked, [], Math.min(max, CHECK_FIX_SCOPE_EXTRA_MAX));
}

/** The card shows at most this many failing test files; the rest are counted. */
export const CHECK_FAILURE_FILES_MAX = 20;
/** A hint is a test's own words, cut to this many characters. */
export const CHECK_FAILURE_HINT_CHARS = 200;

export interface CheckFailureFile {
  /** A plain repo-relative path (the runner's own closed shape). */
  name: string;
  /** The `Run:` command words the failing test printed, as plain text only; absent when it printed none. */
  hint?: string;
}
export interface CheckFailureFiles {
  files: CheckFailureFile[];
  /** Failing files counted but not named here (past the cap, or cut by the runner). */
  more: number;
}

/**
 * The failing test files a check's summary header names, each with the `Run:` hint it printed, for the card. Only the header at the top of the summary is read (never the output tail), a name
 * must be a plain relative path (`NAMED_FILE`), at most {@link CHECK_FAILURE_FILES_MAX} are kept and the rest counted. A hint is plain text for the caller to draw as text only: control and
 * format characters become spaces and it is cut to {@link CHECK_FAILURE_HINT_CHARS}. Null when the header names no failing file.
 */
export function checkFailureFiles(summary: string | null | undefined): CheckFailureFiles | null {
  if (typeof summary !== 'string' || summary === '') return null;
  let failed: FileLine | null = null;
  const hints = new Map<string, string>();
  for (const line of summary.split('\n')) {
    if (line === CHECK_HEADER_END || !HEADER_PREFIXES.some((p) => line.startsWith(p))) break;
    failed ??= readFileLine(line, 'failed test files (');
    const hint = line.match(/^hint for ([A-Za-z0-9_@+][A-Za-z0-9_./@+-]{0,255}): (\S[^\n]*)$/);
    if (hint !== null && !hints.has(hint[1]!)) {
      const words = hint[2]!.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, CHECK_FAILURE_HINT_CHARS);
      if (words !== '') hints.set(hint[1]!, words);
    }
  }
  if (failed === null || failed.files.size === 0) return null;
  const shown = [...failed.files].slice(0, CHECK_FAILURE_FILES_MAX);
  return {
    files: shown.map((name) => (hints.has(name) ? { name, hint: hints.get(name)! } : { name })),
    more: Math.max(0, failed.count - shown.length),
  };
}

/** Bug 150: what the runner's `out of scope files (N): ...` line says. `more` is the count it left unnamed (cut, odd name, deleted file). */
export interface OutOfScopeFiles {
  count: number;
  files: { path: string; kind: OutOfScopeChangeKind }[];
  more: number;
}

/**
 * Bug 150: reads the one `out of scope files (N): modified a, added b (and K more)` line of the summary of a check that was not run for `out_of_scope`. Strict: exactly one such line at a line
 * start, N and K plain positive integers, every named entry `modified` or `added` plus a plain repo path (`isPlainScopeFile`), no repeats, and N equal to the named entries plus K. Anything
 * else (no line, two lines, a malformed entry, a count that disagrees with the names) is null: the caller then never widens anything. The caller has already established that the stored
 * reason is `out_of_scope` and what protocol the runner spoke; this reads text only.
 */
export function readOutOfScopeFiles(summary: string | null | undefined): OutOfScopeFiles | null {
  if (typeof summary !== 'string') return null;
  const lines = summary.split('\n').filter((l) => l.startsWith(OUT_OF_SCOPE_FILES_PREFIX));
  if (lines.length !== 1) return null;
  const m = /^out of scope files \(([1-9][0-9]{0,5})\): (.*)$/.exec(lines[0]!);
  if (m === null) return null;
  const count = Number(m[1]);
  let rest = m[2]!;
  let more = 0;
  const tail = /(?:^| )\(and ([1-9][0-9]{0,5}) more\)$/.exec(rest);
  if (tail !== null) {
    more = Number(tail[1]);
    rest = rest.slice(0, tail.index);
  }
  const files: OutOfScopeFiles['files'] = [];
  if (rest !== '') {
    for (const entry of rest.split(', ')) {
      const parts = entry.split(' ');
      const kind = parts[0] as OutOfScopeChangeKind;
      const path = parts[1];
      if (parts.length !== 2 || !(OUT_OF_SCOPE_CHANGE_KINDS as readonly string[]).includes(kind) || !isPlainScopeFile(path) || files.some((f) => f.path === path)) return null;
      files.push({ path, kind });
    }
  }
  if (files.length + more !== count) return null;
  return { count, files, more };
}

/**
 * Bug 150: the paths a fix round may be allowed on top of the Spec's list, or null when any condition fails: the line was read in full (count and named paths agree, so no path is unnamed), at least one
 * path, at most `CHECK_FIX_SCOPE_EXTRA_MAX`, EVERY path `modified` (it exists on the default branch at the run's base: the runner reads that from the merge-base) and EVERY path a widenable test file by the one
 * rule (`isWidenableTestFile`: a test file, never under `.github`). One bad path refuses the whole set.
 */
export function widenablePaths(read: OutOfScopeFiles | null): string[] | null {
  if (read === null || read.files.length === 0 || read.files.length !== read.count || read.files.length > CHECK_FIX_SCOPE_EXTRA_MAX) return null;
  if (!read.files.every((f) => f.kind === 'modified' && isWidenableTestFile(f.path))) return null;
  return read.files.map((f) => f.path).sort();
}

/** The run event that records one widening of a build's file list: its receipt, and the marker that the item has used its one. */
export const SCOPE_WIDENED_EVENT = 'run.scope_widened';

/** Bug 150: the plain sentence a person reads for a widening, in activity. `paths` are test files already validated. */
export function scopeWidenedSentence(paths: readonly string[]): string {
  const shown = paths.slice(0, 10).join(', ');
  const more = paths.length > 10 ? ` (and ${String(paths.length - 10)} more)` : '';
  return `Added ${String(paths.length)} existing test ${paths.length === 1 ? 'file' : 'files'} to this build's file list: ${shown}${more}. The check had not run because the change touched ${paths.length === 1 ? 'it' : 'them'}; a new round was started so it runs now.`;
}

/**
 * A check counts as lost this way only when nothing of it ran: the reason, with no exit code and no time-out. A report that says both is an ordinary failed check,
 * and its round counts. `alias` is a `run_checks` alias from the caller's own query, never input.
 */
export const lostCheckSql = (alias: string): string => `${alias}.reason = 'sandbox_unavailable' AND ${alias}.exit_code IS NULL AND ${alias}.timed_out IS NOT TRUE`;
export const isLostCheck = (c: { reason: string | null; exitCode: number | null; timedOut: boolean | null }): boolean => c.reason === 'sandbox_unavailable' && c.exitCode === null && c.timedOut !== true;

/** How many lost rounds in a row make the computer the likely problem. */
export const LOST_ROUNDS_IN_A_ROW = 3;
export const LOST_ROUNDS_SENTENCE = 'The last three rounds on this item were lost this way, so the computer that runs the check is the likely problem, not the change.';

/** True when the newest `LOST_ROUNDS_IN_A_ROW` executor runs that ran on this item all lost their check. */
export async function lostRoundsInARow(client: { query(text: string, values: unknown[]): Promise<{ rows: unknown[] }> }, accountId: string, workItemId: string): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT EXISTS (SELECT 1 FROM run_checks c WHERE c.account_id = r.account_id AND c.run_id = r.id AND ${lostCheckSql('c')}) AS lost
       FROM agent_runs r WHERE r.account_id = $1 AND r.work_item_id = $2 AND r.role = 'executor' AND r.status NOT IN ('pending', 'running', 'cancelled', 'refused_spend')
      ORDER BY r.created_at DESC, r.id LIMIT ${LOST_ROUNDS_IN_A_ROW}`,
    [accountId, workItemId],
  );
  return rows.length === LOST_ROUNDS_IN_A_ROW && rows.every((r) => (r as { lost: boolean }).lost);
}
