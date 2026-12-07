import { describe, expect, it } from "vitest";
import { simulate } from "./helpers/supervisorSim.js";

/**
 * Forge FA-12b1, the stop races found at security review: a stop that lands while no process is running yet (before the first spawn, or between exits) used to leave the next spawn running with nobody to
 * end it, and a TERM sent just after a spawn, before the scope exists, was taken for "gone". Each window below has its own test.
 */
const gate = (): { open: () => void; wait: Promise<void> } => {
  let open: () => void = () => undefined;
  return { wait: new Promise<void>((resolve) => (open = resolve)), open };
};

describe("a stop that lands while no process is running", () => {
  it("during the check before a restart: nothing more is spawned and the stop resolves", async () => {
    const hold = gate();
    let calls = 0;
    const sim = simulate([{ afterMs: 100, code: 1 }, {}], [], { beforeRestart: async () => (calls++, await hold.wait, undefined) });
    await sim.advance(2_000);
    expect(calls).toBe(1);
    let stopped = false;
    void sim.supervisor.stop().then(() => (stopped = true));
    await sim.advance(10);
    hold.open();
    await sim.advance(60_000);
    expect(sim.spawns).toHaveLength(1);
    expect(sim.alive()).toBe(false);
    expect(stopped).toBe(true);
    expect(sim.reports.at(-1)).toEqual({ state: "stopped", code: "none" });
  });
  it("during the disk walk before a restart", async () => {
    const hold = gate();
    let walks = 0;
    const sim = simulate([{ afterMs: 100, code: 1 }, {}], [], {}, undefined, async () => {
      if (++walks === 2) await hold.wait;
      return { bytes: 0, entries: 0, capped: false };
    });
    await sim.advance(1_500);
    let stopped = false;
    void sim.supervisor.stop().then(() => (stopped = true));
    await sim.advance(10);
    hold.open();
    await sim.advance(60_000);
    expect(sim.spawns).toHaveLength(1);
    expect(sim.alive()).toBe(false);
    expect(stopped).toBe(true);
  });
  it("during the disk walk before the very first start", async () => {
    const hold = gate();
    const sim = simulate([{}], [], {}, undefined, async () => (await hold.wait, { bytes: 0, entries: 0, capped: false }));
    let stopped = false;
    void sim.supervisor.stop().then(() => (stopped = true));
    hold.open();
    await sim.advance(60_000);
    expect(sim.spawns).toHaveLength(0);
    expect(stopped).toBe(true);
  });
  it("while the socket is being made", async () => {
    const hold = gate();
    const sim = simulate([{}], [], {}, undefined, undefined, { listen: hold.wait });
    await sim.advance(1_000);
    let stopped = false;
    void sim.supervisor.stop().then(() => (stopped = true));
    await sim.advance(10);
    hold.open();
    await sim.advance(60_000);
    expect(sim.spawns).toHaveLength(0);
    expect(stopped).toBe(true);
  });
  it("while the memory counter is being read", async () => {
    const hold = gate();
    const sim = simulate([{}], [], {}, undefined, undefined, { oomRead: hold.wait });
    await sim.advance(1_000);
    let stopped = false;
    void sim.supervisor.stop().then(() => (stopped = true));
    await sim.advance(10);
    hold.open();
    await sim.advance(60_000);
    expect(sim.spawns).toHaveLength(0);
    expect(stopped).toBe(true);
  });
});

describe("a stop right after a spawn, before the scope exists", () => {
  it("repeats TERM until the scope is there, and does not report the scope empty while the process runs", async () => {
    const sim = simulate([{ registerMs: 3_000 }]);
    await sim.advance(100);
    expect(sim.spawns).toHaveLength(1);
    const done = sim.supervisor.stop();
    await sim.advance(5_000);
    expect(await done).toEqual({ empty: true });
    expect(sim.alive()).toBe(false);
    expect(sim.signals.filter((s) => s === "TERM").length).toBeGreaterThanOrEqual(3);
  });
  it("kills a process that ignores TERM once the scope exists, never giving up on an unregistered scope", async () => {
    const sim = simulate([{ registerMs: 12_000, obeysTerm: false }]);
    await sim.advance(100);
    const done = sim.supervisor.stop();
    await sim.advance(30_000);
    await done;
    expect(sim.alive()).toBe(false);
    expect(sim.signals).toContain("KILL");
  });
});

describe("FU-639: a stop kills until the process has exited", () => {
  it("a scope that registers after the kill window is passed (20 s, TERM ignored) does not leave stop() unsettled: the launched process is killed directly", async () => {
    const sim = simulate([{ registerMs: 20_000, obeysTerm: false }]);
    await sim.advance(100);
    const done = sim.supervisor.stop();
    await sim.advance(30_000);
    expect(await done).toEqual({ empty: true });
    expect(sim.alive()).toBe(false);
    expect(sim.signals).toContain("CHILDKILL");
  });
  it("with no direct kill available the stop still ends once the scope exists (the loop keeps signalling while the process lives)", async () => {
    const late = simulate([{ registerMs: 20_000, obeysTerm: false, directKill: false }]);
    await late.advance(100);
    const first = late.supervisor.stop();
    await late.advance(120_000);
    expect(await first).toEqual({ empty: true });
    expect(late.signals).not.toContain("CHILDKILL");
  });
});

describe("the check before a restart is given the stop signal", () => {
  it("it is aborted when stop() lands during it", async () => {
    let seen: AbortSignal | undefined;
    const hold = gate();
    const sim = simulate([{ afterMs: 100, code: 1 }, {}], [], { beforeRestart: async (signal) => ((seen = signal), await hold.wait, undefined) });
    await sim.advance(2_000);
    expect(seen?.aborted).toBe(false);
    void sim.supervisor.stop();
    await sim.advance(10);
    expect(seen?.aborted).toBe(true);
    hold.open();
    await sim.advance(60_000);
    expect(sim.spawns).toHaveLength(1);
  });
});
