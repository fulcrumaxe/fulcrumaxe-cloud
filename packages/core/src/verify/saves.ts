/**
 * D#6: the parts of the sandbox check's rules that turn on a save. Deterministic, no model.
 *
 * Whether a point needs a change, and on what, is its mark (changeMark.ts). A pass on a point that needs one has to be said by the mark, by the tester (`SavedIn`)
 * and by a record. Words only veto: they can send a point to a person, never let one pass.
 */
import { onlyBacksOut } from './backingOut.js';
import { isBrowserThing, isServerThing, type ChangeMark } from './changeMark.js';
import { plainlyChanges } from './changeWords.js';

/** On a passed point with no mark: why a person has to look. The card shows at most 120 characters of it. */
export const NO_MARK_SENTENCE = "The Spec does not say if this needs a change (an edit can drop that), so try it yourself.";

/** On a point marked `other`: the server's record covers no such change, so nothing could show it was made. */
export const NO_RECORD_SENTENCE = 'The app keeps no record of this kind of change.';

/** Where the tester says what it changed on a point is kept. */
export const SAVED_IN = ['server', 'browser', 'nothing'] as const;
export type SavedIn = (typeof SAVED_IN)[number];

/**
 * What only the server keeps. A point marked as kept in the browser whose words are about one of these says two things at once, so a person looks. The mark decides
 * otherwise: the words are not asked to name what the browser keeps. A repository, an account or a settings page is where such a point often happens, so none counts.
 */
const KEPT_BY_THE_SERVER = /\b(?:comments?|repl(?:y|ies)|discussions?|notes?|items?|rules?|exclud\w*|exclusions?|pins?|notices?|roles?|budgets?|limits?|tokens?|webhooks?|runners?|memor(?:y|ies)|titles?|names?|priority|specs?|proposals?|approvals?|connections?)\b/i;
/** "The item filter" is a filter: the word before only says which one. */
const SAYS_WHICH_FILTER = /\b[\w-]+ (?=(?:filters?|menu)\b)/gi;
/**
 * A word of change in any form: the verb, the participle also where it describes ("the deleted comment", "a pinned file"), "can be ...". A point that has one asks
 * for a change, or for what a change left behind, and words cannot say which. So with no write seen it never passes by itself. Verbs that only work the screen
 * (open, choose, select, press, type, clear) are none.
 */
const CHANGE_WORD = /\b(?:add(?:s|ed|ing)?|delet(?:e|es|ed|ing|ion)|remov(?:e|es|ed|ing|al)|creat(?:e|es|ed|ing|ion)|renam(?:e|es|ed|ing)|edit(?:s|ed|ing)?|dismiss(?:es|ed|ing|al)?|exclud(?:e|es|ed|ing)|post(?:s|ed|ing)?|repl(?:y|ies|ied|ying)|clos(?:e|es|ed|ing)|reopen(?:s|ed|ing)?|sav(?:e|es|ed|ing)|persist(?:s|ed|ing)?|chang(?:e|es|ed|ing)|(?:un)?pin(?:s|ned|ning)?|updat(?:e|es|ed|ing)|sets?|send(?:s|ing)?|sent|writ(?:e|es|ing|ten)|wrote|submit(?:s|ted|ting)?|upload(?:s|ed|ing)?|approv(?:e|es|ed|ing)|reject(?:s|ed|ing)?|cancel(?:s|led|ling)?|merg(?:e|es|ed|ing)|archiv(?:e|es|ed|ing)|restor(?:e|es|ed|ing)|mov(?:e|es|ed|ing)|enabl(?:e|es|ed|ing)|disabl(?:e|es|ed|ing)|(?:dis)?connect(?:s|ed|ing)?|invit(?:e|es|ed|ing)|revok(?:e|es|ed|ing)|(?:un)?install(?:s|ed|ing)?|rais(?:e|es|ed|ing))\b/i;
/** "Nothing is saved" says outright that there is no change: it is not counted as a word of one. */
const SAYS_NOTHING = /\bnothing (?:is|gets|was) (?:saved|written|sent|changed)\b/gi;
const namesAnyChange = (text: string): boolean => CHANGE_WORD.test(text.replace(SAYS_NOTHING, ' '));
/** Something that is to be found again: after a reload, staying or kept where it was put. Read only against a "changes nothing" mark. */
// Kept short on purpose: what really guards a wrong mark is the person who reads the marks at approval, and the writes the browser server counted.
const KEEPS_SOMETHING = /\bafter (?:a |an |the )?(?:page |full )?(?:reload|refresh)(?:ing)?\b|\bstill (?:there|here|shown|listed|visible|selected|open|applied|set|in|on)\b|\b(?:stays?|stayed|keeps?(?! (?:showing|saying|reading)\b)|kept|remains?|remained|remembers?|remembered|survives?|switches|puts|drag(?:s|ged|ging)?)\b/i;
/** "Nothing is saved", said of the whole point and not of a part of it ("nothing is saved twice"). */
const SAYS_NOTHING_AT_ALL = /\bnothing (?:is|gets|was) (?:saved|written|sent|changed)(?=\s*(?:[.:,;]|$))/i;
/**
 * A point about a refusal: something is tried, it is refused and nothing is saved. Seeing the refusal is the whole of it. One sentence of exactly that shape, in which
 * the refusal is said to happen ("shows an error", "is refused", "is not possible"), is not denied ("without an error", "no error"), and no change is said to have
 * been made before it.
 */
