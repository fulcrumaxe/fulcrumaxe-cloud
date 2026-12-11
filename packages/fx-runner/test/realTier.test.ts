import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NO_REASON, failure, formatSummary, recordFor, skipReasonOf, skippedTests, summarize, tierOf, type TaskLike } from "./helpers/realTier.js";
import { tempDir } from "./helpers/tempTree.js";

const PKG = path.resolve(import.meta.dirname, "..");
// The order this package's vitest.config.ts uses: the leak guard first, so that it is torn down after the real-tier summary and always runs (see deferFailure in helpers/realTier.ts).
const GLOBAL_SETUPS = [path.join(PKG, "test/globalSetup.ts"), path.join(PKG, "test/realTierGlobal.ts")].map((f) => JSON.stringify(f)).join(", ");
// One worker each: these nested runs are started from a test that already runs under the suite's fork cap.
const NESTED_VITEST = [path.join(PKG, "node_modules/vitest/vitest.mjs"), "run", "--maxWorkers=1", "--minWorkers=1"];
const left = (tmp: string): string[] => readdirSync(tmp).filter((name) => name !== "node-compile-cache");
// What this package's global setups and the leaking fixture make; vite's own temp directory is left by ANY run whose teardown throws (the leak guard's does), which is not ours to test.
const ours = (tmp: string): string[] => left(tmp).filter((name) => /^(fxt-|fxrt-|leaked-)/.test(name));

