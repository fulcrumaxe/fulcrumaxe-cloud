import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { trustIo } from "../../src/sandbox/jobLimits.js";
import { SandboxRefused } from "../../src/sandbox/platform.js";
import { resolveSandboxTools } from "../../src/sandbox/select.js";
import type { CloserPythonIo } from "../../src/sandbox/serviceSandbox.js";
import { NESTED_INNER_ARGS, classifyNested } from "../../src/sandbox/nestedProbe.js";
import { APPARMOR_LOADED_PATH, UBUNTU_PROFILE_PATH, loadedProfileNames } from "../../src/sandbox/sandboxFix.js";
import { retryingSync } from "./bwrapRetry.js";

/**
 * Whether bubblewrap can really create the namespaces the runner's own views ask for, here. Finding a `bwrap` binary is not enough: a host that has one but
 * forbids user namespaces (the self-hosted NixOS runner's systemd service) answers "No permissions to create a new namespace", and a test that only checks for
 * a non-null exit status would run and fail. This runs bwrap with the same unshare flags as `buildNixView` plus a trivial command, and requires exit status 0
 * and the expected output.
 *
 * Test-only: `FX_TEST_BWRAP_PROBE_BIN` replaces the binary the probe runs, so a test can simulate a host without namespaces (point it at a script that exits 1).
 */
const MARKER = "fx-bwrap-probe-ok";

/**
 * Whether this process runs inside a runner job: the runner sets `FX_RUNNER_JOB=1` in every job's environment (`FIXED_ENV` in `src/job/cleanEnv.ts`). In a job bubblewrap can
 * create namespaces but the nested view fails, so the runner's own real-Nix and real-bubblewrap suites skip there (D#6 R7e). This is the one place that reads the marker.
 */
export function insideRunnerJob(): boolean {
  return process.env["FX_RUNNER_JOB"] === "1";
}

/**
 * Whether this run must have a working bubblewrap: the local lane (NixOS, where namespaces work) sets `FX_REQUIRE_BWRAP=1`, and there a suite that cannot run is a FAILURE, never a skip (zero skips, D#473 FA-13).
 * Only the value 1 counts. The hosted lane cannot create namespaces and leaves it unset. A runner job (`FX_RUNNER_JOB=1`) is a different, deliberate skip and stays one.
 */
export function bwrapRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["FX_REQUIRE_BWRAP"] === "1";
}

/** What an unusable bubblewrap does: a skip (false) where it is optional, a thrown error that fails the file where `FX_REQUIRE_BWRAP=1`. */
export function unusableBwrap(reason: string, env: NodeJS.ProcessEnv = process.env): false {
  if (bwrapRequired(env)) throw new Error(`FX_REQUIRE_BWRAP=1 and this machine cannot run the real-bubblewrap suites: ${reason}`);
  return false;
}

const BWRAP_PATHS = ["/run/current-system/sw/bin/bwrap", "/usr/bin/bwrap", "/bin/bwrap"];

/**
 * The once-per-run check the suites' own short-circuits cannot give (`BWRAP !== undefined && ...` skips quietly when there is no binary at all): with `FX_REQUIRE_BWRAP=1` the whole run fails here,
 * before any file, when bubblewrap is missing or cannot create namespaces. Called from `test/globalSetup.ts`. A runner job is exempt, as everywhere else.
 */
export function assertBwrapWhenRequired(env: NodeJS.ProcessEnv = process.env): void {
  if (!bwrapRequired(env) || insideRunnerJob()) return;
  if (!bwrapCanCreateNamespaces(BWRAP_PATHS.find((candidate) => existsSync(candidate)))) unusableBwrap("bubblewrap cannot create namespaces here", env);
}