const ENDS_IN_NOTHING = /^[^.;:,]+?(?:,| and|, and) nothing (?:is|gets|was) (?:saved|written|sent|changed)\.?$/i;
const SAYS_REFUSAL = /\b(?:shows?|gives?|displays?|returns?) (?:an? |the )?(?:[\w-]+ )?(?:error|validation message)\b|\b(?:is|are|gets?) (?:refused|rejected)\b|\b(?:refuses|rejects)\b|\bis not possible\b/i;
const DENIES_REFUSAL = /\b(?:without|no|not|never)\b[^.;:,]*?\b(?:error|refus\w*|reject\w*|validation)/i;
const SAYS_DONE = /\b(?:is|are|gets?|was|were)\s+(?:saved|added|created|deleted|removed|renamed|edited|posted|sent|written|changed|closed|reopened)\b|\bsaves\b/i;
const checksARefusal = (text: string): boolean => ENDS_IN_NOTHING.test(text) && SAYS_REFUSAL.test(text) && !DENIES_REFUSAL.test(text) && !SAYS_DONE.test(text.replace(/\bnothing (?:is|gets|was) \w+/i, ''));
/** "The board stays as it was": words that say outright that something did not change, which is what "changes nothing" means. */
const SAYS_UNCHANGED = /\b(?:is|are|stays?|stayed|remains?|remained|looks?) (?:exactly )?(?:as (?:it|they) (?:was|were|is|are)(?: before)?|as before|as today|unchanged|where (?:it|they) (?:was|were))\b/gi;
const saysKept = (words: RegExp, text: string): boolean => !SAYS_NOTHING_AT_ALL.test(text) && words.test(text.replace(SAYS_UNCHANGED, ' '));
/** Words that leave no doubt that something is kept: after a reload, or remembered. */
const SURELY_KEEPS = /\bafter (?:a |an |the )?(?:page |full )?(?:reload|refresh)(?:ing)?\b|\b(?:remembers?|remembered|survives?|(?:is|are|stays?) (?:kept|saved|stored)|keeps? (?:the |its |their )?(?:chosen|selected|picked|new|last)\b)/i;
/** Words that look past this visit to the page: what "stays" then speaks of is something remembered. */
const SPEAKS_OF_LATER = /\b(?:reload|refresh)|\b(?:com(?:e|es|ing) back|next (?:time|visit|day)|tomorrow|again later|(?:open|visit|load|start|return|sign(?:s|ed|ing)? (?:back )?in)(?:s|ed|ing)? (?:[\w-]+ ){0,3}?(?:again|later))\b|\blater[.!]?\s*$/i;
/** A view said to stay open or in sight: the one kind of "stays" that is about the screen alone. Kept to these phrasings. */
const VIEW_STAYS = /\b(?:dialog|menu|popup|pop-up|drawer|window|panel|question|overlay|tooltip|lightbox)\s+(?:(?:stays?|stayed|remains?|remained)\s+|(?:is|are)\s+still\s+)(?:open|visible|shown)\b/gi;
/**
 * Changes the word list of verbs does not catch: a theme, wallpaper or language that is chosen (not a panel or button named after one), an undo, marking something
 * as something, and Enter that brings something new.
 */
