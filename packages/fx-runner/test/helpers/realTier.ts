/**
 * The record of tests that did not run because the host lacks something (real bubblewrap, a systemd user scope, nix, a browser, a pty...).
 *
 * Why: these suites gate on a probe at import time (`describe.skipIf(!usable)`), and a skip is silent. On the owner's host they never ran for
 * weeks, then ran for the first time when python3 was installed and 6 of them failed. Nothing said "these did not run". This module turns the skips
 * into a counted, named line at the end of the run, a JSON file, and (with `FX_REQUIRE_REAL_TIER=1`) a failure.
 *
 * How it works (see `test/realTierRunner.ts` for the worker half and `test/realTierGlobal.ts` for the run half):
 *  - each test file records its own skipped tests and the skip reasons the probes already print (`bwrapProbe.ts` and the like);
 *  - the run's global teardown merges the records, prints `REAL-TIER SKIPPED: <n> tests (<reasons>)`, writes the JSON and applies the requirement.
 * It is a runner plus a globalSetup, not a reporter, because a reporter set in this package's config is ignored when the root workspace runs the package, and not
 * a setup file with an `afterAll`, because a file whose tests are all skipped never runs its hooks.
 *
 * Tiers, by file name: `real` (`*.real.test.ts`, `*.bwrap.test.ts` and the few files named in REAL_EXTRA) need real host facilities (bubblewrap, a systemd
 * user scope, nix, a browser) and are what `FX_REQUIRE_REAL_TIER=1` enforces; `vm` (anything under `test/vm/`) needs a Firecracker microVM and its FX_VM_* files,
 * `live` (`*.live.test.ts`, and the three opt-in files in OPT_IN: a paid or signed-in CLI, WSL) is opt-in by design: both are reported and never enforced; every other skip is `host` (a missing python3, shellcheck, pty, a
 * non-root user...), counted and shown, not enforced. A real-tier test that is skipped by design on some hosts (x64-only, btrfs-only) is let through by naming it
 * in `FX_REAL_TIER_ALLOW_SKIP`; the one that only exists on CI (S-0) is let through by DEFAULT_ALLOW.
 */

export type Tier = "real" | "vm" | "live" | "host";

export interface SkipRecord {
  /** Path relative to the package root, with forward slashes. */
  file: string;
  tier: Tier;
  /** How many tests of the file were skipped. */
  skipped: number;
  /** The distinct skip reasons the file printed, or one line saying none was printed. */
  reasons: string[];
  /** The full names of the skipped tests (suite names and test name joined with " > "). */
  tests: string[];
}

export interface SkipSummary {
  generatedAt: string;
  required: boolean;
  allow: string[];
  totals: Record<Tier, number>;
  /** The real-tier skips that are not allowed (by DEFAULT_ALLOW or `FX_REAL_TIER_ALLOW_SKIP`). */
  violations: number;
  files: SkipRecord[];
}

/** Files outside the `.real` / `.bwrap` naming that still need a real host facility (bubblewrap, a throwaway HOME with the real bash). */
export const REAL_EXTRA: readonly string[] = [
  "test/plainBash.test.ts",
  "test/jobEnvFile.test.ts",
  // the real Linux single-executable build and a real browser; the real Docker images; the real NixOS login shell with bubblewrap
  "test/release/seaReal.test.ts",
  "test/install/installContainers.test.ts",
  "test/toolchain.test.ts",
];

/** Fragments of "<file> <test name>" that are skipped by design on every host this is run on: S-0 exists only where CI is set. */
export const DEFAULT_ALLOW: readonly string[] = ["S-0: on CI under Node 22"];

export const NO_REASON = "no reason printed (the probe skipped silently)";

/** `.real` files that are opt-in by an environment flag, a sign-in or a particular OS, not by a host tool: they are skipped by design, so they count as `live`. */
export const OPT_IN: readonly string[] = ["test/daemon/claudeLogin.real.test.ts", "test/engines/claude/instructionCanary.real.test.ts", "test/wslGate.real.test.ts"];

export function tierOf(file: string): Tier {
  if (/\.live\.test\.ts$/.test(file) || OPT_IN.includes(file)) return "live";
  if (file.startsWith("test/vm/")) return "vm";
  if (/\.(real|bwrap)\.test\.ts$/.test(file) || REAL_EXTRA.includes(file)) return "real";
  return "host";
}

/** True only for the value 1, as `FX_REQUIRE_BWRAP` does. */
export function realTierRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["FX_REQUIRE_REAL_TIER"] === "1";
}

/** `FX_REAL_TIER_ALLOW_SKIP`: comma-separated fragments of "<file path> <test name>" that a host which is meant to run the tier still may not run (an arm host and the x64-only tests, say). */
export function allowList(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env["FX_REAL_TIER_ALLOW_SKIP"] ?? "").split(",").map((part) => part.trim()).filter((part) => part !== "");
}

