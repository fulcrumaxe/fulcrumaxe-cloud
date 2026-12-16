import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { it } from "vitest";

/**
 * The runner sets `FX_RUNNER_JOB=1` in the environment of every job it starts (the job-env marker). Inside such a job the
 * sandbox's seccomp filter refuses socket(AF_UNIX), so a test that has to listen on a Unix socket (the tmux socket stand-in
 * of the watch and attach tests) cannot run there. It is not weakened to fit: it skips inside a runner job and still runs
 * on a developer host and in CI, where the marker is not set.
 */
export const inRunnerJob = (env: NodeJS.ProcessEnv = process.env): boolean => env.FX_RUNNER_JOB === "1";

/** `it`, for a test that needs host Unix sockets: skipped inside an fx-runner job, run everywhere else. */
export function itNeedsHostSockets(name: string, fn: () => unknown, timeout?: number): void {
  (inRunnerJob() ? it.skip : it)(name, fn as () => Promise<void> | void, timeout);
}

/**
 * The honest capability probe: a fresh Node process tries to listen on a Unix-domain socket at a short path. EPERM (the check's seccomp filter, `checkSeccomp.ts`) means
 * sockets cannot be made here. Any other outcome (it listened, or failed for another reason) says "not refused": a broken temp directory is then a real failure of the
 * tests, never a quiet skip. Run in a child so this process makes no socket itself.
 */
const PROBE_SCRIPT = [
  'const net = require("node:net");',
  // a short path on purpose: the check's own temp directory is long enough to pass the 108-byte socket path limit, and that error is not EPERM
  'const p = "/tmp/fxp" + process.pid + ".sock";',
  "const s = net.createServer();",
  's.on("error", (e) => process.exit(e.code === "EPERM" ? 3 : 0));',
  's.listen(p, () => s.close(() => process.exit(0)));',
].join("\n");
export const unixSocketsEperm = (): boolean => spawnSync(process.execPath, ["-e", PROBE_SCRIPT], { timeout: 20_000 }).status === 3;

/**
 * Whether a suite that listens on a Unix socket must skip. Both must hold: a sandbox marker (`FX_RUNNER_CHECK=1` in the runner's check, or
 * `FX_RUNNER_JOB=1` in an agent job; both sandboxes refuse every socket family but a connected pair), and a socket that really cannot be made.
 * The probe runs only when a marker is set, so a developer host or CI never skips.
 */
export function unixSocketsRefused(env: NodeJS.ProcessEnv = process.env, probe: () => boolean = unixSocketsEperm): boolean {
  return (env.FX_RUNNER_CHECK === "1" || inRunnerJob(env)) && probe();
}

/** Why a Unix-socket case skipped, printed once when the probe says sockets are refused. */
export const UNIX_SOCKETS_SKIP_REASON = "this sandbox refuses Unix-domain sockets and the other socket families but TCP/UDP over IP (the runner's check and agent jobs run under a seccomp filter that does); the cases that need one skip here and run on a developer host and in CI";

/** Decided once per worker, at import. */
export const socketsRefusedHere = unixSocketsRefused();
if (socketsRefusedHere) console.info(`[skip] ${UNIX_SOCKETS_SKIP_REASON}`);

/**
 * The check's (and a job's) bubblewrap runs without root, in a user namespace of its own, where every file the host's root owns reads as the overflow uid (65534). Code that
 * only trusts a tool or a directory owned by root (`sandbox/userOwnedTools.ts`, the engine-bridge checkout and state checks) then refuses everything, and the tests of it cannot
 * pass there. The probe is the fact itself: with a sandbox marker set, is the host's `/etc` (root's on every host this runs on) owned by someone else? A developer host and CI never skip.
 */
export function rootOwnedFilesHidden(env: NodeJS.ProcessEnv = process.env, ownerOfEtc: () => number = () => lstatSync("/etc").uid): boolean {
  if (!(env.FX_RUNNER_CHECK === "1" || inRunnerJob(env))) return false;
  try {
    return ownerOfEtc() !== 0;
  } catch {
    // fx-swallow-ok: with no /etc to read the probe cannot say root's files are hidden, so nothing is skipped
    return false;
  }
}

export const ROOT_HIDDEN_SKIP_REASON = "this sandbox's user namespace shows root-owned files as another user (the runner's check and agent jobs run in one), so the cases that need a root-owned tool or directory skip here and run on a developer host and in CI";

/** Decided once per worker, at import. */
export const rootHiddenHere = rootOwnedFilesHidden();

/**
 * The check's bubblewrap gives it its own process-id namespace and session, so this process and its whole group sit under the namespace's init: its process group id is 1. Code that
 * refuses a group id of 1 (`engineBridge/halt.ts` reads "no such group") then sees none, and the tests that build a second process group and expect it to be told apart cannot pass.
 * The probe is the fact itself: with a sandbox marker set, is this process's own group id 1 or below (field 5 of its stat line)?
 */
export function ownGroupIsInit(env: NodeJS.ProcessEnv = process.env, statLine: () => string = () => readFileSync("/proc/self/stat", "utf8")): boolean {
  if (!(env.FX_RUNNER_CHECK === "1" || inRunnerJob(env))) return false;
  try {
    // the command name is in parentheses and may hold spaces: read the fields after the last ")"
    const line = statLine();
    const fields = line.slice(line.lastIndexOf(")") + 2).split(" ");
    return Number(fields[2]) <= 1;
  } catch {
    // fx-swallow-ok: with no stat line to read the probe cannot say the group is init's, so nothing is skipped
    return false;
  }
}

export const PID_NAMESPACE_SKIP_REASON = "this sandbox's process-id namespace puts every process in group 1, so the cases that build a second process group and expect it told apart skip here and run on a developer host and in CI";

/** Decided once per worker, at import. */
export const groupIsInitHere = ownGroupIsInit();

/**
 * The check's sandbox shows the Nix store and its database as root's files read-only, in a user namespace where root is another user, so `nix-instantiate` and `nix eval` stop at
 * `opening lock file ".../db/big-lock": Permission denied` (it takes the store for a single-user install it cannot write). The probe is the fact: with a sandbox marker set and nix
 * installed, does the smallest evaluation fail with "Permission denied"? A developer host and CI (the evaluation works, or there is no nix) never skip.
 */
export function nixStoreUnusable(env: NodeJS.ProcessEnv = process.env, evaluate: () => { error?: Error; status: number | null; stderr: string } = () => {
  const r = spawnSync("nix-instantiate", ["--eval", "--expr", "1"], { encoding: "utf8", timeout: 60_000, env: process.env });
  return { ...(r.error === undefined ? {} : { error: r.error }), status: r.status, stderr: r.stderr ?? "" };
}): boolean {
  if (!(env.FX_RUNNER_CHECK === "1" || inRunnerJob(env))) return false;
  const r = evaluate();
  return r.error === undefined && r.status !== 0 && /Permission denied/.test(r.stderr);
}

export const NIX_STORE_SKIP_REASON = "this sandbox gives nix a store it cannot lock (its user namespace shows the store's owner as another user, read-only), so the cases that evaluate with nix skip here and run on a developer host and in CI";

/** Decided once per worker, at import. */
export const nixStoreUnusableHere = nixStoreUnusable();

/** `it` for a case that listens on a real Unix socket: skipped, with the reason printed, only where a sandbox marker is set and a socket really cannot be made. */
export function itUnixSockets(name: string, fn: () => unknown, timeout?: number): void {
  (socketsRefusedHere ? it.skip : it)(name, fn as () => Promise<void> | void, timeout);
}
