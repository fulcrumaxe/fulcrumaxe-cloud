import { accessSync, constants, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { compareVersions, parseVersion, resolveClaudePath } from "./pin.js";

/** What the engine host's start knows about where the installed claude may be. All values are read by the caller (`bin/fx-runner.mjs`), never here. */
export interface LocateClaudeInput {
  /** The runner's clean search path (the PATH the runner started with). A transient unit's is short and may not hold the user's install directory. */
  searchPath: string;
  /** The user's home, used only to look in the places Claude Code installs itself. */
  home: string | undefined;
  /** `FX_ENGINE_CLAUDE`: an absolute path the caller resolved in its own shell and handed to the unit (`systemd-run --setenv=FX_ENGINE_CLAUDE=...`). Never the whole PATH. */
  explicit: string | undefined;
}

function runnableReal(file: string): string | undefined {
  try {
    if (!path.isAbsolute(file)) return undefined;
    const real = realpathSync(file);
    if (!statSync(real).isFile()) return undefined;
    accessSync(real, constants.X_OK);
    return real;
  } catch {
    // fx-swallow-ok: a candidate that is missing or not executable is simply not the one
    return undefined;
  }
}

/** The newest runnable file named like a version in `<home>/.local/share/claude/versions` (where the native installer keeps its builds). */
function newestVersionFile(home: string): string | undefined {
  const dir = path.join(home, ".local", "share", "claude", "versions");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    // fx-swallow-ok: no versions directory on this machine
    return undefined;
  }
  const versions = names.filter((name) => parseVersion(name) !== undefined).sort((a, b) => compareVersions(b, a));
  for (const name of versions) {
    const real = runnableReal(path.join(dir, name));
    if (real !== undefined) return real;
  }
  return undefined;
}

/**
 * D#587 bug 22: the installed claude's absolute real path for `engine-host start`, which may run inside a `systemd-run` unit whose PATH holds none of the user's directories.
 * In order: the path the caller handed over (`explicit`, refused when it is not a runnable absolute file, never silently replaced), the search path (the job runner's lookup),
 * then the directories Claude Code installs itself into under the user's home. Throws `claude_binary_missing` when none holds one. Nothing is added to any child's environment.
 */
export function locateHostClaude(input: LocateClaudeInput): string {
  if (input.explicit !== undefined && input.explicit !== "") {
    const real = runnableReal(input.explicit);
    // an empty search path finds nothing, which raises the one missing-binary refusal
    return real ?? resolveClaudePath("");
  }
  try {
    return resolveClaudePath(input.searchPath);
  } catch (error) {
    if (input.home === undefined || !path.isAbsolute(input.home)) throw error;
    const linked = [path.join(input.home, ".local", "bin"), path.join(input.home, ".claude", "local")].map((dir) => runnableReal(path.join(dir, "claude"))).find((p) => p !== undefined);
    const found = linked ?? newestVersionFile(input.home);
    if (found === undefined) throw error;
    return found;
  }
}
