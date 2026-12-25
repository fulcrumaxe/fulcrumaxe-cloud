/**
 * D#6: a point that only backs out of something (Escape, Keep, Cancel). Where our own record shows that nothing was done, such a point needs no look from a person.
 * The rule is closed: a point is read clause by clause, and EVERY clause has to match one of the forms below from its first word to its last. A list of words that
 * spoil a point would never be complete, so there is none to rely on: whatever is not named here is held, as before.
 */

/** The parts of a page a clause may speak of. */
const PART = '(?:dialog|window|panel|menu|row|question|box)';
/** A dialog, window, panel or menu may be called by its name. */
const NAMED = '(?:(?:Q|[A-Z][a-z]+(?: [a-z]+)?) (?=dialog\\b|window\\b|panel\\b|menu\\b))?';
/** Buttons named after "to" or "shows": capitalised words only, joined where the sentence said "and" or "/". */
const NAMES = '(?:Q|[A-Z][a-z]+(?:\\+[A-Z][a-z]+)*)';
const PRESS = '(?:press(?:es|ed|ing)?|click(?:s|ed|ing)?|tap(?:s|ped|ping)?)';
const ON_ROW = '(?: on (?:a|the|the same) row)?';
const whole = (form: string): RegExp => new RegExp(`^(?:${form})$`);

/** (a) An act on the page. A key, Keep or Cancel backs out; Delete and Remove only ask, and have to be backed out of later. */
const ACT_BACKS_OUT = [whole(`${PRESS} (?:the )?(?:Escape|Esc|escape|Keep|Cancel)(?: key| button)?(?: again)?`), whole(`${PRESS} (?:the )?Keep(?: button)? on (?:a|the|the same) row`)];
const ACT_ASKS = whole(`(?:after )?${PRESS} (?:the )?(?:Delete|Remove)(?: button)?${ON_ROW}`);
const ACT_LOOKS = whole(`(?:reload(?:s|ed|ing)?|open(?:s|ed|ing)?)(?: the)? (?:page|dialog|menu|window|panel|list)|reload(?:s|ed|ing)?|open(?:s|ed|ing)?(?: the)? (?:Q|[A-Z][a-z]+(?: [a-z]+)?)(?: dialog)?`);
/** A pressed Keep or Cancel, and Cancel as the one that acts. "Keep puts the row back" speaks of a row that asks. */
const NEEDS_A_QUESTION = new RegExp(`^(?:${PRESS} (?:the )?(?:Keep|Cancel)\\b|Cancel )`);
/** Opening a dialog, form, menu or question. A page opened by its name is not something to back out of. */
const OPENS = /^open(?:s|ed|ing)?(?:(?: the)? (?:dialog|form|menu|question)| .+ (?:dialog|form|menu|question))$/;
/** (b) What a part of the page does or shows. A row and a list only say that they are what they were. */
const VIEWS = [
  whole(`(?:(?:the |a |its )?${NAMED})?(?:dialog|window|panel|menu|question|box|focus|page|buttons)(?: (?:stays?|stayed|remains?|remained) (?:open|closed)| (?:is|are) still (?:open|closed)| opens?| closes?| returns?| (?:goes|go) back| (?:is|are) as (?:it was|they were|before)| (?:is|are) unchanged| reads? Q| shows? (?:${NAMES}|(?:the |its )?(?:buttons|dialog|menu|window|panel|box))(?: again)?)`),
  whole(`(?:the |a )?question goes away`),
  whole(`(?:the |a )?(?:buttons|focus) (?:returns?|goes back|go back) to (?:${NAMES}|the ${PART})`),
  whole(`(?:the |a )?(?:row|list)(?: shows (?:${NAMES}|(?:(?:the|its) )?buttons) again| shows [A-Z][a-z]+(?:\\+[A-Z][a-z]+)+| is as it was| is unchanged| is still there| (?:is|goes) back(?: as it was)?| returns to ${NAMES})`),
];
/** (c) The key or the button as the one that acts. Without the subject, only after a clause that pressed it. */
const DOES = `(?:(?:puts (?:it|the ${PART}) back(?: as it was)?|restores the row)(?: without closing the ${PART})?|returns (?:it|the ${PART}) to ${NAMES}|closes the ${NAMED}${PART}|(?:leaves|keeps) the ${NAMED}${PART} (?:open|unchanged)|does not close the ${NAMED}${PART}|does the same(?: as Keep)?|cancels the question)`;
const KEY_DOES = whole(`(?:(?:pressing )?(?:(?:a|the) (?:second|next) )?(?:Escape|Esc)|Keep|Cancel) ${DOES}`);
const THEN_DOES = whole(DOES);
/** The same key pressed once more, named by its turn. Only after it was pressed. */
const NEXT_PRESS_DOES = whole(`the (?:second|next) press ${DOES}`);
/** (d) The circumstances that may stand with a clause: a row that asks, */
const ASKING = new RegExp(`\\b(?:(?:while|when|with) (?:a|the) ${PART} (?:asks|is asking|asking)|on (?:a|the) row that asks)\\b`, 'gi');
/** or no row asking, which is nothing a Keep or Cancel could back out of. */
const NOT_ASKING = /\b(?:while|when|with) no (?:row|question) (?:asks|is asking|asking|is open|open)\b/gi;
/** (e) Said of the point as a whole; it never carries a point, since a clause of (a) or (c) that backs out is needed as well. */
const NOTHING_HAPPENED = whole('nothing is (?:deleted|saved|changed)');
/** Words of things the server keeps: no form above has room for them, and they hold a point wherever they stand. */
const SERVER_WORD = /\b(?:runs?|invitations?|exports?|subscriptions?|items?|members?|runners?|names?|text|orders?)\b/i;
/** The words a clause may begin with in a capital; a button's or a key's name keeps its own. */
const SENTENCE_STARTS = /^(?:The|A|Its|With|While|When|After|Otherwise|Press|Presses|Pressing|Click|Clicks|Clicking|Tap|Open|Opens|Opening|Reload|Reloads|Reloading|Nothing)\b/;

