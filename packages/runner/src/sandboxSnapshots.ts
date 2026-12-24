/**
 * The saved copies (snapshots) of one sandbox, removed BEFORE the sandbox itself. `deleteOrphanSnapshots` on the delete did not remove them in practice, and
 * once the sandbox is gone nothing says any more which copies were its own. So while it exists they are listed by its name, deleted one by one and checked
 * gone; any doubt throws, the sandbox stays, and the next pass starts again from the beginning. Nothing has to be remembered.
 *
 * A copy is deleted only when it is listed by the sandbox's name in our project, every live copy listed there was made by a known session, and no other sandbox of
 * the project stands on it. A listed copy or session carries no sandbox name, so what the name filter matches is not taken on trust: every other sandbox whose name
 * begins with this one's (".../1" and ".../10") has its sessions read too, and their copies are left alone.
 *
 * A copy made before the sandbox itself was created is from an earlier sandbox of the same name, or of unknown owner: it is left, and reported as kept. The
 * sandbox's creation time is that of the named sandbox, which stopping and waking it do not move (checked on the real service: the value was the same before and
 * after a stop, a wake and a second stop; only the session was new). Without both times nothing is deleted. The base image is not a snapshot and is never named here. Deleted copies stay listed, one per stop, so the list is
 * read page by page; only the live ones count.
 */

export interface SdkSnapshot {
  id: string;
  /** The session the copy was made from: what proves whose it is, since a listed entry carries no sandbox name. */
  sourceSessionId: string;
  status: "created" | "deleted" | "failed";
  /** Milliseconds since the epoch. */
  createdAt: number;
}

export interface SnapshotCleanupDeps {
  /** One page of the project's snapshots of the sandbox of this name, newest first. */
  listSnapshots(name: string, cursor: string | undefined): Promise<{ snapshots: SdkSnapshot[]; next: string | null }>;
  /** One page of the sessions listed for the sandbox of this name: this one, or a neighbour whose name begins with it. */
  listSessions(name: string, cursor: string | undefined): Promise<{ sessions: { id: string }[]; next: string | null }>;
  /** One page of the project's sandboxes whose names begin with `prefix`; "" is all of them. */
  listSandboxes(cursor: string | undefined, prefix: string): Promise<{ sandboxes: { name: string; currentSnapshotId?: string }[]; next: string | null }>;
  /** A snapshot's present state; `null` when the service no longer has it (404). */
  snapshotStatus(id: string): Promise<SdkSnapshot["status"] | null>;
  /** Deletes one snapshot; a 404 is done. */
  deleteSnapshot(id: string): Promise<void>;
  /** Told as soon as it is known which copies are this sandbox's own, before anything slow or any delete: what a failure later leaves can then still be removed. */
  proven?(ids: readonly string[]): void;
}

/** `more_to_do`: the list was longer than one pass reads; what was read is deleted and the next pass goes on. */
export type SnapshotRefusal = "more_to_do" | "foreign_snapshot" | "sessions_incomplete" | "sandboxes_incomplete" | "not_gone" | "out_of_time" | "provider_error" | "sandbox_not_deleted" | "unknown_age";

/** Deliberately not a `SandboxPortError`: nothing may read it as "the sandbox is already gone". */
export class SnapshotCleanupError extends Error {
  constructor(
    public readonly reason: SnapshotRefusal,
    public readonly deleted: readonly string[] = [],
    /** A delete, of a copy or of the sandbox, was sent or may have been: it can still land, so nothing may act on the sandbox until the claim has run out. */
    public readonly sent: boolean = false,
  ) {
    super(`sandbox snapshots not removed: ${reason}`);
    this.name = "SnapshotCleanupError";
  }
}

export interface SnapshotCleanupReport {
  deleted: string[];
  /** Left alone because another sandbox stands on them. */
  kept: string[];
  /** Left alone because they were made before this sandbox was. */
  older: string[];
  /** The list was longer than what was read. */
  truncated: boolean;
}

export const SNAPSHOT_PAGE_LIMIT = 50;
export const MAX_SNAPSHOT_PAGES = 40;
const MAX_SESSION_PAGES = 200;
const MAX_SANDBOX_PAGES = 100;

async function all<T>(page: (cursor: string | undefined) => Promise<{ items: T[]; next: string | null }>, maxPages: number, reason: SnapshotRefusal): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  for (let n = 0; n < maxPages; n++) {
    const got = await page(cursor);
    items.push(...got.items);
    if (got.next === null) return items;
    cursor = got.next;
  }
  throw new SnapshotCleanupError(reason);
}

/**
 * Removes the copies of the sandbox `name`. `current` is the copy the sandbox stands on; it goes last, so that a pass cut off in the middle leaves a sandbox
 * that can still be woken. `inTime` is asked before each delete.
 */
