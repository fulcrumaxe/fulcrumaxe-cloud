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
  /**
   * The process ids in the scope's cgroup; empty once the scope is gone. It FAILS CLOSED: a `cgroup.procs` that exists but cannot be read throws (`ScopeUnreadable`) instead of answering
   * "nobody", because an empty answer is the one a scan would take as "nothing to count".
   */
  procs(unit: string): Promise<number[]>;
  /**
   * Runs `scan` over a FROZEN scope (`cgroup.freeze`), so no process forks, exits or renames anything while the scan reads: the list of processes is read after the freeze takes hold and is the list
   * the scan gets. The freeze is waited for and the scan is held to `deadlineMs` together; the scope is thawed in every case, a throw and a timeout included. `blind` is true when the scope cannot be
   * frozen, its process list cannot be read, the deadline passes or the scan throws: the caller treats that as over the limit. A scope that is gone is scanned with no processes (there is nothing to freeze).
   */
  scanFrozen<T>(unit: string, deadlineMs: number, scan: (pids: number[]) => Promise<T>): Promise<{ blind: true } | { blind: false; value: T }>;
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

/** A control file that exists but cannot be read. */
export class ScopeUnreadable extends Error {
  constructor(file: string) {
    super(`cannot read ${file}`);
    this.name = "ScopeUnreadable";
  }
}
const pidsOf = (text: string): number[] => text.split("\n").filter((l) => /^\d+$/.test(l)).map(Number);
const naps = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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
    } catch (error) {
      // The cgroup ending between the lookup and the read is "gone"; any other refusal is not.
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENODEV") return undefined;
      throw new ScopeUnreadable(file);
    }
  };
  /** Same as `read`, for the callers that treat an unreadable counter as "no counter". */
  const readLoose = async (unit: string, file: string): Promise<string | undefined> => {
    try {
      return await read(unit, file);
    } catch {
      // fx-swallow-ok: a counter that cannot be read is no counter here; `procs` is the one read that fails closed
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
      return pidsOf((await read(unit, "cgroup.procs")) ?? "");
    },
    async scanFrozen(unit, deadlineMs, scan) {
      const dir = await dirOf(unit);
      if (dir === undefined) return { blind: false, value: await scan([]) };
      const freeze = path.join(dir, "cgroup.freeze");
      const events = path.join(dir, "cgroup.events");
      const end = Date.now() + deadlineMs;
      let touched = false;
      try {
        touched = true;
        writeFileSync(freeze, "1");
        while (!/^frozen 1$/m.test(readFileSync(events, "utf8"))) {
          if (Date.now() >= end) return { blind: true };
          await naps(5);
        }
        const pids = pidsOf(readFileSync(path.join(dir, "cgroup.procs"), "utf8"));
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), Math.max(0, end - Date.now()))));
        try {
          const running = scan(pids).then((value) => ({ value }));
          running.catch(() => undefined); // a scan that loses the race to the deadline may still fail later; nobody awaits it then
          const done = await Promise.race([running, late]);
          return done === "late" ? { blind: true } : { blind: false, value: done.value };
        } finally {
          clearTimeout(timer);
        }
      } catch (error) {
        // fx-swallow-ok: the cgroup ending under the freeze is a scope that is gone (nothing left to count); every other failure is reported as blind
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && !existsSync(dir)) return { blind: false, value: await scan([]) };
        return { blind: true };
      } finally {
        if (touched) {
          try {
            writeFileSync(freeze, "0");
          } catch (error) {
            // fx-swallow-ok: the scope is gone, so there is nothing to thaw; any other failure is retried once and left to the kill path (cgroup.kill works on a frozen scope)
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
              try {
                writeFileSync(freeze, "0");
              } catch {
                // fx-swallow-ok: see above
              }
            }
          }
        }
      }
    },
    cpuUsec: async (unit) => field(await readLoose(unit, "cpu.stat"), "usage_usec"),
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
    oomKills: async (unit) => field(await readLoose(unit, "memory.events"), "oom_kill"),
    async result(unit) {
      return (await ctl("show", `${unit}.scope`, "-p", "Result")).stdout.match(/^Result=(\S+)/m)?.[1];
    },
    async resetFailed(unit) {
      await ctl("reset-failed", `${unit}.scope`);
    },
  };
}