export function bwrapCanCreateNamespaces(bwrap: string | undefined): boolean {
  if (insideRunnerJob()) {
    console.info(`[skip] ${JOB_SKIP_REASON}`);
    return false;
  }
  const bin = process.env["FX_TEST_BWRAP_PROBE_BIN"] ?? bwrap;
  if (bin === undefined) return unusableBwrap("no bubblewrap binary was found");
  const BOUND_ARGS = [
      "--die-with-parent", "--new-session", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try", "--clearenv",
      "--ro-bind", "/", "/", "--proc", "/proc", "--dev", "/dev",
      "--", process.execPath, "-e", `process.stdout.write(${JSON.stringify(MARKER)})`,
    ];
  const out = retryingSync(BOUND_ARGS, (a) => spawnSync(bin, a, { encoding: "utf8", timeout: 20_000 }));
  const ok = out.status === 0 && out.stdout === MARKER;
  if (!ok) {
    console.info(`[skip] ${BWRAP_SKIP_REASON} (exit ${String(out.status)})`);
    return unusableBwrap(`${BWRAP_SKIP_REASON} (exit ${String(out.status)})`);
  }
  return ok;
}

const OUTER_LEVEL = ["--die-with-parent", "--new-session", "--unshare-user", "--unshare-pid", "--unshare-net", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];

/**
 * Whether Ubuntu's AppArmor profile for bubblewrap (`bwrap-userns-restrict`) is what stops the second sandbox level here (D#587, 12-11): the outer bubblewrap works, the inner one the standard tier starts
 * inside it is refused a namespace. This is the test side's own oracle, written from the facts and not from the product's probe: it runs the two levels directly with the runner's flags and reads the same two facts
 * the product reads (the kernel's profile list when it can be read, Ubuntu's profile file otherwise), through `classifyNested`, which the unit test pins over captured output. A suite that needs the inner level asserts the refusal
 * on a machine where this is true, instead of failing with `holder_failed` or skipping.
 */
export function nestedBwrapBlocked(bwrap: string | undefined): boolean {
  if (bwrap === undefined || insideRunnerJob()) return false;
  // Run as it is (no mark): a shell line inside would change what the nested level measures, and `true` does nothing however often it runs.
  const out = retryingSync([...OUTER_LEVEL, "--", bwrap, ...NESTED_INNER_ARGS, "--", "true"], (a) => spawnSync(bwrap, a, { encoding: "utf8", timeout: 20_000 }), true);
  const profiles = (): string | undefined => {
    try {
      return readFileSync(APPARMOR_LOADED_PATH, "utf8");
    } catch {
      // fx-swallow-ok: the kernel's list is root-only on most machines; unreadable is the answer the classifier is given
      return undefined;
    }
  };
  return classifyNested({ code: out.status, output: `${out.stdout}\n${out.stderr}`, loaded: loadedProfileNames(profiles()), ubuntuProfileFile: existsSync(UBUNTU_PROFILE_PATH) }).kind === "blocked";
}

/** Why a suite skipped, printed when the probe fails. */
export const BWRAP_SKIP_REASON = "bwrap cannot create namespaces here";

/** Why a suite skipped inside a runner job. */
export const JOB_SKIP_REASON = "inside a runner job (FX_RUNNER_JOB=1): the nested bubblewrap view fails here";

/**
 * Whether the machine can start the runner's check at all. `bwrapCanCreateNamespaces` is not enough: `host.checkLaunch` resolves bubblewrap AND socat on the search path
 * (`resolveSandboxTools`, the trust rule included) and refuses a check when either is missing or has no copy only root can change, which is the product working as designed.
 * The hosted ubuntu-26.04 image ships bubblewrap (/usr/bin) but not socat, and the CI dev shell's socat is a Nix store path that is not reached through the system's own links,
 * so the runner refuses it (`socat_untrusted`) and the suites that call `checkLaunch` failed with "no launch". They skip with the refusal's own sentence instead.
 * `io` is the trust the suite's own host answers with: the real one by default; `trustIo(ROOT_TRUST)` for a suite that builds its host with `withRootTrust`.
 */
export function checkCanLaunch(bwrap: string | undefined = BWRAP_PATHS.find((candidate) => existsSync(candidate)), io: CloserPythonIo = trustIo({})): boolean {
  if (!bwrapCanCreateNamespaces(bwrap)) return false;
  try {
    resolveSandboxTools(process.env["PATH"] ?? "", {}, io);
    return true;
  } catch (error) {
    if (!(error instanceof SandboxRefused)) throw error;
    const reason = `the runner refuses the sandbox tools on this PATH (${error.code}): ${error.message.replace(/^[a-z_]+: /, "")}`;
    console.info(`[skip] ${reason}`);
    return unusableBwrap(reason);
  }
}
