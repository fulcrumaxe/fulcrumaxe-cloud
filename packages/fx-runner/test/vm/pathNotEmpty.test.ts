/**
 * D#587 round 3 (CWE-426): when the process has no PATH (the entry filter removed every folder), a host-side child gets NO PATH key. An empty PATH makes some lookups search the
 * current directory, so `PATH: process.env.PATH ?? ""` turned a removed search path back into the most dangerous one.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { vmBuildHost } from "../../scripts/vm-host.mjs";

const PACKAGE_DIR = path.join(import.meta.dirname, "..", "..");
const SAVED = process.env.PATH;
afterEach(() => {
  if (SAVED === undefined) delete process.env.PATH;
  else process.env.PATH = SAVED;
});

describe("no PATH stays no PATH in the children the host scripts start", () => {
  it("vmBuildHost.run: with the process's PATH removed, the child's environment has no PATH variable (not an empty one); with one, it gets that one", async () => {
    delete process.env.PATH;
    const without = await vmBuildHost.run("/usr/bin/env", [], {});
    expect(without.code).toBe(0);
    expect(without.output.split("\n").some((line) => line.startsWith("PATH="))).toBe(false);
    process.env.PATH = "/usr/bin:/bin";
    const withPath = await vmBuildHost.run("/usr/bin/env", [], {});
    expect(withPath.output.split("\n")).toContain("PATH=/usr/bin:/bin");
  });

  it("no host script or the bin builds a child environment with `PATH: ... ?? \"\"` (vm-install-host getent and sudo, vm-host, vm-doctor-host, the Claude sign-in env)", () => {
    for (const file of ["scripts/vm-install-host.mjs", "scripts/vm-host.mjs", "scripts/vm-doctor-host.mjs", "bin/fx-runner.mjs"]) {
      const text = readFileSync(path.join(PACKAGE_DIR, file), "utf8");
      expect(text, file).not.toMatch(/PATH:[^,}\n]*\?\?\s*""/);
    }
  });

  it("the doctor reads the environment when it starts a child, not when it is loaded", () => {
    const text = readFileSync(path.join(PACKAGE_DIR, "scripts", "vm-doctor-host.mjs"), "utf8");
    expect(text).toContain("env: childEnv()");
    expect(text).not.toMatch(/^const ENV\b/m);
  });
});
