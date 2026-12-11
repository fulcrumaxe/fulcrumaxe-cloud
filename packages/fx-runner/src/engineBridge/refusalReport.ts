/**
 * D#587 live bug 78: tells the cloud, in a closed word, why the runner will not bridge a repo, and when it does again.
 *
 * Until now a refusal (an engine install record another user could write, say) went only to the runner's own status file, and the Team page said "Engine silent" with nothing else. A refused repo has no loop and
 * so no session of its own; this reporter keeps one small session of the runner's own facts per repo (an instance id made when the daemon starts, `seq` counting from 0) and sends `bridge_refused` and
 * `bridge_recovered` in it.
 *
 *  - One event per change. The state held per repo is the last reason reported (or "ok"), so the same refusal seen again on the next pass says nothing, a different reason says it once, and `recovered` is sent only
 *    when a refusal had been reported. A daemon that restarts forgets the state and reports a refusal that is still there once more; it cannot know it never said "recovered" before it went, so a repo that starts clean
 *    after a restart says nothing (the cloud reads a refusal as over once the repo's bridge heartbeats after it).
 *  - Closed words only: the reason is one of `BRIDGE_REFUSAL_REASONS`; no path, file name or line of a file is ever put in an event.
 *  - Nothing blocks the bridge. A send that fails is kept (at most `QUEUE_MAX` events a repo) and tried again after a pause; a cloud that refuses the event outright (400, an older cloud that does not know the kinds)
 *    or turns the repo off drops it.
 */
import { randomUUID } from "node:crypto";
import { BRIDGE_REFUSAL_REASONS, ENGINE_VERSION_PATTERN, EngineEvent, type EngineEventsMessage } from "@fulcrumaxe/runner-protocol";
import type { Clock } from "../daemon/lease.js";
import type { SendOutcome } from "./upload.js";

export type BridgeRefusalReason = (typeof BRIDGE_REFUSAL_REASONS)[number];
/** The most events kept for a repo while the cloud cannot be reached: the newest. */
export const QUEUE_MAX = 20;
/** How long a failed send waits before the next try. */
export const RETRY_AFTER_MS = 60_000;

interface Held {
  instance: string;
  seq: number;
  /** The last word said for the repo: a reason, or "ok" once a recovery was reported (or the repo started with no refusal to take back). Absent: nothing said yet. */
  said: BridgeRefusalReason | "ok" | undefined;
  queue: EngineEvent[];
  notBefore: number;
}

export interface RefusalReporter {
  /** The repo is refused for `reason`. Queues one event unless that is the reason already reported. */
  refused(repoGhId: number, reason: BridgeRefusalReason): void;
  /** The repo's bridge started. Queues `bridge_recovered` only when a refusal was reported and not yet taken back. */
  started(repoGhId: number): void;
  /** Forgets every repo not in `ids` (a repo that left the settings). */
  keepOnly(ids: ReadonlySet<number>): void;
  /** Sends what is queued, one request a repo. Never throws. */
  flush(): Promise<void>;
}

export function createRefusalReporter(deps: { send: (message: EngineEventsMessage) => Promise<SendOutcome>; clock: Clock; bridgeVersion: string; newId?: () => string }): RefusalReporter {
  const held = new Map<number, Held>();
  const entry = (id: number): Held => {
    let h = held.get(id);
    if (h === undefined) {
      h = { instance: (deps.newId ?? randomUUID)(), seq: 0, said: undefined, queue: [], notBefore: 0 };
      held.set(id, h);
    }
    return h;
  };
  const push = (h: Held, rest: { kind: "bridge_refused"; reason: BridgeRefusalReason } | { kind: "bridge_recovered" }): void => {
    const parsed = EngineEvent.safeParse({ v: 1, engine_instance_id: h.instance, seq: h.seq, ts: deps.clock.now().toISOString(), ...rest });
    if (!parsed.success) return;
    h.seq += 1;
    h.queue.push(parsed.data);
    if (h.queue.length > QUEUE_MAX) h.queue.splice(0, h.queue.length - QUEUE_MAX);
  };
  return {
    refused(id, reason) {
      const h = entry(id);
      if (h.said === reason) return;
      h.said = reason;
      push(h, { kind: "bridge_refused", reason });
    },
    started(id) {
      const h = held.get(id);
      if (h === undefined) return;
      const was = h.said;
      h.said = "ok";
      if (was !== undefined && was !== "ok") push(h, { kind: "bridge_recovered" });
    },
    keepOnly(ids) {
      for (const id of [...held.keys()]) if (!ids.has(id)) held.delete(id);
    },
    async flush() {
      // A version that is not a dotted number would make every request a 400 (the loop refuses it the same way); there is then nothing to send, and what is queued is dropped.
      if (!ENGINE_VERSION_PATTERN.test(deps.bridgeVersion)) {
        for (const h of held.values()) h.queue = [];
        return;
      }
      const now = deps.clock.now().getTime();
      for (const [repoGhId, h] of [...held]) {
        if (h.queue.length === 0 || now < h.notBefore) continue;
        const events = h.queue.slice(0, 100);
        let outcome: SendOutcome;
        try {
          outcome = await deps.send({ session: { engine_instance_id: h.instance, repo_gh_id: repoGhId, engine_version: deps.bridgeVersion }, events });
        } catch {
          // fx-swallow-ok: the uploader itself never throws; a send that does is treated as a network failure (the error could name an address), and the events wait for the next try
          outcome = { kind: "retry", why: "network" };
        }
        // The repo may have been forgotten while the request was out: nothing of it is kept then.
        if (held.get(repoGhId) !== h) continue;
        const sent = events.length;
        switch (outcome.kind) {
          case "accepted":
            h.queue.splice(0, sent);
            break;
          case "conflict":
            // The cloud holds up to `last`: what it holds is not sent again, and the rest goes on the next pass.
            // An answer that names nothing held keeps the queue and waits like any other failure, so it is not asked again on every pass.
            if (outcome.last === null) h.notBefore = now + RETRY_AFTER_MS;
            else h.queue = h.queue.filter((e) => e.seq > outcome.last!);
            break;
          case "off":
            h.queue = [];
            break;
          case "quota":
            h.notBefore = now + outcome.waitS * 1000;
            break;
          case "retry":
            // A 400 is the cloud saying it will not take this event (an older cloud, or a word it does not know): sending it again changes nothing.
            if (outcome.why === "refused") h.queue.splice(0, sent);
            else h.notBefore = now + RETRY_AFTER_MS;
            break;
        }
      }
    },
  };
}
