/**
 * D#6: the billing page is closed to the sandbox's sign-in (prompt.ts `BILLING_LINE`), so a point that has to be looked at there goes to a person before anything is
 * spent on it. Matched by a fixed list of our own against the point's words from our Spec and its start app, never against anything a page or a model says. A point
 * that only mentions billing and is checked elsewhere stays with the check.
 */
const START = 'budget-billing';
/** The page's names: its window title, or "billing" said as a page. */
const PAGE = String.raw`(?:budget\s*(?:&|and)\s*billing|billing(?=\s+(?:page|app|screen|window)\b))`;
/** A thing that only leads to the page is seen where it stands. */
const NOT_A_POINTER = String.raw`(?!\s*(?:link|button|entry|item|icon|option|menu|shortcut)\b)`;
const AS_THE_PLACE: readonly RegExp[] = [
  // "open Budget & Billing", "on the billing page", "the totals of Budget & Billing"
  new RegExp(String.raw`(?<!\b(?:without|not)\s)\b(?:open(?:s|ed|ing)?|go(?:es|ing)?\s+to|visit(?:s|ed|ing)?|click(?:s|ing)?(?:\s+on)?|press(?:es|ing)?|tap(?:s|ping)?(?:\s+on)?|in|on|inside|under|within|(?:section|totals?|list|page|tab|line)\s+of)\s+(?:the\s+)?["'“‘]?${PAGE}${NOT_A_POINTER}`, 'i'),
  // "Budget & Billing's month line reads"
  new RegExp(String.raw`${PAGE}(?:\s+(?:app|page|screen|window))?["”]?['’]s${NOT_A_POINTER}\b`, 'i'),
  // "Budget & Billing lists that breakdown"
  new RegExp(String.raw`${PAGE}(?:\s+(?:app|page|screen|window))?["'”’]?\s+(?:(?:now|also|then|still|already|correctly)\s+)?(?:shows|lists|reads|says|displays|has|contains|includes|gets|offers)\b`, 'i'),
];
/** Words in double quotes are what something says, not where to look; a quoted page name is still the page. */
const QUOTED = /["“]([^"“”]*)["”]/g;
const JUST_THE_PAGE = new RegExp(String.raw`^\s*${PAGE}(?:\s+(?:page|app|screen|window))?\s*$`, 'i');

export function needsBillingPage(text: string, start?: string): boolean {
  const said = text.replace(QUOTED, (quoted, words: string) => (JUST_THE_PAGE.test(words) ? quoted : ' '));
  return start === START || AS_THE_PLACE.some((place) => place.test(said));
}
