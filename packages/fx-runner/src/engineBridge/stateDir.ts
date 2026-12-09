/**
 * Which engine state directory the engine-host commands work in (bug 55). It holds no node built-in: the one filesystem check (a real directory, by `lstat`) is
 * `isPlainDirectory` in `stateFiles.ts`.
 */
import { FULL_NAME, loadBridgeSettings } from "./settings.js";
import { engineStateDir, EngineStateError, isPlainDirectory } from "./stateFiles.js";

export type StateDirSource = { kind: "env" } | { kind: "bridged"; fullName: string } | { kind: "default"; note?: string };

/**
 * Which engine state directory a host command works in (bug 55). The order is: an explicit `AUTONOMOUS_TEAM_STATE_DIR`; then `--repo owner/name`, which picks that
 * one bridged repo's record; then, with exactly one repo bridged, that record. With several bridged and no way to choose the command refuses and says how. The record
 * is the runner's `engine-bridge.json` (the same file and validation `engine-bridge` itself uses). Without `--repo`, a damaged or unusable record falls back to the
 * engine's default directory, as before, with a note. With `--repo` the person named a repo, so a record that cannot be used is a refusal, never a silent other directory.
 * The record is local input, not trusted: the bridge's own loader checks the shape, absolute plain paths and directory identity, and the directory itself must be a
 * real directory, never a link.
 */
export function resolveHostStateDir(options: { override: string | undefined; repo?: string | undefined; home: string; runnerStateDir: string }): { dir: string; source: StateDirSource } {
  if (options.override !== undefined && options.override !== "") return { dir: engineStateDir({ AUTONOMOUS_TEAM_STATE_DIR: options.override }, options.home), source: { kind: "env" } };
  const fallback = (note?: string): { dir: string; source: StateDirSource } => ({ dir: engineStateDir({}, options.home), source: { kind: "default", ...(note === undefined ? {} : { note }) } });
  const loaded = loadBridgeSettings(options.runnerStateDir);
  if (options.repo !== undefined) {
    if (!FULL_NAME.test(options.repo)) throw new EngineStateError("--repo must be owner/name (letters, digits, '-', '_' and '.' only)");
    if (!loaded.ok) throw new EngineStateError("the runner's engine-bridge.json could not be read safely, so --repo cannot pick a repo; run fx-runner engine-bridge status");
    const wanted = options.repo.toLowerCase();
    const match = loaded.repos.find((r) => r.full_name.toLowerCase() === wanted);
    if (match === undefined) throw new EngineStateError("no bridged repo matches --repo; fx-runner engine-bridge status lists the bridged repos");
    if (!isPlainDirectory(match.state_dir)) throw new EngineStateError("the state directory recorded for that --repo is missing or is not a plain directory; run fx-runner engine-bridge status");
    return { dir: match.state_dir, source: { kind: "bridged", fullName: match.full_name } };
  }
  if (!loaded.ok) return fallback("The runner's engine-bridge.json could not be read safely, so the engine's default state directory is used. Run fx-runner engine-bridge status.");
  if (loaded.repos.length === 0) return fallback();
  if (loaded.repos.length > 1) throw new EngineStateError("several repos are bridged, so the state directory is ambiguous; pass --repo <owner/name> or set AUTONOMOUS_TEAM_STATE_DIR to the one you mean (fx-runner engine-bridge status lists them)");
  const repo = loaded.repos[0]!;
  if (!isPlainDirectory(repo.state_dir)) return fallback("The bridged repo's recorded state directory is missing or is not a plain directory, so the engine's default state directory is used. Run fx-runner engine-bridge status.");
  return { dir: repo.state_dir, source: { kind: "bridged", fullName: repo.full_name } };
}
