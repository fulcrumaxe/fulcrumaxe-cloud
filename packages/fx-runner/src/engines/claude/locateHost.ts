import { readdirSync } from "node:fs";
import path from "node:path";
import { compareVersions, parseVersion, resolveClaudePath, runnableCandidate, trustedClaudeAmong } from "./pin.js";
import { NO_CLAUDE_FOUND } from "../../daemon/engineKit.js";
import { EngineRefusal } from "./refusal.js";
import { realUserTrust, type UserTrust } from "../../sandbox/userOwnedTools.js";

/** What the engine host's start knows about where the installed claude may be. All values are read by the caller (`bin/fx-runner.mjs`), never here. */
export interface LocateClaudeInput {
  /** The runner's clean search path (the PATH the runner started with). A transient unit's is short and may not hold the user's install directory. */
  searchPath: string;
  /** The user's home, used only to look in the places Claude Code installs itself. */
  home: string | undefined;
  /** `FX_ENGINE_CLAUDE`: an absolute path the caller resolved in its own shell and handed to the unit (`systemd-run --setenv=FX_ENGINE_CLAUDE=...`). Never the whole PATH. */
  explicit: string | undefined;
  /** Test seam for the file facts the user-owned rule reads; the caller leaves it out (the real file system and the login's uid). */
  trust?: UserTrust;
}

/** The runnable files named like a version in `<home>/.local/share/claude/versions` (where the native installer keeps its builds), newest first. */
function versionFiles(home: string): string[] {
  const dir = path.join(home, ".local", "share", "claude", "versions");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    // fx-swallow-ok: no versions directory on this machine
    return [];
  }
  const versions = names.filter((name) => parseVersion(name) !== undefined).sort((a, b) => compareVersions(b, a));
  return versions.map((name) => runnableCandidate(path.join(dir, name))).filter((file): file is string => file !== undefined);
}

/**
 * D#587 bug 22: the installed claude's absolute real path for `engine-host start`, which may run inside a `systemd-run` unit whose PATH holds none of the user's directories.
 * In order: the path the caller handed over (`explicit`, refused when it is not a runnable absolute file or fails the user-owned rule, never silently replaced), the search path (the job runner's lookup),
 * then the directories Claude Code installs itself into under the user's home. EVERY candidate must pass the user-owned rule (`trustedClaudeAmong`: owned by the login user or root, not changeable by its group or others,
 * in directories only they can change): an untrusted copy is skipped when a trusted one follows, and never used when none does. Throws `claude_binary_missing` when none holds one (or a path-free sentence naming the
 * failed check when copies exist and all were refused). Nothing is added to any child's environment.
 */
export function locateHostClaude(input: LocateClaudeInput): string {
  const trust = input.trust ?? realUserTrust();
  if (input.explicit !== undefined && input.explicit !== "") {
    const candidate = path.isAbsolute(input.explicit) ? runnableCandidate(input.explicit) : undefined;
    if (candidate === undefined) return resolveClaudePath("", trust);
    const picked = trustedClaudeAmong([candidate], input.searchPath, trust);
    if (!picked.ok) throw new EngineRefusal("claude_binary_missing", picked.refusal ?? NO_CLAUDE_FOUND);
    return picked.real;
  }
  try {
    return resolveClaudePath(input.searchPath, trust);
  } catch (error) {
    if (input.home === undefined || !path.isAbsolute(input.home)) throw error;
    const linked = [path.join(input.home, ".local", "bin"), path.join(input.home, ".claude", "local")].map((dir) => runnableCandidate(path.join(dir, "claude"))).filter((file): file is string => file !== undefined);
    const picked = trustedClaudeAmong([...linked, ...versionFiles(input.home)], input.searchPath, trust);
    if (picked.ok) return picked.real;
    // the search path's own refusal (a copy existed there and failed the rule) is the more telling answer when the home directories hold nothing trusted either
    if (error instanceof EngineRefusal && !/no runnable claude/.test(error.message)) throw error;
    throw picked.refusal === undefined ? error : new EngineRefusal("claude_binary_missing", picked.refusal);
  }
}
