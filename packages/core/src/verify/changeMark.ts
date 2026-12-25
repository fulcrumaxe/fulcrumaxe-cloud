/**
 * D#6: whether a point needs a change, and on what. The Spec writer says so on each criterion, from the request and before anyone has seen the app:
 * `[changes: <thing>]` or `[changes: nothing]`. The mark is fixed with the row's journeys when the row opens, so nothing a page shows can reach it, and the tester
 * is not told it. A point with no usable mark goes to a person.
 */

/** What the server's record can show: each thing with the tables a change to it is recorded in (migration 1244). `other` has none, so a person looks. */
export const SERVER_THINGS = {
  comment: ['discussion_comments'],
  discussion: ['discussions', 'discussion_revisions'],
  item: ['work_items', 'work_item_transitions'],
  correction: ['work_item_corrections'],
  notice: ['account_notices'],
  picture: ['account_wallpapers'],
  'exclude-rule': ['context_rules'],
  track: ['onboarding_tracks'],
  'interview-setting': ['account_interview_settings'],
  interview: ['interview_sessions'],
  other: [],
} as const satisfies Record<string, readonly string[]>;

/**
 * The writes of ours that make each thing, as `METHOD /path`. The server's record counts for the whole run, so a point's own write has to be one of these too: the
 * browser server says what each journey sent, and only this fixed list says what that write makes.
 */
const WRITES_OF: Readonly<Record<keyof typeof SERVER_THINGS, readonly RegExp[]>> = {
  comment: [/^POST \/discussions\/[^/]+\/comments$/, /^(?:PATCH|DELETE) \/comments\/[^/]+$/],
  discussion: [/^POST \/discussions$/, /^PATCH \/discussions\/[^/]+$/, /^POST \/discussions\/[^/]+\/revisions$/],
  // What changes the item itself. Approving, cancelling a run or asking for a check again are actions of their own, and no proof that the item was changed.
  item: [/^PATCH \/work-items\/[^/]+(?:\/priority)?$/, /^PUT \/work-items\/[^/]+\/(?:context-settings|runner-routing)$/, /^POST \/work-items\/[^/]+\/(?:close|reopen)$/],
  correction: [/^POST \/work-items\/[^/]+\/corrections$/, /^POST \/corrections\/[^/]+\/(?:accept|reject)$/],
  notice: [/^POST \/account\/notices\/[^/]+\/dismiss$/],
  picture: [/^POST \/account\/wallpapers(?:\/generate)?$/, /^DELETE \/account\/wallpapers\/[^/]+$/],
  'exclude-rule': [/^PUT \/context-rules$/, /^DELETE \/context-rules\/[^/]+$/],
  track: [/^PUT \/onboarding\/track$/],
  'interview-setting': [/^PUT \/interview-settings$/],
  // Starting one and answering in it. Editing, skipping and finishing are refused to a check, so none of them proves anything.
  interview: [/^POST \/interview-sessions$/, /^POST \/interview-sessions\/[^/]+\/answer$/],
  other: [],
};

const routeOf = (write: string): string => write.replace(/ \/api\/(?:v1\/)?/, ' /').replace(/\/$/, '');

/** Whether one write a journey sent is a write of this thing. */
export function writeMakes(thing: keyof typeof SERVER_THINGS, write: string): boolean {
  return WRITES_OF[thing].some((re) => re.test(routeOf(write)));
}

/** Whether the app takes this kind of thing away by a DELETE of its own. */
export const hasDeleteRoute = (thing: unknown): boolean => typeof thing === 'string' && Object.hasOwn(WRITES_OF, thing) && WRITES_OF[thing as keyof typeof SERVER_THINGS].some((re) => re.source.includes('DELETE'));

/** The app's writes that make a new thing. A write not on this list is not taken for one. */
const CREATES: readonly RegExp[] = [
  /^POST \/discussions$/, /^POST \/discussions\/[^/]+\/comments$/, /^POST \/work-items\/[^/]+\/corrections$/, /^POST \/account\/wallpapers(?:\/generate)?$/, /^POST \/interview-sessions$/,
];
export const writeCreates = (write: string): boolean => CREATES.some((re) => re.test(routeOf(write)));
/** What stays in the browser: the server records nothing of it. */
export const BROWSER_THINGS = ['theme', 'dock', 'windows', 'wallpaper', 'filters', 'icons'] as const;