const OTHER_CHANGES = new RegExp([
  '\\b(?:choos(?:e|es|ing)|pick(?:s|ing)?|select(?:s|ing)?|switch(?:es|ing)? to) (?:the|a|an|another) (?:[\\w-]+ )?(?:theme|wallpaper|language)\\b(?! (?:panel|button|menu|dialog|list|picker|page|tab|screen)\\b)',
  '\\bundo(?:es|ing)?\\b(?! (?:button|link|menu|check|path)\\b)', '\\bgoes through\\b','\\bmark(?:s|ed|ing)? (?:(?:it|them|(?:the|a|an) [\\w-]+) )?as\\b',
  '\\bpress(?:es|ing)? (?:the )?(?:Enter|Return)\\b.*\\bnew\\b',
].join('|'), 'i');
const asksForAChange = (words: string): boolean => plainlyChanges(words) || OTHER_CHANGES.test(words) || /\bfor good\b/i.test(words);

/**
 * Whether a point's words say the opposite of its mark. Read when the Spec is written, before anything is spent: the writer is asked again, and a point still at
 * odds with its mark is shown to the approver as a person's. For "changes nothing" the words must say so outright AND the check's own rule must hold them for a
 * tester that acted, with everything on record. A tester that only looks may still pass some of these: the words-of-keeping test is not asked of it.
 */
export function wordsAgainstMark(change: ChangeMark | undefined, text: string): boolean {
  if (change === 'none') {
    const outright = saysKept(SURELY_KEEPS, text) || (plainlyChanges(text) && !checksARefusal(text.trim()));
    return outright && judgeSaved('none', 'nothing', 0, text, true, true) === 'person';
  }
  return isBrowserThing(change) && namesServerThing(change, text);
}

/** Words that name an act on the page itself: a press, a click, typing, dragging, submitting, choosing, a key. Looking, scrolling and filtering name none. */
const NAMES_AN_ACT = /\b(?:press(?:es|ing)?|click(?:s|ing)?|tap(?:s|ping)?|typ(?:e|es|ing)|drag(?:s|ging)?|submit(?:s|ting)?|choos(?:e|es|ing)|cancel(?:s|l?ing)?|escape|esc|enter|tab key|arrow keys?|backspace|space bar|clos(?:e|es|ing) the (?:window|panel|dialog|menu))\b/i;

/**
 * For the Spec writer and the approver only, on a point marked as changing nothing: how the check's own rule will likely answer its words. `probably`: the words
 * name an act (or none is needed) and the check would hold them. `may`: it would hold them only if the tester had to act, which the words do not say. This never
 * decides which points the check runs.
 */
export function plannedWords(text: string): 'ok' | 'probably' | 'may' {
  if (judgeSaved('none', 'nothing', 0, text, NAMES_AN_ACT.test(text), true) === 'person') return 'probably';
  return judgeSaved('none', 'nothing', 0, text, true, true) === 'person' ? 'may' : 'ok';
}

/** Whether the words of a point kept in the browser are about something only the server keeps. A role or a repository is something a list is filtered by. */
const namesServerThing = (change: ChangeMark | undefined, text: string): boolean =>
  KEPT_BY_THE_SERVER.test(text.replace(SAYS_WHICH_FILTER, ' ').replace(change === 'filters' ? /\b(?:roles?|repos?|repositor(?:y|ies))\b/gi : /(?!)/g, ' '));

/**
 * A passed point's mark against the tester's statement and the browser server's count of writes while it was checked (`writes`: undefined when the count cannot be
 * trusted). `not_passed`: it says the app saved something and nothing was sent. `person`: there is no mark, or mark, statement, count and words do not fit.
 * A server thing that is `ok` here still needs a row of that thing in the server's record of the run (`unrecordedPoints`).
 */
export function judgeSaved(change: ChangeMark | undefined, kept: SavedIn | undefined, writes: number | undefined, text: string, acted?: boolean, readAfterReload?: boolean):'ok' | 'not_passed' | 'person' {
  // What is there after signing in again, on a later visit or in a second browser tab is not proven by any read this check makes.
  if (change === 'none' && saysNewVisit(text)) return 'person';
  return judgeThisVisit(change, kept, writes, text, acted, readAfterReload);
}

