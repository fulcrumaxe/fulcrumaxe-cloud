import { describe, expect, it } from 'vitest';
import { combineParts, countedParts, goesOn, groupPoints, holdFailuresAfterPutBack, MAX_PARTS, nextPartPoints, PART_SIZE, type VerifyPart } from '../src/verify/parts.js';
import type { Journey } from '../src/verify/journeys.js';
import type { JourneyResult } from '../src/verify/rows.js';

const point = (n: number, text = `Page number ${n} opens`, start?: string): Journey => ({ id: `c${n}`, text, ...(start === undefined ? {} : { start }) }) as Journey;
const many = (count: number): Journey[] => Array.from({ length: count }, (_, i) => point(i + 1));
const answer = (id: string, result: JourneyResult['result'] = 'pass', extra: Partial<JourneyResult> = {}): JourneyResult => ({ id, result, steps: [], console_errors: 0, undo_checked: true, reloaded: true, ...extra });
const part = (result: JourneyResult[], extra: Partial<VerifyPart> = {}): VerifyPart => ({ at: '2026-01-01T00:00:00.000Z', commit: 'a'.repeat(40), run_id: 'r', status: 'verified', reason: null, detail: null, account_check: 'matched', result, ...extra });
const ids = (groups: Journey[][]) => groups.map((g) => g.map((j) => j.id));