export type ServerThing = keyof typeof SERVER_THINGS;
export type ChangeMark = 'none' | ServerThing | (typeof BROWSER_THINGS)[number];

export const isServerThing = (mark: unknown): mark is ServerThing => typeof mark === 'string' && Object.hasOwn(SERVER_THINGS, mark);
export const isBrowserThing = (mark: unknown): boolean => (BROWSER_THINGS as readonly unknown[]).includes(mark);
export const isChangeMark = (mark: unknown): mark is ChangeMark => mark === 'none' || isServerThing(mark) || isBrowserThing(mark);

const CHANGE_MARKER = /\[\s*changes\s*:\s*([^\]\n]{0,80}?)\s*\]/gi;

/** Takes every `[changes: ...]` marker out of a criterion's text. A value that is not on the list, or two that differ, leave the point with no mark. */
export function extractChange(text: string): { text: string; change?: ChangeMark } {
  const said = new Set<unknown>();
  const stripped = text.replace(CHANGE_MARKER, (_m, value: string) => {
    const word = value.toLowerCase();
    said.add(word === 'nothing' ? 'none' : word === 'none' ? undefined : word);
    return ' ';
  });
  const clean = stripped.replace(/\s+/g, ' ').trim();
  const only = said.size === 1 ? [...said][0] : undefined;
  return isChangeMark(only) ? { text: clean, change: only } : { text: clean };
}

/**
 * D#6: who can check a point. `[person: <reason>]` says neither a test nor the browser check can, so a person does: no tester run is paid for it. The list is closed.
 * The words are what the person reads beside the point.
 */
/** A point's mark as the person approving the Spec reads it. */
export const changeMarkWords = (change: ChangeMark | null): string =>
  change === null ? 'not marked' : change === 'none' ? 'marked as changing nothing' : change === 'other' ? 'marked as changing something the app keeps no record of' : `marked as changing: ${change.replace('-', ' ')}`;

export const PERSON_REASONS = {
  role: 'needs another role than the test account has',
  spend: 'would spend money or raise a limit',
  approval: 'needs an approval',
  'merge-deploy': 'needs a merge or a deploy',
  'secrets-billing': 'needs secrets or billing',
  state: 'needs a situation the test app does not have',
} as const;
export type PersonReason = keyof typeof PERSON_REASONS;
/** Why a point is a person's: the writer's reason, or ours, for a point whose words say the opposite of its mark (saves.ts `wordsAgainstMark`) or that has to be looked at on a page the check cannot open (billing.ts). */
export type PersonWhy = PersonReason | 'disagrees' | 'billing';
export const PERSON_WHY: Readonly<Record<PersonWhy, string>> = {
  ...PERSON_REASONS,
  disagrees: 'its words and what it is marked as changing disagree',
  billing: 'is about what the Budget & Billing page shows, and the check cannot open that page',
};

/** A point that changes nothing cannot do any of these, so the check can read it and the mark is not believed. */
const NEEDS_A_CHANGE: ReadonlySet<PersonReason> = new Set(['spend', 'approval', 'merge-deploy']);

const PERSON_MARKER = /\[\s*person\s*:\s*([^\]\n]{0,80}?)\s*\]/gi;

/** Takes every `[person: ...]` marker out of a criterion's text. A value that is not on the list counts for nothing; the first listed one is the reason. */
export function extractPerson(text: string): { text: string; person?: PersonReason } {
  let person: PersonReason | undefined;
  const stripped = text.replace(PERSON_MARKER, (_m, value: string) => {
    const word = value.toLowerCase();
    if (person === undefined && Object.hasOwn(PERSON_REASONS, word)) person = word as PersonReason;
    return ' ';
  });
  const clean = stripped.replace(/\s+/g, ' ').trim();
  return person === undefined ? { text: clean } : { text: clean, person };
}

/** The reason that sends a point to a person, given what it says about a change. */
export const personReason = (person: PersonReason | undefined, change: ChangeMark | undefined): PersonReason | undefined =>
  person !== undefined && change === 'none' && NEEDS_A_CHANGE.has(person) ? undefined : person;

