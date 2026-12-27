/**
 * The builder's own lint and typecheck, run inside its sandbox when it wants to finish. What it reports comes from inside the sandbox, so it is a line on the run
 * and nothing more: no gate, review or merge decision reads it. GitHub's checks judge the change.
 */
export const OWN_CHECK_EVENT = 'run.own_check';

const OUTCOMES = ['passed', 'repaired', 'failed', 'still_failing', 'not_run'] as const;
const STEPS = ['lint', 'typecheck'] as const;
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

/** The sentence for what the sandbox wrote, from fixed words only. Null when it wrote nothing that is understood. */
export function ownCheckSentence(raw: string): string | null {
  let v: { outcome?: unknown; why?: unknown; steps?: unknown; touched?: unknown; ran?: unknown; of?: unknown };
  try {
    v = JSON.parse(raw) as typeof v;
  } catch {
    // fx-swallow-ok: what the sandbox wrote is not trusted and not worth a report; an unreadable file means no line
    return null;
  }
  const outcome = OUTCOMES.find((o) => o === v?.outcome);
  if (outcome === undefined) return null;
  const listed = Array.isArray(v.steps) ? v.steps : [];
  const what = STEPS.filter((s) => listed.includes(s)).join(' and ') || 'lint and typecheck';
  const count = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0 && (n as number) < 10_000;
  const part = count(v.ran) && count(v.of) && v.ran < v.of ? ` Only ${v.ran} of ${v.of} commands ran.` : '';
  const after = part + NOT_COVERED + (v.touched === true ? TOUCHED : '');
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
      return `The builder's own lint and typecheck did not run: ${(typeof v.why === 'string' && Object.hasOwn(WHY, v.why) ? WHY[v.why] : undefined) ?? 'it could not be run'}.${v.why === 'changes_files' ? after : v.touched === true ? TOUCHED : ''}`;
  }
}
