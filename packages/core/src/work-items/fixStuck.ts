/**
 * The two notices for an item whose automatic fixes cannot go further. Both give the reviewers' own objection, from their stored runs, and a step that works.
 * Model text is redacted and cut before it is placed; every other word is fixed.
 */
import { redactText } from '@fx/runtime/src/redact.js';
import { debaterAsReviewed, isPassWord } from '../runActions/retryKind.js';

/** The code a fix round that changed nothing, and said why it could not, stops with. */
export const FIX_CANNOT_IN_CODE = 'fix_cannot_in_code';

export interface Objection {
  /** The reviewer's role as the driver records it (`code_reviewer`). */
  role: string;
  /** The reviewer run's stored envelope. */
  envelope: unknown;
}

const NAMES: Readonly<Record<string, string>> = Object.freeze({ code_reviewer: 'Code reviewer', acceptance_tester: 'Acceptance tester', security_reviewer: 'Security reviewer', debater: 'Debater' });
const OBJECTIONS_CHARS = 560;
const REASON_CHARS = 260;

const clip = (text: string, max: number): string => {
  const t = redactText(text, []).replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

const field = (o: unknown, key: string): unknown => (o !== null && typeof o === 'object' && Object.hasOwn(o, key) ? (o as Record<string, unknown>)[key] : undefined);

const said1 = (value: unknown): string => (typeof value === 'string' ? value : value === null || value === undefined ? '' : JSON.stringify(value));

/** A reviewer's findings in any form a run stores them (a list, one text, or an object), as one text. Empty when there are none. */
const findingsText = (findings: unknown): string => {
  if (typeof findings === 'string') return findings.trim();
  if (Array.isArray(findings)) return findings.map(said1).filter((f) => f.trim() !== '').join('; ');
  if (findings === null || typeof findings !== 'object') return '';
  return Object.entries(findings).map(([key, value]) => `${key}: ${said1(value)}`).join('; ');
};

/** `Code reviewer: <findings, else summary>` for each reviewer that did not pass. Empty when none says anything. */
export function objectionsText(list: readonly Objection[]): string {
  const said = list.flatMap((o) => {
    const name = Object.hasOwn(NAMES, o.role) ? NAMES[o.role] : undefined;
    // As the platform reads it: a debater's unproven request is a pass with notes and no objection; with proof, only what it proved is listed.
    const envelope = debaterAsReviewed(o.role, o.envelope !== null && typeof o.envelope === 'object' && !Array.isArray(o.envelope) ? (o.envelope as Record<string, unknown>) : null) ?? o.envelope;
    if (name === undefined || isPassWord(field(envelope, 'verdict'))) return [];
    const summary = field(envelope, 'summary');
    const text = findingsText(field(envelope, 'findings')) || (typeof summary === 'string' ? summary : '');
    return text.trim() === '' ? [] : [{ name, text }];
  });
  const each = Math.floor(OBJECTIONS_CHARS / Math.max(1, said.length));
  return said.map((s) => `${s.name}: ${clip(s.text, each)}`).join(' | ');
}

/** Model text as a sentence of the notice: it gets a full stop when it does not end with one, so the next sentence does not run into it. */
const closed = (text: string): string => (text === '' || /[.!?…]["')\]]?$/.test(text) ? text : `${text}.`);

const CI_RED = "The pull request's CI is still red.";
const ON_GITHUB = 'review the pull request yourself, then merge or close it on GitHub.';
const STEP_ANY = `An owner or admin can press Request changes with a note saying what to do, or ${ON_GITHUB}`;

/** The notice after every automatic fix round is used. Request changes is refused then, so the one step named is on GitHub. */
export function fixRoundsUsedSentence(list: readonly Objection[], ciRed: boolean): string {
  const said = [closed(objectionsText(list)), ciRed ? CI_RED : ''].filter((s) => s !== '').join(' ');
  return `All the automatic fix rounds are used and the reviewers still ask for changes.${said === '' ? '' : ` ${said}`} Review the pull request yourself, then merge or close it on GitHub.`;
}

/** The notice for a fix round that changed nothing and said the finding cannot be fixed. `envelope` is that fix run's. */
export function fixCannotSentence(envelope: unknown, list: readonly Objection[]): string {
  const why = field(envelope, 'cannot_fix');
  const said = closed(objectionsText(list));
  return `The fix round changed nothing: the agent says it cannot fix this by changing the code.${typeof why === 'string' && why.trim() !== '' ? ` Its reason: ${closed(clip(why, REASON_CHARS))}` : ''}${said === '' ? '' : ` The reviewers' objection: ${said}`} ${STEP_ANY}`;
}

/** The step swapped for the one the viewer's card really lists. Any other sentence is returned as it is. */
export function fixCannotStep(sentence: string, canRequestChanges: boolean, roundsUsed: boolean): string {
  if (!sentence.endsWith(STEP_ANY)) return sentence;
  const step = canRequestChanges ? `Press Request changes with a note saying what to do, or ${ON_GITHUB}` : roundsUsed ? `All the fix rounds are used, so ${ON_GITHUB}` : STEP_ANY;
  return sentence.slice(0, -STEP_ANY.length) + step;
}

/** The prefix of a `fix_no_change_repeated` reason that names a check still red (`red_check_static`). */
export const CI_RED_PREFIX = 'red_';

/** The words when two fix rounds changed nothing while checks stayed red. Null when the reasons name no check. */
export function stillRedSentence(reasons: readonly string[]): string | null {
  const names = reasons.filter((r) => r.startsWith(CI_RED_PREFIX)).map((r) => r.slice(CI_RED_PREFIX.length).replace(/_/g, ' ')).filter((n) => n.trim() !== '');
  if (names.length === 0) return null;
  return `Two fix rounds changed nothing, and ${names.length === 1 ? 'this check is' : 'these checks are'} still red: ${names.join(', ')}. Read the output on the pull request, then push a fix to its branch, or press Request changes if the card offers it and say what to do.`;
}
