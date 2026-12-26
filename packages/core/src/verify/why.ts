/**
 * D#6: one short sentence per point of a check saying why it came out as it did, built from what the row already holds. The words are ours. What is quoted is the
 * page fact the card already shows (cleaned by the caller), only where the tester itself answered `fail` or `blocked`, and, for a point held on its words, the
 * part of the Spec's own sentence our rule could not read. A point a rule of ours holds says that rule. Where nothing says why, the sentence says so.
 */
import { unreadClause } from './backingOut.js';
import { PERSON_WHY } from './changeMark.js';
import type { HeldBy } from './rows.js';
import { NO_MARK_SENTENCE, NO_RECORD_SENTENCE, type NoneReason } from './saves.js';

export const UNCONFIRMED_SENTENCE = 'The check could not confirm this one, so a person has to look.';
const notConfirmed = (because: string): string => `Not confirmed: ${because}, so a person has to look.`;
/** What can hold a point that changes nothing, alone or together. */
const BECAUSE: Readonly<Record<NoneReason, string>> = {
  words_ask_change: "the Spec marks this as no change, but the point's words ask for one",
  words_say_kept: "the Spec marks this as no change, but the point's words say something is kept",
  said_saved: 'the Spec marks this as no change, but the tester said something was saved',
  write_seen: "a save was seen on this point, which does not fit the Spec's mark",
  not_read_after_last: 'the page was not read again after the last action',
  reload_not_read: 'the point speaks of a reload or of coming back, and the check did not itself read a page reloaded after the last action',
  visit_not_proven: 'the point is about signing in again, a closed browser, a second browser tab or another device, and reading the page after a reload does not prove that',
  kept_not_said: 'the tester did not say whether it saved anything',
  not_acted: 'the tester did nothing on the page for this point',
};
/** One sentence for each of our rules that can hold a point. A code with no sentence here does not compile. */
export const HELD_SENTENCES: Readonly<Record<Exclude<HeldBy, 'tester'>, string>> = {
  person_step: 'A person has to do one step here.',
  app_refused: 'A person has to do this: the app refused the check a step here.',
  rule_stopped: notConfirmed("the check's own browser rule stopped a request here"),
  no_response: notConfirmed('a request here got no answer'),
  stray_request: notConfirmed('a request that could not be tied to one point was refused, stopped or left unanswered'),
  too_many_refusals: notConfirmed('more requests were refused or stopped than the check could list'),
  follows_refusal: notConfirmed('the tester saw a fault after a save on an earlier point was refused or stopped'),
  no_refusal_record: notConfirmed('the check kept no readable record of refused requests'),
  no_mark: NO_MARK_SENTENCE,
  no_record_kind: `${NO_RECORD_SENTENCE} A person has to look.`,
  mark_unfit: notConfirmed("the Spec's mark does not fit what happened: it says the browser keeps this change, and the app saved one"),
  put_back_unsaved: notConfirmed('the tester left the change for the server to put back but did not say the server had saved it'),
  other_thing_saved: notConfirmed('what was saved on the server is not the kind of thing this point is about'),
  save_mismatch: notConfirmed('what the point says should change and what the tester saw saved do not fit'),
  words_ask_change: notConfirmed(BECAUSE.words_ask_change),
  words_say_kept: notConfirmed(BECAUSE.words_say_kept),
  said_saved: notConfirmed(BECAUSE.said_saved),
  write_seen: notConfirmed(BECAUSE.write_seen),
  mark_needs_change: notConfirmed('the Spec marks this as a change, and the tester did not say it saved that change'),
  no_write_seen: notConfirmed('the tester said the change was saved on the server, but no accepted save was seen on this point'),
  unexpected_write: notConfirmed('the tester said nothing was saved on the server, but a save was accepted on this point'),
  not_seen_after_reload: notConfirmed('the change was not seen again on a page loaded after the last save'),
  not_in_record: notConfirmed("the server's own record shows no such change"),
  not_read_after_last: notConfirmed(BECAUSE.not_read_after_last),
  kept_not_said: notConfirmed(BECAUSE.kept_not_said),
  not_acted: notConfirmed(BECAUSE.not_acted),
  reload_not_read: notConfirmed(BECAUSE.reload_not_read),
  visit_not_proven: notConfirmed(BECAUSE.visit_not_proven),
  nothing_sent: notConfirmed('the tester said the change was saved, but nothing was sent to the app'),
  point_not_begun: notConfirmed('the check has no record of its browser starting this point'),
  fact_removed: notConfirmed('what the tester quoted from the page had been removed for safety, so it proves nothing'),
  nothing_done: notConfirmed('the tester passed it without clicking or typing anything and did not say it was judged by looking'),
};

