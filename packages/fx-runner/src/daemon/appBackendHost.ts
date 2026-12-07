/**
 * Forge FA-12b1: the real runner's inputs to the service probe. The probe refuses a Node prefix that would put the home directory or the runner's state inside an untrusted service, so it
 * must be told what those are: every place the runner can call home (`os.homedir()`, `$HOME`, the state directory override `FX_RUNNER_HOME`) and the state directory itself, each as a real path
 * (a link to a home directory is the home directory). A path that does not exist yet is kept as given.
 */
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import { stateDirFor } from "../config.js";
import type { GitCapture } from "./git.js";
import type { ServiceProbeDeps } from "../sandbox/serviceProbe.js";

export interface HostFacts {
  /** `os.homedir()`. */
  homedir: string;
  env: Readonly<Record<string, string | undefined>>;
  realPath(target: string): string | undefined;
}

export function serviceProtectedPaths(host: HostFacts): string[] {
  const named = [host.homedir, host.env["HOME"], host.env["FX_RUNNER_HOME"]].filter((p): p is string => typeof p === "string" && path.isAbsolute(p));
  let state: string | undefined;
  try {
    state = stateDirFor(host.homedir, host.env["FX_RUNNER_HOME"] || undefined);
  } catch {
    // fx-swallow-ok: no state directory can be named; the home directories above still guard
    state = undefined;
  }
  return [...new Set([...named, ...(state === undefined ? [] : [state])].map((p) => host.realPath(p) ?? path.resolve(p)))];
}

const realPath = (target: string): string | undefined => {
  try {
    return realpathSync(target);
  } catch {
    // fx-swallow-ok: a path that does not resolve is reported as absent
    return undefined;
  }
};

/** The service probe's dependencies on the real machine. `protectedPaths` come from the real home directories and state directory, never from a caller's list. */
export function realServiceProbeDeps(host: { homedir: string; env: NodeJS.ProcessEnv; platform: NodeJS.Platform; uid: number | undefined; capture: GitCapture }): ServiceProbeDeps {
  return {
    platform: host.platform,
    uid: host.uid,
    runtimeDir: host.env["XDG_RUNTIME_DIR"],
    searchPath: host.env["PATH"] ?? "",
    capture: host.capture,
    isDir: (target) => existsSync(target),
    readText: (target) => (existsSync(target) ? readFileSync(target, "utf8") : undefined),
    realPath,
    runtimeView: {
      isDir: (target) => {
        try {
          return lstatSync(target).isDirectory();
        } catch {
          // fx-swallow-ok: a path that cannot be read is not a directory
          return false;
        }
      },
      readLink: (target) => {
        try {
          return readlinkSync(target);
        } catch {
          // fx-swallow-ok: not a link
          return undefined;
        }
      },
    },
    protectedPaths: serviceProtectedPaths({ homedir: host.homedir, env: host.env, realPath }),
  };
}
