/**
 * D#6: a point that only backs out of something (Escape, Keep, Cancel). Where our own record shows that nothing was done, such a point needs no look from a person.
 * The rule is closed: a point is read clause by clause, and EVERY clause has to match one of the forms below from its first word to its last. A list of words that
 * spoil a point would never be complete, so there is none to rely on: whatever is not named here is held, as before.
 *
 * A point is read twice at most: by the first forms alone, and, where those do not read it, with the further forms for the screen too. A form is `closed` where it
 * can only say what is written in it, and `open` where it has a slot that takes a name, a label or a quoted text. A point that needs the further forms may not fill
 * any slot: "the page shows Halted" tells of a change that no list of forms can judge.
 */

/** The parts of a page a clause may speak of. */
const PART = '(?:dialog|window|panel|menu|row|question|box)';
/** A dialog, window, panel or menu may be called by its name. */
const NAMED = '(?:(?:Q|[A-Z][a-z]+(?: [a-z]+)?) (?=dialog\\b|window\\b|panel\\b|menu\\b))?';
/** Buttons named after "to" or "shows": capitalised words only, joined where the sentence said "and" or "/". */
const NAMES = '(?:Q|[A-Z][a-z]+(?:\\+[A-Z][a-z]+)*)';
const PRESS = '(?:press(?:es|ed|ing)?|click(?:s|ed|ing)?|tap(?:s|ped|ping)?)';
const ON_ROW = '(?: on (?:a|the|the same) row)?';
/** What a slot takes: a quoted text, or a capitalised word that is not a key or a button of these forms. */
const FILLS_A_SLOT = /\bQ\b|\b(?!(?:Escape|Esc|Delete|Remove|Keep|Cancel|Apply|No)\b)[A-Z]/;
/**
 * The same names standing IN a slot fill it: after "shows", "reads" or "to" (one name; the two joined are the row's own buttons), or naming a dialog, window, panel
 * or menu ("the Cancel everything dialog").
 */
const BUTTON_IN_A_SLOT = /\b(?:shows?|reads?|to) (?:the |its )?(?:Escape|Esc|Delete|Remove|Keep|Cancel|Apply|No)\b(?![+])|\b(?:Escape|Esc|Delete|Remove|Keep|Cancel|Apply|No)(?: (?!closes\b|keeps\b|leaves\b|opens\b|the\b|a\b)[a-z]+)? (?=(?:dialog|window|panel|menu)\b)/;

export interface Form {
  source: string;
  slot: 'closed' | 'open';
  test(read: string): boolean;
}
const form = (source: string, slot: Form['slot']): Form => {
  const whole = new RegExp(`^(?:${source})$`);
  return { source, slot, test: (read) => whole.test(read) };
};
const closed = (source: string): Form => form(source, 'closed');
const open = (source: string): Form => form(source, 'open');