/** The clauses of a point, each as the forms read it and as it can be shown to a person. */
function clausesOf(text: string): { read: string; shown: string }[] {
  const names: string[] = [];
  const quoted = text
    .replace(/[*`]/g, '')
    .replace(/["“]([^"“”]*)["”]/g, (_all, inside: string) => {
      if (/^(?:Escape|Esc|Keep|Cancel|Delete|Remove)$/.test(inside)) return inside;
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
      const lower = SENTENCE_STARTS.test(bare) ? bare.charAt(0).toLowerCase() + bare.slice(1) : bare;
      return { read: lower.replace(/^otherwise\b */, ''), shown };
    })
    .filter((clause) => clause.read !== '');
}

/**
 * A point only backs out when every clause is a known form, at least one backs out, and what asks first (Delete, Remove) is backed out of by the very next act.
 * `unread` is the first clause that no form reads, or that may not stand where it does; `backsOut` says whether any clause backs out of something at all.
 */
function reading(text: string): { ok: boolean; backsOut: boolean; unread?: string } {
  const clauses = clausesOf(text);
  const backsOut = clauses.some(({ read }) => ACT_BACKS_OUT.some((form) => form.test(read)) || KEY_DOES.test(read));
  const server = clauses.find(({ shown }) => SERVER_WORD.test(shown));
  if (server !== undefined || SERVER_WORD.test(text)) return { ok: false, backsOut, ...(server === undefined ? {} : { unread: server.shown }) };
  let pressed = false;
  let open = false;
  // Some buttons labelled Cancel send a change (a server's stop or start), so a pressed Keep or Cancel backs out only of what the point says asked or was opened.
  let asked = text.search(ASKING) !== -1;
  for (const { read, shown } of clauses) {
    const no = { ok: false, backsOut, unread: shown };
    if (ACT_BACKS_OUT.some((form) => form.test(read)) || KEY_DOES.test(read)) {
      if (!asked && NEEDS_A_QUESTION.test(read)) return no;
      pressed = true;
      open = false;
    } else if (ACT_ASKS.test(read) || ACT_LOOKS.test(read)) {
      if (open) return no;
      open = ACT_ASKS.test(read);
      asked ||= open || OPENS.test(read);
    } else if (!(VIEWS.some((form) => form.test(read)) || NOTHING_HAPPENED.test(read) || (pressed && (THEN_DOES.test(read) || NEXT_PRESS_DOES.test(read))))) return no;
  }
  return { ok: pressed && !open, backsOut };
}

/** Whether a point only backs out. */
export const onlyBacksOut = (text: string): boolean => reading(text).ok;

/** For a point that speaks of backing out and is not read as only that: the clause that stopped it, or null. */
export function unreadClause(text: string): string | null {
  const { ok, backsOut, unread } = reading(text);
  return ok || !backsOut ? null : (unread ?? null);
}
