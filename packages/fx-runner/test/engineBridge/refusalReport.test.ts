import { describe, expect, it } from "vitest";
import type { EngineEventsMessage } from "@fulcrumaxe/runner-protocol";
import { createRefusalReporter, QUEUE_MAX, RETRY_AFTER_MS } from "../../src/engineBridge/refusalReport.js";
import type { SendOutcome } from "../../src/engineBridge/upload.js";
import { manualClock } from "../helpers/manualClock.js";

const REPO = 77;
const make = (answers: SendOutcome[] = [], version = "0.1.1") => {
  const clock = manualClock(Date.parse("2026-12-11T10:00:00.000Z"));
  const sent: EngineEventsMessage[] = [];
  let n = 0;
  const reporter = createRefusalReporter({
    clock,
    bridgeVersion: version,
    newId: () => `0b9b3a52-6c1e-4c53-9d5f-1f3f2a6f7a${String(++n).padStart(2, "0")}`,
    send: async (message) => {
      sent.push(JSON.parse(JSON.stringify(message)) as EngineEventsMessage);
      return answers.shift() ?? { kind: "accepted", last: message.events.at(-1)!.seq };
    },
  });
  return { reporter, sent, clock };
};
const kinds = (m: EngineEventsMessage): string[] => m.events.map((e) => e.kind + ("reason" in e ? `:${e.reason}` : ""));

describe("the runner's refusal report", () => {
  it("says a refusal once, however many passes see it, with a closed word and nothing else", async () => {
    const { reporter, sent } = make();
    for (let pass = 0; pass < 5; pass++) {
      reporter.refused(REPO, "unsafe_manifest");
      await reporter.flush();
    }
    expect(sent).toHaveLength(1);
    expect(kinds(sent[0]!)).toEqual(["bridge_refused:unsafe_manifest"]);
    expect(sent[0]!.session).toEqual({ engine_instance_id: "0b9b3a52-6c1e-4c53-9d5f-1f3f2a6f7a01", repo_gh_id: REPO, engine_version: "0.1.1" });
    expect(Object.keys(sent[0]!.events[0]!).sort()).toEqual(["engine_instance_id", "kind", "reason", "seq", "ts", "v"]);
  });

  it("says a changed reason once more, and a recovery once, in one session with a seq that only grows", async () => {
    const { reporter, sent } = make();
    reporter.refused(REPO, "unsafe_manifest");
    await reporter.flush();
    reporter.refused(REPO, "bad_version");
    reporter.refused(REPO, "bad_version");
    await reporter.flush();
    reporter.started(REPO);
    reporter.started(REPO);
    await reporter.flush();
    expect(sent.map(kinds)).toEqual([["bridge_refused:unsafe_manifest"], ["bridge_refused:bad_version"], ["bridge_recovered"]]);
    expect(sent.map((m) => m.events[0]!.seq)).toEqual([0, 1, 2]);
    expect(new Set(sent.map((m) => m.session.engine_instance_id)).size).toBe(1);
    // a later refusal of the same repo is a change again
    reporter.refused(REPO, "bad_version");
    await reporter.flush();
    expect(sent).toHaveLength(4);
    expect(kinds(sent[3]!)).toEqual(["bridge_refused:bad_version"]);
  });

  it("says nothing for a repo that starts clean, and a recovery only for a refusal it reported", async () => {
    const { reporter, sent } = make();
    reporter.started(REPO);
    await reporter.flush();
    expect(sent).toEqual([]);
    reporter.refused(REPO, "no_manifest");
    reporter.started(REPO);
    await reporter.flush();
    expect(sent.map(kinds)).toEqual([["bridge_refused:no_manifest", "bridge_recovered"]]);
  });

  it("keeps each repo in a session of its own, and forgets a repo that left", async () => {
    const { reporter, sent } = make();
    reporter.refused(1, "unsafe_manifest");
    reporter.refused(2, "unsafe_manifest");
    await reporter.flush();
    expect(sent.map((m) => [m.session.repo_gh_id, m.events[0]!.seq])).toEqual([[1, 0], [2, 0]]);
    expect(new Set(sent.map((m) => m.session.engine_instance_id)).size).toBe(2);
    reporter.keepOnly(new Set([2]));
    reporter.refused(1, "unsafe_manifest");
    await reporter.flush();
    expect(sent).toHaveLength(3);
    expect(sent[2]!.session.repo_gh_id).toBe(1);
    expect(sent[2]!.events[0]!.seq).toBe(0);
  });

  it("keeps an event the cloud could not take and sends it again after a pause, not on the next pass", async () => {
    const { reporter, sent, clock } = make([{ kind: "retry", why: "network" }]);
    reporter.refused(REPO, "unsafe_manifest");
    await reporter.flush();
    await reporter.flush();
    expect(sent).toHaveLength(1);
    await clock.advance(RETRY_AFTER_MS + 1, 1000);
    await reporter.flush();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    await reporter.flush();
    expect(sent).toHaveLength(2);
  });

  it("backs off after a conflict that names no held seq, like any other failure, and keeps the event", async () => {
    const { reporter, sent, clock } = make([{ kind: "conflict", last: null }]);
    reporter.refused(REPO, "unsafe_manifest");
    await reporter.flush();
    await reporter.flush();
    expect(sent).toHaveLength(1);
    await clock.advance(RETRY_AFTER_MS + 1, 1000);
    await reporter.flush();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
  });

  it("drops what the cloud refuses outright or switches off, waits out a quota, and trims what the cloud already holds", async () => {
    const { reporter, sent, clock } = make([{ kind: "retry", why: "refused" }, { kind: "off" }, { kind: "quota", waitS: 120 }, { kind: "conflict", last: 0 }]);
    reporter.refused(1, "unsafe_manifest");
    await reporter.flush();
    await reporter.flush();
    expect(sent).toHaveLength(1);
    reporter.refused(2, "unsafe_manifest");
    await reporter.flush();
    await reporter.flush();
    expect(sent).toHaveLength(2);
    reporter.refused(3, "unsafe_manifest");
    await reporter.flush();
    await reporter.flush();
    expect(sent).toHaveLength(3);
    await clock.advance(121_000, 1000);
    reporter.started(3);
    await reporter.flush();
    expect(sent.map(kinds).slice(3)).toEqual([["bridge_refused:unsafe_manifest", "bridge_recovered"]]);
    await reporter.flush();
    expect(sent).toHaveLength(5);
    expect(kinds(sent[4]!)).toEqual(["bridge_recovered"]);
  });

  it("keeps at most the newest events while the cloud is out of reach, and a send that throws is a failure to reach it", async () => {
    const { reporter, sent } = make([{ kind: "retry", why: "server" }]);
    for (let i = 0; i < QUEUE_MAX + 5; i++) {
      reporter.refused(REPO, i % 2 === 0 ? "unsafe_manifest" : "bad_version");
    }
    await reporter.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.events).toHaveLength(QUEUE_MAX);
    expect(sent[0]!.events[0]!.seq).toBe(5);
    const thrower = createRefusalReporter({ clock: manualClock(Date.now()), bridgeVersion: "0.1.1", send: async () => { throw new Error("/secret/address unreachable"); } });
    thrower.refused(REPO, "unexpected");
    await expect(thrower.flush()).resolves.toBeUndefined();
  });

  it("sends nothing when the runner's own version is not a dotted number (every request would be a 400)", async () => {
    const { reporter, sent } = make([], "0.1.1-rc1");
    reporter.refused(REPO, "unsafe_manifest");
    await reporter.flush();
    expect(sent).toEqual([]);
  });
});
