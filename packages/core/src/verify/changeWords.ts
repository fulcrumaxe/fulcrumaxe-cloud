/**
 * D#6: the word list. It only vetoes: a point marked as needing no change goes to a person when its words plainly say a change is made. So it reads for a change
 * being done, not for the word alone: "Closed items are listed" and "the Start button" describe what is shown.
 */

/** The verb, plain or with -s or -ing. Never the participle, which mostly describes what is already there. */
const VERBS = [
  'add(?:s|ing)?', 'delet(?:e|es|ing)', 'remov(?:e|es|ing)', 'creat(?:e|es|ing)', 'renam(?:e|es|ing)', 'edit(?:s|ing)?', 'dismiss(?:es|ing)?', 'exclud(?:e|es|ing)',
  'post(?:s|ing)?', 'repl(?:y|ies|ying)', 'clos(?:e|es|ing)', 're-?open(?:s|ing)?', 'sav(?:e|es|ing)', 'chang(?:e|es|ing)', '(?:un)?pin(?:s|ning)?', 'updat(?:e|es|ing)',
  'set(?:s|ting)?', 'send(?:s|ing)?', 'writ(?:e|es|ing)', 'submit(?:s|ting)?', 'upload(?:s|ing)?', 'approv(?:e|es|ing)', 'reject(?:s|ing)?', 'cancel(?:s|ling)?',
  'merg(?:e|es|ing)', 'archiv(?:e|es|ing)', 'restor(?:e|es|ing)', 'mov(?:e|es|ing)', 'enabl(?:e|es|ing)', 'disabl(?:e|es|ing)', '(?:dis)?connect(?:s|ing)?',
  'invit(?:e|es|ing)', 'revok(?:e|es|ing)', '(?:un)?install(?:s|ing)?', 'rais(?:e|es|ing)', 'mark(?:s|ing)?', '(?:un)?assign(?:s|ing)?', 'toggl(?:e|es|ing)',
  'start(?:s|ing)?', 'paus(?:e|es|ing)', 'resum(?:e|es|ing)', 'resolv(?:e|es|ing)', '(?:un)?link(?:s|ing)?', 'duplicat(?:e|es|ing)', 'accept(?:s|ing)?', 'giv(?:e|es|ing)',
  'undo(?:es|ing)?', 're-?order(?:s|ing)?',
].join('|');
/** Emptying something: a change, except of a search, a filter, a field, a form or a selection. */
const EMPTYING = '(?:clear|reset)(?:s|ting|ing)?';
const EMPTIES_THE_SCREEN = /\b(?:search\w*|filter\w*|unfiltered|fields?|forms?|selections?|selected|select|choose|chosen|choosing|picker|typed?|input|box)\b/i;

const PARTICIPLES =
  'added|deleted|removed|created|renamed|edited|dismissed|excluded|posted|closed|reopened|saved|changed|(?:un)?pinned|updated|sent|written|submitted|uploaded|approved|rejected|cancelled|canceled|merged|archived|restored|moved|enabled|disabled|marked|assigned|toggled|started|paused|resumed|resolved|linked|duplicated|accepted|given|reordered|cleared|reset';

/** What the verb is done to: it follows the verb when the word is a verb and not the name of a thing. */
const OBJECT = '(?:a|an|the|it|its|them|this|that|these|those|one|another|each|every|all|both|two|your|their|his|her|my|new)';
/** Who or what comes before a verb that takes no object here: "can reopen", "a person resolves". */
const ACTOR = "(?:can|cannot|can't|could|may|might|must|will|should|(?:a|the) (?:person|user|owner|admin|member)|someone|you|who)";

const patterns = (verbs: string): RegExp[] => [
  new RegExp(`\\b(?:${verbs})\\s+(?:(?:on|off|up)\\s+)?${OBJECT}\\b`, 'i'),
  new RegExp(`\\b${ACTOR}\\s+(?:(?:then|also|not)\\s+)?(?:${verbs})\\b(?!\\s+(?:button|count|time|date|link|menu)\\b)`, 'i'),
  new RegExp(`\\b(?:press(?:es|ing)?|click(?:s|ing)?|tap(?:s|ping)?)\\s+(?:on\\s+)?(?:the\\s+)?["'“‘]?(?:${verbs})\\b`, 'i'),
];
const PLAIN: readonly RegExp[] = [
  ...patterns(VERBS),
  /\bturn(?:s|ed|ing)?\s+(?:(?:it|them|[\w-]+ [\w-]+|[\w-]+)\s+)?(?:on|off)\b/i,
  /\bleav(?:e|es|ing)\s+(?:a|an|another)\s+(?:comment|note|reply)\b/i,
  new RegExp(`\\b(?:can be|gets?)\\s+(?:${PARTICIPLES})\\b`, 'i'),
  /\b(?:is|are|was|were)\s+(?:added|deleted|removed|created|renamed|edited|posted|saved|sent|updated)\b/i,
  /\b(?:saves|persists?|persisted)\b/i,
  /\bnew\s+(?:comment|note|reply|item|discussion|rule)s?\b[^.;]{0,30}\bappears?\b/i,
];
const EMPTIES: readonly RegExp[] = patterns(EMPTYING);
/** Closing something that is only on the screen changes nothing the app keeps. */
const CLOSES_A_VIEW = /\bclos(?:e|es|ing)\s+(?:(?:the|a|its|this)\s+)?(?:[\w-]+\s+)?(?:dialog|menu|popup|pop-up|tooltip|drawer|overlay|lightbox)\b/gi;
/** Says outright that there is no change. */
const SAYS_NOTHING = /\bnothing (?:is|gets|was) (?:saved|written|sent|changed)\b/gi;

export function plainlyChanges(text: string): boolean {
  const said = text.replace(SAYS_NOTHING, ' ').replace(CLOSES_A_VIEW, ' ');
  return PLAIN.some((p) => p.test(said)) || (!EMPTIES_THE_SCREEN.test(said) && EMPTIES.some((p) => p.test(said)));
}
