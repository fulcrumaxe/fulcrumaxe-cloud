/**
 * D#6: during which point a point's change was undone, read from the browser server's record of the writes the app accepted (fx-runner acts.ts `sent`).
 *
 * It speaks only of the listed writes on the paired routes below; it proves nothing about anything else the app keeps. It says something only about writes that ARE listed and whose reverse IS listed. An empty list is never proof that an act saved nothing: a save the app starts on a
 * timer is listed under a later point, and the clicking point's list is then empty with no mark. So this answers nothing whenever anything may be missing (a point
 * with more writes counted than listed, a list marked incomplete, a count left out), and it decides no result: it only words the card.
 *
 * Which write reverses which is this fixed list on our side, matched on the whole route in our own words and the same ids, and read only from the change to its undo
 * (several undo routes answer 200 when there is nothing to undo). A change that itself did nothing, such as a pause on a paused account, cannot be seen from an
 * address and a status. Nothing the page or the model says is read.
 */
const PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['POST /api/v1/work-items/:id/close', 'POST /api/v1/work-items/:id/reopen'],
  ['POST /api/v1/account/pause', 'POST /api/v1/account/resume'],
  ['POST /api/v1/account/delete', 'POST /api/v1/account/delete/cancel'],
  ['POST /api/v1/twins/:id/pause', 'POST /api/v1/twins/:id/resume'],
  ['POST /api/v1/engine/repos/:id/halt', 'POST /api/v1/engine/repos/:id/halt/clear'],
  ['POST /api/v1/engine/repos/:id/watch', 'DELETE /api/v1/engine/repos/:id/watch'],
  ['POST /api/v1/memory/:id/delete', 'POST /api/v1/memory/:id/restore'],
];
const PAIR_OF: ReadonlyMap<string, { pair: number; undo: boolean }> = new Map<string, { pair: number; undo: boolean }>(PAIRS.flatMap(([change, undo], pair) => [[change, { pair, undo: false }], [undo, { pair, undo: true }]]));
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

interface Listed {
  point: string;
  /** The thing written and the pair it belongs to; undefined for a write no pair covers. */
  key: string | undefined;
  undo: boolean;
  n: number;
}

function listed(point: string, entry: unknown): Listed | undefined {
  if (!isObject(entry) || typeof entry.route !== 'string' || !Number.isInteger(entry.n)) return undefined;
  const on = entry.on === undefined ? [] : entry.on;
  if (!Array.isArray(on) || !on.every((id): id is string => typeof id === 'string' && ID.test(id))) return undefined;
  const of = PAIR_OF.get(entry.route);
  // Every part of the path taken out must be an id we kept: otherwise two things would look like one.
  const whole = entry.route.split('/').filter((part) => part === ':id').length === on.length;
  const key = of === undefined || !whole ? undefined : `${of.pair}|${on.join(',')}`;
  return { point, key, undo: of?.undo === true, n: entry.n as number };
}

/**
 * For each point that made a change, where everything it wrote is back by the end of the run: the point during which its own last change was first reversed after it
 * (the latest of those, when it changed several things; it can be the point itself).
 * `acts` and `counted` are the answer's `acts` and `writes_seen`. A point not in the answer made is left out.
 */
export function undoneUnder(acts: unknown, counted: unknown): ReadonlyMap<string, string> {
  const none = new Map<string, string>();
  if (!isObject(acts) || !isObject(acts.journeys) || !isObject(counted)) return none;
  // Writes that belong to no point are not listed (more points were begun than are kept, or one was sent before the first): any of them could be a change made again.
  if (acts.rest !== undefined && !(isObject(acts.rest) && acts.rest.writes === 0)) return none;
  // A point with writes and no list at all (begun after the recorder stopped keeping points): what it wrote could be the change made again.
  if (Object.entries(counted).some(([point, writes]) => writes !== 0 && !Object.hasOwn(acts.journeys as object, point))) return none;
  const all: Listed[] = [];
  for (const [point, kept] of Object.entries(acts.journeys)) {
    if (!isObject(kept) || kept.sent_more !== undefined) return none;
    const sent = kept.sent === undefined ? [] : kept.sent;
    const writes = Object.hasOwn(counted, point) ? counted[point] : undefined;
    // A write after the undo could be among the missing ones, whichever point they belong to.
    if (!Array.isArray(sent) || typeof writes !== 'number' || !(writes <= sent.length)) return none;
    for (const entry of sent) {
      const one = listed(point, entry);
      if (one === undefined) return none;
      all.push(one);
    }
  }
  all.sort((a, b) => a.n - b.n);
  const last = new Map<string, Listed>();
  for (const write of all) if (write.key !== undefined) last.set(write.key, write);
  const out = new Map<string, string>();
  for (const point of new Set(all.map((w) => w.point))) {
    const own = all.filter((w) => w.point === point);
    // Everything it wrote is back as it was: the run's last write of each is an undo.
    if (!own.every((w) => w.key !== undefined && last.get(w.key)!.undo)) continue;
    // The point's own last change of each thing. A point that only undid another's made no change to speak of.
    const changes = new Map(own.filter((w) => !w.undo).map((w) => [w.key!, w]));
    if (changes.size === 0) continue;
    const reversed = [...changes.values()].flatMap((c) => all.find((w) => w.key === c.key && w.undo && w.n > c.n) ?? []);
    // Two writes with one place in the order: which came first is not known, so nothing is said.
    if (reversed.length !== changes.size) continue;
    out.set(point, reversed.reduce((a, b) => (b.n > a.n ? b : a)).point);
  }
  return out;
}
