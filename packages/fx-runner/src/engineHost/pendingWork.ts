/**
 * HOST-CONTINUOUS-TURNS: does the engine have work that is ready to go on right now? Decided from the engine's own state files, never from the model's text.
 * The files, in the engine's formats (`fx_engine/spawn_queue.py`, `scripts/lib/engine_emit.py`):
 *  - `<checkout>/.autonomous-team/spawn-queue.json`: `{"pending":[{id, role, discussion, pr, priority, enqueued_at, ttl_seconds, ...}], "active":[{id, role, discussion, started_at, ...}], ...}`.
 *    `pending` is the ready queue, `active` the agents the queue has handed out. A pending item older than its `ttl_seconds` is one the engine reaps, so it is not work.
 *  - `<state dir>/engine-events.jsonl` (one EB-1 event per line, one writer) and its rotated `.1`: an agent is in flight between `agent_started` and the `agent_stopped` of the
 *    `agent_linked` id; a merge lane is open while its latest `merge_lane` state is `queued` or `testing`; an ask is open between `ask_raised` and `ask_cleared`.
 * The events are folded from the WHOLE history, never a tail: an ask that has waited a long time must still hold its work, and "not seen" is not "answered". The reader scans `.1` and
 * then the current file at its first call, afterwards reads only appended bytes, and follows a rotation by inode (the old file's unread end is then in `.1`). Anything it cannot
 * account for (a read error, a history over `HISTORY_MAX_BYTES`, a rotation that skipped bytes it never read, a file that shrank) drops what it knew and scans again, and if that scan
 * fails the answer is "unknown", which never chains. Asks already seen are carried across a rescan, and only an `ask_cleared` frees them: the engine keeps one rotated file, so after a
 * second rotation nothing on disk could say they were cleared. Known limit: a restart of the host starts with no carried asks, so an ask whose raising line has rotated out of both files
 * before the restart is not seen.
 * Only ready items and open merge lanes are work (`hasWork`): an agent that is merely running has nothing for the host to do. Agents stay in the fingerprint so a change is still seen.
 * Work that waits on an open ask is not counted: an ask with a Discussion or PR holds the items for that number; an ask with neither (`budget`, `credential`) holds everything.
 * The files are opened without following a link; each must be a plain file of this user. Group write is not refused (umask 002 is normal); the checkout's queue is writable by the model
 * anyway, so the mode would add nothing. Nothing from a file is ever returned but numbers and a fingerprint.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { ENGINE_EVENTS_FILE } from "./hostFeeds.js";

export const QUEUE_FILE_NAME = "spawn-queue.json";
export const QUEUE_MAX_BYTES = 1024 * 1024;
/** The engine rotates the events file at 50 MiB, so the current file and `.1` together stay under about 100 MiB; a history larger than this is not trusted. */
export const HISTORY_MAX_BYTES = 128 * 1024 * 1024;
const CHUNK = 1024 * 1024;
const LINE_MAX = 64 * 1024;
/** An agent that started this long ago and never stopped is not counted (the engine's longest role timeout is 60 minutes). */
const IN_FLIGHT_MAX_MS = 2 * 60 * 60_000;
/** Asks with no Discussion or PR hold all work only when they are one of these kinds. */
const GLOBAL_ASK_KINDS: ReadonlySet<string> = new Set(["budget", "credential"]);
const OPEN_LANE_STATES: ReadonlySet<string> = new Set(["queued", "testing"]);
const RELEVANT = /"kind":"(?:ask_raised|ask_cleared|merge_lane|agent_started|agent_linked|agent_stopped)"/;

export interface PendingWork {
  /** Ready queue items that no open ask holds. */
  ready: number;
  /** Agents in flight that no open ask holds. Never work by itself. */
  inFlight: number;
  /** Open merge lanes that no open ask holds. */
  lanes: number;
  /** Items that are held by an open ask (not work). */
  held: number;
  /** Same text when the same work is there: how the ticker tells that a turn changed nothing. */
  fingerprint: string;
}
export type PendingWorkReader = () => PendingWork | undefined;

/** A running agent alone is not work: the host has nothing to start or advance for it. */
export const hasWork = (w: PendingWork): boolean => w.ready + w.lanes > 0;

interface Opened {
  fd: number;
  size: number;
  ino: number;
}
/** Opens a plain file of this user without following a link; undefined when it is absent, and an error when it is not safe. */
function openPlain(file: string, uid: number): Opened | undefined {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st === undefined) return undefined;
  if (st.isSymbolicLink() || !st.isFile()) throw new Error("not a plain file");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  const open = fstatSync(fd);
  if (!open.isFile() || open.uid !== uid) {
    closeSync(fd);
    throw new Error("not ours");
  }
  return { fd, size: open.size, ino: open.ino };
}