export async function removeSandboxSnapshots(deps: SnapshotCleanupDeps, name: string, current: string | undefined, createdAt: number | undefined, inTime: () => boolean = () => true): Promise<SnapshotCleanupReport> {
  const live: SdkSnapshot[] = [];
  let cursor: string | undefined;
  let more = true;
  for (let n = 0; more && n < MAX_SNAPSHOT_PAGES; n++) {
    const page = await deps.listSnapshots(name, cursor);
    live.push(...page.snapshots.filter((s) => s.status !== "deleted"));
    more = page.next !== null;
    cursor = page.next ?? undefined;
  }
  // Newest first, so pages beyond the limit with nothing live before them hold old, deleted entries: nothing more is found, and the sandbox is not kept for ever.
  if (live.length === 0) return { deleted: [], kept: [], older: [], truncated: more };
  // Before anything about sessions: a copy older than the sandbox is never this sandbox's, whatever any list says.
  if (createdAt === undefined || !Number.isFinite(createdAt) || live.some((s) => !Number.isFinite(s.createdAt))) throw new SnapshotCleanupError("unknown_age");
  const older = live.filter((s) => s.createdAt < createdAt).map((s) => s.id);
  const recent = live.filter((s) => s.createdAt >= createdAt);
  if (recent.length === 0) return { deleted: [], kept: [], older, truncated: more };
  // Newest first: once an older copy was read, the unread pages hold only older ones.
  const pending = more && older.length === 0;
  const sessionsOf = async (of: string): Promise<Set<string>> =>
    new Set((await all(async (c) => deps.listSessions(of, c).then((p) => ({ items: p.sessions, next: p.next })), MAX_SESSION_PAGES, "sessions_incomplete")).map((s) => s.id));
  const listed = async (prefix: string) => all(async (c) => deps.listSandboxes(c, prefix).then((p) => ({ items: p.sandboxes, next: p.next })), MAX_SANDBOX_PAGES, "sandboxes_incomplete");
  // Only the names beginning with this one first: a short list, so that whose the copies are is known before the whole project is read.
  const beginning = await listed(name);
  const own = await sessionsOf(name);
  const neighbours = new Set<string>();
  for (const other of beginning.filter((s) => s.name !== name && s.name.startsWith(name))) {
    for (const id of await sessionsOf(other.name)) neighbours.add(id);
  }
  if (recent.some((s) => !own.has(s.sourceSessionId) && !neighbours.has(s.sourceSessionId))) throw new SnapshotCleanupError("foreign_snapshot");
  const mine = recent.filter((s) => !neighbours.has(s.sourceSessionId));
  deps.proven?.(mine.map((s) => s.id));
  const used = new Set((await listed("")).filter((s) => s.name !== name).map((s) => s.currentSnapshotId));
  const report: SnapshotCleanupReport = { deleted: [], kept: mine.filter((s) => used.has(s.id)).map((s) => s.id), older, truncated: more };
  // While more pages wait and there are others to delete, the copy the sandbox stands on is left, so that the sandbox can still be woken between the passes.
  const free = mine.map((s) => s.id).filter((id) => !used.has(id));
  const ids = (pending && free.some((id) => id !== current) ? free.filter((id) => id !== current) : free).sort((a, b) => Number(a === current) - Number(b === current));
  for (const id of ids) {
    if (!inTime()) throw new SnapshotCleanupError("out_of_time", report.deleted);
    let status: SdkSnapshot["status"] | null;
    try {
      await deps.deleteSnapshot(id);
      status = await deps.snapshotStatus(id);
    } catch {
      // fx-swallow-ok: rethrown as the cleanup's own failure, with what was deleted before it
      throw new SnapshotCleanupError("provider_error", report.deleted);
    }
    if (status !== null && status !== "deleted") throw new SnapshotCleanupError("not_gone", report.deleted);
    report.deleted.push(id);
  }
  // Something was still to delete in the pages read, so the next pass may find more behind them.
  if (pending && report.deleted.length > 0) throw new SnapshotCleanupError("more_to_do", report.deleted);
  return report;
}

/**
 * Removes copies proven earlier to be a replaced sandbox's own. One that any sandbox stands on, of whatever name, is left. A copy that cannot be removed does not
 * stop the others; `gone` are those no longer there, `failed` counts those that should be and are not, `untried` those the time ran out before.
 */
export async function removeLeftoverSnapshots(deps: Pick<SnapshotCleanupDeps, "listSandboxes" | "snapshotStatus" | "deleteSnapshot">, ids: readonly string[], inTime: () => boolean = () => true): Promise<{ gone: string[]; failed: number; untried: number }> {
  const sandboxes = await all(async (c) => deps.listSandboxes(c, "").then((p) => ({ items: p.sandboxes, next: p.next })), MAX_SANDBOX_PAGES, "sandboxes_incomplete");
  const used = new Set(sandboxes.map((s) => s.currentSnapshotId));
  const gone: string[] = [];
  let failed = 0;
  let untried = 0;
  for (const id of ids) {
    if (used.has(id)) continue;
    if (!inTime()) {
      untried++;
      continue;
    }
    try {
      let status = await deps.snapshotStatus(id);
      if (status !== null && status !== "deleted") {
        await deps.deleteSnapshot(id);
        status = await deps.snapshotStatus(id);
      }
      if (status === null || status === "deleted") gone.push(id);
      else failed++;
    } catch {
      // fx-swallow-ok: counted, and the copy stays on the list for the next pass
      failed++;
    }
  }
  return { gone, failed, untried };
}
