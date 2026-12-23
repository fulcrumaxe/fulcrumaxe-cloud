import { randomBytes } from "node:crypto";
import { MODEL_MIN_CLI, cliRunsModel, modelIdForCliName } from "@fulcrumaxe/runner-protocol";
import { accessSync, constants, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { HOST_REQUIRED_FLAGS, REQUIRED_FLAGS } from "./argv.js";
import type { LaunchPlace } from "../../launchDir.js";
import { runCapture, type SpawnFn } from "./capture.js";
import { shortQuestionEnv } from "../../daemon/cliStubs.js";
import { EngineRefusal } from "./refusal.js";
import { NO_CLAUDE_FOUND } from "../../daemon/engineKit.js";
import { realUserTrust, resolveGuardedToolAmong, trustedInterpreters, withFrontPathDirs, type UserTrust } from "../../sandbox/userOwnedTools.js";

/**
 * The lowest build the runner accepts: the greater of the oldest build the real-binary canary (`scripts/canary.sh`) has
 * been run on and passed, and 2.1.295, the first build with the hook `onFailure` field the verifier guard relies on.
 * The canary is what proves the file-tool confinement settings (`permissions.deny`, `blockReadsOutsideWorkingDirectories`)
 * are honoured. Change it in this one place, to the greater of the version the canary printed and 2.1.295. Every flag in `REQUIRED_FLAGS` exists well
 * below it (`--permission-prompts`, the newest, is 2.1.259, from the CLI reference); the flag check below is the real test
 * for those, this constant keeps the refusal message and the doctor output simple.
 */
export const MIN_CLAUDE_VERSION = "2.1.295";

/** The one thing the engine is given: where the binary is, and which version it reported. */
export interface ClaudeBinary {
  path: string;
  version: string;
}

/** Where a job's binary comes from. v1 resolves a stored path (`storedBinarySource`); a VM image could supply its own. */
export type BinarySource = (env: Record<string, string>) => Promise<ClaudeBinary>;

/** `2.1.289 (Claude Code)` gives `2.1.289`; anything that does not start with three dotted numbers gives undefined. */
export function parseVersion(text: string): string | undefined {
  const first = text.trim().split(/\s+/)[0] ?? "";
  return /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(first) ? first : undefined;
}

/** Negative, zero or positive as `a` is older than, equal to or newer than `b`. Both must be parsed versions. */
export function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return (left[i] ?? 0) - (right[i] ?? 0);
  return 0;
}

export function versionSupported(version: string): boolean {
  return compareVersions(version, MIN_CLAUDE_VERSION) >= 0;
}

/** Why this CLI cannot run the model it was given by CLI name, or `undefined`. The job is refused before any process starts; no other model is used. */
export function modelTooNewFor(cliModel: string, version: string): string | undefined {
  const id = modelIdForCliName(cliModel);
  if (id === undefined || cliRunsModel(id, version)) return undefined;
  return `${cliModel} needs Claude Code ${MODEL_MIN_CLI[id]} or newer and this is ${version}; upgrade Claude Code`;
}

function assertRunnable(file: string): void {
  try {
    if (!path.isAbsolute(file) || !statSync(file).isFile()) throw new Error("not a file");
    accessSync(file, constants.X_OK);
  } catch {
    throw new EngineRefusal("claude_binary_missing", "the stored path is missing or not executable");
  }
}

/** `file` itself when it is a runnable absolute file (links followed), else undefined. A candidate for the trust rule, which judges the path it was found at. */
export function runnableCandidate(file: string): string | undefined {
  try {
    assertRunnable(realpathSync(file));
    return file;
  } catch {
    // fx-swallow-ok: a candidate that is missing or not executable is simply not the one
    return undefined;
  }
}

/**
 * The first of `candidates` (runnable `claude` files, in order) that passes the user-owned rule (`resolveUserOwnedToolAmong`): owned by the login user or root, not changeable by its group or others, in directories only they can
 * change. The `claude` CLI is the user's own install (`~/.local/bin`, `~/.local/share/claude`, a version manager), so root-only is not the rule; an earlier copy another user could plant is skipped and a later trusted one is used.
 * `refusal` is the one path-free sentence of the first refusal when every candidate was refused; undefined with no candidate at all.
 */
