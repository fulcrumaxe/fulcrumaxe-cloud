import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { pidsIn, readCgroupFile } from "./helpers/cgroupRead.js";

/** The sandbox suite's cgroup reader treats a scope that vanished under it as empty (the S-7 flake), and still surfaces every other read failure. */
function inTemp(body: (root: string) => void): void {
  const root = mkdtempSync(path.join(os.tmpdir(), "fl7x-"));
  try {
    body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("readCgroupFile", () => {
  it("answers undefined, so no pids, when the scope's directory is already gone", () => {
    inTemp((root) => {
      const file = path.join(root, "gone.scope", "cgroup.procs");
      expect(readCgroupFile(file)).toBeUndefined();
      expect(pidsIn(readCgroupFile(file))).toEqual([]);
    });
  });
  it("reads a live file and keeps only pid lines", () => {
    inTemp((root) => {
      mkdirSync(path.join(root, "s"));
      writeFileSync(path.join(root, "s", "cgroup.procs"), "12\n13\nx\n");
      expect(pidsIn(readCgroupFile(path.join(root, "s", "cgroup.procs")))).toEqual([12, 13]);
    });
  });
  it("rethrows a failure that is not a vanished scope", () => {
    inTemp((root) => {
      mkdirSync(path.join(root, "cgroup.procs"));
      expect(() => readCgroupFile(path.join(root, "cgroup.procs"))).toThrow(/EISDIR/);
    });
  });
});
