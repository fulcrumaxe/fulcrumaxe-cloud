/**
 * The builder's own lint, typecheck and changed tests, run inside its sandbox when it wants to finish. What it reports comes from inside the sandbox, so it is a line on the run
 * and nothing more: no gate, review or merge decision reads it. GitHub's checks judge the change.
 */
export const OWN_CHECK_EVENT = 'run.own_check';

const OUTCOMES = ['passed', 'repaired', 'failed', 'still_failing', 'not_run'] as const;
const STEPS = ['lint', 'typecheck', 'tests'] as const;
const TESTS_WHY: Readonly<Record<string, string>> = {
  no_time: 'the run had no time left for them',
  unfinished: 'the time for them ran out',
  could_not_start: 'they could not be started',
  no_browser: 'there was no browser for them',
  no_runner: 'no test runner was found for them',
};
const WHY: Readonly<Record<string, string>> = {
  no_checkout: 'there was no checkout to check',
  no_base: 'what changed could not be read',
  too_many_files: 'too many files changed',
  no_command: 'no lint or typecheck script was found for the changed files',
  no_dependencies: "the repository's dependencies are not installed",
  no_time: 'the run had no time left for it',
  could_not_finish: 'a command could not start or did not finish in time',
  changes_files: "the project's script changes files",
  no_command_in_copy: 'no command was found in the copy',
  too_many_to_copy: 'the repository has too many files to copy for it',
  too_large_to_copy: 'the repository is too large to copy for it',
  no_space: 'there was not enough space for a copy to run it in',
  copy_failed: 'the copy to run it in could not be made',
};

/** The commands run on a copy of the checkout, installed packages linked in. */
const NOT_COVERED = ' Submodules and caches were not copied for it.';
const TOUCHED = " The builder's files changed while it ran; nothing was put back.";

const count = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0 && (n as number) < 10_000;
const tally = (v: unknown): { ran: number; of: number; failed: number } | null => {
  const t = v as { ran?: unknown; of?: unknown; failed?: unknown } | null | undefined;
  return count(t?.ran) && count(t.of) && count(t.failed) && t.ran <= t.of && t.failed <= t.ran ? { ran: t.ran, of: t.of, failed: t.failed } : null;
};

/** How a test run did not end cleanly, in words of our own: what it said came from code under test and goes to the builder only. */
const TESTS_BROKE: Readonly<Record<string, string>> = {
  hook: 'an after-hook or a test file threw',
  unhandled: 'an unhandled error',
  runner: 'the runner reported an error outside the tests',
  exit: 'the runner ended as failed',
};

/** What the tests the change adds or edits came to, from numbers and fixed words. "All passed" only when every one of them ran and the run ended cleanly. */
function testsSentence(raw: unknown): string {
  const v = raw as { why?: unknown; rest?: unknown; skipped?: unknown; other?: unknown; broken?: unknown; broke?: unknown } | null | undefined;
  const mine = tally(v);
  if (mine === null) return '';
  const broken = v?.broken === true;
  const reasons = [
    ...(count(v?.skipped) && v.skipped > 0 ? [`${v.skipped} skipped by the project`] : []),
    ...(count(v?.other) && v.other > 0 ? [`${v.other} run only in another project than the one used here`] : []),
    ...(typeof v?.why === 'string' && Object.hasOwn(TESTS_WHY, v.why) ? [TESTS_WHY[v.why]!] : []),
  ].join(', ') || 'they could not all be run';
  const named = 'tests the change adds or edits';
  let text = '';
  if (mine.of > 0) {
    if (mine.failed > 0) text = ` Of the ${named} (${mine.of}), ${mine.ran} ran and ${mine.failed} failed.`;
    else if (mine.ran === mine.of) text = broken ? ` The ${named} ran (${mine.of}) and none failed, but not cleanly.` : ` All ${named} passed (${mine.of}).`;
    else if (mine.ran === 0) text = ` None of the ${named} ran (${mine.of}): ${reasons}.`;
    else text = ` Of the ${named} (${mine.of}), ${mine.ran} ran and passed; the others did not run: ${reasons}.`;
  }
  const rest = tally(v?.rest);
  if (rest !== null && rest.of > 0) text += ` Code outside those tests changed too: ${rest.ran} of ${rest.of} other tests in the same files ran, ${rest.failed} failed.`;
  const broke = typeof v?.broke === 'string' && Object.hasOwn(TESTS_BROKE, v.broke) ? `: ${TESTS_BROKE[v.broke]!}` : '';
  if (broken) text += ` A test run ended with an error${broke}.`;
  return text;
}

/** The sentence for what the sandbox wrote, from fixed words only. Null when it wrote nothing that is understood. */
export function ownCheckSentence(raw: string): string | null {
  let v: { outcome?: unknown; why?: unknown; steps?: unknown; touched?: unknown; ran?: unknown; of?: unknown; tests?: unknown };
  try {
    v = JSON.parse(raw) as typeof v;
  } catch {
    // fx-swallow-ok: what the sandbox wrote is not trusted and not worth a report; an unreadable file means no line
    return null;
  }
  const outcome = OUTCOMES.find((o) => o === v?.outcome);
  if (outcome === undefined) return null;
  const listed = Array.isArray(v.steps) ? v.steps : [];
  const named = STEPS.filter((s) => listed.includes(s));
  const what = (named.length > 2 ? `${named.slice(0, -1).join(', ')} and ${named.at(-1)!}` : named.join(' and ')) || 'lint and typecheck';
  const part = count(v.ran) && count(v.of) && v.ran < v.of ? ` Only ${v.ran} of ${v.of} commands ran.` : '';
  const tests = testsSentence(v.tests);
  const after = tests + part + NOT_COVERED + (v.touched === true ? TOUCHED : '');
  if (outcome === 'not_run' && v.why === 'partly' && part !== '') return `The builder's own lint and typecheck partly ran: what ran passed.${after}`;
  switch (outcome) {
    case 'passed':
      return `The builder's own ${what} passed on what it changed.${after}`;
    case 'repaired':
      return `The builder's own check found problems; it fixed them before finishing, and ${what} passed.${after}`;
    case 'failed':
    case 'still_failing':
      return `The builder's own ${what} still failed when it finished. GitHub's checks decide.${after}`;
    case 'not_run':
      return `The builder's own lint and typecheck did not run: ${(typeof v.why === 'string' && Object.hasOwn(WHY, v.why) ? WHY[v.why] : undefined) ?? 'it could not be run'}.${v.why === 'changes_files' ? after : tests + (v.touched === true ? TOUCHED : '')}`;
  }
}