/** `judgeSaved` without its rule on a new visit, so that the other reasons of a point can still be told apart. */
function judgeThisVisit(change: ChangeMark | undefined, kept: SavedIn | undefined, writes: number | undefined, text: string, acted?: boolean, readAfterReload?: boolean): 'ok' | 'not_passed' | 'person' {
  if (change === undefined) return 'person';
  if (isServerThing(change)) return kept !== 'server' || writes === undefined ? 'person' : writes === 0 ? 'not_passed' : 'ok';
  // Kept in the browser: no record of the server can show it, so the mark, the statement and no write. The caller also wants the page read after a reload that
  // followed the last action.
  if (isBrowserThing(change)) return kept === 'browser' && writes === 0 && !namesServerThing(change, text) ? 'ok' : 'person';
  // No change: what was seen is enough. A tester that says it saved something, on the server or in the browser, disagrees with the mark.
  if (kept === 'server' || kept === 'browser') return 'person';
  // What a point says is there after a reload, in the wordings we know, is not taken on the tester's word: the browser server itself must have read it on a page loaded past the last action.
  // That closes a missing read, not a wrong one: the server knows some quoted text was read there, not that it is the thing the point names.
  if (readAfterReload !== true && saysAfterReload(text)) return 'person';
  // A point that only backs out, where our own record says nothing was done: no write of this point's, in a count that can be trusted, by a tester that acted and says
  // nothing was saved, and the page read by the browser server on a load after the last action. (The page fact is asked for by the pass rule.)
  if ((kept === undefined || kept === 'nothing') && writes === 0 && acted === true && readAfterReload === true && onlyBacksOut(text)) return 'ok';
  // Words that say something is still there later keep something, unless the point says outright that nothing is saved. Where the tester only opened and read
  // (`acted` false) there was nothing it could have kept, and the mark decides.
  // "The dialog stays open" is about the screen, where our own record agrees: no write was counted, the tester says it changed nothing, and the browser server itself
  // read the page on a load after the last action. Only those phrases are set aside; every other word of keeping still sends the point to a person.
  const nothingWritten = kept === 'nothing' && writes === 0 && readAfterReload === true && !SPEAKS_OF_LATER.test(text);
  if (acted !== false && saysKept(KEEPS_SOMETHING, nothingWritten ? text.replace(VIEW_STAYS, ' ') : text)) return 'person';
  // A refused try may still send its request, so a count of writes says nothing against it; what the server did save is in its own record, read after the put-back.
  if (kept === 'nothing' && writes !== undefined && checksARefusal(text.trim())) return 'ok';
  if (writes !== undefined && writes > 0) return 'person';
  // "Delete for good" is a change asked for, though no article follows the verb.
  return asksForAChange(text) ? 'person' : 'ok';
}

/**
 * The words of a new load or of coming back that we know, broadly and with no exceptions among them. The prompt asks every "changes nothing" point for a reload and a read at the very end, so
 * needing the server's own read costs an honest tester nothing. Only a quoted part is left out: that is what the page says.
 */
const NEW_LOAD = /\b(?:re-?load|refresh|re-?start|relaunch|return|F5\b|Ctrl ?\+ ?R\b|com(?:e|es|ing) back|next (?:session|visit|time)|tomorrow|(?:loads?|loaded) (?:again|a second time)|anew|away and (?:then )?(?:back|return)|(?:reopen(?:s|ed|ing)?|(?:open|visit|load)(?:s|ed|ing)?) the (?:page|app) (?:again|once more)|reopen(?:s|ed|ing)? the (?:page|app))/i;
/** A quoted part is what the page says. An apostrophe inside a word opens none. */
const unquoted = (text: string): string => text.replace(/"[^"]*"|“[^”]*”|‘[^’]*’|(?<![\p{L}\p{N}])'[^']*'(?![\p{L}\p{N}])/gu, ' qq ');
export const saysAfterReload = (text: string): boolean => NEW_LOAD.test(unquoted(text));

