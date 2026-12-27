import type { ShadowNoted, ShadowWhy } from '@fx/core/src/verify/rows.js';

/**
 * Item 427 step 3, in shadow: what the browser server's record of acts would say of a pass on a point marked as changing nothing, judged by what the server saw
 * and not by the point's words. It is stored beside the real verdict so the two can be compared; NOTHING reads it to decide anything.
 *
 * It can only hold or not hold. What the page says about itself (a name, a role, a dialog count) may hold a point and never passes one alone: a pass needs no
 * write of any kind, no change of storage, every act seen, and each quoted line actually read where it can speak for the point. `absent` is never enough.
 */
export const SHADOW_VERSION = 1;
/** The version of the record that carries storage counts and where each quoted line was read (fx-runner acts.ts). */
const ACTS_VERSION = 2;

const BACK = ['keep', 'cancel', 'no'];
const CONFIRM = ['delete', 'remove', 'apply', 'save', 'yes', 'ok'];
const SAVES = ['save', 'apply'];

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const some = (v: unknown): boolean => v !== undefined && v !== 0;
/** A count the server writes on every act and every sum: one that is missing is damage, never a zero. */
const hasCounts = (v: unknown): v is Record<string, unknown> => isObject(v) && typeof v.writes === 'number' && typeof v.quiet === 'number';
const dialogs = (v: unknown): number | undefined => (isObject(v) && typeof v.dialogs === 'number' ? v.dialogs : undefined);

/** A press of a control: a click, or Enter or Space on what has the focus. */
const presses = (act: Record<string, unknown>): boolean =>
  act.t === 'click' || act.t === 'double' || act.t === 'right' || act.t === 'download' || act.key === 'enter' || act.key === 'space';

/** Why the acts would hold this point; empty when they would pass it. Each code once. `noted` is filled with what passes and is only counted. */
export function judgeActs(answer: Record<string, unknown>, id: string, noted: Set<ShadowNoted> = new Set()): ShadowWhy[] {
  const record = isObject(answer.acts) ? answer.acts : {};
  const journeys = isObject(record.journeys) ? record.journeys : {};
  const kept = Object.hasOwn(journeys, id) ? journeys[id] : undefined;
  // A record that is missing, damaged or cut off holds: it can show nothing.
  if (!isObject(kept) || kept.more !== false || !Array.isArray(kept.list) || kept.list.length === 0 || !kept.list.every(hasCounts) || [kept.loose, record.rest].some((v) => v !== undefined && !hasCounts(v))) return ['no_record'];
  const why = new Set<ShadowWhy>();
  const list = kept.list as Record<string, unknown>[];
  // Counted only, whatever the verdict.
  const same = (a: Record<string, unknown>, b: Record<string, unknown>): boolean => a.t === b.t && a.role === b.role && String(a.words) === String(b.words);
  if (list.some((act, i) => act.failed !== undefined && act.t === 'click' && list.slice(i + 1).some((next) => next.failed === undefined && same(act, next)))) noted.add('retried_click');
  if (list.some((act) => act.t === 'download') && list.every((act) => act.t === 'download' || act.t === 'open' || act.t === 'reload')) noted.add('download_only');
  if (list.some((act) => act.key === 'move')) noted.add('moved_by_key');
  const counted = isObject(answer.writes_seen) ? answer.writes_seen[id] : undefined;
  if (typeof counted !== 'number') why.add('writes_unknown');
  else if (counted !== 0) why.add('wrote');
  // Writes, uncounted saves and storage changes that no act holds: the point's own, and the run's when no point was being checked.
  for (const loose of [kept.loose, record.rest]) {
    if (!isObject(loose)) continue;
    if (some(loose.writes)) why.add('wrote');
    if (some(loose.quiet)) why.add('uncounted_write');
    if (some(loose.stored)) why.add('storage_changed');
  }
  for (const act of list) {
    if (some(act.writes) || some(act.between)) why.add('wrote');
    if (some(act.quiet) || some(act.quiet_between)) why.add('uncounted_write');
    if (some(act.stored) || some(act.stored_between)) why.add('storage_changed');
    if (act.failed !== undefined) why.add('act_failed');
    const before = dialogs(act.before);
    const after = dialogs(act.after);
    if (act.unseen !== undefined || before === undefined || after === undefined) {
      why.add('act_unseen');
      continue;
    }
    if (act.key === 'delete' && after <= before) why.add('delete_outside_question');
    if (!presses(act)) continue;
    const words = Array.isArray(act.words) ? (act.words as string[]) : [];
    const button = act.role === 'button' || act.role === 'menuitem';
    const known = words.some((w) => BACK.includes(w) || CONFIRM.includes(w));
    if (act.role === 'menuitem' || act.popup === true || words.includes('close') || words.includes('menu')) noted.add('menu_or_close');
    // With a question open, a confirming word is an answer to it: nothing that changes nothing confirms.
    if (before > 0 && words.some((w) => CONFIRM.includes(w))) why.add('confirmed');
    else if (words.includes('delete') && after <= before) why.add('delete_outside_question');
    // A Save pressed outside a question that sent nothing is the very broken save this rule is for, whatever the page shows next.
    if (before === 0 && act.writes === 0 && words.some((w) => SAVES.includes(w))) why.add('save_unsent');
    // A button we have no word for that was not seen to open anything may be a save that broke.
    if (button && !known && after <= before) why.add('unknown_button');
    // These pass on the page's own word, or on none. They are counted apart.
    if (!known && after > before) noted.add('opened_by_page');
    if (!known && !button && after <= before) noted.add('pressed_other');
    if (words.some((w) => BACK.includes(w)) && !(before > 0 && after < before)) noted.add('pressed_back');
  }
  const facts = Array.isArray(kept.facts) ? kept.facts : [];
  // After something was typed or chosen, the screen may hold what the tester put there: only a page loaded again can speak then.
  const typed = list.some((act) => act.t === 'type' || act.t === 'select' || act.key === 'other' || act.key === 'move');
  const acted = list.some((act) => presses(act) || act.t === 'type' || act.t === 'select' || act.t === 'key');
  const speaks = (fact: unknown): boolean => isObject(fact) && (fact.reloaded === 'seen' || (!typed && fact.after === 'seen') || (!acted && fact.before === 'seen'));
  if (facts.length === 0 || !facts.every(speaks)) why.add('fact_unread');
  // A line that was only there between the acts, such as the question of a back-out. Whether a step speaks of that moment is not known here, so it still holds.
  if (facts.some((fact) => !speaks(fact) && isObject(fact) && fact.between === 'seen')) noted.add('fact_between');
  return [...why];
}

/** The shadow entry of a point, or undefined where it does not apply: only a record of the version that carries everything the rules read. */
export function shadowOf(answer: Record<string, unknown>, id: string): { v: typeof SHADOW_VERSION; why: ShadowWhy[]; noted?: ShadowNoted[] } | undefined {
  if (answer.acts_v !== ACTS_VERSION) return undefined;
  const noted = new Set<ShadowNoted>();
  const why = judgeActs(answer, id, noted);
  return { v: SHADOW_VERSION, why, ...(noted.size > 0 ? { noted: [...noted] } : {}) };
}
