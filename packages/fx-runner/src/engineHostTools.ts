/**
 * The commands the installed fulcrumaxe engine's own scripts call on the host, declared once. Source: a read of the engine repository's scripts/ tree
 * (2026-12-10): `jq` is called by about fifty scripts (the merge path's CI-status check stops with "jq not installed" without it), `flock` by the hook-event,
 * worktree-registry and watchdog scripts, `curl` by about two dozen, `rsync` by update-apply.sh (it refuses with rsync_missing), `stty` (coreutils) by the runner's own Claude sign-in relay (it widens the terminal before the token command so a long token is not wrapped, bug 93), and `git`, `gh`, `python3` and `node` by the coldstart preflight. The engine has no list of
 * its own, so this is the one the runner side keeps. The managed server's package list (runner-cloud `SERVER_PACKAGES`) is tested to cover every command here,
 * and `doctor` warns on a self-installed machine that lacks one.
 */
export const ENGINE_HOST_COMMANDS: readonly string[] = Object.freeze(["git", "gh", "python3", "node", "jq", "flock", "curl", "rsync", "stty"]);

/** The commands of the list that `hasCommand` does not find, in list order. */
export function missingEngineHostCommands(hasCommand: (name: string) => boolean): string[] {
  return ENGINE_HOST_COMMANDS.filter((name) => !hasCommand(name));
}

/** The doctor line for a non-empty list of missing commands, with the one fix sentence; undefined when none are missing. */
export function engineHostToolsWarning(missing: readonly string[]): string | undefined {
  if (missing.length === 0) return undefined;
  const plural = missing.length > 1;
  return `the engine needs ${missing.join(", ")} on this machine and ${plural ? "they are" : "it is"} not on the PATH: install ${plural ? "them" : "it"} with your package manager (for example apt install ${missing.join(" ")}), then run doctor again`;
}