/** (a) An act on the page. A key, Keep or Cancel backs out; Delete and Remove only ask, and have to be backed out of later. */
const ACT_BACKS_OUT = [closed(`${PRESS} (?:the )?(?:Escape|Esc|escape|Keep|Cancel)(?: key| button)?(?: again)?`), closed(`${PRESS} (?:the )?Keep(?: button)? on (?:a|the|the same) row`)];
const ACT_ASKS = closed(`(?:after )?${PRESS} (?:the )?(?:Delete|Remove)(?: button)?${ON_ROW}`);
const ACT_LOOKS = open(`(?:reload(?:s|ed|ing)?|open(?:s|ed|ing)?)(?: the)? (?:page|dialog|menu|window|panel|list)|reload(?:s|ed|ing)?|open(?:s|ed|ing)?(?: the)? (?:Q|[A-Z][a-z]+(?: [a-z]+)?)(?: dialog)?`);
/** A pressed Keep or Cancel, and Cancel as the one that acts. "Keep puts the row back" speaks of a row that asks. */
const NEEDS_A_QUESTION = new RegExp(`^(?:${PRESS} (?:the )?(?:Keep|Cancel|No)\\b|click(?:s|ed|ing)? (?:outside|elsewhere)|Cancel )`);
/** Opening a dialog, form, menu or question. A page opened by its name is not something to back out of. */
const OPENS = /^open(?:s|ed|ing)?(?:(?: the)? (?:dialog|form|menu|question)| .+ (?:dialog|form|menu|question))$/;
/** (b) What a part of the page does or shows. A row and a list only say that they are what they were. */
const VIEWS = [
  open(`(?:(?:the |a |its )?${NAMED})?(?:dialog|window|panel|menu|question|box|focus|page|buttons)(?: (?:stays?|stayed|remains?|remained) (?:open|closed)| (?:is|are) still (?:open|closed)| opens?| closes?| returns?| (?:goes|go) back| (?:is|are) as (?:it was|they were|before)| (?:is|are) unchanged| reads? Q| shows? (?:${NAMES}|(?:the |its )?(?:buttons|dialog|menu|window|panel|box))(?: again)?)`),
  closed(`(?:the |a )?question goes away`),
  open(`(?:the |a )?(?:buttons|focus) (?:returns?|goes back|go back) to (?:${NAMES}|the ${PART})`),
  open(`(?:the |a )?(?:row|list)(?: shows (?:${NAMES}|(?:(?:the|its) )?buttons) again| shows [A-Z][a-z]+(?:\\+[A-Z][a-z]+)+| is as it was| is unchanged| is still there| (?:is|goes) back(?: as it was)?| returns to ${NAMES})`),
];
/** (c) The key or the button as the one that acts. Without the subject, only after a clause that pressed it. */
const DOES = `(?:(?:puts (?:it|the ${PART}) back(?: as it was)?|restores the row)(?: without closing the ${PART})?|returns (?:it|the ${PART}) to ${NAMES}|closes the ${NAMED}${PART}|(?:leaves|keeps) the ${NAMED}${PART} (?:open|unchanged)|does not close the ${NAMED}${PART}|does the same(?: as Keep)?|cancels the question)`;
const KEY_DOES = open(`(?:(?:pressing )?(?:(?:a|the) (?:second|next) )?(?:Escape|Esc)|Keep|Cancel) ${DOES}`);
const THEN_DOES = open(DOES);
/** The same key pressed once more, named by its turn. Only after it was pressed. */
const NEXT_PRESS_DOES = open(`the (?:second|next) press ${DOES}`);
/** (d) The circumstances that may stand with a clause: a row that asks, */
const ASKING = new RegExp(`\\b(?:(?:while|when|with) (?:a|the) ${PART} (?:asks|is asking|asking)|on (?:a|the) row that asks)\\b`, 'gi');
/** or no row asking, which is nothing a Keep or Cancel could back out of. */
const NOT_ASKING = /\b(?:while|when|with) no (?:row|question) (?:asks|is asking|asking|is open|open)\b/gi;
/** (e) Said of the point as a whole; it never carries a point, since a clause of (a) or (c) that backs out is needed as well. */
const NOTHING_HAPPENED = closed('nothing is (?:deleted|saved|changed)');

/*
 * The screen's further forms. Each is a whole clause like those above: a clause with anything more in it matches none of them.
 */
