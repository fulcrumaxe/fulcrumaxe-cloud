import { spawnSync } from "node:child_process";

/**
 * True when `script` (util-linux) cannot allocate a pseudo-terminal here. The private runner's systemd unit sets `PrivateDevices=true`, which leaves
 * no /dev/ptmx, so every pty case has to skip there; a developer host and hosted CI have one, so nothing skips. The probe runs the very program the
 * pty suites use, and answers true (cannot) for a `script` that is missing too, so a suite already skipped for lack of `script` is never made to run.
 */
export function ptyUnavailable(script: string | undefined): boolean {
  if (script === undefined) return true;
  return spawnSync(script, ["-qec", "true", "/dev/null"], { stdio: "ignore", timeout: 10_000 }).status !== 0;
}

/** Why a pty suite skipped, for the one line printed when the probe says no pty can be had. */
export const PTY_SKIP_REASON = "this machine cannot allocate a pseudo-terminal (the private runner's unit has PrivateDevices=true, so there is no /dev/ptmx); the pty suites skip here and run on a developer host and in CI";
