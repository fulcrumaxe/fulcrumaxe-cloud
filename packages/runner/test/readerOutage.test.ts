import { setTimeout as realSleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { READ_FAILURE_LIMIT, READ_OUTAGE_MS, READ_PAUSE_MAX_MS, READ_PAUSE_MS } from "../src/vercelSandboxPort.js";
import type { RecordingVmOptions } from "./helpers/recorderSdk.js";
import { assistantLine, resultLine, sliceRig, type SliceStore } from "./helpers/sliceRig.js";

/**
 * A provider outage while a run is read. The provider behaviour assumed: during an outage every request fails at once (an HTTP 5xx or a lost connection) while the
 * command in the sandbox runs on and its record file is intact; afterwards requests work again. Here the read command exits non-zero for as long as the outage lasts.
 */
const OUTAGE_MS = 1_500;
function outage(until: { at: number }): RecordingVmOptions & { failed: number[] } {
  const vm: RecordingVmOptions & { failed: number[] } = { failed: [] };
  vm.readFilter = (data) => {
    const down = Date.now() < until.at;
    vm.readExit = down ? 1 : 0;
    if (down) vm.failed.push(Date.now());
    return data;
  };
  return vm;
}
const endless = { lines: [assistantLine("m1", 10)], endless: true };
const rigFor = (vm: RecordingVmOptions) => sliceRig({ script: endless, vm, reader: { outageMs: OUTAGE_MS, pauseMs: 20 } });
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 30));

/** Slices until one ends the run or `ms` have passed. */
async function follow(rig: ReturnType<typeof rigFor>, cmdId: string, sliceMs: number, ms: number) {
  const until = Date.now() + ms;
  let slices = 0;
  let last = "slice";
  while (last === "slice" && Date.now() < until) {
    last = (await rig.slice(cmdId, rig.store, { untilMs: Date.now() + sliceMs })).kind;
    slices++;
  }
  return { slices, last };
}

async function started(vm: RecordingVmOptions) {
  const rig = rigFor(vm);
  const cmdId = await rig.startCommand();
  await settle();
  await rig.slice(cmdId, rig.store, { maxRecords: 2 });
  return { rig, cmdId };
}
const saved = (store: SliceStore) => ({ failures: store.cp?.readFailures, since: store.cp?.reader.failingSince });

describe("a provider outage while the run is read", () => {
  it("the shipped bounds survive an outage of two minutes and notice a lost sandbox within a few", () => {
    expect(READ_OUTAGE_MS).toBeGreaterThan(120_000);
    expect(READ_OUTAGE_MS + READ_PAUSE_MAX_MS).toBeLessThanOrEqual(4 * 60_000);
    expect(READ_PAUSE_MS).toBeGreaterThanOrEqual(1_000);
  });

  it("an outage shorter than the bound is waited out with growing pauses, however many reads fail, and the run is read on", async () => {
    const until = { at: 0 };
    const vm = outage(until);
    const { rig, cmdId } = await started(vm);
    until.at = Date.now() + 700;
    expect((await follow(rig, cmdId, 1_200, 1_200)).last).toBe("slice");
    expect(rig.flags).not.toContain("reader_unavailable");
    expect(vm.failed.length).toBeGreaterThan(READ_FAILURE_LIMIT);
    expect(vm.failed.length).toBeLessThan(10); // paused, not spinning
    const gaps = vm.failed.slice(1).map((t, i) => t - vm.failed[i]!);
    expect(gaps.at(-1)!).toBeGreaterThan(gaps[0]! * 4);
    expect(saved(rig.store)).toEqual({ failures: 0, since: undefined }); // the good read cleared the streak
  });

  it("an outage across several hand-overs keeps the time it began, and is still survived", async () => {
    const until = { at: 0 };
    const { rig, cmdId } = await started(outage(until));
    const began = Date.now();
    until.at = began + 900;
    await rig.slice(cmdId, rig.store, { untilMs: Date.now() + 100 });
    const first = saved(rig.store);
    await rig.slice(cmdId, rig.store, { untilMs: Date.now() + 100 });
    const second = saved(rig.store);
    expect(second.failures!).toBeGreaterThan(first.failures!);
    expect(second.since).toBe(first.since);
    expect(first.since!).toBeGreaterThanOrEqual(began);
    const r = await follow(rig, cmdId, 100, 1_300);
    expect(r.last).toBe("slice");
    expect(r.slices).toBeGreaterThan(3);
    expect(rig.flags).not.toContain("reader_unavailable");
    expect(saved(rig.store).failures).toBe(0);
  });

  it("an outage that does not end is given up once the bound has passed, in one slice or across short ones", async () => {
    for (const sliceMs of [10_000, 100]) {
      const until = { at: 0 };
      const { rig, cmdId } = await started(outage(until));
      const began = Date.now();
      until.at = began + 60_000;
      const r = await follow(rig, cmdId, sliceMs, 8_000);
      expect(r.last, String(sliceMs)).toBe("rejected");
      expect(rig.flags).toContain("reader_unavailable");
      expect(Date.now() - began).toBeGreaterThanOrEqual(OUTAGE_MS);
      expect(Date.now() - began).toBeLessThan(OUTAGE_MS + 4_000);
    }
  }, 20_000);
});

const finite = { lines: [assistantLine("m1", 10), assistantLine("m2", 7), resultLine("done")] };

