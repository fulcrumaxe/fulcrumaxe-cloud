/**
 * Forge FA-12b1: the runner's hands on one service's systemd scope: send a signal to everything in it, read its CPU and memory counters, and end it whole. The scope is the unit of
 * control (a service forks, so a PID is not): a stop is only done when the scope's cgroup holds no process.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { GitCapture } from "../daemon/git.js";

export interface ScopeControl {
  /** Sends SIGTERM to every process in the scope. */
  term(unit: string): Promise<void>;
  /** Ends every process in the scope at once (`cgroup.kill`, else SIGKILL through the user manager). */
  kill(unit: string): Promise<void>;
  /** The process ids in the scope's cgroup; empty once the scope is gone. */
  procs(unit: string): Promise<number[]>;
  /** The CPU time the scope has used, in microseconds, or undefined once it is gone. */
  cpuUsec(unit: string): Promise<number | undefined>;
  /** How many times the kernel's out-of-memory killer has acted in the scope's cgroup, or undefined once it is gone. */
  oomKills(unit: string): Promise<number | undefined>;
  /** The kernel's OOM kills counted over the whole user manager's cgroup, which outlives every scope under it (the scope's own counter is gone with the scope). */
  userOomKills(): Promise<number | undefined>;
  /** The scope's own result as systemd records it (`oom-kill` after a memory kill), if it still knows the unit. */
  result(unit: string): Promise<string | undefined>;
  /** Forgets a failed unit so its name is clean. */
  resetFailed(unit: string): Promise<void>;
}

export interface ScopeDeps {
  systemctl: string;
  runtimeDir: string;
  capture: GitCapture;
  cgroupRoot?: string;
  /** The runner's uid; the user manager's cgroup is named by it. */
  uid?: number;
}

const CALL_MS = 5_000;

export function createScopeControl(deps: ScopeDeps): ScopeControl {
  const root = deps.cgroupRoot ?? "/sys/fs/cgroup";
  const bus = { XDG_RUNTIME_DIR: deps.runtimeDir };
  const ctl = (...args: string[]) => deps.capture(deps.systemctl, ["--user", ...args], bus, CALL_MS);
  const dirOf = async (unit: string): Promise<string | undefined> => {
    const shown = await ctl("show", `${unit}.scope`, "-p", "ControlGroup");
    const group = shown.stdout.match(/^ControlGroup=(\/\S+)/m)?.[1];
    const dir = group === undefined ? undefined : path.join(root, group);
    return dir !== undefined && existsSync(dir) ? dir : undefined;
  };
  const read = async (unit: string, file: string): Promise<string | undefined> => {
    const dir = await dirOf(unit);
    try {
      return dir === undefined ? undefined : readFileSync(path.join(dir, file), "utf8");
    } catch {
      // fx-swallow-ok: the cgroup ended between the lookup and the read; that is "gone"
      return undefined;
    }
  };
  const field = (text: string | undefined, key: string): number | undefined => {
    const hit = text === undefined ? undefined : text.match(new RegExp(`^${key} (\\d+)$`, "m"))?.[1];
    return hit === undefined ? undefined : Number(hit);
  };
  return {
    async term(unit) {
      await ctl("kill", "--signal=SIGTERM", `${unit}.scope`);
    },
    async kill(unit) {
      const dir = await dirOf(unit);
      try {
        if (dir !== undefined) writeFileSync(path.join(dir, "cgroup.kill"), "1");
        else await ctl("kill", "--signal=SIGKILL", `${unit}.scope`);
      } catch {
        // fx-swallow-ok: an older kernel has no cgroup.kill; the user manager sends the same signal
        await ctl("kill", "--signal=SIGKILL", `${unit}.scope`);
      }
    },
    async procs(unit) {
      return ((await read(unit, "cgroup.procs")) ?? "").split("\n").filter((l) => /^\d+$/.test(l)).map(Number);
    },
    cpuUsec: async (unit) => field(await read(unit, "cpu.stat"), "usage_usec"),
    async userOomKills() {
      const uid = deps.uid;
      if (uid === undefined) return undefined; // the caller gives the user id (the daemon's own); nothing here reads it from the process
      try {
        return field(readFileSync(path.join(root, "user.slice", `user-${uid}.slice`, `user@${uid}.service`, "memory.events"), "utf8"), "oom_kill");
      } catch {
        // fx-swallow-ok: no counter here; the scope's own counter and the result are the other evidence
        return undefined;
      }
    },
    oomKills: async (unit) => field(await read(unit, "memory.events"), "oom_kill"),
    async result(unit) {
      return (await ctl("show", `${unit}.scope`, "-p", "Result")).stdout.match(/^Result=(\S+)/m)?.[1];
    },
    async resetFailed(unit) {
      await ctl("reset-failed", `${unit}.scope`);
    },
  };
}