/** What no reload shows: signing in again, a closed browser, the state in a second browser tab, another browser or device. Kept narrow, because this one costs a person's time. */
const NEW_VISIT = new RegExp([
  '\\bclos(?:e|es|ed|ing) (?:the |your )?browser\\b', '\\bbrowser (?:is|was|has been) closed\\b',
  '\\b(?:sign|log)(?:s|ed|ing)? (?:out|off)(?:,? and|,? then|,)? (?:then )?(?:(?:sign|log)(?:s|ed|ing)? (?:back )?in|back in)\\b(?! (?:page|screen|button|form|link)\\b)',
  '\\b(?:sign|log)(?:s|ed|ing)? (?:back in|in again)\\b',
  '\\b(?:in|on|from|using|with|open) (?:(?:a|an|the) )?(?:second|another|other|different) browser\\b',
  '\\b(?:in|on|from) (?:a )?(?:second|another|other|different) (?:device|computer|phone)\\b', '\\bopen(?:s|ed|ing)? a second (?:browser )?tab\\b',
  '\\b(?:on|at) (?:the |your |their )?next sign[- ]?in\\b', '\\bnext time (?:you|they|the user|someone) signs? in\\b',
  '(?<!\\bopens )\\bin a second (?:browser )?tab\\b', '\\b(?:open|load|visit) (?:the )?(?:app|desktop|workspace) in another (?:browser )?tab\\b',
  '\\b(?:open|load|visit) (?:the )?(?:app|desktop|workspace|page) on (?:your |a |another )(?:phone|device|computer)\\b',
  '\\bin a private (?:browser )?window\\b', '\\bincognito\\b',
].join('|'), 'i');
export const saysNewVisit = (text: string): boolean => NEW_VISIT.test(unquoted(text));

/** What can hold a point marked as changing nothing. */
export type NoneReason = 'said_saved' | 'write_seen' | 'visit_not_proven' | 'words_say_kept' | 'words_ask_change' |'not_acted' | 'reload_not_read' | 'not_read_after_last' | 'kept_not_said';

/** What the check's own record and the tester showed of a point. */
export interface SeenOfPoint {
  text: string;
  acted?: boolean;
  readAfterReload?: boolean;
}

/**
 * Every reason a point that changes nothing is held, so that one attempt tells all of them; the first is the main one. The words count only where they would hold the
 * point with everything else there. A missing read, action or "kept" counts only where the words need it.
 */
export function noneReasons(kept: SavedIn | undefined, writes: number, seen: SeenOfPoint): NoneReason[] {
  const passes = (said: SavedIn | undefined, acted: boolean, read: boolean): boolean => judgeThisVisit('none', said, 0, seen.text, acted, read) === 'ok';
  const words = passes('nothing', true, true);
  const out: NoneReason[] = [];
  if (kept === 'server' || kept === 'browser') out.push('said_saved');
  if (writes > 0) out.push('write_seen');
  if (!words) {
    const said = seen.text.replace(VIEW_STAYS, ' ');
    const keeps = saysKept(KEEPS_SOMETHING, said);
    if (keeps) out.push('words_say_kept');
    if (!keeps || asksForAChange(said)) out.push('words_ask_change');
  }
  if (saysNewVisit(seen.text)) out.push('visit_not_proven');
  if (words && seen.acted === false && !passes('nothing', false, true)) out.push('not_acted');
  // What a point says is there after a reload is not taken on the tester's word: its own reason, whatever else the words need.
  if (seen.readAfterReload !== true && saysAfterReload(seen.text)) out.push('reload_not_read');
  else if (seen.readAfterReload !== true && !passes('nothing', true, false)) out.push('not_read_after_last');
  if (words && kept === undefined && !passes(undefined, true, true)) out.push('kept_not_said');
  return out;
}

/** Which side of `judgeSaved` sent a passed point to a person, for the card. Read only after it answered `person`; `save_mismatch` where none of these says it. */
export function unfitBy(
  change: ChangeMark | undefined, kept: SavedIn | undefined, writes: number | undefined, seen?: SeenOfPoint,
): NoneReason | 'save_mismatch' | 'mark_needs_change' {
  // With no count of writes, the rules on a reload and a new visit still name what they hold.
  if (change === 'none' && writes === undefined && seen !== undefined) {
    if (saysNewVisit(seen.text)) return 'visit_not_proven';
    if (seen.readAfterReload !== true && saysAfterReload(seen.text)) return 'reload_not_read';
  }
  if (change === undefined || writes === undefined) return 'save_mismatch';
  if (change === 'none') {
    if (seen !== undefined) return noneReasons(kept, writes, seen)[0] ?? 'words_ask_change';
    return kept === 'server' || kept === 'browser' ? 'said_saved' : writes > 0 ? 'write_seen' : 'words_ask_change';
  }
  if (kept !== (isServerThing(change) ? 'server' : 'browser')) return 'mark_needs_change';
  return writes > 0 ? 'write_seen' : 'save_mismatch';
}