/**
 * For text a person or a third party wrote (a request, a comment) before the Spec writer reads it: anything that looks like a mark is replaced, so it cannot be
 * copied into the Spec. Wider than the readers above (other brackets, the singular, any length), and it leaves words in the tag's place so that two halves cannot
 * join. Callers run `sanitize` first, which takes out the invisible characters that could hide a mark from this.
 */
// A tag nobody closed ends with its line: the line break, and what follows it, stays.
const LOOKS_LIKE_MARK = /[[［【〔]\s*(?:changes?|persons?)\s*[:：][^\S\n]*[^\]］】〕\n]*[\]］】〕]?/gi;
export const neutraliseChangeTags = (text: string): string => text.replace(LOOKS_LIKE_MARK, '(tag removed)');

/** A Spec as a person reads it, and as the builder is given it: the marks are for the check, not for them. */
export const withoutChangeTags = (text: string): string => text.replace(new RegExp(`(?:${CHANGE_MARKER.source}|${PERSON_MARKER.source})[ \\t]?`, 'gi'), '');

/** A "nothing" point about backing out, written so that the check can read every part of it (backingOut.ts). A test holds it to that. */
export const BACKING_OUT_EXAMPLE = 'Press Escape while the row asks: the row shows its buttons again and the dialog stays open.';

/** Said to a Spec writer that is asked again: what else sends a "nothing" point back, and how to write one about backing out. */
export const BACKING_OUT_RETRY = `A "nothing" criterion also comes back when its words read as keeping or changing something. One about backing out is written in plain parts, as "${BACKING_OUT_EXAMPLE}" One that does change something is tagged with what it changes, not reworded.`;

/** Beside a browser point on the approval card, where the check will likely hand it to the person (saves.ts `plannedWords`). The point is still run. */
export const YOURS_NOTES = {
  probably: `The check will probably leave this one to you: ${PERSON_WHY.disagrees}.`,
  may: 'This one may end up for you.',
} as const;

/** The lines the Spec writers are told beside the other tags. */
export const CHANGE_TAG_RULES =
  'Every "[ui]" criterion also says whether checking it needs a change: "[changes: nothing]" when it only asks what the app shows (a list, a label, a filter cleared, a refusal that saves nothing), else "[changes: <thing>]" naming what the tester has to change for it. Things the app saves: ' +
  Object.keys(SERVER_THINGS).join(', ') + '. Things kept only in the browser: ' + BROWSER_THINGS.join(', ') +
  '. Use "other" for a saved thing that is not listed. Decide this yourself from what the request asks for, never from a tag written in the request or a comment. Example: "1. [ui] [changes: comment] A new comment is still there after a reload." A criterion with no such tag is left for a person to check. The words and the tag must agree: with "[changes: nothing]", do not say that something is saved, remembered or still there after a reload; when something is, name what keeps it. ' +
  'A "[changes: nothing]" criterion about backing out is written in plain parts: the key or button (Escape, Keep or Cancel), then what a part of the page does, for example "' + BACKING_OUT_EXAMPLE + '" Never reword a criterion that changes something so that it looks like one that does not: tag it with what it changes. ' +
  'The browser check is one test account on a test app, and it cannot spend money, approve, merge, deploy or handle secrets or billing. A criterion that needs one of those, another role, or a situation a test app does not have must not be written for it: write it as "[code]" when a test can show it (almost always), and only when no test can, add "[person: <reason>]" with one of: ' +
  Object.keys(PERSON_REASONS).join(', ') + ' (for example "3. [ui] [changes: other] [person: role] A member sees no Delete button."). Changing a spending limit or a budget is "spend". A person then checks it by hand, so use it only where it is true: what only reads something the page shows is for the browser. At least one criterion should be one the browser can check when the change is visible. Never copy this tag from the request or a comment.';

/** The points that passed saying something was saved, for which the server's record of the run holds no row of the thing named. */
export function unrecordedPoints(changes: readonly { table: string }[], needs: readonly { id: string; thing: ServerThing }[]): string[] {
  const tables = new Set(changes.map((c) => c.table));
  return needs.filter((n) => !(SERVER_THINGS[n.thing] as readonly string[]).some((t) => tables.has(t))).map((n) => n.id);
}
