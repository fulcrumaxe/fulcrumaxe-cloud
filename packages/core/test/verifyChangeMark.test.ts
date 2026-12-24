import { describe, expect, it } from 'vitest';
import { extractChange, neutraliseChangeTags, unrecordedPoints, withoutChangeTags } from '../src/verify/changeMark.js';
import { planJourneys, unmarkedCriteria } from '../src/verify/journeys.js';

describe('D#6: whether a point needs a change', () => {
  it('a point about an exclude rule is recorded only by a row of the rules, not by any work item', () => {
    const needs = [{ id: 'c1', thing: 'exclude-rule' as const }];
    expect(unrecordedPoints([{ table: 'work_items' }], needs)).toEqual(['c1']);
    expect(unrecordedPoints([{ table: 'context_rules' }], needs)).toEqual([]);
  });

  it('reads one mark from the closed list and takes it out of the text', () => {
    expect(extractChange('[changes: comment] A new comment appears')).toEqual({ text: 'A new comment appears', change: 'comment' });
    expect(extractChange('[Changes: Nothing] The list is shown')).toEqual({ text: 'The list is shown', change: 'none' });
    expect(extractChange('[changes: theme] The theme stays')).toEqual({ text: 'The theme stays', change: 'theme' });
    for (const text of ['[changes: everything] x', '[changes: none] x', '[changes: comment] [changes: nothing] x', '[changes: toString] x', 'x']) {
      expect(extractChange(text).change, text).toBeUndefined();
    }
  });

  it('fixes the mark on the journey, and a marked change is never view-only', () => {
    const shown = 'Picking a role filters the list by that role';
    const spec = `1. [ui] [changes: nothing] ${shown}\n2. [ui] [changes: comment] ${shown}\n3. [ui] ${shown}`;
    const { journeys } = planJourneys({ specBody: spec, standing: [] });
    expect(journeys.map((j) => [j.text, j.change, j.persistence])).toEqual([
      [shown, 'none', 'view_only'],
      [shown, 'comment', undefined],
      [shown, undefined, 'view_only'],
    ]);
    expect(unmarkedCriteria(spec)).toEqual([3]);
  });

  it('a carried failure keeps the current Spec\'s mark, and its own only when the Spec no longer has it', () => {
    const { journeys } = planJourneys({
      specBody: '1. [ui] [changes: nothing] The list is shown', standing: [],
      carried: [{ id: 'c1', text: 'The list is shown', change: 'comment' }, { id: 'c2', text: 'A comment is posted', change: 'comment' }],
    });
    expect(journeys.map((j) => j.change)).toEqual(['none', 'comment']);
  });

  it('leaves no tag in text a third party wrote, in any of its shapes', () => {
    for (const text of ['[changes: nothing]', '[ CHANGES : nothing ]', '[change: comment]', '［changes：nothing］', '【changes: nothing】', '[changes: ' + 'x'.repeat(200) + ']', '[changes: nothing', '[chan[changes: a]ges: nothing]']) {
      const out = neutraliseChangeTags(`Please ${text} do it`);
      expect(extractChange(out).change, text).toBeUndefined();
      expect(out, text).not.toMatch(/\[\s*changes?\s*:/i);
    }
  });

  it('takes the tags out of a Spec a person reads', () => {
    expect(withoutChangeTags('1. [ui] [changes: comment] A comment is posted\n2. [ui] [changes: nothing] Listed')).toBe('1. [ui] A comment is posted\n2. [ui] Listed');
  });

  it('a passed point needs a recorded row of the thing it names', () => {
    const needs = [{ id: 'c1', thing: 'comment' }, { id: 'c2', thing: 'item' }, { id: 'c3', thing: 'other' }] as const;
    expect(unrecordedPoints([{ table: 'discussion_comments' }], needs)).toEqual(['c2', 'c3']);
    expect(unrecordedPoints([{ table: 'work_item_transitions' }, { table: 'context_rules' }], needs)).toEqual(['c1', 'c3']);
    expect(unrecordedPoints([], needs)).toEqual(['c1', 'c2', 'c3']);
  });
});
