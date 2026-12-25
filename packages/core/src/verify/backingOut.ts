/**
 * D#6: a point that only backs out of something (Escape, Keep, Cancel). Where our own record shows that nothing was done, such a point needs no look from a person.
 * The rule is closed: a point is read clause by clause, and EVERY clause has to match one of the forms below from its first word to its last. A list of words that
 * spoil a point would never be complete, so there is none to rely on: whatever is not named here is held, as before.
 */

/** The parts of a page a clause may speak of. */
const PART = '(?:dialog|window|panel|menu|row|question|box)';
/** Buttons named after "to" or "shows": capitalised words only, joined where the sentence said "and" or "/". */
const NAMES = '(?:Q|[A-Z][a-z]+(?:\\+[A-Z][a-z]+)*)';
const PRESS = '(?:press(?:es|ed|ing)?|click(?:s|ed|ing)?|tap(?:s|ped|ping)?)';
const whole = (form: string): RegExp => new RegExp(`^(?:${form})$`);

/** (a) An act on the page. A key, Keep or Cancel backs out; Delete and Remove only ask, and have to be backed out of later. */
const ACT_BACKS_OUT = [whole(`${PRESS} (?:the )?(?:Escape|Esc|escape|Keep|Cancel)(?: key| button)?(?: again)?`), whole(`${PRESS} (?:the )?Keep(?: button)? on (?:a|the) row`)];
const ACT_ASKS = whole(`${PRESS} (?:the )?(?:Delete|Remove)(?: button)?(?: on (?:a|the) row)?`);
const ACT_LOOKS = whole(`(?:reload(?:s|ed|ing)?|open(?:s|ed|ing)?)(?: the)? (?:page|dialog|menu|window|panel|list)|reload(?:s|ed|ing)?|open(?:s|ed|ing)? [A-Z][a-z]+(?: [a-z]+)?(?: dialog)?`);
/** (b) What a part of the page does or shows. A row and a list only say that they are what they were. */
const VIEWS = [
  whole(`(?:the |a |its )?(?:dialog|window|panel|menu|question|box|focus|page|buttons)(?: (?:stays?|stayed|remains?|remained) (?:open|closed)| opens?| closes?| returns?| (?:goes|go) back| (?:is|are) as (?:it was|they were|before)| (?:is|are) unchanged| reads? Q| shows? (?:${NAMES}|(?:the |its )?(?:buttons|dialog|menu|window|panel|box))(?: again)?)`),
  whole(`(?:the |a )?(?:buttons|focus) (?:returns?|goes back|go back) to (?:${NAMES}|the ${PART})`),
  whole(`(?:the |a )?(?:row|list)(?: shows (?:${NAMES}|(?:the )?buttons) again| is as it was| is unchanged| is still there)`),
];
/** (c) The key or the button as the one that acts. Without the subject, only after a clause that pressed it. */
const DOES = `(?:puts the ${PART} back(?: as it was)?|returns (?:it|the ${PART}) to ${NAMES}|closes the ${PART}|leaves the ${PART} (?:open|unchanged)|does not close the ${PART}|does the same(?: as Keep)?|cancels the question)`;
const KEY_DOES = whole(`(?:(?:pressing )?(?:Escape|Esc)|Keep|Cancel) ${DOES}`);
const THEN_DOES = whole(DOES);
/** (d) The one circumstance that may stand with a clause: a row that asks. */
const ASKING = new RegExp(`\\b(?:while|when|with) (?:a|the) ${PART} (?:asks|is asking|asking)\\b`, 'gi');
/** (e) Said of the point as a whole; it never carries a point, since a clause of (a) or (c) that backs out is needed as well. */
const NOTHING_HAPPENED = whole('nothing is (?:deleted|saved|changed)');
/** Words of things the server keeps: no form above has room for them, and they hold a point wherever they stand. */
const SERVER_WORD = /\b(?:runs?|invitations?|exports?|subscriptions?|items?|members?|runners?|names?|text|orders?)\b/i;
/** The words a clause may begin with in a capital; a button's or a key's name keeps its own. */
const SENTENCE_STARTS = /^(?:The|A|Its|With|While|When|Press|Presses|Pressing|Click|Clicks|Clicking|Tap|Open|Opens|Opening|Reload|Reloads|Reloading|Nothing)\b/;

function clausesOf(text: string): string[] {
  const quoted = text
    .replace(/[*`]/g, '')
    .replace(/["“]([^"“”]*)["”]/g, (_all, inside: string) => (/^(?:Escape|Esc|Keep|Cancel|Delete|Remove)$/.test(inside) ? inside : 'Q'))
    .replace(/\b(to|shows?) ([A-Z][a-z]+)(?: and |\s*\/\s*)([A-Z][a-z]+)\b/g, '$1 $2+$3');
  return quoted
    .split(/[,;:.]|\band\b|\bthen\b/)
    .map((clause) => clause.trim().replace(/\s+/g, ' ').replace(ASKING, '').trim().replace(/\s+/g, ' '))
    .filter((clause) => clause !== '')
    .map((clause) => (SENTENCE_STARTS.test(clause) ? clause.charAt(0).toLowerCase() + clause.slice(1) : clause));
}

/**
 * Whether a point only backs out: every clause is a known form, at least one backs out, and what asks first (Delete, Remove) is backed out of by the very next act.
 */
export function onlyBacksOut(text: string): boolean {
  if (SERVER_WORD.test(text)) return false;
  let pressed = false;
  let open = false;
  for (const clause of clausesOf(text)) {
    if (ACT_BACKS_OUT.some((form) => form.test(clause)) || KEY_DOES.test(clause)) {
      pressed = true;
      open = false;
    } else if (ACT_ASKS.test(clause) || ACT_LOOKS.test(clause)) {
      if (open) return false;
      open = ACT_ASKS.test(clause);
    } else if (!(VIEWS.some((form) => form.test(clause)) || NOTHING_HAPPENED.test(clause) || (pressed && THEN_DOES.test(clause)))) return false;
  }
  return pressed && !open;
}
