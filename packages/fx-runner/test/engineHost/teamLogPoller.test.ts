/**
 * D#587 bug 71: the host runs the engine's team-log poll itself (a fake script stands in; no process is started here).
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openHostInbox } from "../../src/engineHost/hostInbox.js";
import type { ProcessSpec } from "../../src/engineHost/inboxReader.js";
import { createTeamLogPoller, POLL_EVERY_MS, POLL_TIMEOUT_MS, type TeamLogPoller } from "../../src/engineHost/teamLogPoller.js";
import { createTicker, type Ticker } from "../../src/engineHost/ticks.js";

const uid = process.getuid?.() ?? -1;
const START = Date.parse("2026-12-10T12:00:00.000Z");
const settle = async (): Promise<void> => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

describe("createTeamLogPoller", () => {
  const checkout = "/work/engine";
  const run = (existing: string[], runProcess: (s: ProcessSpec) => Promise<boolean>, logs: string[] = []): TeamLogPoller =>
    createTeamLogPoller({ stateDir: "/state", checkout, env: { PATH: "/bin" }, runProcess, scriptExists: (f) => existing.includes(f), log: (l) => logs.push(l) });

  it("runs the poll script with fixed argv, the checkout as cwd, the state dir in the env and a 60 s timeout, then the plan snapshot", async () => {
    const specs: ProcessSpec[] = [];
    const poller = run([`${checkout}/scripts/engine-team-log-poll.py`, `${checkout}/scripts/engine-plan-snapshot.py`], async (s) => (specs.push(s), true));
    expect(await poller.run()).toBe(true);
    expect(specs).toHaveLength(2);
    expect(specs[0]).toEqual({ file: "python3", args: [`${checkout}/scripts/engine-team-log-poll.py`], cwd: checkout, env: { PATH: "/bin", AUTONOMOUS_TEAM_STATE_DIR: "/state" }, timeoutMs: POLL_TIMEOUT_MS });
    expect(specs[1]?.args).toEqual([`${checkout}/scripts/engine-plan-snapshot.py`, "--if-changed"]);
  });

  it("a missing script (older engine) runs nothing and says so once", async () => {
    const logs: string[] = [];
    const specs: ProcessSpec[] = [];
    const poller = run([], async (s) => (specs.push(s), true), logs);
    expect(await poller.run()).toBe(false);
    expect(await poller.run()).toBe(false);
    expect(specs).toEqual([]);
    expect(logs).toEqual(["this engine version does not turn team-log asks into Inbox items"]);
  });

  it("a failing or throwing script returns false, logs once and never throws", async () => {
    const logs: string[] = [];
    let mode: "fail" | "throw" = "fail";
    const poller = run([`${checkout}/scripts/engine-team-log-poll.py`], async () => {
      if (mode === "throw") throw new Error("/secret/path boom");
      return false;
    }, logs);
    expect(await poller.run()).toBe(false);
    mode = "throw";
    expect(await poller.run()).toBe(false);
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain("/secret");
  });

  it("with no runner or no checkout nothing runs", async () => {
    expect(await createTeamLogPoller({ stateDir: "/s", checkout: "", env: {}, runProcess: async () => true }).run()).toBe(false);
    expect(await createTeamLogPoller({ stateDir: "/s", checkout, env: {} }).run()).toBe(false);
  });
});

describe("the ticker runs the poller", () => {
  let dir: string;
  let ticker: Ticker;
  let t: { now: number };
  let runs: number;
  let release: (() => void) | undefined;
  let hold: boolean;
  let sent: string[];
  let readerRuns: number;
  let readerPending: boolean;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "fx-b71-"));
    t = { now: START };
    runs = 0;
    hold = false;
    release = undefined;
    sent = [];
    readerRuns = 0;
    readerPending = false;
    const poller: TeamLogPoller = {
      run: async () => {
        runs++;
        if (hold) await new Promise<void>((resolve) => (release = resolve));
        return true;
      },
    };
    ticker = createTicker({
      send: (text) => (sent.push(text), true),
      touch: () => true,
      emit: () => undefined,
      now: () => t.now,
      after: () => () => undefined,
      settings: () => ({}),
      localClock: () => ({ date: "2026-12-10", hhmm: "10:00" }),
      credentialMode: () => "subscription",
      repoGhId: 1,
      gate: () => undefined,
      inbox: openHostInbox(dir, uid),
      teamLogPoller: poller,
      reader: {
        pending: () => readerPending,
        run: async () => {
          readerRuns++;
          readerPending = false;
          return true;
        },
      },
    });
  });
  afterEach(() => {
    ticker.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("runs on the first poll, then at most once per 90 s", async () => {
    ticker.poll();
    await settle();
    expect(runs).toBe(1);
    t.now += POLL_EVERY_MS - 1;
    ticker.poll();
    await settle();
    expect(runs).toBe(1);
    t.now += 2;
    ticker.poll();
    await settle();
    expect(runs).toBe(2);
  });

  it("never runs two at once", async () => {
    hold = true;
    ticker.poll();
    await settle();
    t.now += POLL_EVERY_MS * 2;
    ticker.poll();
    await settle();
    expect(runs).toBe(1);
    release?.();
    await settle();
    ticker.poll();
    await settle();
    expect(runs).toBe(2);
  });

  it("does not run during a turn, and runs once right after the turn ends", async () => {
    ticker.poll();
    await settle();
    expect(runs).toBe(1);
    ticker.request("loop");
    ticker.poll();
    await settle();
    expect(sent).toHaveLength(1);
    t.now += POLL_EVERY_MS * 3;
    ticker.poll();
    await settle();
    expect(runs).toBe(1); // a turn is in flight
    ticker.onTurn({ ok: true });
    await settle();
    expect(runs).toBe(2); // right after the turn, though 90 s has not passed since the last run
  });

  it("the inbox reader does not start while the poll runs, and runs as soon as it ends", async () => {
    hold = true;
    ticker.poll();
    await settle();
    expect(runs).toBe(1);
    readerPending = true; // a command arrives during the poll
    t.now += 1000;
    ticker.poll();
    await settle();
    expect(readerRuns).toBe(0);
    release?.();
    await settle();
    expect(readerRuns).toBe(1); // promptly, not at the next 90 s
  });
});