const TURN = '(?:first|second|next)';
const SCREEN_THING = '(?:row|wallpaper)';
const AS_WELL = `(?: (?:without|instead of) closing the (?:dialog|menu)| without (?:deleting|removing) (?:the|a|any|that) ${SCREEN_THING})?`;
const MORE_DOES = `(?:only )?(?:(?:takes back (?:only )?(?:the|that) question(?: on (?:a|the) row)?|takes (?:it|that) back|brings (?:it|the row) back|reverts the row to its buttons|puts the row back|restores the row|resets the row|removes the question|closes the question(?: first)?|cancels the (?:question|delete)|cancels deleting|dismisses the (?:question|confirmation)|keeps the ${SCREEN_THING}|keeps you in the dialog|leaves the dialog open|closes the dialog(?: second)?)${AS_WELL}|does not close(?: the dialog)?)`;
const MORE_SUBJECT = `(?:(?:pressing )?(?:(?:a|the) ${TURN} )?(?:Escape|Esc)(?: once| again| on the (?:asking )?row)?)`;
const MORE_KEY_DOES = [
  closed(`${MORE_SUBJECT} ${MORE_DOES}`),
  closed('(?:(?:a|the) (?:second|next) (?:Escape|Esc)|pressing it twice|(?:Escape|Esc) again) closes (?:it|the dialog)'),
  // The row's two buttons come back. The names are written out: no other text fits.
  closed(`${MORE_SUBJECT} puts (?:that|the) row back to Apply\\+Delete`),
  closed(`${MORE_SUBJECT} still closes the dialog`),
];
/** Without the key, only after it was pressed: what it does next, or what the press once more does. */
const MORE_THEN_DOES = closed(`(?:${MORE_DOES}|(?:a|the) (?:second|next)(?: one| press)? (?:closes (?:it|the dialog)|${MORE_DOES})|not the dialog|pressing it twice closes it)`);
/** A result that says by which key it came about. The buttons are named here: no other word fits. */
const A_BUTTON = '(?:Apply|Delete|Remove|Keep|Cancel)';
const BY_THE_KEY = closed(`(?:the row (?:(?:goes back|returns) to ${A_BUTTON}(?:\\+${A_BUTTON})*|stays in the list)|the ${SCREEN_THING} is still (?:there|listed)) (?:on the first|after) (?:Escape|Esc)`);
const MORE_ACT_BACKS_OUT = [
  closed(`${PRESS} (?:the )?(?:Escape|Esc)(?: key)? on the (?:asking )?row`),
  closed(`${PRESS} (?:the )?No(?: button)?`),
  closed('click(?:s|ed|ing)? (?:outside(?: the (?:dialog|menu|panel|row|question))?|elsewhere)'),
];
const MORE_ACT_ASKS = closed('(?:after )?(?:(?:Delete|Remove) is (?:pressed|clicked)|(?:Delete|Remove) asks first)');
const NOTHING_REMOVED = closed('nothing is removed');
const MORE_VIEWS = [
  closed('(?:the |a )?question (?:is gone|disappears)'),
  closed('(?:the )?(?:row|dialog) is (?:still )?(?:listed|there|shown|open)'),
  closed(`(?:the )?${SCREEN_THING} is (?:still (?:there|listed)|not (?:removed|deleted))`),
  closed('(?:the )?(?:row|list) is as before|(?:the )?row as it was|(?:the )?dialog (?:stays|remains|is not closed|does not close)'),
  closed('(?:the )?focus (?:stays|remains) (?:in the dialog|on the row)|(?:the )?focus returns to (?:the )?(?:Delete button|row)'),
  closed(`no ${SCREEN_THING} is (?:deleted|removed)`),
];
/** A question that is only described, after the press that asks it. */
const QUESTION_SHOWN = closed(`(?:(?:a|the) (?:confirmation )?question|it) (?:asks(?: (?:whether|if) to (?:delete|remove) (?:it|the ${SCREEN_THING}))?|appears|names the ${SCREEN_THING})`);
/** What may stand beside a question that nobody answers. */
const UNANSWERED = closed(`(?:the )?${SCREEN_THING} is (?:still )?(?:there|listed)|nothing is (?:deleted|removed)`);
/** Closing a window or panel counts only where the point says what that leaves: that it is gone. It backs out of no question. */
const CLOSES_A_WINDOW = closed('(?:close(?:s|d)?|closing) the (?:window|panel)');
const WINDOW_GONE = closed('(?:the )?desktop is shown|(?:the )?(?:window|panel) (?:is gone|closes|is closed)');
/** A Cancel nothing asked for counts only where the point says nothing changed. */
const PRESSES_CANCEL = closed(`${PRESS} (?:the )?Cancel(?: button)?`);
const CANCEL_LEFT_IT = closed('(?:the )?row is (?:still )?listed|(?:the )?old name is shown');

