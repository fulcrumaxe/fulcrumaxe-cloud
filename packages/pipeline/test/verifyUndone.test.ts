import { describe, expect, it } from 'vitest';
import { undoneUnder } from '../src/verify/undone.js';

const A = '0b0f6b52-6c1e-4d0f-9a3e-2f6a1a0b9c11';
const B = '1b0f6b52-6c1e-4d0f-9a3e-2f6a1a0b9c12';
let n = 0;
const w = (verb: string, id = A, route = `POST /api/v1/work-items/:id/${verb}`) => ({ route, on: [id], act: 0, n: (n += 1) });
const run = (points: Record<string, unknown[]>, counted: Record<string, number> = Object.fromEntries(Object.entries(points).map(([id, s]) => [id, s.length])), extra: Record<string, object> = {}) =>
  Object.fromEntries(undoneUnder({ journeys: Object.fromEntries(Object.entries(points).map(([id, sent]) => [id, { list: [], ...(sent.length === 0 ? {} : { sent }), ...extra[id] }])) }, counted));

describe('under which point a change was undone, from the listed writes only', () => {
  it('names the point the reverse is listed under, which can be the point itself', () => {
    expect(run({ c1: [w('close')], c2: [w('reopen')] })).toEqual({ c1: 'c2' });
    expect(run({ c1: [w('close'), w('reopen')], c2: [] })).toEqual({ c1: 'c1' });
    expect(run({ c1: [w('close'), w('close', B)], c2: [w('reopen', B)], c3: [w('reopen')] })).toEqual({ c1: 'c3' });
  });

  it('says nothing for an empty list: it is no proof that nothing was saved', () => {
    expect(run({ c1: [], c2: [] })).toEqual({});
  });

  it.each([
    ['another thing was reversed', () => run({ c1: [w('close')], c2: [w('reopen', B)] })],
    ['there is no reverse', () => run({ c1: [w('close')] })],
    ['it was done again after the undo', () => run({ c1: [w('close')], c2: [w('reopen')], c3: [w('close')] })],
    ['one of the point\'s writes has no pair', () => run({ c1: [w('close'), w('x', A, 'POST /api/v1/work-items/:id/priority')], c2: [w('reopen')] })],
    ['a part of the path is not an id we kept', () => run({ c1: [{ route: 'POST /api/v1/work-items/:id/close', act: 0, n: 1 }], c2: [{ route: 'POST /api/v1/work-items/:id/reopen', act: 0, n: 2 }] })],
    ['a point has more writes counted than listed', () => run({ c1: [w('close')], c2: [w('reopen')], c3: [] }, { c1: 1, c2: 1, c3: 1 })],
    ['a count was left out', () => run({ c1: [w('close')], c2: [w('reopen')] }, { c1: 1 })],
    ['a list is marked incomplete', () => run({ c1: [w('close')], c2: [w('reopen')] }, { c1: 1, c2: 1 }, { c2: { sent_more: true } })],
    ['a listed entry has no place in the order', () => run({ c1: [{ route: 'POST /api/v1/work-items/:id/close', on: [A], act: 0 }], c2: [w('reopen')] })],
    ['the change and its reverse share one place in the order', () => run({ c1: [{ ...w('close'), n: 1 }], c2: [{ ...w('reopen'), n: 1 }] })],
  ])('says nothing when %s', (_why, result) => {
    expect(result()).toEqual({});
  });

  it('reads the order the writes were accepted in, not the order of the points: a point gone back to is not an undo', () => {
    const first = w('close');
    const second = w('reopen');
    const third = w('close');
    expect(run({ c1: [first, third], c2: [second] })).toEqual({});
  });

  const PAUSE = 'POST /api/v1/account/pause';
  const RESUME = 'POST /api/v1/account/resume';
  const account = (route: string) => ({ route, act: 0, n: (n += 1) });

  it('names the point that reversed the point\'s own change, not whoever wrote the thing last', () => {
    expect(run({ c1: [account(PAUSE), account(RESUME)], c2: [account(PAUSE), account(RESUME)] })).toEqual({ c1: 'c1', c2: 'c2' });
  });

  it('reads a pair only from the change to its undo: an undo that did nothing, then a delete, is not undone', () => {
    const at = (verb: string) => w(verb, A, `POST /api/v1/memory/:id/${verb}`);
    expect(run({ c1: [at('restore')], c2: [at('delete')] })).toEqual({});
  });

  it('says nothing when any write belongs to no point', () => {
    const journeys = { c1: { list: [], sent: [w('close')] }, c2: { list: [], sent: [w('reopen')] } };
    expect(undoneUnder({ journeys, rest: { writes: 1, quiet: 0 } }, { c1: 1, c2: 1 }).size).toBe(0);
    expect(undoneUnder({ journeys, rest: { writes: 0, quiet: 3 } }, { c1: 1, c2: 1 }).size).toBe(1);
  });

  it('never names a wrong point, over random runs checked against what really happened', () => {
    let seed = 20261226;
    const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
    const things = [
      { route: ['POST /api/v1/work-items/:id/close', 'POST /api/v1/work-items/:id/reopen'], on: [A] },
      { route: ['POST /api/v1/work-items/:id/close', 'POST /api/v1/work-items/:id/reopen'], on: [B] },
      { route: [PAUSE, RESUME], on: undefined },
      { route: ['POST /api/v1/memory/:id/delete', 'POST /api/v1/memory/:id/restore'], on: [A] },
    ] as const;
    const wrong: string[] = [];
    let named = 0;
    for (let round = 0; round < 20_000; round += 1) {
      const points: Record<string, unknown[]> = {};
      // What really happened: which things are changed now, and for each effective change who reversed it.
      const changedBy = new Map<number, { point: string; reversedBy?: string; reversedAt?: number }>();
      const changes: { point: string; thing: number; reversedBy?: string; reversedAt?: number }[] = [];
      const touched = new Map<string, Set<number>>();
      let order = 0;
      for (let step = 0, steps = 1 + random(9); step < steps; step += 1) {
        const point = `c${1 + random(4)}`;
        const thing = random(things.length);
        const open = changedBy.get(thing);
        // A change of a changed thing does nothing and cannot be told apart (the stated limit), so none is made; an undo of an unchanged one does nothing and is.
        const undo = open !== undefined || random(5) === 0;
        if (open !== undefined) {
          open.reversedBy = point;
          open.reversedAt = order + 1;
          changedBy.delete(thing);
        } else if (!undo) {
          const change = { point, thing };
          changes.push(change);
          changedBy.set(thing, change);
        }
        (points[point] ??= []).push({ route: things[thing]!.route[undo ? 1 : 0], ...(things[thing]!.on ? { on: things[thing]!.on } : {}), act: 0, n: (order += 1) });
        (touched.get(point) ?? touched.set(point, new Set()).get(point)!).add(thing);
      }
      const truth: Record<string, string> = {};
      for (const [point, wrote] of touched) {
        const own = new Map(changes.filter((c) => c.point === point).map((c) => [c.thing, c]));
        if (own.size === 0 || [...wrote].some((t) => changedBy.has(t))) continue;
        // The latest reversal of the point's last change of each thing, as the simulation saw it happen.
        truth[point] = [...own.values()].sort((x, y) => y.reversedAt! - x.reversedAt!)[0]!.reversedBy!;
      }
      const said = run(points);
      named += Object.keys(said).length;
      if (JSON.stringify(Object.entries(said).sort()) !== JSON.stringify(Object.entries(truth).sort())) wrong.push(`${round}: said ${JSON.stringify(said)} truth ${JSON.stringify(truth)}`);
    }
    expect(wrong.slice(0, 3)).toEqual([]);
    expect(named).toBeGreaterThan(1000);
  }, 60_000);

  it('says nothing when a point has counted writes and no list at all', () => {
    const journeys = { c1: { list: [], sent: [w('close')] }, c2: { list: [], sent: [w('reopen')] } };
    expect(undoneUnder({ journeys }, { c1: 1, c2: 1, c9: 1 }).size).toBe(0);
    expect(undoneUnder({ journeys }, { c1: 1, c2: 1, c9: 0 }).size).toBe(1);
  });

  it('says nothing for a record it cannot read', () => {
    for (const acts of [undefined, null, [], {}, { journeys: null }, { journeys: { c1: null } }, { journeys: { c1: { sent: 'x' } } }]) expect(undoneUnder(acts, { c1: 0 }).size).toBe(0);
    expect(undoneUnder({ journeys: {} }, undefined).size).toBe(0);
  });
});
