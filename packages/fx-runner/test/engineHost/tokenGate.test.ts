import { describe, expect, it } from "vitest";
import { createTokenGate, TOKEN_STALE_MS, TOKEN_WAIT_MS } from "../../src/engineHost/tokenGate.js";

/** D#587 bugs 107/114: a tick waits (bounded) for the session's repository token, and a gate that gives up or sees an old token says so once. */
function rig(initial: { size: number; mtimeMs: number } | undefined) {
  const t = { now: 1_000_000, file: initial };
  const lines: string[] = [];
  const gate = createTokenGate({ file: "/run/user/1/tok", now: () => t.now, log: (l) => lines.push(l), stat: () => t.file });
  return { t, lines, gate };
}

describe("the token gate", () => {
  it("holds a tick while the file is missing or empty, and lets it go the moment a token is there (bug 107: the first tick ran before token_put)", () => {
    const r = rig(undefined);
    expect(r.gate.ready()).toBe(false);
    r.t.file = { size: 0, mtimeMs: r.t.now };
    r.t.now += 5_000;
    expect(r.gate.ready()).toBe(false);
    r.t.file = { size: 390, mtimeMs: r.t.now };
    expect(r.gate.ready()).toBe(true);
    expect(r.lines).toEqual([]);
  });

  it("gives up after the bounded wait with ONE clear line, and later ticks of that stretch go without a second line", () => {
    const r = rig({ size: 0, mtimeMs: 0 });
    expect(r.gate.ready()).toBe(false);
    r.t.now += TOKEN_WAIT_MS - 1;
    expect(r.gate.ready()).toBe(false);
    r.t.now += 1;
    expect(r.gate.ready()).toBe(true);
    expect(r.gate.ready()).toBe(true);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain("repo_token_missing_at_tick");
  });

  it("a token that arrives after the gave-up stretch starts a new stretch: if it is wiped again, the wait and the line come again", () => {
    const r = rig(undefined);
    r.gate.ready();
    r.t.now += TOKEN_WAIT_MS;
    expect(r.gate.ready()).toBe(true);
    r.t.file = { size: 10, mtimeMs: r.t.now };
    expect(r.gate.ready()).toBe(true);
    r.t.file = { size: 0, mtimeMs: r.t.now };
    expect(r.gate.ready()).toBe(false);
    r.t.now += TOKEN_WAIT_MS;
    expect(r.gate.ready()).toBe(true);
    expect(r.lines).toHaveLength(2);
  });

  it("a token not replaced for over 55 minutes is said once (the refresh may be failing) and the tick still goes; a fresh one clears it", () => {
    const r = rig({ size: 390, mtimeMs: 1_000_000 });
    r.t.now += TOKEN_STALE_MS + 1;
    expect(r.gate.ready()).toBe(true);
    expect(r.gate.ready()).toBe(true);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain("repo_token_stale");
    r.t.file = { size: 390, mtimeMs: r.t.now };
    r.gate.ready();
    r.t.now += TOKEN_STALE_MS + 1;
    r.gate.ready();
    expect(r.lines).toHaveLength(2);
  });

  it("a session with no token file at all never waits, and a log that throws changes nothing", () => {
    const none = createTokenGate({ file: undefined, now: () => 0, log: () => undefined });
    expect(none.ready()).toBe(true);
    const throwing = createTokenGate({ file: "/x", now: () => 0, log: () => { throw new Error("disk"); }, stat: () => ({ size: 1, mtimeMs: -TOKEN_STALE_MS * 2 }) });
    expect(throwing.ready()).toBe(true);
  });
});