export function trustedClaudeAmong(candidates: readonly string[], searchPath: string, trust: UserTrust = realUserTrust()): { ok: true; real: string } | { ok: false; refusal: string | undefined } {
  if (candidates.length === 0) return { ok: false, refusal: undefined };
  // A copy that is a script (an npm install) also needs an interpreter that passes the rule over `searchPath`; one that has none is skipped like an untrusted copy.
  const found = resolveGuardedToolAmong("claude", candidates, searchPath, trust);
  return found.ok ? { ok: true, real: found.real } : { ok: false, refusal: found.reason };
}

/**
 * Finds `claude` in the directories of `searchPath` (absolute entries only) and returns its absolute real path. Run at the runner's own start (`run`, `doctor`, `login`), never per job, and never from a job's environment: the
 * search path is an argument. Only a copy that passes the user-owned rule is returned (`trustedClaudeAmong`); with none runnable, "no runnable claude found"; with copies that all fail the rule, a refusal naming the check (never a path).
 * Never falls back to an untrusted copy.
 */
export function resolveClaudePath(searchPath: string, trust: UserTrust = realUserTrust()): string {
  const candidates: string[] = [];
  for (const dir of searchPath.split(path.delimiter)) {
    if (dir === "" || !path.isAbsolute(dir)) continue;
    const found = runnableCandidate(path.join(dir, "claude"));
    if (found !== undefined) candidates.push(found);
  }
  const picked = trustedClaudeAmong(candidates, searchPath, trust);
  if (picked.ok) return picked.real;
  throw new EngineRefusal("claude_binary_missing", picked.refusal ?? NO_CLAUDE_FOUND);
}

/** The flags `--help` lists, by version. Plain JSON of names, never help text. */
type FlagCache = Record<string, { missing: string[]; host?: string[]; hostSet?: string }>;
/** The host flag set a cached `host` list was judged against: a list for another set is not trusted (the set grows with the host's vector). */
const HOST_SET = HOST_REQUIRED_FLAGS.join(",");

function readCache(file: string): FlagCache {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as FlagCache) : {};
  } catch {
    // fx-swallow-ok: a missing or damaged cache only means `--help` is read again
    return {};
  }
}

export function missingFlags(help: string): string[] {
  return REQUIRED_FLAGS.filter((flag) => !new RegExp(`(?:^|[\\s,|])${flag}(?=[\\s,<\\[=|]|$)`, "m").test(help));
}

/**
 * D#587 bug 23: the flags the engine host's argument vector needs that `--help` does not list, plus `--permission-mode (auto)` when its help does not list the `auto` mode.
 * Not folded into `missingFlags`: a job never uses these, so a CLI that lacks them still runs jobs.
 */
export function missingHostFlags(help: string): string[] {
  const missing = HOST_REQUIRED_FLAGS.filter((flag) => !new RegExp(`(?:^|[\\s,|])${flag}(?=[\\s,<\\[=|]|$)`, "m").test(help));
  const at = help.search(/--permission-mode(?=[\s<=|])/);
  if (at !== -1) {
    // the option's own paragraph: up to the next line that starts another option
    const rest = help.slice(at + 2);
    const next = rest.search(/\n\s{0,8}-/);
    const paragraph = next === -1 ? rest : rest.slice(0, next);
    if (!/\bauto\b/.test(paragraph)) missing.push("--permission-mode (auto)");
  }
  return missing;
}

/** What the stored binary answered, without a verdict. */
export interface BinaryReport {
  /** From `--version`; undefined when the output did not parse. */
  version: string | undefined;
  /** Flags the engine passes that `--help` does not list. Undefined when the version is unreadable or too old (help is not read then) or `--help` failed. */
  missingFlags: string[] | undefined;
  /** D#587 bug 23: `missingHostFlags` of the same `--help`; undefined with `missingFlags`. */
  missingHostFlags?: string[] | undefined;
}

