/** HOST-CONTINUOUS-TURNS: the reader closes every descriptor it opens exactly once, including across rotations and a rescan that fails halfway. */
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const live = new Set<number>();
const violations: number[] = [];
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    openSync: ((...args: Parameters<typeof real.openSync>) => {
      const fd = real.openSync(...args);
      live.add(fd);
      return fd;
    }) as typeof real.openSync,
    closeSync: ((fd: number) => {
      if (!live.has(fd)) violations.push(fd);
      live.delete(fd);
      return real.closeSync(fd);
    }) as typeof real.closeSync,
  };
});

const { createPendingWorkReader } = await import("../../src/engineHost/pendingWork.js");

const uid = process.getuid?.() ?? -1;
const line = (seq: number, rest: Record<string, unknown>): string => JSON.stringify({ v: 1, seq, ts: "2026-12-08T21:17:19.018Z", engine_instance_id: "41d1d988-5172-46b0-83e7-16916ca21cbc", ...rest });
let dir: string;
beforeEach(() => {
  live.clear();
  violations.length = 0;
  dir = mkdtempSync(path.join(os.tmpdir(), "fx-hct1x-fd-"));
  mkdirSync(path.join(dir, "repo", ".autonomous-team"), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("descriptors", () => {
  it("closes each one once over appends, two rotations, a shrink and a vanished file, and leaves none open", () => {
    const events = path.join(dir, "engine-events.jsonl");
    const reader = createPendingWorkReader({ stateDir: dir, checkout: path.join(dir, "repo"), uid, now: () => Date.parse("2026-12-08T21:20:00.000Z") });
    writeFileSync(events, `${line(1, { kind: "merge_lane", pr: 7, state: "testing" })}\n`, { mode: 0o600 });
    reader();
    appendFileSync(events, `${line(2, { kind: "merge_lane", pr: 8, state: "queued" })}\n`);
    reader();
    for (let i = 0; i < 2; i++) {
      renameSync(events, `${events}.1`);
      writeFileSync(events, `${line(3 + i, { kind: "merge_lane", pr: 9 + i, state: "testing" })}\n`, { mode: 0o600 });
      expect(reader()).toMatchObject({ lanes: expect.any(Number) });
    }
    writeFileSync(events, "", { mode: 0o600 }); // shrunk
    reader();
    rmSync(events); // vanished
    reader();
    expect(violations).toEqual([]);
    expect([...live]).toEqual([]);
  });
});