/** Every form there is, for the test that holds each to its mark. */
export const FORMS: readonly Form[] = [
  ...ACT_BACKS_OUT, ACT_ASKS, ACT_LOOKS, ...VIEWS, KEY_DOES, THEN_DOES, NEXT_PRESS_DOES, NOTHING_HAPPENED, ...MORE_KEY_DOES, MORE_THEN_DOES, BY_THE_KEY,
  ...MORE_ACT_BACKS_OUT, MORE_ACT_ASKS, NOTHING_REMOVED, ...MORE_VIEWS, QUESTION_SHOWN, UNANSWERED, CLOSES_A_WINDOW, WINDOW_GONE, PRESSES_CANCEL, CANCEL_LEFT_IT,
];

/** The two further screen forms with a word the server list knows. */
const SCREEN_PHRASES = /\b(?:the old name is shown|question names the (?:row|wallpaper))\b/gi;
/** Words of things the server keeps: no form above has room for them, and they hold a point wherever they stand. */
const SERVER_WORD = /\b(?:runs?|invitations?|exports?|subscriptions?|items?|members?|runners?|names?|text|orders?)\b/i;
/** The words a clause may begin with in a capital; a button's or a key's name keeps its own. */
const SENTENCE_STARTS = /^(?:The|A|Its|With|While|When|After|Otherwise|Press|Presses|Pressing|Click|Clicks|Clicking|Tap|Open|Opens|Opening|Reload|Reloads|Reloading|Nothing)\b/;
const MORE_SENTENCE_STARTS = /^(?:Focus|No (?=row|wallpaper)|Only|Not|Question|Close|Closes|Closing|It)\b/;

