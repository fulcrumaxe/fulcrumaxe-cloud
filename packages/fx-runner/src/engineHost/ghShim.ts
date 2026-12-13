import { accessSync, constants, lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * D#587 bug 98: `gh` inside an engine session had no login. The engine's scripts (`rotate-team-log.sh`, `start-the-day.sh`, the merge wrapper) call plain `gh`, which reads `GH_TOKEN` or the machine's own login; the session
 * is given neither (the runner's clean environment carries no token, and the host's login stays out of it), only the path of a repository token file (`FX_ENGINE_REPO_TOKEN_FILE`) that nothing read. The token changes
 * about hourly and is first put AFTER the host starts, so it cannot be an environment value of the host. This module makes the one directory in front of the host's PATH that holds a `gh` that reads the file on every call,
 * sets `GH_TOKEN` for that one process from it, and runs the real `gh` (found on the PATH the supervisor was given, resolved once, before any host exists). The file holds the repository-scoped token and nothing else;
 * an empty or missing file leaves `gh` exactly as it was (no login). It uses only the shell's own builtins (a host PATH may lack `cat`). The script never prints, logs or passes the token anywhere but that one child's environment.
 */
export const GH_SHIM_DIR = "gh-shim";

/** The first executable regular file called `gh` on `pathValue` that is not inside `skip`, as an absolute path; undefined when there is none. */
export function findGh(pathValue: string | undefined, skip: string): string | undefined {
  for (const entry of (pathValue ?? "").split(":")) {
    if (entry === "" || !path.isAbsolute(entry) || entry === skip || entry.startsWith(`${skip}${path.sep}`)) continue;
    const candidate = path.join(entry, "gh");
    try {
      accessSync(candidate, constants.X_OK);
      if (lstatSync(candidate).isDirectory()) continue;
      return candidate;
    } catch {
      // fx-swallow-ok: a directory with no runnable gh is passed over; the search goes on
    }
  }
  return undefined;
}

const shQuote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

/** The wrapper's text. The token is read from the file into a shell variable of this one process and exported only to the `gh` it starts. */
export function ghShimScript(realGh: string): string {
  return [
    "#!/bin/sh",
    "# Made by fx-runner (D#587 bug 98): gh with the session's repository token, read fresh at every call.",
    'f="${FX_ENGINE_REPO_TOKEN_FILE:-}"',
    'if [ -n "$f" ] && [ -f "$f" ] && [ ! -h "$f" ]; then',
    '  t=""',
    '  IFS= read -r t < "$f" 2>/dev/null || true',
    '  if [ -n "$t" ]; then',
    '    GH_TOKEN="$t"',
    "    export GH_TOKEN",
    "  fi",
    "fi",
    `exec ${shQuote(realGh)} "$@"`,
    "",
  ].join("\n");
}

/**
 * Makes `<dir>/gh-shim/gh` (the directory 0700, the file 0700, anything already at the names replaced without being followed) and returns the directory and the real `gh` it runs; undefined when the PATH holds no `gh`
 * (the host then runs as before, and the caller says so in the log). `dir` is the supervisor's own private directory.
 */
export function prepareGhShim(dir: string, pathValue: string | undefined): { shimDir: string; realGh: string } | undefined {
  const shimDir = path.join(dir, GH_SHIM_DIR);
  const realGh = findGh(pathValue, shimDir);
  if (realGh === undefined) return undefined;
  rmSync(shimDir, { recursive: true, force: true });
  mkdirSync(shimDir, { mode: 0o700 });
  writeFileSync(path.join(shimDir, "gh"), ghShimScript(realGh), { flag: "wx", mode: 0o700 });
  return { shimDir, realGh };
}