/** A stored code, or for a row from before codes, the two sentences that were stored as a step for a person. */
function heldSentence(f: JourneyFacts): string | undefined {
  if (f.heldBy !== undefined) return f.heldBy === 'tester' ? undefined : Object.hasOwn(HELD_SENTENCES, f.heldBy) ? HELD_SENTENCES[f.heldBy as keyof typeof HELD_SENTENCES] : UNCONFIRMED_SENTENCE;
  if (f.forPersonText === NO_MARK_SENTENCE) return HELD_SENTENCES.no_mark;
  return f.forPersonText === NO_RECORD_SENTENCE ? HELD_SENTENCES.no_record_kind : undefined;
}

/** The page's words with nothing in them that could close our quotation marks and go on as if we were speaking. */
const quoted = (note: string): string => `"${note.replace(/''+|[\p{Pi}\p{Pf}"\u02BA\u02DD\u02EE\u2033\u2034\u2036\u2037\u201A\u201E\u275D\u275E\u2E42\u301D-\u301F\u3003\uFF02]/gu, "'").replace(/''+/g, "'")}"`;

export const NO_REASON_SENTENCE = 'No reason was recorded.';
export const NOT_CHECKED_SENTENCES = {
  time: 'Not checked: the check ran out of time before this point.',
  steps: 'Not checked: the check used all its steps before this point.',
  calls: 'Not checked: the check used all its model calls before this point.',
  money: 'Not checked: the check used all the money it may spend before this point.',
  stopped: 'Not checked: the check stopped before this point.',
  not_final: 'Not checked: the tester ended without reaching this point.',
} as const;
export const UNSURE_SENTENCES = {
  page_too_large: 'The tester saw a fault here, but could not check the whole page: it was too big or stopped answering. A person needs to judge it.',
  text_hidden: 'The tester saw a fault here, but part of the text was hidden from it, so it cannot be sure. A person needs to judge it.',
  text_unseen: "A text the tester looked for could not be seen or checked, most often behind another window or a dialog, or on a page too large, and no later wait for it found it. A person needs to judge it.",
} as const;
export const REPORTED_FAIL_SENTENCE =
  'The tester saw this journey fail, but it may follow from a step that was refused or got no answer, here or on an earlier point, or from a change an earlier part of the check made and put back, so no bug was opened. A real bug may be behind it: a person needs to judge it.';
export const UNJUDGED_SENTENCES = {
  wrong_account: 'Not judged: the account check failed. The browser was signed in as a different account than the checking account, so nothing it recorded is counted.',
  account_unverifiable: 'Not judged: the account check could not confirm which account the browser was signed in as, so nothing it recorded is counted.',
} as const;
export const NOT_ANSWERED_SENTENCE = 'The tester gave no answer for this one.';
export const CODE_POINTS_SENTENCE = 'These are about the code, so there is no page to check them on.';
export const UNREAD_POINTS_SENTENCE = 'A person has to look: only the first 30 points are read.';

export interface JourneyFacts {
  status: 'passed' | 'failed' | 'blocked' | 'unproven' | 'skipped' | 'not_judged';
  reason: string | null;
  finished: boolean;
  /** The cleaned page fact of the last step, on a journey that did not pass; null when there is none. */
  note: string | null;
  notChecked?: keyof typeof NOT_CHECKED_SENTENCES;
  unsure?: keyof typeof UNSURE_SENTENCES;
  reportedFail: boolean;
  seenOn?: string;
  /** The stored step for a person, when there is one. */
  forPersonText?: string;
  forPerson: boolean;
  refused: boolean;
  /** The stored code of what holds the point (rows.ts `HeldBy`; read as text, a later code is not known here). */
  heldBy?: string;
  /** The stored codes of what else would still hold the point. */
  heldAlso?: readonly string[];
  /** The point's own words from the Spec, cleaned. */
  point?: string;
  /** No rule of ours can have changed the tester's word: the row's method has none that does. */
  ownWord: boolean;
  reloaded: boolean;
  /** The tester's own claim: nothing ties an undo to the point that made the change. */
  undoChecked: boolean;
  /** The record shows the point changed nothing, so there is no undo to speak of. */
  nothingChanged?: boolean;
  /** Under which point the server's record shows this point's writes reversed, in our words. */
  undoneUnder?: string;
  /** For a point that left its change to the server: how the record says that stands. Absent: the point left none, or there is no record. */
  putBack?: 'done' | 'pending' | 'failed';
  /** What the pass rule asks of this journey and the answer does not show. */
  missing: readonly ('a page fact' | 'an undo' | 'a reload')[];
}

