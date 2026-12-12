/**
 * The real machine behind the sandbox probe (D#6 R4a-5): the process start is the engine kit's bounded, shell-less capture (this file
 * starts no process of its own), and the file reads are small and bounded. Only `bin/fx-runner.mjs` calls this.
 */
import { fsCopyIo } from "../setup/bwrapCopy.js";
import { closeSync, openSync, readFileSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { SandboxHost } from "./probe.js";

const READ_MAX_BYTES = 64 * 1024;
const SYSCTL_PATH = "/usr/sbin:/sbin:/usr/bin:/bin:/run/current-system/sw/bin";
const SYSCTL_TIMEOUT_MS = 5_000;

/** The file system's answer to `SupportDeps.realPath` (job limits): a path that does not resolve is reported as absent. The kernel's own resolution (native), so a `..` in a link target is applied to the directory the link led to, not lexically. */
export function realPathOrUndefined(target: string): string | undefined {
  try {
    return realpathSync.native(target);
  } catch {
    // fx-swallow-ok: a path that does not resolve is reported as absent
    return undefined;
  }
}
/** The file system's answer to `SupportDeps.readLink` (job limits): the target of a symbolic link as written, or undefined when the path is not one (or cannot be read). */
export function readLinkOrUndefined(target: string): string | undefined {
  try {
    return readlinkSync(target);
  } catch {
    // fx-swallow-ok: a path that is not a link (or cannot be read) has no target to walk
    return undefined;
  }
}
/** The file system's answer to `SupportDeps.readHead` (job limits): a file that cannot be read has no head, and the caller refuses it with a fixed reason. */
export function readHeadOrUndefined(target: string, length: number): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(target, "r");
    const buffer = Buffer.alloc(length);
    return buffer.subarray(0, readSync(fd, buffer, 0, length, 0));
  } catch {
    // fx-swallow-ok: a file that cannot be read has no head
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The file system's answer to `SupportDeps.stat` (job limits): the owner and mode of the file, links followed; a file that cannot be read has none, and the caller refuses it with a fixed reason. */
export function statOrUndefined(target: string): { uid: number; mode: number; gid: number } | undefined {
  try {
    const facts = statSync(target);
    return { uid: facts.uid, mode: facts.mode, gid: facts.gid };
  } catch {
    // fx-swallow-ok: a file that cannot be read has no owner or mode to report
    return undefined;
  }
}

/** A path in its real form: the longest existing ancestor resolved through symlinks, the rest appended as written. A path nothing resolves stays as it is. */
export function realPathOf(target: string): string {
  let head = target;
  const tail: string[] = [];
  for (let guard = 0; guard < 64; guard += 1) {
    try {
      return path.join(realpathSync(head), ...tail);
    } catch {
      // fx-swallow-ok: a missing or unreadable ancestor is walked past; the written path is the answer when nothing resolves
      const parent = path.dirname(head);
      if (parent === head) break;
      tail.unshift(path.basename(head));
      head = parent;
    }
  }
  return target;
}

export function createSandboxHost(run: SandboxHost["run"], wsl?: SandboxHost["wsl"]): SandboxHost {
  const stat = (target: string): ReturnType<typeof statSync> | undefined => {
    try {
      return statSync(target);
    } catch {
      // fx-swallow-ok: a path that is not there or cannot be read simply is not a directory or a file
      return undefined;
    }
  };
  return {
    run,
    wsl,
    copyIo: fsCopyIo(),
    sysctl: async (name) => {
      if (!/^[a-z_]{1,32}(?:\.[a-z_]{1,48}){1,3}$/.test(name)) return undefined;
      // The settings are read with the system's own `sysctl` (never a path into the process table), from the directories it lives in.
      const out = await run("sysctl", ["-n", name], { PATH: SYSCTL_PATH, LC_ALL: "C" }, SYSCTL_TIMEOUT_MS);
      return out.code === 0 && !out.timedOut ? out.stdout : undefined;
    },
    isDir: (target) => stat(target)?.isDirectory() === true,
    isFile: (target) => stat(target)?.isFile() === true,
    realPath: realPathOf,
    readText: (target) => {
      try {
        // A /proc file reports size 0, so only a file that claims to be large is refused.
        if ((stat(target)?.size ?? 0) > READ_MAX_BYTES) return undefined;
        return readFileSync(target, "utf8");
      } catch {
        // fx-swallow-ok: a file that cannot be read is the same as one that is not there for the checks that ask
        return undefined;
      }
    },
  };
}
