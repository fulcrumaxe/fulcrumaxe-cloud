import { readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { findChromium } from "../../src/verifyBrowser/driver.js";
import { chromiumSandboxRefused, chromiumStartsWithSandbox } from "./chromiumSandbox.js";
import { tempDir } from "./tempTree.js";
import { tmpRoot } from "./tmpRoot.js";

const EXE = findChromium(process.env);
const insideSandbox = process.env.FX_RUNNER_CHECK === "1" || process.env.FX_RUNNER_JOB === "1";

describe("the Chromium sandbox skip for the real-browser suites", () => {
  it("skips only with a sandbox marker (check or agent job), a browser, and a browser that really cannot start its sandbox", () => {
    const fails = () => false;
    const starts = () => true;
    for (const env of [{ FX_RUNNER_CHECK: "1" }, { FX_RUNNER_JOB: "1" }, { FX_RUNNER_CHECK: "1", FX_RUNNER_JOB: "1" }]) {
      expect(chromiumSandboxRefused("/x/chrome", env, fails)).toBe(true);
      expect(chromiumSandboxRefused("/x/chrome", env, starts)).toBe(false);
      expect(chromiumSandboxRefused(undefined, env, fails)).toBe(false);
    }
    for (const env of [{}, { FX_RUNNER_JOB: "0" }, { FX_RUNNER_CHECK: "" }]) expect(chromiumSandboxRefused("/x/chrome", env, fails)).toBe(false);
  });

  it("does not run the probe on a host with no sandbox marker", () => {
    let probed = false;
    chromiumSandboxRefused("/x/chrome", {}, () => ((probed = true), false));
    expect(probed).toBe(false);
  });

  it.skipIf(EXE === undefined || insideSandbox)("the real probe says a browser starts with its sandbox on a developer host and in CI", () => {
    expect(chromiumStartsWithSandbox(EXE!)).toBe(true);
  });

  it("what the probed browser leaves in its temp directory goes with the probe, not into the run's temp root", () => {
    const dir = tempDir("chromium-stub-", tmpRoot());
    const stub = path.join(dir, "chrome");
    writeFileSync(stub, '#!/bin/sh\n: > "$TMPDIR/.org.chromium.Chromium.stubbed"\n', { mode: 0o755 });
    // A temp root of this test's own: the run's is shared with test files that drive real browsers meanwhile, and their entries are not the probe's.
    const root = tempDir("probe-root-", tmpRoot());
    vi.stubEnv("TMPDIR", root);
    try {
      expect(chromiumStartsWithSandbox(stub)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(readdirSync(root)).toEqual([]);
  });

  it("a missing binary is a probe that answers 'does not start', not an error", () => {
    expect(chromiumStartsWithSandbox("/nonexistent/chrome")).toBe(false);
  });
});