/** What a point is about, as far as its words tell: one name for each kind of thing. */
const THINGS: readonly (readonly [string, RegExp])[] = (
  [['comment', 'comments?|repl(?:y|ies)'], ['discussion', 'discussions?'], ['note', 'notes?'], ['item', 'items?'], ['rule', 'rules?|exclud\\w*|exclusions?|pins?'], ['notice', 'notices?'], ['repository', 'repos?|repositor(?:y|ies)'], ['setting', 'settings?'], ['role', 'roles?'], ['budget', 'budgets?|limits?|spend\\w*'], ['token', 'tokens?|webhooks?|connections?'], ['runner', 'runners?'], ['memory', 'memor(?:y|ies)'], ['account', 'accounts?'], ['proposal', 'proposals?|approvals?'], ['wallpaper', 'wallpapers?'], ['theme', 'themes?'], ['dock', 'dock'], ['filter', 'filters?'], ['window', 'windows?'], ['run', 'runs?'], ['app', 'apps?']] as const
).map(([name, words]) => [name, new RegExp(`\\b(?:${words})\\b`, 'i')]);

/** The kinds of thing a point's words name. */
export const thingsIn = (text: string): string[] => THINGS.filter(([, words]) => words.test(text)).map(([name]) => name);
/** Whether a point's words ask for a change to be made. */
export const makesAChange = (text: string): boolean => namesAnyChange(text) || plainlyChanges(text);

/** Whether a failure on the later point may come from a change an earlier part made and the server put back: they name a thing in common, or one of them names none we know. */
export function mayFollow(earlier: string, later: string): boolean {
  const before = thingsIn(earlier);
  const after = thingsIn(later);
  return before.length === 0 || after.length === 0 || after.some((thing) => before.includes(thing));
}

/** Tables a check may change that the app cannot change back: the server's put-back is their undo. */
const PUT_BACK_BY_SERVER = new Set(['account_interview_settings', 'account_notices', 'interview_sessions', 'onboarding_tracks']);

export interface VerifyChangeRow {
  table: string;
  /** Null: the row is not put back (yet). */
  outcome: string | null;
  /** A write on one of the check's practice objects. */
  practice?: true;
}

export type SaveShortfall = 'change_not_put_back' | 'change_being_put_back' | 'change_left_standing' | 'nothing_saved' | 'save_unclear';

/** A step nobody can name: no screen, no action. The card adds which point it was on. */
export const UNNAMED_STEP = "A step the check couldn't name.";

/**
 * The things a sandbox check is told are a person's, each with our sentence. A tester that leaves one untried because the card says so names it by this word, so the
 * point still reaches a person with the screen and the action.
 */
export const FOR_PERSON = {
  approve: 'Pipeline: approve the item.',
  merge: 'Pipeline: merge the pull request.',
  build: 'Pipeline: start the build.',
  close_reopen: 'Pipeline: close or reopen the item.',
  spend: 'Budget & billing: do the step that spends.',
  repo_settings: 'Repos: change the repository settings.',
  context_rules: 'Repos: save or remove the pin or exclude rule.',
  wallpaper_delete: 'Desktop: delete the wallpaper.',
  roles: 'Roles: change the role.',
  runners: 'Runners: change the runner.',
  memory: 'Memory: decide on or change the memory card.',
  account: 'Account: change the account.',
  connections: 'Developer and connections: change the connection or token.',
  other: UNNAMED_STEP,
} as const;
export type ForPerson = keyof typeof FOR_PERSON;

/**
 * What the server's own record of a run says against a pass, after the put-back: a change that could not be put back or is still being put back, one the check
 * should have undone and the server had to, a passed point that says it saved something, or left it to the server to put back, when the record holds no such thing,
 * or a record that holds changes when no passed point says it saved anything.
 */