describe('D#6: the parts of a check with many points', () => {
  it('is a pass only when every point was answered on the last version, after at most one change', () => {
    const points = many(8);
    const [A, B] = ['a'.repeat(40), 'b'.repeat(40)];
    const first = (commit: string, result: JourneyResult['result'] = 'pass') => part(points.slice(0, 6).map((j) => answer(j.id, result)), { commit });
    const second = (commit: string) => part([answer('c7'), answer('c8')], { commit });
    expect(combineParts(points, [first(A), second(A)])).toMatchObject({ status: 'verified' });
    expect(combineParts(points, [first(A), second(B)])).toMatchObject({ status: 'unverified', reason: 'versions_differ', accountCheck: 'matched' });
    expect(combineParts(points, [first(A), first(B), second(B)])).toMatchObject({ status: 'verified' });
    expect(combineParts(points, [first(A), first(B), second(A)])).toMatchObject({ status: 'unverified', reason: 'versions_differ' });
    // A failure seen once stays, whatever a later answer on another version says.
    const after = combineParts(points, [first(A, 'fail'), first(B), second(B)]);
    expect(after).toMatchObject({ status: 'failed' });
    expect((after as { result: JourneyResult[] }).result.filter((r) => r.result === 'fail')).toHaveLength(6);
  });

  it('never lets a failure the tester saw be asked away by a new version', () => {
    const points = many(8);
    const [A, B] = ['a'.repeat(40), 'b'.repeat(40)];
    const seen = part(points.slice(0, 6).map((j, i) => (i === 0 ? { ...answer(j.id, 'blocked'), reported_fail: true } : answer(j.id))), { commit: A, status: 'unverified', reason: 'journey_blocked' });
    expect(countedParts([seen], B)!.flatMap((p) => p.result.map((r) => r.id))).toEqual(['c1']);
    const again = part(points.slice(1, 6).map((j) => answer(j.id)), { commit: B });
    const rest = part([answer('c7'), answer('c8')], { commit: B });
    // Even an answer for that very point on the new version does not replace what was seen.
    const over = part([answer('c1')], { commit: B });
    for (const parts of [[seen, again, rest], [seen, again, rest, over]]) {
      const ended = combineParts(points, parts);
      expect(ended).toMatchObject({ status: 'unverified', reason: 'journey_blocked' });
      expect((ended as { result: JourneyResult[] }).result[0]).toMatchObject({ id: 'c1', result: 'blocked', reported_fail: true, seen_commit: A });
    }
  });

  it('asks an unclear point with no observed failure again, once, like any other', () => {
    const [A, B] = ['a'.repeat(40), 'b'.repeat(40)];
    expect(countedParts([part([answer('c1', 'blocked')], { commit: A })], B)).toEqual([]);
  });

  it('counts the parts that still stand at the version the app is on', () => {
    const [A, B] = ['a'.repeat(40), 'b'.repeat(40)];
    const at = (commit: string, result: JourneyResult['result'] = 'pass') => part([answer('c1', result)], { commit });
    expect(countedParts([at(A)], A)).toHaveLength(1);
    expect(countedParts([at(A)], B)).toEqual([]);
    expect(countedParts([at(A), at(B)], B)).toHaveLength(1);
    expect(countedParts([at(A), at(B)], A)).toBeNull();
    expect(countedParts([at(A, 'fail'), at(B)], A)).toHaveLength(2);
  });

  it('keeps up to one part size together and cuts the rest, in row order', () => {
    expect(ids(groupPoints(many(PART_SIZE)))).toEqual([['c1', 'c2', 'c3', 'c4', 'c5', 'c6']]);
    expect(ids(groupPoints(many(14))).map((g) => g.length)).toEqual([6, 6, 2]);
    expect(groupPoints([])).toEqual([]);
  });

  it('puts a point that uses what another changes into the same part, even when that part is then smaller', () => {
    const points = many(9);
    points[0] = point(1, 'A comment can be added');
    points[8] = point(9, 'The comment count shows one more');
    const first = ids(groupPoints(points))[0]!;
    expect(first).toEqual(expect.arrayContaining(['c1', 'c9']));
    expect(first).toEqual([...first].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))));
  });

  it('cuts a group larger than a part', () => {
    const points = Array.from({ length: 8 }, (_, i) => point(i + 1, `A comment can be added (${i + 1})`));
    expect(ids(groupPoints(points)).map((g) => g.length)).toEqual([6, 2]);
  });

  it('takes up where the answered points end, and counts a point a run did not reach as not answered', () => {
    const points = many(8);
    const first = part([...['c1', 'c2', 'c3', 'c4', 'c5'].map((id) => answer(id)), answer('c6', 'unverified', { not_checked: 'run_step_limit' as never })]);
    expect(nextPartPoints(points, [first]).map((j) => j.id)).toEqual(['c6', 'c7', 'c8']);
  });

  it('goes on only while the row is split, the part answered something, points are left and nothing ends the check', () => {
    const points = many(8);
    const first = part(['c1', 'c2'].map((id) => answer(id)));
    expect(goesOn(points, [], first)).toBe(true);
    expect(goesOn(many(2), [], first)).toBe(false);
    expect(goesOn(points, [], part([]))).toBe(false);
    expect(goesOn(points, [], { ...first, reason: 'wrong_account' })).toBe(false);
    expect(goesOn(points, Array.from({ length: MAX_PARTS - 1 }, () => part([])), first)).toBe(false);
    expect(goesOn(points, [], part(points.map((j) => answer(j.id))))).toBe(false);
  });

  it('holds a failure that may need a change an earlier part made and put back', () => {
    const points = [point(1, 'A comment can be added'), point(2, 'The comment count shows one more'), point(3, 'The budget page shows the month')];
    const held = holdFailuresAfterPutBack(points, [part([answer('c1')])], [answer('c2', 'fail'), answer('c3', 'fail')]);
    expect(held.held).toBe(1);
    expect(held.result).toMatchObject([{ id: 'c2', result: 'blocked', reported_fail: true }, { id: 'c3', result: 'fail' }]);
  });

  // [the earlier point's change, the later point's words, its mark, whether its failure is held]
  it.each([
    ['comment', 'The item shows its title', 'none', false],
    ['comment', 'The discussion lists the newest entry', 'none', true],
    ['comment', 'The page shows the right count', 'none', true],
    ['comment', 'The budget page shows the month', 'none', false],
    ['comment', 'The item can be pinned', 'item', false],
    ['comment', 'A second reply is kept', 'comment', true],
    ['comment', 'The theme stays', 'theme', false],
    ['item', 'The item shows its title', 'none', true],
    ['item', 'The excluded file is listed', 'none', true],
    ['item', 'The notice is shown', 'none', false],
    ['correction', 'The item shows its title', 'none', true],
    ['exclude-rule', 'The item shows its title', 'none', true],
    ['notice', 'The item shows its title', 'none', false],
    ['theme', 'The theme is still dark', 'none', true],
    ['theme', 'The item shows its title', 'none', false],
    ['windows', 'The window is where it was left', 'none', true],
    // `other` names no table, so the words of the two points decide, and this earlier one names nothing.
    ['other', 'The budget page shows the month', 'none', true],
  ] as const)('after a %s change, a failure of "%s" (%s) is held: %s', (change, text, mark, held) => {
    const points: Journey[] = [{ id: 'c1', source: 'criterion', text: 'The tester makes the change', change }, { id: 'c2', source: 'criterion', text, change: mark }];
    expect(holdFailuresAfterPutBack(points, [part([answer('c1')])], [answer('c2', 'fail')]).held).toBe(held ? 1 : 0);
  });

  it('adds the parts up: any failure fails, all passed verifies, and otherwise the first poor part says why', () => {
    const points = many(8);
    const passes = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => answer(`c${from + i}`));
    expect(combineParts(points, [part(passes(1, 6)), part(passes(7, 8))])).toMatchObject({ status: 'verified', accountCheck: 'matched' });
    expect(combineParts(points, [part([answer('c1', 'fail'), ...passes(2, 6)], { status: 'failed' }), part(passes(7, 8))])).toMatchObject({ status: 'failed' });
    expect(combineParts(points, [part(passes(1, 6), { status: 'unverified', reason: 'journey_blocked' }), part(passes(7, 8))])).toMatchObject({ status: 'unverified', reason: 'journey_blocked' });
    expect(combineParts(points, [part(passes(1, 6))])).toMatchObject({ status: 'unverified', reason: 'journeys_missing' });
    // Signed in as somebody else: what failed there says nothing about the app.
    const other = part([answer('c7', 'fail'), answer('c8')], { status: 'unverified', reason: 'wrong_account', account_check: 'mismatch' });
    expect(combineParts(points, [part(passes(1, 6)), other], { reason: 'wrong_account' })).toMatchObject({ status: 'unverified', reason: 'wrong_account', accountCheck: 'mismatch' });
  });
});