/**
 * Asks the stored binary `--version` and, when that is at least `MIN_CLAUDE_VERSION`, `--help` (read once per version; the
 * answer is cached in `cacheDir`, so a new version is checked afresh). It never throws for what the binary says, and makes no
 * model request. `storedBinarySource` (before each job) and `fx-runner doctor` both read this one answer.
 */
export async function inspectBinary(opts: { storedPath: string; cacheDir: string; spawn: SpawnFn; launch: LaunchPlace; timeoutMs?: number; signal?: AbortSignal }, env: Record<string, string>): Promise<BinaryReport> {
  const timeout = opts.timeoutMs ?? 10_000;
  // D#6 RUNNER-CWD-1: in a fresh empty launch directory, with subprocess scrubbing off (a short question starts no tool), so the CLI's start-up placeholders land nowhere that lasts.
  const quiet = shortQuestionEnv(env);
  const reported = await runCapture(opts.spawn, opts.launch, opts.storedPath, ["--version"], quiet, timeout, undefined, undefined, opts.signal);
  const version = reported.code === 0 ? parseVersion(reported.stdout) : undefined;
  if (version === undefined || !versionSupported(version)) return { version, missingFlags: undefined, missingHostFlags: undefined };
  const cacheFile = path.join(opts.cacheDir, "claude-flags.json");
  const cache = readCache(cacheFile);
  let entry = Object.hasOwn(cache, version) ? cache[version] : undefined;
  // An entry written before the host flags were checked, or against another set of them, is not trusted: `--help` is read again for it.
  if (entry === undefined || !Array.isArray(entry.missing) || !Array.isArray(entry.host) || entry.hostSet !== HOST_SET) {
    const help = await runCapture(opts.spawn, opts.launch, opts.storedPath, ["--help"], quiet, timeout, 512 * 1024, undefined, opts.signal);
    // An aborted reading writes nothing: the caller has already given up on it.
    if (opts.signal?.aborted === true) return { version, missingFlags: undefined, missingHostFlags: undefined };
    if (help.code !== 0) return { version, missingFlags: undefined, missingHostFlags: undefined };
    entry = { missing: missingFlags(help.stdout), host: missingHostFlags(help.stdout), hostSet: HOST_SET };
    mkdirSync(opts.cacheDir, { recursive: true, mode: 0o700 });
    // A new, unpredictable name made with an exclusive create, so a link planted in the cache directory is never followed.
    const temp = `${cacheFile}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      writeFileSync(temp, `${JSON.stringify({ ...cache, [version]: entry })}\n`, { mode: 0o600, flag: "wx" });
      renameSync(temp, cacheFile);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
  }
  return { version, missingFlags: entry.missing.filter((flag) => REQUIRED_FLAGS.includes(flag)), missingHostFlags: (entry.host ?? []).filter((flag) => typeof flag === "string") };
}

/**
 * The v1 source: the stored absolute path, checked before every job. A missing or non-executable path is
 * `claude_binary_missing`. `--version` must parse and be at least `MIN_CLAUDE_VERSION` (`claude_version_unsupported`,
 * with an upgrade hint). `--help` must list every flag the argument list uses (`claude_flags_unsupported`, naming them).
 * No model request.
 */
export function storedBinarySource(opts: { storedPath: string; cacheDir: string; spawn: SpawnFn; launch: LaunchPlace; timeoutMs?: number }): BinarySource {
  return async (env) => {
    assertRunnable(opts.storedPath);
    const report = await inspectBinary(opts, env);
    const { version } = report;
    if (version === undefined) throw new EngineRefusal("claude_version_unsupported", `the binary's version could not be read; upgrade Claude Code to ${MIN_CLAUDE_VERSION} or newer`);
    if (!versionSupported(version)) throw new EngineRefusal("claude_version_unsupported", `version ${version} is older than ${MIN_CLAUDE_VERSION}; upgrade Claude Code`);
    if (report.missingFlags === undefined) throw new EngineRefusal("claude_flags_unsupported", "the binary's --help could not be read");
    if (report.missingFlags.length > 0) throw new EngineRefusal("claude_flags_unsupported", `version ${version} lacks ${report.missingFlags.join(", ")}; upgrade Claude Code`);
    return { path: opts.storedPath, version };
  };
}
