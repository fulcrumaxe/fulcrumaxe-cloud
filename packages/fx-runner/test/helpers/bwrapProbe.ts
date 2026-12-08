import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";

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
  const out = spawnSync(
    bin,
    [
      "--die-with-parent", "--new-session", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try", "--clearenv",
      "--ro-bind", "/", "/", "--proc", "/proc", "--dev", "/dev",
      "--", process.execPath, "-e", `process.stdout.write(${JSON.stringify(MARKER)})`,
    ],
    { encoding: "utf8", timeout: 20_000 },
  );
  const ok = out.status === 0 && out.stdout === MARKER;
  if (!ok) {
    console.info(`[skip] ${BWRAP_SKIP_REASON} (exit ${String(out.status)})`);
    return unusableBwrap(`${BWRAP_SKIP_REASON} (exit ${String(out.status)})`);
  }
  return ok;
}

/** Why a suite skipped, printed when the probe fails. */
export const BWRAP_SKIP_REASON = "bwrap cannot create namespaces here";

/** Why a suite skipped inside a runner job. */
export const JOB_SKIP_REASON = "inside a runner job (FX_RUNNER_JOB=1): the nested bubblewrap view fails here";

/** Why a suite that starts the runner's check skipped without socat. */
export const SOCAT_SKIP_REASON = "socat is not on PATH here: the runner refuses a check without it (socat_missing), as it must";

/**
 * Whether the machine can start the runner's check at all. `bwrapCanCreateNamespaces` is not enough: `host.checkLaunch` resolves bubblewrap AND socat on the search path
 * (`resolveSandboxTools`) and refuses a check when either is missing, which is the product working as designed. The hosted ubuntu-26.04 image ships bubblewrap but not
 * socat, and the suites that call `checkLaunch` then failed with "no launch". They skip with a named reason instead.
 */
export function checkCanLaunch(bwrap: string | undefined): boolean {
  if (!bwrapCanCreateNamespaces(bwrap)) return false;
  const found = (process.env["PATH"] ?? "").split(":").some((dir) => {
    if (dir === "") return false;
    try {
      accessSync(`${dir}/socat`, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
  if (!found) {
    console.info(`[skip] ${SOCAT_SKIP_REASON}`);
    return unusableBwrap(SOCAT_SKIP_REASON);
  }
  return found;
}
