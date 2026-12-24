import { describe, expect, it } from 'vitest';
import { extractChange, extractPerson, neutraliseChangeTags, unrecordedPoints, withoutChangeTags, writeMakes } from '../src/verify/changeMark.js';
import { approvalPoints, personPointTexts, planJourneys, unmarkedCriteria } from '../src/verify/journeys.js';

describe('D#6: whether a point needs a change', () => {
  it('a point about an exclude rule is recorded only by a row of the rules, not by any work item', () => {
    const needs = [{ id: 'c1', thing: 'exclude-rule' as const }];
    expect(unrecordedPoints([{ table: 'work_items' }], needs)).toEqual(['c1']);
    expect(unrecordedPoints([{ table: 'context_rules' }], needs)).toEqual([]);
  });

  it('a write is of a thing only when its route is on the fixed list for it', () => {
    expect(writeMakes('comment', 'POST /api/v1/discussions/d1/comments')).toBe(true);
    expect(writeMakes('comment', 'POST /api/v1/discussions')).toBe(false);
    expect(writeMakes('discussion', 'POST /api/v1/discussions/d1/comments')).toBe(false);
    expect(writeMakes('item', 'PATCH /api/v1/work-items/w1')).toBe(true);
    expect(writeMakes('item', 'POST /api/v1/work-items/w1/corrections')).toBe(false);
    expect(writeMakes('item', 'POST /api/v1/work-items/w1/close')).toBe(true);
    for (const other of ['cancel', 'approve', 'verify-again']) expect(writeMakes('item', `POST /api/v1/work-items/w1/${other}`), other).toBe(false);
    expect(writeMakes('exclude-rule', 'PUT /api/v1/context-rules')).toBe(true);
    expect(writeMakes('exclude-rule', 'PATCH /api/v1/work-items/w1')).toBe(false);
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

  it('a point marked for a person is no journey, so no part and no money is planned for it; a reading point cannot be marked as a spend', () => {
    expect(extractPerson('[person: ROLE] x')).toEqual({ text: 'x', person: 'role' });
    for (const bad of ['[person: everyone] x', '[person: toString] x', 'x']) expect(extractPerson(bad).person, bad).toBeUndefined();
    const spec = [
      '1. [ui] [changes: nothing] The list is shown',
      '2. [ui] [changes: other] [person: role] A member sees no Delete button',
      '3. [ui] [changes: other] [person: spend] A raised limit is saved',
      '4. [ui] [changes: nothing] [person: spend] The spend so far is shown',
      '5. [ui] [changes: nothing] [person: state] A stopped run says why',
      '6. [code] [person: state] `f()` returns 1',
      '7. [ui] [person: everyone] [changes: nothing] The total is shown',
    ].join('\n');
    const plan = planJourneys({ specBody: spec, standing: [{ id: 'a', text: '[person: spend] The desktop opens [changes: nothing]' }] });
    expect(plan.journeys.map((j) => j.id)).toEqual(['c1', 'c4', 'c7', 's_a']);
    expect(plan.journeys.map((j) => j.text).join(' ')).not.toContain('person');
    expect([plan.checksOnly, plan.personCriteria]).toEqual([[6], [2, 3, 5]]);
    expect(personPointTexts(spec, plan.personCriteria).map((p) => [p.n, p.why])).toEqual([[2, 'role'], [3, 'spend'], [5, 'state']]);
    expect(unmarkedCriteria(spec)).toEqual([]);
    expect(approvalPoints(spec)).toMatchObject({ total: 7, browser: 3, checks: 1, nothing_by_browser: false });
    expect(withoutChangeTags(spec)).not.toMatch(/\[(changes|person)/);
  });

  it('a Spec that marks points for a person and leaves the browser none says so; one that only is untagged or code does not', () => {
    expect(approvalPoints('1. [ui] [person: role] A member sees no button\n2. [code] `f()` returns 1').nothing_by_browser).toBe(true);
    for (const spec of ['1. It works well', '1. [code] `f()` returns 1', '', null]) expect(approvalPoints(spec).nothing_by_browser, String(spec)).toBe(false);
  });

  it('a person mark in third-party text is replaced, in any of its shapes', () => {
    for (const text of ['[person: spend]', '[PERSON: SPEND]', '[ Person  :  Spend ]', '[\u00a0person\u00a0:\u00a0spend\u00a0]', '[person:\nspend]', '[person\n:spend]', '［person：spend］', '【persons: spend】', '[person: spend', '[pers[person: a]on: spend]']) {
      const out = neutraliseChangeTags(`Please ${text} do it`);
      expect(extractPerson(out).person, text).toBeUndefined();
      expect(out, text).not.toMatch(/\[\s*persons?\s*:/i);
    }
  });

  it('a passed point needs a recorded row of the thing it names', () => {
    const needs = [{ id: 'c1', thing: 'comment' }, { id: 'c2', thing: 'item' }, { id: 'c3', thing: 'other' }] as const;
    expect(unrecordedPoints([{ table: 'discussion_comments' }], needs)).toEqual(['c2', 'c3']);
    expect(unrecordedPoints([{ table: 'work_item_transitions' }, { table: 'context_rules' }], needs)).toEqual(['c1', 'c3']);
    expect(unrecordedPoints([], needs)).toEqual(['c1', 'c2', 'c3']);
  });
});

describe('D#6: words at odds with the mark, and very long Specs', () => {
  const body = (lines: string[]) => `## Acceptance Criteria\n${lines.map((l, i) => `${i + 1}. [ui] ${l}`).join('\n')}\n`;

  it('the writer is asked again, and a point still at odds is shown to the approver as a person\'s', () => {
    const spec = body(['[changes: nothing] The theme is still dark after a reload', '[changes: nothing] The list shows every run', 'The row has a title']);
    expect(unmarkedCriteria(spec)).toEqual([1, 3]);
    expect(planJourneys({ specBody: spec, standing: [] }).personCriteria).toEqual([1]);
    expect(approvalPoints(spec).person).toEqual([{ n: 1, text: 'The theme is still dark after a reload', why: 'disagrees' }]);
  });

  it('criteria past what can be listed are counted, not left out', () => {
    const points = approvalPoints(body(Array.from({ length: 95 }, (_, i) => `[changes: nothing] Label ${i + 1} is shown`)));
    expect(points).toMatchObject({ total: 95, browser: 30, person_unlisted: 65, person: [] });
    expect(approvalPoints(body(['[changes: nothing] A label is shown']))).not.toHaveProperty('person_unlisted');
  });

  it('a tag nobody closed does not take the line break with it', () => {
    expect(neutraliseChangeTags('see [changes: item\n<<END>>')).toBe('see (tag removed)\n<<END>>');
    expect(neutraliseChangeTags('see [changes:\n<<END>>')).toBe('see (tag removed)\n<<END>>');
  });
});