const PUT_BACK_WORDS = {
  done: ', and the server put the change back',
  pending: ', and the server is still putting a change back',
  failed: ', but not everything the check changed could be put back',
} as const;

const list = (words: readonly string[]): string => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`);

/** The sentence for one browser journey, or null while the check has not finished (there is no outcome to explain). */
export function journeyWhy(f: JourneyFacts): string | null {
  const outcome = outcomeWhy(f);
  // Only where the card says why the point is held: every other reason that would still hold it, so that one attempt tells them all.
  const holds = outcome !== null && f.heldBy !== undefined && Object.hasOwn(BECAUSE, f.heldBy) && outcome === HELD_SENTENCES[f.heldBy as NoneReason];
  const also = holds ? [...new Set(f.heldAlso)].filter((code): code is NoneReason => Object.hasOwn(BECAUSE, code) && code !== f.heldBy) : [];
  const why = also.length === 0 ? outcome : `${outcome} It is also held because ${also.map((code) => BECAUSE[code]).join('; and because ')}.`;
  // A point held on its words that tries to say it only backs out: name the part that was not read, so that nobody has to guess.
  const onWords = (['words_ask_change', 'words_say_kept'] as const).some((code) => outcome === HELD_SENTENCES[code] || also.includes(code));
  const clause = onWords && f.point !== undefined ? unreadClause(f.point) : null;
  return clause === null ? why : `${why} The check did not read ${quoted(clause)} as only backing out.`;
}

/** When the undo was, in words: `by` is one of the three names the card detail gives a point. */
const undoneWhen = (by: string): string => (by === 'this point' ? 'in the same check' : by === 'another check' ? 'while running another check' : `while checking ${by}`);

function outcomeWhy(f: JourneyFacts): string | null {
  if (!f.finished) return null;
  if (f.notChecked !== undefined) return NOT_CHECKED_SENTENCES[f.notChecked];
  if (f.status === 'skipped') return NOT_ANSWERED_SENTENCE;
  if (f.status === 'not_judged') return Object.hasOwn(UNJUDGED_SENTENCES, f.reason ?? '') ? UNJUDGED_SENTENCES[f.reason as keyof typeof UNJUDGED_SENTENCES] : NO_REASON_SENTENCE;
  if (f.status === 'passed') {
    const did = ['recorded what the page showed', ...(f.reloaded ? ['reloaded the page'] : []), ...(f.undoChecked && f.nothingChanged !== true && f.undoneUnder === undefined ? ['says it checked the undo'] : [])];
    const seen = f.undoneUnder === undefined ? '' : `; the server saw this point's recorded change undone again ${undoneWhen(f.undoneUnder)}`;
    return `Passed: the tester ${list(did)}${seen}${f.putBack === undefined ? '' : PUT_BACK_WORDS[f.putBack]}.`;
  }
  if (f.unsure !== undefined || f.reportedFail) {
    return (f.unsure !== undefined ? UNSURE_SENTENCES[f.unsure] : REPORTED_FAIL_SENTENCE) + (f.seenOn === undefined ? '' : ` Seen failing on version ${f.seenOn}; staging has changed since.`);
  }
  // A fail is always the tester's own word: no rule of ours makes one.
  if (f.status === 'failed') return f.note === null ? NO_REASON_SENTENCE : `Failed: the page showed ${quoted(f.note)}.`;
  const held = heldSentence(f);
  if (held !== undefined) return held;
  if (f.status === 'unproven') return f.missing.length === 0 ? NO_REASON_SENTENCE : `Not proven: the tester did not show ${list(f.missing)}, so the pass does not count.`;
  if (f.heldBy === undefined && f.forPerson) return HELD_SENTENCES.person_step;
  if (f.heldBy === undefined && f.refused) return HELD_SENTENCES.app_refused;
  if (f.heldBy !== 'tester' && !f.ownWord) return UNCONFIRMED_SENTENCE;
  return f.note === null ? NO_REASON_SENTENCE : `Blocked: the page showed ${quoted(f.note)}.`;
}

/** The sentence for a point a person has to judge. `why` is the stored closed reason; anything else, or none, is said honestly. */
export function personWhy(point: number, why: unknown): string {
  if (point === 0) return UNREAD_POINTS_SENTENCE;
  if (typeof why !== 'string' || !Object.hasOwn(PERSON_WHY, why)) return `A person has to look at this. ${NO_REASON_SENTENCE}`;
  const words = PERSON_WHY[why as keyof typeof PERSON_WHY];
  return why === 'disagrees' ? `A person has to look: ${words}.` : `A person has to look: it ${words}.`;
}