export function saveShortfall(changes: readonly VerifyChangeRow[], savedOnServer: number, serverUndo = 0): SaveShortfall | null {
  if (changes.some((c) => c.outcome !== null && c.outcome !== 'undone' && c.outcome !== 'restored')) return 'change_not_put_back';
  if (changes.some((c) => c.outcome === null)) return 'change_being_put_back';
  if (changes.some((c) => c.outcome === 'restored' && !PUT_BACK_BY_SERVER.has(c.table))) return 'change_left_standing';
  // What the app cannot undo: a dismissed notice the server put back, or the practice picture the check deleted.
  const byServer = (c: VerifyChangeRow) => (c.outcome === 'restored' && PUT_BACK_BY_SERVER.has(c.table)) || (c.practice === true && c.table === 'account_wallpapers');
  if (serverUndo > 0 && !changes.some(byServer)) return 'nothing_saved';
  if (changes.length === 0) return savedOnServer > 0 ? 'nothing_saved' : null;
  return savedOnServer === 0 ? 'save_unclear' : null;
}
/** The words for a refused write when its route is none of ours. */
export const PERSON_STEP_FALLBACK = UNNAMED_STEP;

/**
 * One sentence per route a person is likely to be sent to, keyed by `METHOD /api/v1/template`. The words and the template are ours: nothing of a request's path
 * ever reaches the card (a test in @fx/api holds every key to a route of the registry).
 */