describe("D#587: skipped real-host tests are counted and can fail the run", () => {
  it("sorts files into tiers by name", () => {
    expect(tierOf("test/sandbox/service.bwrap.test.ts")).toBe("real");
    expect(tierOf("test/jobLimits.real.test.ts")).toBe("real");
    expect(tierOf("test/plainBash.test.ts")).toBe("real");
    expect(tierOf("test/vm/vmBoot.real.test.ts")).toBe("vm");
    expect(tierOf("test/canary.live.test.ts")).toBe("live");
    expect(tierOf("test/wslGate.real.test.ts")).toBe("live");
    expect(tierOf("test/appBackendDisk.test.ts")).toBe("host");
  });

  it("names the tests skipped by declaration and from inside, not todos or passes", () => {
    const tree: TaskLike = {
      type: "suite", name: "x.real.test.ts", filepath: "/pkg/test/x.real.test.ts", mode: "run", // the file task: its name is not part of a test's
      tasks: [
        { type: "test", name: "declared", mode: "skip" },
        { type: "test", name: "from inside", mode: "run", result: { state: "skip" } },
        { type: "test", name: "ran", mode: "run", result: { state: "pass" } },
        { type: "test", name: "later", mode: "todo" },
        { type: "suite", name: "needs a widget", mode: "skip", tasks: [{ type: "test", name: "a", mode: "skip" }, { type: "test", name: "b", mode: "skip" }] },
      ],
    };
    expect(skippedTests(tree)).toEqual(["declared", "from inside", "needs a widget > a", "needs a widget > b"]);
  });

  it("reads the reasons the probes print, in each of their forms", () => {
    expect(skipReasonOf("[skip] bwrap cannot create namespaces here (exit 1)")).toBe("bwrap cannot create namespaces here (exit 1)");
    expect(skipReasonOf("SKIPPED: playwright-core is not readable")).toBe("playwright-core is not readable");
    expect(skipReasonOf("vmBoot.real: FX_VM_KERNEL is not set; the real boot checks are skipped")).toContain("FX_VM_KERNEL is not set");
    expect(skipReasonOf("something else")).toBeUndefined();
    expect(skipReasonOf(`SKIPPED: ${"x".repeat(400)}`)).toHaveLength(160);
  });

  it("names the files, tests and reasons, and fails only when required and not allowed", () => {
    const records = [
      recordFor("test/jobLimits.real.test.ts", ["scopes > a", "scopes > b", "scopes > c"], ["no systemd user manager"]),
      recordFor("test/sandbox/service.bwrap.test.ts", ["S-0: on CI under Node 22 the real-bubblewrap suite can run, so it never skips there", "hostile backend > x"], []),
      recordFor("test/appBackendDisk.test.ts", ["counts on btrfs > a"], ["no btrfs"]),
      recordFor("test/vm/vmBoot.real.test.ts", ["boots"], []),
    ];
    const open = summarize(records, {});
    expect(open.totals).toEqual({ real: 5, vm: 1, live: 0, host: 1 });
    const text = formatSummary(open);
    expect(text).toContain("REAL-TIER SKIPPED: 5 tests (no systemd user manager; " + NO_REASON + ")");
    expect(text).toContain("test/jobLimits.real.test.ts: 3");
    expect(text).toContain("- scopes > b");
    expect(failure(open)).toBeUndefined();

    // required: the by-design S-0 skip is let through, the other 4 are not
    const required = summarize(records, { FX_REQUIRE_REAL_TIER: "1" });
    expect(required.violations).toBe(4);
    expect(failure(required)?.message).toContain("FX_REQUIRE_REAL_TIER=1: 4 real-tier tests did not run");
    expect(failure(summarize(records, { FX_REQUIRE_REAL_TIER: "true" }))).toBeUndefined();

    expect(summarize(records, { FX_REQUIRE_REAL_TIER: "1", FX_REAL_TIER_ALLOW_SKIP: "jobLimits.real" }).violations).toBe(1);
    expect(failure(summarize(records, { FX_REQUIRE_REAL_TIER: "1", FX_REAL_TIER_ALLOW_SKIP: "jobLimits.real, hostile backend > x" }))).toBeUndefined();
  });

  it("a real vitest run with a fake failing probe prints the summary, passes, and fails under FX_REQUIRE_REAL_TIER=1", () => {
    const dir = tempDir("fxrt-fixture-");
    const probeFile = path.join(dir, "fake.real.test.ts");
    // `globals` so the fixture needs no import of vitest (it lives outside this package's node_modules). The probe is a fake: it answers "unusable" and prints the reason as the real probes do.
    writeFileSync(probeFile, [
      `const usable = (() => { console.info("[skip] fake probe: no widget on this host"); return false; })();`,
      `describe.skipIf(!usable)("a suite that needs the widget", () => { it("a", () => { expect(1).toBe(1); }); it("b", () => { expect(1).toBe(1); }); });`,
      `it("an ordinary test still passes", () => { expect(1).toBe(1); });`,
      "",
    ].join("\n"));
    // a file whose tests are ALL skipped runs none of its hooks; it must be counted all the same
    writeFileSync(path.join(dir, "allskipped.real.test.ts"), `describe.skipIf(true)("everything here needs the widget", () => { it("c", () => { expect(1).toBe(1); }); });\n`);
    const config = path.join(dir, "vitest.config.mjs");
    writeFileSync(config, [
      `export default { test: { globals: true, root: ${JSON.stringify(dir)}, include: ["*.test.ts"],`,
      `  runner: ${JSON.stringify(path.join(PKG, "test/realTierRunner.ts"))}, globalSetup: [${GLOBAL_SETUPS}] } };`,
      "",
    ].join("\n"));
    mkdirSync(path.join(dir, "out"));
    mkdirSync(path.join(dir, "tmp"));
    const run = (extra: Record<string, string>): { status: number | null; text: string; report: { totals: { real: number }; files: { file: string; tests: string[] }[] } } => {
      const reportPath = path.join(dir, "out", `report-${String(Object.keys(extra).length)}.json`);
      const env: NodeJS.ProcessEnv = { ...process.env, ...extra, FX_REAL_TIER_REPORT: reportPath, TMPDIR: path.join(dir, "tmp") };
      if (extra["FX_REQUIRE_REAL_TIER"] === undefined) delete env["FX_REQUIRE_REAL_TIER"];
      if (extra["FX_REAL_TIER_ALLOW_SKIP"] === undefined) delete env["FX_REAL_TIER_ALLOW_SKIP"];
      const out = spawnSync(process.execPath, [...NESTED_VITEST, "--config", config], { cwd: dir, env, encoding: "utf8", timeout: 60_000 });
      const report = existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, "utf8")) : { totals: { real: -1 }, files: [] };
      return { status: out.status, text: `${out.stdout}\n${out.stderr}`, report };
    };

    const open = run({});
    expect(open.text).toMatch(/REAL-TIER SKIPPED: 3 tests \(.*fake probe: no widget on this host.*\)/);
    expect(open.text).toContain("everything here needs the widget > c");
    expect(open.status).toBe(0);
    expect(open.report.totals.real).toBe(3);
    expect(open.report.files.map((f) => f.file.replace(/^.*\//, ""))).toEqual(["allskipped.real.test.ts", "fake.real.test.ts"]);
    expect(open.report.files[0]?.tests).toEqual(["everything here needs the widget > c"]);
    expect(open.report.files[1]?.tests).toEqual(["a suite that needs the widget > a", "a suite that needs the widget > b"]);

    const required = run({ FX_REQUIRE_REAL_TIER: "1" });
    expect(required.status).not.toBe(0);
    expect(required.text).toContain("FX_REQUIRE_REAL_TIER=1: 3 real-tier tests did not run");
    // the failing run still tore the leak guard down: the run's own temp root and the skip record's directory are gone
    expect(left(path.join(dir, "tmp"))).toEqual([]);

    const allowed = run({ FX_REQUIRE_REAL_TIER: "1", FX_REAL_TIER_ALLOW_SKIP: "fake.real, allskipped.real" });
    expect(allowed.status).toBe(0);
  }, 120_000);

  it("a run that fails on FX_REQUIRE_REAL_TIER=1 still runs the temp-leak guard and removes the run's temp root", () => {
    const dir = tempDir("fxrt-order-");
    let runs = 0;
    // one skipped real-tier test (a violation when required) and one test that leaks a directory into the run's temp root
    writeFileSync(path.join(dir, "skip.real.test.ts"), `describe.skipIf(true)("needs the widget", () => { it("a", () => { expect(1).toBe(1); }); });\n`);
    writeFileSync(path.join(dir, "leak.test.ts"), [
      `import { mkdtempSync } from "node:fs";`,
      `import { tmpdir } from "node:os";`,
      `import path from "node:path";`,
      `it("leaks a directory", () => { mkdtempSync(path.join(tmpdir(), "leaked-")); });`,
      "",
    ].join("\n"));
    const config = path.join(dir, "vitest.config.mjs");
    writeFileSync(config, [
      `export default { test: { globals: true, root: ${JSON.stringify(dir)}, include: ["*.test.ts"], setupFiles: [${JSON.stringify(path.join(PKG, "test/bindTmp.ts"))}],`,
      `  runner: ${JSON.stringify(path.join(PKG, "test/realTierRunner.ts"))}, globalSetup: [${GLOBAL_SETUPS}] } };`,
      "",
    ].join("\n"));
    const run = (extra: Record<string, string>): { status: number | null; text: string; tmp: string } => {
      const tmp = path.join(dir, `tmp-${String((runs += 1))}`); // one temp directory per run, so a run's leftovers are its own
      mkdirSync(tmp);
      const env: NodeJS.ProcessEnv = { ...process.env, ...extra, FX_REAL_TIER_REPORT: path.join(dir, "report.json"), TMPDIR: tmp };
      for (const key of ["FX_REQUIRE_REAL_TIER", "FX_REAL_TIER_ALLOW_SKIP", "FX_TMP_LEAK_GUARD", "FX_TMP_LEAK_MAX"]) if (extra[key] === undefined) delete env[key];
      const out = spawnSync(process.execPath, [...NESTED_VITEST, "--config", config], { cwd: dir, env, encoding: "utf8", timeout: 60_000 });
      return { status: out.status, text: `${out.stdout}\n${out.stderr}`, tmp };
    };

    // required, and the guard finds a leak: both are reported, the run fails, nothing is left in the temp directory
    const both = run({ FX_REQUIRE_REAL_TIER: "1" });
    expect(both.status).not.toBe(0);
    expect(both.text).toContain("fx-runner tests left 1 entries in their temp root");
    expect(both.text).toContain("FX_REQUIRE_REAL_TIER=1: 1 real-tier tests did not run");
    expect(ours(both.tmp)).toEqual([]);

    // required, the guard is happy: the real-tier failure alone fails the run, and the root is still removed
    const only = run({ FX_REQUIRE_REAL_TIER: "1", FX_TMP_LEAK_MAX: "5" });
    expect(only.status).not.toBe(0);
    expect(only.text).toContain("FX_REQUIRE_REAL_TIER=1: 1 real-tier tests did not run");
    expect(only.text).not.toContain("fx-runner tests left");
    expect(left(only.tmp)).toEqual([]);

    // not required: the leak alone fails it
    const leak = run({});
    expect(leak.status).not.toBe(0);
    expect(leak.text).toContain("fx-runner tests left 1 entries");
    expect(leak.text).not.toContain("did not run");
    expect(ours(leak.tmp)).toEqual([]);
  }, 120_000);
});