/** The shipped bound and pauses (nothing overridden), with the clock and the pauses run by the test. The command's `wait` keeps its real, short timeout. */
async function onTheShippedBounds(script: typeof finite | typeof endless, downForMs: number) {
  const until = { at: 0 };
  const vm = outage(until);
  const rig = sliceRig({ script, vm, reader: { outageMs: undefined, pauseMs: undefined } });
  const cmdId = await rig.startCommand();
  await settle();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const began = Date.now();
  until.at = began + downForMs;
  let done: { kind: string; atMs: number } | undefined;
  const slice = rig.slice(cmdId, rig.store, { untilMs: began + 3_600_000 }).then((r) => {
    done = { kind: r.kind, atMs: Date.now() - began };
    return r;
  });
  /** Runs the fake clock a second at a time until the slice ends or `ms` of it have passed. */
  const pass = async (ms: number) => {
    for (let t = 0; t < ms && done === undefined; t += 1_000) {
      await vi.advanceTimersByTimeAsync(1_000);
      await realSleep(25);
    }
    return done;
  };
  return { rig, vm, slice, pass, ended: () => done };
}

describe("the shipped outage bound, run as shipped", () => {
  afterEach(() => void vi.useRealTimers());

  it("waits out an outage of two and a half minutes", async () => {
    const r = await onTheShippedBounds(endless, 150_000);
    expect(await r.pass(175_000)).toBeUndefined();
    expect(r.rig.flags).not.toContain("reader_unavailable");
  }, 30_000);

  it("gives an outage up after three minutes, and not before", async () => {
    const r = await onTheShippedBounds(endless, 3_600_000);
    const done = await r.pass(260_000);
    expect(done?.kind).toBe("rejected");
    expect(done!.atMs).toBeGreaterThanOrEqual(180_000);
    expect(done!.atMs).toBeLessThan(240_000);
  }, 30_000);

  it("waits out an outage that is on when the command has already exited, and the run succeeds", async () => {
    const r = await onTheShippedBounds(finite, 120_000);
    const done = await r.pass(200_000);
    expect(done?.kind).toBe("ended");
    expect(done!.atMs).toBeGreaterThanOrEqual(120_000);
    expect(r.rig.flags).toEqual([]);
  }, 30_000);

  it("is stopped during a pause at once, without waiting the pause out", async () => {
    const r = await onTheShippedBounds(endless, 3_600_000);
    await r.pass(60_000);
    const reads = r.vm.failed.length;
    void r.rig.port.stop(r.rig.handle());
    for (let i = 0; i < 40 && r.ended() === undefined; i++) await realSleep(25); // the fake clock stands still: only the stop can end the pause
    expect(r.ended()?.kind).toBe("ended");
    expect(r.vm.failed.length).toBe(reads);
  }, 30_000);
});

describe("the consumed part is read again at exit", () => {
  /** A second slice finds the command exited; reading the record file from its start (the re-check of what the first slice consumed) fails `times` times. */
  async function atExit(times: number) {
    const vm: RecordingVmOptions & { failed: number; on: boolean } = { failed: 0, on: false };
    vm.readFilter = (data, ctx) => {
      const down = vm.on && ctx.offset === 0 && vm.failed < times;
      vm.readExit = down ? 1 : 0;
      if (down) vm.failed++;
      return data;
    };
    const rig = sliceRig({ script: finite, vm, reader: { outageMs: 600, pauseMs: 20 } });
    const cmdId = await rig.startCommand();
    await settle();
    await rig.slice(cmdId, rig.store, { maxRecords: 2 });
    vm.on = true;
    return { rig, vm, result: await rig.slice(cmdId, rig.store) };
  }

  it("a read that fails once is tried again, and the finished build succeeds", async () => {
    const { rig, vm, result } = await atExit(1);
    expect(vm.failed).toBe(1);
    expect(result.kind === "ended" && result.event?.type).toBe("result");
    expect(rig.flags).toEqual([]);
  });

  it("a file that stays unreadable for the whole bound is given up", async () => {
    const began = Date.now();
    const { rig, vm } = await atExit(Number.POSITIVE_INFINITY);
    expect(rig.flags).toContain("reader_unavailable");
    expect(vm.failed).toBeGreaterThanOrEqual(READ_FAILURE_LIMIT);
    expect(Date.now() - began).toBeGreaterThanOrEqual(600);
  });
});

describe("a sandbox that is gone", () => {
  const OUTAGE = 5_000;
  /** Every read fails from the first one, and from then on looking the sandbox up answers `status`. */
  async function lost(script: typeof finite | typeof endless, status: number, outageMs = OUTAGE) {
    let down = false;
    const vm: RecordingVmOptions = {};
    vm.readFilter = (data) => {
      down = true;
      vm.readExit = 1;
      return data;
    };
    const rig = sliceRig({ script, vm, reader: { outageMs, pauseMs: 20 }, lookupStatus: () => (down ? status : undefined) });
    const began = Date.now();
    const run = await rig.inProcess();
    return { run, tookMs: Date.now() - began };
  }

  it.each([404, 410])("ends the run at once when the provider answers %i, whether the command runs on or had exited", async (status) => {
    const running = await lost(endless, status);
    expect(running.run.flags).toContain("reader_unavailable");
    expect(running.tookMs).toBeLessThan(OUTAGE / 2);
    // Exited: what is left unread is given up at once, and the run does not pass (the trailer was never read).
    const exited = await lost(finite, status);
    expect(exited.run.final?.isError).toBe(true);
    expect(exited.run.flags).toContain("record_trailer_missing");
    expect(exited.tookMs).toBeLessThan(OUTAGE / 2);
  }, 30_000);

  it("waits the whole bound when the answer is unclear", async () => {
    const { run, tookMs } = await lost(endless, 500, 1_000);
    expect(run.outcome).toContain("rejected");
    expect(tookMs).toBeGreaterThanOrEqual(1_000);
  });
});
