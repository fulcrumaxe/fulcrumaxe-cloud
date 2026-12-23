import { describe, expect, it } from "vitest";
import { READ_FAILURE_LIMIT, READ_OUTAGE_MS, READ_PAUSE_MAX_MS, READ_PAUSE_MS } from "../src/vercelSandboxPort.js";
import type { RecordingVmOptions } from "./helpers/recorderSdk.js";
import { assistantLine, sliceRig, type SliceStore } from "./helpers/sliceRig.js";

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
