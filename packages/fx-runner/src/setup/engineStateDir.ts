/**
 * D#845 (12-08 live install, bug 12): the engine's state directory for a project, `~/.<project_name>-state` (the engine's own default, `state-dir.sh`), made by the install on the machine that will run the engine.
 * Without it `fx-runner engine-bridge enable` finds no directory to read (the bridge never creates one) and refuses until `--state-dir` is given.
 *
 * Only a plain `~/.<name>-state` below an absolute home is made, `0700`, never recursively and never over anything: a path that already exists must be a real directory (a link or a file there is `unusable`,
 * and nothing is changed). This file names no built-in module: the caller hands in the two file calls (`StateDirFs`), and the home is a POSIX path.
 * `name` is the coldstart project name (`projectNameOf`: `[a-z0-9-]`), checked again here because it becomes a path.
 */
export type EngineStateDirResult = "created" | "exists" | "unusable";

/** The two file calls the directory needs; `projectSetup.ts` passes `node:fs`'s. */
export interface StateDirFs {
  mkdirSync(dir: string, options: { mode: number }): unknown;
  lstatSync(dir: string): { isDirectory(): boolean };
}

export function engineStateDirOf(home: string, projectName: string): string | undefined {
  if (!home.startsWith("/") || home.includes("\0") || home.split("/").includes("..") || !/^[a-z0-9][a-z0-9-]{0,38}$/.test(projectName)) return undefined;
  return `${home.replace(/\/+$/, "")}/.${projectName}-state`;
}

export function ensureEngineStateDir(home: string, projectName: string, fs: StateDirFs): EngineStateDirResult {
  const dir = engineStateDirOf(home, projectName);
  if (dir === undefined) return "unusable";
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
    return "created";
  } catch (error) {
    if ((error as { code?: unknown }).code !== "EEXIST") return "unusable"; // fx-swallow-ok: the caller logs the closed word; the setup does not depend on this directory
    try {
      return fs.lstatSync(dir).isDirectory() ? "exists" : "unusable";
    } catch {
      // fx-swallow-ok: a directory that cannot be looked at is the closed word `unusable`
      return "unusable";
    }
  }
}
