// apps/workspace/test/engine-memory-floor.test.mjs
//
// The 4 GB engine memory floor is a fixed product floor, not a setting, and it is written in three places: the runner's check
// (MEMORY_FREE_MIN_BYTES) and its fix line, the shared protocol's copy of that line, and the Onboarding engine track's ENGINE_MEMORY_GB.
// Nothing ties them together at run time, so this test does: all three must name the same number of gigabytes.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PREFLIGHT_FIX } from "@fulcrumaxe/runner-protocol";

const GIB = 1024 ** 3;
// The runner's source is read by path, not imported: a relative import across packages would need a declared dependency.
const runnerSrc = readFileSync(new URL("../../../packages/fx-runner/src/daemon/preflight.ts", import.meta.url), "utf8");
const runnerFloorBytes = () => {
  const m = /^export const MEMORY_FREE_MIN_BYTES = (\d+) \* 1024 \*\* 3;/m.exec(runnerSrc);
  expect(m, "MEMORY_FREE_MIN_BYTES declaration not found in the runner").not.toBeNull();
  return Number(m[1]) * GIB;
};
const runnerFixLine = () => {
  const m = /^\s*vm_memory_low: "([^"]*)",/m.exec(runnerSrc);
  expect(m, "vm_memory_low fix line not found in the runner").not.toBeNull();
  return m[1];
};
const gbIn = (line) => {
  const m = /has less than (\d+) GB of free memory; an engine needs (\d+) GB\./.exec(line);
  expect(m, `memory fix line not in the expected shape: ${line}`).not.toBeNull();
  expect(m[1]).toBe(m[2]);
  return Number(m[1]);
};
const onboardingGb = () => {
  const src = readFileSync(new URL("../apps/onboarding/onboarding-engine.js", import.meta.url), "utf8");
  const m = /^const ENGINE_MEMORY_GB = (\d+);/m.exec(src);
  expect(m, "ENGINE_MEMORY_GB declaration not found").not.toBeNull();
  return Number(m[1]);
};

describe("engine memory floor", () => {
  it("is the same number of gigabytes in the runner check, both fix lines and the Onboarding app", () => {
    const floorGb = runnerFloorBytes() / GIB;
    expect(Number.isInteger(floorGb) && floorGb > 0).toBe(true);
    expect(gbIn(runnerFixLine())).toBe(floorGb);
    expect(gbIn(PREFLIGHT_FIX.vm_memory_low)).toBe(floorGb);
    expect(onboardingGb()).toBe(floorGb);
  });

  it("the runner's fix line and the protocol's copy are the same text", () => {
    expect(PREFLIGHT_FIX.vm_memory_low).toBe(runnerFixLine());
  });
});