export function summarize(records: readonly SkipRecord[], env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): SkipSummary {
  const allow = allowList(env);
  const allowed = [...DEFAULT_ALLOW, ...allow];
  const files = [...records].filter((r) => r.skipped > 0).sort((a, b) => a.file.localeCompare(b.file));
  const totals: Record<Tier, number> = { real: 0, vm: 0, live: 0, host: 0 };
  let violations = 0;
  for (const r of files) {
    totals[r.tier] += r.skipped;
    if (r.tier !== "real") continue;
    // a record that lost its names counts one violation per skipped test, let through only by a fragment of the file path
    const names = r.tests.length > 0 ? r.tests : Array.from({ length: r.skipped }, () => "");
    for (const name of names) if (!allowed.some((fragment) => `${r.file} ${name}`.includes(fragment))) violations += 1;
  }
  return { generatedAt: now.toISOString(), required: realTierRequired(env), allow, totals, violations, files };
}

const reasonsOf = (files: readonly SkipRecord[]): string => [...new Set(files.flatMap((r) => r.reasons))].join("; ");

/** The lines printed at the end of the run. The first starts with `REAL-TIER SKIPPED:`, for a log grep. */
export function formatSummary(s: SkipSummary): string {
  const real = s.files.filter((r) => r.tier === "real");
  const lines = [real.length === 0 ? "REAL-TIER SKIPPED: 0 tests" : `REAL-TIER SKIPPED: ${String(s.totals.real)} tests (${reasonsOf(real)})`];
  for (const r of real) {
    lines.push(`  ${r.file}: ${String(r.skipped)} (${r.reasons.join("; ")})`);
    for (const t of r.tests) lines.push(`    - ${t}`);
  }
  const vm = s.files.filter((r) => r.tier === "vm");
  if (vm.length > 0) lines.push(`microVM-tier skips (need Firecracker and the FX_VM_* files; reported, not enforced): ${String(s.totals.vm)} tests in ${String(vm.length)} files`);
  const host = s.files.filter((r) => r.tier === "host");
  if (host.length > 0) lines.push(`host-gated skips outside the real tier: ${String(s.totals.host)} tests in ${String(host.length)} files (${reasonsOf(host)})`);
  if (s.totals.live > 0) lines.push(`live-tier skips (paid CLI, off by design): ${String(s.totals.live)} tests`);
  if (s.required && s.violations > 0) lines.push(`FX_REQUIRE_REAL_TIER=1: ${String(s.violations)} real-tier tests did not run, so the run FAILS. Make the host run them, or name a file or test in FX_REAL_TIER_ALLOW_SKIP.`);
  return lines.join("\n");
}

/** The error that fails the run, or undefined. */
export function failure(s: SkipSummary): Error | undefined {
  return s.required && s.violations > 0 ? new Error(formatSummary(s)) : undefined;
}

/** Minimal shape of a vitest task, so the collector can be driven with a hand-made tree. */
export interface TaskLike {
  type: string;
  name?: string;
  /** Set on the file task only. */
  filepath?: string;
  mode: string;
  result?: { state?: string } | undefined;
  tasks?: readonly TaskLike[];
}

/** The full names of the tests in a task tree that were skipped (declared skipped, or skipped from inside with `ctx.skip()`). Todo tests are not skips. The file task's own name is left out. */
export function skippedTests(task: TaskLike, prefix: readonly string[] = []): string[] {
  if (task.type === "test") return task.mode === "skip" || task.result?.state === "skip" ? [[...prefix, task.name ?? ""].join(" > ")] : [];
  const own = task.type === "suite" && task.name !== undefined && task.filepath === undefined ? [task.name] : [];
  return (task.tasks ?? []).flatMap((child) => skippedTests(child, [...prefix, ...own]));
}

/**
 * The reason from a console line a probe prints when it skips: `[skip] <reason>` (bwrapProbe.ts), `SKIPPED: <reason>`, or `<suite>: <what is not set>; the ... is skipped`.
 * Anything else is not a reason.
 */
export function skipReasonOf(line: string): string | undefined {
  const text = line.trim().split("\n")[0] ?? "";
  const cap = (reason: string): string => (reason.length > 160 ? `${reason.slice(0, 157)}...` : reason);
  const m = /^(?:\[skip\]|SKIPPED:?)\s*(.+)$/.exec(text);
  if (m !== null) return m[1] === undefined || m[1].trim() === "" ? undefined : cap(m[1].trim());
  return /^[\w.-]+: .*\b(?:is|are) skipped\b/.test(text) ? cap(text) : undefined;
}

export function recordFor(file: string, tests: readonly string[], reasons: readonly string[]): SkipRecord {
  return { file, tier: tierOf(file), skipped: tests.length, tests: [...tests], reasons: reasons.length > 0 ? [...new Set(reasons)] : [NO_REASON] };
}
