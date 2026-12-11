import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";
import type { IsolationTier } from "@fulcrumaxe/runner-protocol";
import { findTools } from "../daemon/nixShell.js";
import { trustIo } from "./jobLimits.js";
import { SandboxRefused, detectPlatform, type PlatformProbe } from "./platform.js";
import { resolveTrustedToolAmong, type CloserPythonIo } from "./serviceSandbox.js";

/** What a test may hand `trustIo` (made-up owners, real paths, links). The program's entry point never sets it: production always asks the file system. */
export type TrustSeam = Parameters<typeof trustIo>[0];

/** Whether `name` is an executable in one of the directories of `pathValue` (a PATH string, taken by the caller from the clean environment). */
export function commandOnPath(name: string, pathValue: string): boolean {
  for (const dir of pathValue.split(path.delimiter)) {
    if (dir === "") continue;
    try {
      accessSync(path.join(dir, name), constants.X_OK);
      return true;
    } catch {
      // fx-swallow-ok: not executable in this directory; the next one may be
    }
  }
  return false;
}

export interface SelectDeps extends PlatformProbe {
  /** Whether a command is installed; the daemon passes `(name) => commandOnPath(name, pathValue)`. */
  hasCommand: (name: string) => boolean;
}

/**
 * The isolation tier for this machine. Only tier (d) exists in this build, so the answer is `host_sandbox` or a
 * `SandboxRefused`: there is no `none`, and no unsandboxed path. The shell sandbox needs bubblewrap and socat on Linux;
 * macOS has its own built in.
 */
export function selectTier(deps: SelectDeps): IsolationTier {
  const platform = detectPlatform(deps);
  if (platform !== "macos") {
    const has = deps.hasCommand;
    if (!has("bwrap")) throw new SandboxRefused("bubblewrap_missing");
    if (!has("socat")) throw new SandboxRefused("socat_missing");
  }
  return "host_sandbox";
}

/** Every executable regular file called `name` in an absolute directory of `searchPath`, in order: the candidates the trust rule then judges (it does not tell a directory called `bwrap` from a program, and one earlier on the path must not hide the real tool). */
export function findToolFiles(name: string, searchPath: string): string[] {
  return findTools(name, searchPath).filter((candidate) => {
    try {
      return statSync(candidate).isFile();
    } catch {
      // fx-swallow-ok: not a file after all (it went away between the two looks); the next candidate may be
      return false;
    }
  });
}

/** The shell sandbox's own tools, as absolute paths found at setup. */
export interface SandboxTools {
  bwrap: string;
  socat: string;
}

/**
 * Setup time only (next to `resolveClaudePath`): where bubblewrap and socat are, as absolute paths to store with the
 * binary's own. Claude Code's shell sandbox starts `bwrap` and `socat` by name from the agent's PATH, and its own
 * settings keys for them (`sandbox.bwrapPath`, `sandbox.socatPath`) are honoured from managed settings only, so a
 * runner cannot hand them over in the per-job settings file. What it can do is put their directories on the agent's
 * PATH: pass `sandboxToolDirs(tools)` as `extraPathDirs` wherever `cleanEnv` is called. macOS needs neither
 * (`undefined`). A missing tool is the same refusal `selectTier` gives, so setup and the tier check agree.
 *
 * D#587 (CWE-426): both tools are started for EVERY job (the job's shell sandbox), outside any sandbox, as the runner user, so each comes only from a
 * place nobody but root can change (`resolveTrustedToolAmong`: owner, mode, every directory above it, native real path, the NixOS system profile's own
 * links), the rule the scope tools follow. A copy a login owns earlier on the path is skipped. A tool that exists but has no trusted copy is
 * `bubblewrap_untrusted` / `socat_untrusted` with one path-free sentence; there is never a fall back to an untrusted copy, so a job does not run unsandboxed.
 */
export function resolveSandboxTools(searchPath: string, probe: PlatformProbe = {}, io: CloserPythonIo = trustIo({})): SandboxTools | undefined {
  if (detectPlatform(probe) === "macos") return undefined;
  const bwrap = resolveTrustedToolAmong("bwrap", findToolFiles("bwrap", searchPath), io);
  if (!bwrap.ok) throw bwrap.missing ? new SandboxRefused("bubblewrap_missing") : new SandboxRefused("bubblewrap_untrusted", bwrap.reason);
  const socat = resolveTrustedToolAmong("socat", findToolFiles("socat", searchPath), io);
  if (!socat.ok) throw socat.missing ? new SandboxRefused("socat_missing") : new SandboxRefused("socat_untrusted", socat.reason);
  return { bwrap: bwrap.tool, socat: socat.tool };
}

/** The refusals that mean "this machine has no usable shell sandbox tool" (absent, or present with no trusted copy), as opposed to a platform with no sandbox at all. */
export function isToolRefusal(error: unknown): error is SandboxRefused {
  return error instanceof SandboxRefused && (error.code === "bubblewrap_missing" || error.code === "socat_missing" || error.code === "bubblewrap_untrusted" || error.code === "socat_untrusted");
}

/** The distinct directories holding the tools, in order: what goes on the agent's PATH. Empty when there are no tools to reach. */
export function sandboxToolDirs(tools: SandboxTools | undefined): string[] {
  return tools === undefined ? [] : [...new Set([path.dirname(tools.bwrap), path.dirname(tools.socat)])];
}