export const PERSON_STEP_SENTENCES: ReadonlyMap<string, string> = new Map(
  ([
    ['POST /work-items/{id}/approve', 'Pipeline: approve the item.'],
    ['POST /work-items/{id}/reapprove', 'Pipeline: approve the item again.'],
    ['POST /work-items/{id}/sub-items/{key}/approve', 'Pipeline: approve the sub-item.'],
    ['POST /work-items/{id}/request-changes', 'Pipeline: ask for changes on the item.'],
    ['POST /work-items/{id}/respec', 'Pipeline: write the spec of the item again.'],
    ['POST /work-items/{id}/back-to-discussion', 'Pipeline: send the item back to discussion.'],
    ['POST /work-items/{id}/treat-as-feature', 'Pipeline: treat the item as a feature.'],
    ['POST /work-items/{id}/close', 'Pipeline: close the item.'],
    ['POST /work-items/{id}/reopen', 'Pipeline: reopen the item.'],
    ['POST /work-items/{id}/cancel', 'Pipeline: cancel the item.'],
    ['POST /work-items/{id}/retry-push', 'Pipeline: retry the push for the item.'],
    ['POST /work-items/{id}/open-pr', 'Pipeline: open the pull request of the item.'],
    ['POST /work-items/{id}/remove-from-queue', 'Pipeline: take the item out of the merge queue.'],
    ['POST /work-items/{id}/queue-again', 'Pipeline: put the item in the merge queue again.'],
    ['POST /work-items/{id}/verify-again', 'Pipeline: verify the item again.'],
    ['POST /work-items/{id}/verify-judgement', 'Pipeline: answer the check of the item.'],
    ['POST /work-items/{id}/verify-judgement-bug', 'Pipeline: file a bug from the check of the item.'],
    ['PATCH /work-items/{id}/priority', 'Pipeline: change the priority of the item.'],
    ['PUT /work-items/{id}/context-settings', 'Pipeline: change the context setting of the item.'],
    ['PUT /work-items/{id}/runner-routing', 'Pipeline: change where the item runs.'],
    ['POST /work-items/{id}/corrections', 'Pipeline: add a correction to the item.'],
    ['POST /corrections/{id}/accept', 'Pipeline: accept the correction.'],
    ['POST /corrections/{id}/reject', 'Pipeline: reject the correction.'],
    ['POST /runs/{id}/cancel', 'Pipeline: cancel the run.'],
    ['POST /runs/{id}/retry', 'Pipeline: retry the run.'],
    ['POST /proposals/{id}/approve', 'Pipeline: approve the proposal.'],
    ['POST /proposals/{id}/reject', 'Pipeline: reject the proposal.'],
    ['POST /proposals/{id}/restore', 'Pipeline: restore the proposal.'],
    ['POST /decision-asks/{id}/answer', 'Inbox: answer the question.'],
    ['PUT /context-rules', 'Repos: save the pin or exclude rule.'],
    ['DELETE /context-rules/{id}', 'Repos: remove the pin or exclude rule.'],
    ['PATCH /repos/{id}/settings', 'Repos: change the repository settings.'],
    ['PUT /repos/{id}/context-settings', 'Repos: change the context settings.'],
    ['PUT /repos/{id}/verify-settings', 'Repos: change the verification settings.'],
    ['PUT /repos/{id}/build-concurrency', 'Repos: change how many builds run at once.'],
    ['PUT /repos/{id}/runner-routing', 'Repos: change where this repository runs.'],
    ['PUT /repos/{id}/pairing', 'Repos: pair the repository.'],
    ['DELETE /repos/{id}/pairing', 'Repos: remove the pairing of the repository.'],
    ['PATCH /repos/{id}/roles/{role}', 'Roles: change the role.'],
    ['POST /repos/{id}/decision-settings/dial', 'Repos: change a decision dial.'],
    ['POST /memory/{id}/decide', 'Memory: decide on the memory card.'],
    ['POST /memory/{id}/edit', 'Memory: edit the memory card.'],
    ['POST /memory/{id}/delete', 'Memory: delete the memory card.'],
    ['POST /memory/{id}/restore', 'Memory: restore the memory card.'],
    ['POST /discussions', 'Pipeline: start a discussion.'],
    ['PATCH /discussions/{id}', 'Pipeline: change who can see the discussion.'],
    ['POST /discussions/{id}/comments', 'Pipeline: comment on the discussion.'],
    ['PATCH /comments/{id}', 'Pipeline: edit the comment.'],
    ['DELETE /comments/{id}', 'Pipeline: delete the comment.'],
    ['PATCH /account/settings', 'Account: change the account settings.'],
    ['POST /tokens', 'Developer and connections: create a token.'],
    ['DELETE /tokens/{id}', 'Developer and connections: delete a token.'],
    ['POST /webhook-endpoints', 'Developer and connections: add a webhook.'],
    ['DELETE /webhook-endpoints/{id}', 'Developer and connections: remove a webhook.'],
    ['PUT /model-connection', 'Developer and connections: save the model connection.'],
    ['DELETE /model-connection', 'Developer and connections: remove the model connection.'],
    ['POST /vercel-connection', 'Developer and connections: connect Vercel.'],
    ['DELETE /vercel-connection', 'Developer and connections: disconnect Vercel.'],
    ['PATCH /budgets', 'Budget & billing: change the budgets.'],
    ['PUT /envelopes/{id}', 'Budget & billing: change the spending limit.'],
    ['POST /billing/checkout-session', 'Budget & billing: start the checkout.'],
    ['POST /runners/device/approve', 'Runners: approve the new runner.'],
    ['PUT /account/runner-concurrency', 'Runners: change how many jobs a runner takes.'],
    ['POST /apps/{id}/install', 'Apps: install the app.'],
    ['POST /apps/{id}/uninstall', 'Apps: uninstall the app.'],
    ['POST /interview-sessions', 'Onboarding: start the interview.'],
    ['POST /interview-sessions/{id}/answer', 'Onboarding: answer the interview question.'],
    ['PUT /interview-settings', 'Onboarding: change the interview setting.'],
    ['PUT /onboarding/track', 'Onboarding: choose the track.'],
    ['POST /account/wallpapers/generate', 'Desktop: generate a wallpaper.'],
    ['DELETE /account/wallpapers/{id}', 'Desktop: delete the wallpaper.'],
  ] as const).map(([key, sentence]) => [key.replace(' /', ' /api/v1/'), sentence]),
);

const matches = (template: string, path: string): boolean => new RegExp(`^${template.replace(/\{[^}]+\}/g, '[^/]+')}$`).test(path);

/** A refused write for the person who has to do it: our sentence and our route template, or the fixed words. Nothing of the request's own path is used. */
export function personStepWords(method: string, path: string): string {
  const asked = path.replace(/^\/api\/(?:v1\/)?/, '/api/v1/').replace(/\/$/, '');
  for (const [key, sentence] of PERSON_STEP_SENTENCES) {
    const [verb, template] = key.split(' ') as [string, string];
    if (verb === method && matches(template, asked)) return `${sentence} (${key})`;
  }
  return PERSON_STEP_FALLBACK;
}
