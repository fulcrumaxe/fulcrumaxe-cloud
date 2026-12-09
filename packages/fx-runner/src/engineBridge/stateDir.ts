/**
 * Which engine state directory the engine-host commands work in (bug 55). It holds no node built-in: the one filesystem check (a real directory, by `lstat`) is
 * `isPlainDirectory` in `stateFiles.ts`.
 */
import { loadBridgeSettings } from "./settings.js";
import { engineStateDir, EngineStateError, isPlainDirectory } from "./stateFiles.js";

export type StateDirSource = { kind: "env" } | { kind: "bridged"; fullName: string } | { kind: "default"; note?: string };

/**
 * Which engine state directory a host command works in (bug 55). An explicit `AUTONOMOUS_TEAM_STATE_DIR` wins. Without it, the repo the runner already bridged
 * (`engine-bridge.json` in the runner's state directory, the same file and the same validation `engine-bridge` itself uses) names it. With several repos bridged
 * the command has no way to tell which is meant, so it refuses and says how to choose. A damaged or unusable record falls back to the engine's default
 * directory, as before, with a note. The record is local input, not trusted: the bridge's own loader checks the shape, absolute plain paths and directory identity,
 * and the directory itself must be a real directory, never a link.
 */
export function resolveHostStateDir(options: { override: string | undefined; home: string; runnerStateDir: string }): { dir: string; source: StateDirSource } {
  if (options.override !== undefined && options.override !== "") return { dir: engineStateDir({ AUTONOMOUS_TEAM_STATE_DIR: options.override }, options.home), source: { kind: "env" } };
  const fallback = (note?: string): { dir: string; source: StateDirSource } => ({ dir: engineStateDir({}, options.home), source: { kind: "default", ...(note === undefined ? {} : { note }) } });
  const loaded = loadBridgeSettings(options.runnerStateDir);
  if (!loaded.ok) return fallback("The runner's engine-bridge.json could not be read safely, so the engine's default state directory is used. Run fx-runner engine-bridge status.");
  if (loaded.repos.length === 0) return fallback();
  if (loaded.repos.length > 1) throw new EngineStateError("several repos are bridged, so the state directory is ambiguous; set AUTONOMOUS_TEAM_STATE_DIR to the one you mean (fx-runner engine-bridge status lists them)");
  const repo = loaded.repos[0]!;
  if (!isPlainDirectory(repo.state_dir)) return fallback("The bridged repo's recorded state directory is missing or is not a plain directory, so the engine's default state directory is used. Run fx-runner engine-bridge status.");
  return { dir: repo.state_dir, source: { kind: "bridged", fullName: repo.full_name } };
}