/** The clauses of a point, each as the forms read it and as it can be shown to a person. */
function clausesOf(text: string, more: boolean): { read: string; shown: string }[] {
  const names: string[] = [];
  const quoted = text
    .replace(/[*`]/g, '')
    .replace(/["“]([^"“”]*)["”]/g, (_all, inside: string) => {
      if (/^(?:Escape|Esc|Keep|Cancel|Delete|Remove)$/.test(inside) || (more && inside === 'Apply')) return inside;
      names.push(inside);
      return 'Q';
    })
    .replace(/\b(to|shows?) ([A-Z][a-z]+)(?: and |\s*\/\s*)([A-Z][a-z]+)\b/g, '$1 $2+$3');
  return quoted
    .split(/[,;:.]|\band\b|\bthen\b/)
    .map((clause) => clause.trim().replace(/\s+/g, ' '))
    .filter((clause) => clause !== '')
    .map((clause) => {
      const shown = clause.replace(/\bQ\b/g, () => `"${names.shift() ?? ''}"`).replace(/\+/g, ' and ');
      const bare = clause.replace(ASKING, '').replace(NOT_ASKING, '').trim().replace(/\s+/g, ' ');
      const starts = SENTENCE_STARTS.test(bare) || (more && MORE_SENTENCE_STARTS.test(bare));
      const lower = starts ? bare.charAt(0).toLowerCase() + bare.slice(1) : bare;
      return { read: lower.replace(/^otherwise\b */, ''), shown };
    })
    .filter((clause) => clause.read !== '');
}

/**
 * A point only backs out when every clause is a known form, at least one backs out, and what asks first (Delete, Remove) is backed out of by the very next act, or
 * (with `more`) is a question that is only described. `unread` is the first clause that no form reads, or that may not stand where it does; `backsOut` says whether
 * any clause backs out of something at all.
 */
function reading(text: string, more: boolean): { ok: boolean; backsOut: boolean; unread?: string } {
  const clauses = clausesOf(text, more);
  // With the further forms, a form with a slot reads only a clause that leaves the slot empty.
  const is = (one: Form, read: string): boolean => one.test(read) && !(more && one.slot === 'open' && (FILLS_A_SLOT.test(read) || BUTTON_IN_A_SLOT.test(read)));
  const any = (forms: readonly Form[], read: string): boolean => forms.some((one) => is(one, read));
  const further = (forms: readonly Form[], read: string): boolean => more && any(forms, read);
  const has = (one: Form): boolean => clauses.some(({ read }) => further([one], read));
  const windowGone = has(WINDOW_GONE);
  const cancelLeftIt = has(CANCEL_LEFT_IT);
  const actsBack = (read: string): boolean =>
    any(ACT_BACKS_OUT, read) || is(KEY_DOES, read) || further([...MORE_ACT_BACKS_OUT, ...MORE_KEY_DOES, BY_THE_KEY], read) || (windowGone && is(CLOSES_A_WINDOW, read));
  const backsOut = clauses.some(({ read }) => actsBack(read));
  const serverWord = (words: string): boolean => SERVER_WORD.test(more ? words.replace(SCREEN_PHRASES, ' ') : words);
  const server = clauses.find(({ shown }) => serverWord(shown));
  if (server !== undefined || serverWord(text)) return { ok: false, backsOut, ...(server === undefined ? {} : { unread: server.shown }) };
  let pressed = false;
  let asks = false;
  // A question that the point describes and nobody answers. `strayed`: something was said of the screen that only an answer would bring.
  let questioned = false;
  let strayed = false;
  // Some buttons labelled Cancel send a change (a server's stop or start), so a pressed Keep or Cancel backs out only of what the point says asked or was opened.
  let asked = text.search(ASKING) !== -1;
  for (const { read, shown } of clauses) {
    const no = { ok: false, backsOut, unread: shown };
    if (actsBack(read)) {
      if (!asked && NEEDS_A_QUESTION.test(read) && !(cancelLeftIt && is(PRESSES_CANCEL, read))) return no;
      // What strayed between a Delete and this stays strayed, and closing a window is no answer to a question.
      if (more && asks && (strayed || is(CLOSES_A_WINDOW, read))) return no;
      pressed = true;
      asks = false;
    } else if (is(ACT_ASKS, read) || further([MORE_ACT_ASKS], read) || is(ACT_LOOKS, read)) {
      if (asks) return no;
      asks = is(ACT_ASKS, read) || further([MORE_ACT_ASKS], read);
      questioned = more && /asks first$/.test(read);
      strayed = false;
      asked ||= asks || OPENS.test(read);
    } else if (asks && further([QUESTION_SHOWN], read)) {
      questioned = true;
    } else if (
      any(VIEWS, read) || is(NOTHING_HAPPENED, read) || (pressed && (is(THEN_DOES, read) || is(NEXT_PRESS_DOES, read))) ||
      further([NOTHING_REMOVED, ...MORE_VIEWS, WINDOW_GONE, CANCEL_LEFT_IT], read) || (pressed && further([MORE_THEN_DOES], read))
    ) {
      strayed ||= asks && !is(UNANSWERED, read);
    } else return no;
  }
  return { ok: asks ? questioned && !strayed : pressed, backsOut };
}

/** The first reading, or else the one with the further forms. */
function eitherReading(text: string): { ok: boolean; backsOut: boolean; unread?: string } {
  const first = reading(text, false);
  if (first.ok) return first;
  const second = reading(text, true);
  // The further forms read more clauses, so where neither reading passes, theirs names the clause nobody reads; the first speaks only when theirs names none.
  return second.ok || second.unread !== undefined ? second : first;
}

/** Whether a point only backs out by the first forms alone. */
export const onlyBacksOutByFirstForms = (text: string): boolean => reading(text, false).ok;

/** Whether a point only backs out. */
export const onlyBacksOut = (text: string): boolean => eitherReading(text).ok;

/** For a point that speaks of backing out and is not read as only that: the clause that stopped it, or null. */
export function unreadClause(text: string): string | null {
  const { ok, backsOut, unread } = eitherReading(text);
  // A point that names a key or a button for backing out speaks of it, though no clause was read as one.
  return ok || !(backsOut || /\b(?:Escape|Esc|Cancel|Keep)\b/.test(text)) ? null : (unread ?? null);
}