function readQueue(file: string, uid: number): string | undefined {
  const o = openPlain(file, uid);
  if (o === undefined) return undefined;
  try {
    if (o.size > QUEUE_MAX_BYTES) throw new Error("too large");
    const buf = Buffer.alloc(o.size);
    readSync(o.fd, buf, 0, o.size, 0);
    return buf.toString("utf8");
  } finally {
    closeSync(o.fd);
  }
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const asRecord = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const num = (v: unknown): number | undefined => (isNum(v) ? v : undefined);

function parseJson(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined;
  try {
    return asRecord(JSON.parse(text));
  } catch {
    // fx-swallow-ok: text that is not JSON is no work
    return undefined;
  }
}

/** The most lane and agent entries kept; the oldest go first. Asks are never capped: a dropped ask would let its work chain. */
const STATE_CAP = 2000;

/** What the events say, folded line by line. */
class History {
  asks: Map<string, { discussion: number | undefined; pr: number | undefined; everything: boolean }>;
  /** Open lanes only: a lane that is merged, failed, dequeued or refused is dropped. */
  lanes = new Map<number, { discussion: number | undefined; state: string }>();
  started = new Map<string, { discussion: number | undefined; at: number; agentId?: string }>();
  /** The linked agent id to its spawn id, so `agent_stopped` finds its entry at once. */
  private byAgent = new Map<string, string>();

  constructor(carriedAsks?: ReadonlyMap<string, { discussion: number | undefined; pr: number | undefined; everything: boolean }>) {
    this.asks = new Map(carriedAsks ?? []);
  }

  private dropStarted(launchKey: string): void {
    const s = this.started.get(launchKey);
    if (s?.agentId !== undefined) this.byAgent.delete(s.agentId);
    this.started.delete(launchKey);
  }

  fold(line: string): void {
    if (line.length > LINE_MAX || !RELEVANT.test(line)) return;
    const e = parseJson(line);
    if (e === undefined) return;
    switch (e.kind) {
      case "ask_raised":
        if (typeof e.ask_id === "string") this.asks.set(e.ask_id, { discussion: num(e.discussion), pr: num(e.pr), everything: num(e.discussion) === undefined && num(e.pr) === undefined && GLOBAL_ASK_KINDS.has(String(e.ask_kind)) });
        break;
      case "ask_cleared":
        if (typeof e.ask_id === "string") this.asks.delete(e.ask_id);
        break;
      case "merge_lane":
        if (isNum(e.pr) && typeof e.state === "string") {
          if (OPEN_LANE_STATES.has(e.state)) {
            this.lanes.delete(e.pr); // re-inserted last, so the oldest is the first key
            this.lanes.set(e.pr, { discussion: num(e.discussion), state: e.state });
            if (this.lanes.size > STATE_CAP) this.lanes.delete(this.lanes.keys().next().value as number);
          } else this.lanes.delete(e.pr);
        }
        break;
      case "agent_started":
        if (typeof e["spawn_id"] === "string") {
          this.dropStarted(e["spawn_id"]);
          this.started.set(e["spawn_id"], { discussion: num(e.discussion), at: Date.parse(String(e.ts)) });
          if (this.started.size > STATE_CAP) this.dropStarted(this.started.keys().next().value as string);
        }
        break;
      case "agent_linked": {
        const s = typeof e["spawn_id"] === "string" ? this.started.get(e["spawn_id"]) : undefined;
        if (s !== undefined && typeof e.agent_id === "string") {
          s.agentId = e.agent_id;
          this.byAgent.set(e.agent_id, e["spawn_id"] as string);
        }
        break;
      }
      case "agent_stopped": {
        const launchKey = typeof e.agent_id === "string" ? this.byAgent.get(e.agent_id) : undefined;
        if (launchKey !== undefined) this.dropStarted(launchKey);
        break;
      }
    }
  }
}

/** Follows `engine-events.jsonl` (and `.1`) into a `History`. */
class EventsFollower {
  private history = new History();
  private ino = -1;
  private offset = 0;
  private carry: Buffer = Buffer.alloc(0);
  private scanned = false;
  private total = 0;

  constructor(private readonly file: string, private readonly uid: number) {}

  /** Reads `[from, size)` of an open file into the history, complete lines only; returns the offset reached. */
  private consume(o: Opened, from: number): number {
    let pos = from;
    while (pos < o.size) {
      const want = Math.min(CHUNK, o.size - pos);
      this.total += want;
      if (this.total > HISTORY_MAX_BYTES) throw new Error("history too large");
      const buf = Buffer.alloc(want);
      const got = readSync(o.fd, buf, 0, want, pos);
      if (got <= 0) throw new Error("short read");
      pos += got;
      const all = this.carry.length === 0 ? buf.subarray(0, got) : Buffer.concat([this.carry, buf.subarray(0, got)]);
      const last = all.lastIndexOf(0x0a);
      if (last < 0) {
        if (all.length > LINE_MAX) throw new Error("line too long");
        this.carry = Buffer.from(all);
        continue;
      }
      for (const line of all.subarray(0, last).toString("utf8").split("\n")) if (line !== "") this.history.fold(line);
      this.carry = Buffer.from(all.subarray(last + 1));
    }
    return pos;
  }

  private fullScan(): void {
    // The asks seen so far go into the new history: only an `ask_cleared` frees one.
    this.history = new History(this.history.asks);
    this.carry = Buffer.alloc(0);
    this.total = 0;
    this.scanned = false;
    const rotated = openPlain(`${this.file}.1`, this.uid);
    if (rotated !== undefined) {
      try {
        this.consume(rotated, 0);
      } finally {
        closeSync(rotated.fd);
      }
      // A line cut at the end of the rotated file belongs to no one: the engine rotates between lines.
      this.carry = Buffer.alloc(0);
    }
    const cur = openPlain(this.file, this.uid);
    if (cur === undefined) {
      this.ino = -1;
      this.offset = 0;
    } else {
      try {
        this.offset = this.consume(cur, 0);
        this.ino = cur.ino;
      } finally {
        closeSync(cur.fd);
      }
    }
    this.scanned = true;
  }

  /** The history up to now, or undefined when it cannot be known in full. */
  read(): History | undefined {
    try {
      if (!this.scanned) this.fullScan();
      else {
        let rescan = false;
        const cur = openPlain(this.file, this.uid);
        if (cur === undefined) {
          // The file we followed is gone: start over from whatever is there.
          rescan = this.ino !== -1;
        } else {
          // The descriptor is closed here, once, and nowhere else; a rescan (which opens its own) runs after it is closed.
          try {
            if (cur.ino === this.ino && cur.size >= this.offset) this.offset = this.consume(cur, this.offset);
            else rescan = true;
          } finally {
            closeSync(cur.fd);
          }
        }
        if (rescan) this.fullScan();
      }
      return this.history;
    } catch {
      // fx-swallow-ok: a history that cannot be read in full is "unknown" (no chain); the next call scans again. Nothing of it or its path is reported.
      this.scanned = false;
      return undefined;
    }
  }
}

export function createPendingWorkReader(deps: { stateDir: string; checkout: string; uid: number; now: () => number }): PendingWorkReader {
  const follower = new EventsFollower(path.join(deps.stateDir, ENGINE_EVENTS_FILE), deps.uid);
  return () => {
    try {
      const queueText = deps.checkout === "" ? undefined : readQueue(path.join(deps.checkout, ".autonomous-team", QUEUE_FILE_NAME), deps.uid);
      const history = follower.read();
      // An events history that cannot be read in full is unknown, and an ask we cannot see might hold everything: no answer.
      if (history === undefined) return undefined;
      const now = deps.now();

      const holdsAll = [...history.asks.values()].some((a) => a.everything);
      const heldDiscussions = new Set<number>();
      const heldPrs = new Set<number>();
      for (const a of history.asks.values()) {
        if (a.discussion !== undefined) heldDiscussions.add(a.discussion);
        if (a.pr !== undefined) heldPrs.add(a.pr);
      }
      const isHeld = (discussion: number | undefined, pr: number | undefined): boolean => holdsAll || (discussion !== undefined && heldDiscussions.has(discussion)) || (pr !== undefined && heldPrs.has(pr));

      const count = { ready: 0, inFlight: 0, lanes: 0, held: 0 };
      const parts: string[] = [];
      const take = (field: "ready" | "inFlight" | "lanes", tag: string, discussion: number | undefined, pr: number | undefined): void => {
        if (isHeld(discussion, pr)) count.held++;
        else {
          count[field]++;
          parts.push(tag);
        }
      };

      const queue = parseJson(queueText);
      for (const item of Array.isArray(queue?.pending) ? (queue.pending as unknown[]) : []) {
        const p = asRecord(item);
        if (p === undefined || typeof p.id !== "string") continue;
        const enq = typeof p.enqueued_at === "string" ? Date.parse(p.enqueued_at) : NaN;
        const ttl = typeof p.ttl_seconds === "number" ? p.ttl_seconds : 7200;
        if (Number.isFinite(enq) && enq + ttl * 1000 < now) continue;
        take("ready", `q:${p.id}`, num(p.discussion), num(p.pr));
      }
      for (const item of Array.isArray(queue?.active) ? (queue.active as unknown[]) : []) {
        const a = asRecord(item);
        if (a === undefined || typeof a.id !== "string") continue;
        const at = typeof a.started_at === "string" ? Date.parse(a.started_at) : NaN;
        if (Number.isFinite(at) && now - at > IN_FLIGHT_MAX_MS) continue;
        take("inFlight", `a:${a.id}`, num(a.discussion), undefined);
      }
      for (const [launchKey, s] of history.started) {
        if (Number.isFinite(s.at) && now - s.at > IN_FLIGHT_MAX_MS) continue;
        take("inFlight", `s:${launchKey}`, s.discussion, undefined);
      }
      for (const [pr, l] of history.lanes) if (OPEN_LANE_STATES.has(l.state)) take("lanes", `l:${pr}:${l.state}`, l.discussion, pr);
      return { ...count, fingerprint: parts.sort().join(",") };
    } catch {
      // fx-swallow-ok: a read that failed in any way (a queue that is a link, too large or not ours included) is "unknown": no chain, and the host falls back to its timed tick
      return undefined;
    }
  };
}
