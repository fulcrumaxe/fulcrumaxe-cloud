import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertBwrapWhenRequired, bwrapCanCreateNamespaces, bwrapRequired, unusableBwrap } from "./helpers/bwrapProbe.js";
import { ENV_READER_FILE, PROC_ROOT_FILES, envAccessViolations } from "./helpers/envGuard.js";

/**
 * Forge FA-13e: with `FX_REQUIRE_BWRAP=1` (the local lane) a bubblewrap that cannot create namespaces FAILS the run; without it the suites skip as before (the hosted lane). Here the probe runs a stand-in
 * binary that exits 1, the way a host forbidding user namespaces does. Also the process-table exemption of the disk accounting: one file, one variable, one token.
 */
let bin: string | undefined;
const brokenBwrap = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fxreq-"));
  bin = dir;
  const file = path.join(dir, "bwrap");
  writeFileSync(file, "#!/bin/sh\nexit 1\n");
  chmodSync(file, 0o755);
  return file;
};
afterEach(() => {
  vi.unstubAllEnvs();
  if (bin !== undefined) rmSync(bin, { recursive: true, force: true });
  bin = undefined;
});

describe("FX_REQUIRE_BWRAP", () => {
  it("counts only the value 1", () => {
    expect(bwrapRequired({ FX_REQUIRE_BWRAP: "1" })).toBe(true);
    for (const value of [undefined, "", "0", "true", "yes"]) expect(bwrapRequired({ FX_REQUIRE_BWRAP: value }), String(value)).toBe(false);
  });
  it("an unusable bubblewrap skips (false) without it and throws with it", () => {
    vi.stubEnv("FX_RUNNER_JOB", "");
    vi.stubEnv("FX_TEST_BWRAP_PROBE_BIN", brokenBwrap());
    vi.stubEnv("FX_REQUIRE_BWRAP", "");
    expect(bwrapCanCreateNamespaces(undefined)).toBe(false);
    vi.stubEnv("FX_REQUIRE_BWRAP", "1");
    expect(() => bwrapCanCreateNamespaces(undefined)).toThrow(/FX_REQUIRE_BWRAP=1 and this machine cannot run the real-bubblewrap suites: bwrap cannot create namespaces here \(exit 1\)/);
  });
  it("a missing bubblewrap binary throws with it and skips without it", () => {
    vi.stubEnv("FX_RUNNER_JOB", "");
    vi.stubEnv("FX_TEST_BWRAP_PROBE_BIN", "");
    vi.stubEnv("FX_REQUIRE_BWRAP", "");
    expect(unusableBwrap("x", {})).toBe(false);
    expect(() => unusableBwrap("no bubblewrap binary was found", { FX_REQUIRE_BWRAP: "1" })).toThrow(/no bubblewrap binary was found/);
  });
  it("the run-wide check fails on an unusable bubblewrap when required, passes when not required, and exempts a runner job", () => {
    vi.stubEnv("FX_RUNNER_JOB", "");
    vi.stubEnv("FX_TEST_BWRAP_PROBE_BIN", brokenBwrap());
    expect(() => assertBwrapWhenRequired({})).not.toThrow();
    expect(() => assertBwrapWhenRequired({ FX_REQUIRE_BWRAP: "1" })).toThrow(/cannot run the real-bubblewrap suites/);
    vi.stubEnv("FX_RUNNER_JOB", "1");
    expect(() => assertBwrapWhenRequired({ FX_REQUIRE_BWRAP: "1" })).not.toThrow();
  });
});

describe("the process-table exemption of the disk accounting", () => {
  const file = "src/daemon/appBackendMonitors.ts";
  const root = 'const PROC_ROOT = "/proc";\nexport const f = (n: number): string => `${PROC_ROOT}/${n}`;\n';
  it("allows the one variable in the one file", () => {
    expect(PROC_ROOT_FILES).toEqual([file]);
    expect(envAccessViolations(root, file)).toEqual([]);
  });
  it("refuses the same text in any other file, under another name, as a path, or beside an environment file", () => {
    expect(envAccessViolations(root, "src/daemon/appBackendSupervisor.ts")).not.toEqual([]);
    expect(envAccessViolations(root, ENV_READER_FILE)).not.toEqual([]);
    expect(envAccessViolations('const ROOT = "/proc";', file)).not.toEqual([]);
    expect(envAccessViolations('const PROC_ROOT = "/proc/self";', file)).not.toEqual([]);
    expect(envAccessViolations('const PROC_ROOT = "/proc"; const e = [PROC_ROOT, "1", "environ"];', file)).not.toEqual([]);
    expect(envAccessViolations('const x = ["/proc"]; const PROC_ROOT = "/proc";', file)).not.toEqual([]);
  });
});
