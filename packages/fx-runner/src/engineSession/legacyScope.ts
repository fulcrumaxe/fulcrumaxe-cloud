import { readHostHandle } from "../engineBridge/halt.js";
import { engineStateDir } from "../engineBridge/stateFiles.js";
import { resolveHostStateDir } from "../engineBridge/stateDir.js";

export interface HostLookup {
  uid: number | undefined;
  kill: (pid: number, signal: 0) => unknown;
  /** The runner's home and `AUTONOMOUS_TEAM_STATE_DIR`, as the engine bridge takes them. */
  home: string | undefined;
  stateDirOverride: string | undefined;
  /**
   * The runner's own state directory. When given, the engine's state directory is found as `engine-host` finds it (the override, else the one bridged repo's record, else the
   * default); without it, the override or the default as before. Several bridged repos and no override cannot be told apart, which reads as "may use" (nothing is cleared).
   */
  runnerStateDir?: string | undefined;
}

const pidIsAlive = (kill: HostLookup["kill"], pid: number): boolean => {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    // fx-swallow-ok: the answer is the point; only ESRCH is a process that is gone
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

/**
 * Whether a host-mode host may be using a scope name: true unless the engine's `engine-host.json` can be read and either is absent, names another unit, or names a pid that is gone.
 * Anything unreadable, or a runner with no engine state directory to look in, says true, so the standard tier never ends a scope it cannot clear.
 */
export function hostMayUseUnit(host: HostLookup, unit: string): boolean {
  if (host.home === undefined || host.uid === undefined) return true;
  try {
    const dir = host.runnerStateDir === undefined ? engineStateDir({ AUTONOMOUS_TEAM_STATE_DIR: host.stateDirOverride }, host.home) : resolveHostStateDir({ override: host.stateDirOverride, home: host.home, runnerStateDir: host.runnerStateDir }).dir;
    const handle = readHostHandle(dir, host.uid);
    if (handle === undefined) return false;
    return (handle.unit === undefined || handle.unit === unit) && pidIsAlive(host.kill, handle.pid);
  } catch {
    return true; // fx-swallow-ok: a handle that cannot be read is not shown to be dead
  }
}
