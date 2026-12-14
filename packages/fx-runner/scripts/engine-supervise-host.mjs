// The real machine behind `fx-engine-supervisor` (src/engineHost/guestSession.ts, D#845 ON-13b1): starts the engine host, counts what is left of its process group and listens on the channel socket. It lives here, not in
// src/, because src/ never starts a process (test/prompt.test.ts). Two programs call `runEngineSupervise`: the microVM's `infra/microvm-image/guest/engine-supervisor.entry.mjs` (bundled into the image) and the
// runner's own hidden `__engine-supervise` (bin/fx-runner.mjs), which the standard tier holds in an engine session's unit. Neither has systemd to ask: the VM or the unit is the boundary, and the kill path is the host's process group.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { createGuestSession, CHANNEL_SOCKET, SESSION_READY_LINE } from "../src/engineHost/guestSession.ts";
import { trustBelowJudgedRoot } from "../src/engineHost/venvPath.ts";
import { realUserTrust } from "../src/sandbox/userOwnedTools.ts";
import { STDERR_KEEP } from "../src/engineHost/inboxReader.ts";
import { MICROVM_ENV_NAMES } from "../src/vm/sandboxd/guestEnv.ts";

const statFields = (pid) => {
  try {
    const stat = readFileSync(`/proc/${Number(pid)}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  } catch {
    return undefined;
  }
};
/** How many processes are still in the process group `pgid` (counted in the process table; a process that left the group is not found, which the VM or the unit still ends). */
export const groupMembers = (pgid) => readdirSync("/proc").filter((name) => /^[0-9]+$/.test(name) && Number(statFields(name)?.[2]) === pgid).length;
/** The longest the exit waits for open channel connections to close. */
export const CLOSE_WAIT_MS = 2000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const signalGroup = (pgid, signal) => {
  try {
    process.kill(-pgid, signal);
  } catch {
    // fx-swallow-ok: a group that is already gone is the wanted state
  }
};
const signalPid = (pid, signal) => {
  try {
    process.kill(pid, signal);
  } catch {
    // fx-swallow-ok: a process that is already gone is the wanted state
  }
};
/** Alive and not a zombie (a zombie is dead; only its parent's wait is missing). */
const isLive = (pid) => {
  const fields = statFields(pid);
  return fields !== undefined && fields[0] !== "Z";
};
/** Every process below `pid`, read from the parent ids in the process table. */
const descendantsOf = (pid) => {
  const parentOf = new Map();
  for (const name of readdirSync("/proc").filter((n) => /^[0-9]+$/.test(n))) {
    const fields = statFields(name);
    if (fields !== undefined) parentOf.set(Number(name), Number(fields[1]));
  }
  const found = [];
  for (let frontier = [pid]; frontier.length > 0; ) {
    const parents = frontier;
    frontier = [...parentOf].filter(([, parent]) => parents.includes(parent)).map(([child]) => child);
    found.push(...frontier);
  }
  return found;
};

/**
 * D#587 bug 21: where a host is started on the standard tier. The runner sets `FX_ENGINE_LAUNCH_BW` (the bubblewrap program) and `FX_ENGINE_LAUNCH_FILTER` (a read-only file holding the seccomp filter), with the sha256 of each
 * (`FX_ENGINE_LAUNCH_BW_SHA256`, `FX_ENGINE_LAUNCH_FILTER_SHA256`), when this program runs in the OUTER sandbox level, and then every host goes through a second bubblewrap that loads the filter and gives it a process-id namespace of its own
 * (this program is not in it). None set: the microVM, where the VM is the boundary, and the launch is direct. Anything short of all four set is a broken setup and refuses: a host is never started in this level.
 * @returns {{ bw: string, filter: string, bwSha: string, filterSha: string } | undefined}
 */
export function innerLaunchOf(environment = process.env) {
  const values = ["FX_ENGINE_LAUNCH_BW", "FX_ENGINE_LAUNCH_FILTER", "FX_ENGINE_LAUNCH_BW_SHA256", "FX_ENGINE_LAUNCH_FILTER_SHA256"].map((name) => environment[name]);
  if (values.every((v) => v === undefined)) return undefined;
  const [bw, filter, bwSha, filterSha] = values;
  if (values.some((v) => v === undefined || v === "") || !/^[0-9a-f]{64}$/.test(bwSha) || !/^[0-9a-f]{64}$/.test(filterSha)) throw new Error("engine launch: an incomplete inner sandbox setting");
  return { bw, filter, bwSha, filterSha };
}
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
/**
 * The inner launch, resolved ONCE, before any host exists: the filter's bytes are read and checked against the runner's hash, and the bubblewrap program is resolved to its real path and checked the same way. Nothing the engine does to a
 * directory afterwards can change what a later launch uses: the filter is fed to each launch from these bytes, and the program is the path resolved here (its bytes are checked again at each launch). A mismatch throws, so no supervisor runs.
 * @returns {{ bw: string, bwSha: string, filter: Buffer } | undefined}
 */
export function loadInnerLaunch(desc) {
  if (desc === undefined) return undefined;
  const filter = readFileSync(desc.filter);
  const bw = realpathSync(desc.bw);
  if (sha256(filter) !== desc.filterSha || sha256(readFileSync(bw)) !== desc.bwSha) throw new Error("engine launch: the inner sandbox files do not match the runner's hashes");
  return { bw, bwSha: desc.bwSha, filter };
}
// `--new-session` gives the sandboxed host (the inner bubblewrap and below) a session of its own, so a terminal's input cannot be aimed at the supervisor's. The OUTER bubblewrap, the process started here, is `detached` like a direct host: it leads its own group, and `killHost` signals that group
const INNER_ARGS = ["--seccomp", "3", "--die-with-parent", "--new-session", "--unshare-pid", "--dev-bind", "/", "/", "--proc", "/proc", "--"];

/**
 * D#587 bug 98b: runs one short process to its end and answers true only for exit code 0 (the engine's team-log poll and ask script: scripts and a `.venv` the ENGINE can rewrite). It starts the way a host does: where this program is in
 * the outer sandbox level (`inner` set), through the same second bubblewrap (seccomp filter fed on a fresh fd 3, a process-id namespace of its own, the program's bytes checked again right before), so the engine's own code gets no
 * more than the host has (no Unix sockets: it cannot reach the channel socket, the model relay or this program). A program whose check fails is not started (false), never started unfiltered. In the microVM (`inner` undefined) it is
 * started directly. At the timeout the group is killed, and in the inner case the tree below it too (read first: a killed parent hands its children to init, as in `killHost`). Output is not read.
 */
export function runInGuest(spec, inner) {
  return new Promise((resolve) => {
    let child;
    let timer;
    let timedOut = false;
    let stderr = "";
    // D#587 bug 118: with `spec.report` the error output is read (its last STDERR_KEEP characters), and the report says how the run ended; without it the output is discarded as before
    const errorOut = spec.report === undefined ? "ignore" : "pipe";
    let reported = false;
    const finish = (ok, code) => {
      clearTimeout(timer);
      if (!reported && spec.report !== undefined) {
        reported = true;
        try {
          spec.report({ code: code ?? null, timedOut, stderr });
        } catch {
          // fx-swallow-ok: a report that cannot be taken must not change the run's answer
        }
      }
      resolve(ok);
    };
    try {
      if (inner === undefined) child = spawn(spec.file, spec.args, { cwd: spec.cwd, env: spec.env, detached: true, stdio: ["ignore", "ignore", errorOut], windowsHide: true });
      else {
        if (sha256(readFileSync(inner.bw)) !== inner.bwSha) throw new Error("engine launch: the inner sandbox program changed");
        child = spawn(inner.bw, [...INNER_ARGS, spec.file, ...spec.args], { cwd: spec.cwd, env: spec.env, detached: true, stdio: ["ignore", "ignore", errorOut, "pipe"], windowsHide: true });
        child.stdio[3].on("error", () => undefined);
        child.stdio[3].end(inner.filter);
      }
    } catch {
      // fx-swallow-ok: a program that could not be started (or whose sandbox check failed) is the answer false; the poll and the ask treat it as a failed run
      finish(false, null);
      return;
    }
    if (child.stderr !== null && child.stderr !== undefined) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (text) => {
        stderr = (stderr + text).slice(-STDERR_KEEP);
      });
      child.stderr.on("error", () => undefined);
    }
    child.on("error", () => finish(false, null));
    child.on("close", (code) => finish(code === 0, code));
    timer = setTimeout(() => {
      timedOut = true;
      const tree = inner === undefined ? [] : descendantsOf(child.pid);
      signalGroup(child.pid, "SIGKILL");
      for (const pid of tree) signalPid(pid, "SIGKILL");
    }, spec.timeoutMs);
  });
}

/**
 * D#587 bug 99: two names the runner sets for the standard-tier supervisor, read by `__engine-supervise` only and never passed on to a host. `FX_ENGINE_HOST_PATH` is the PATH the runner built for it, already judged with the
 * user-owned rule OUTSIDE the sandbox (`setup/hostGuest.ts`); `FX_ENGINE_TRUSTED_ROOT` is the session root's real path, judged there the same way. They exist because the supervisor cannot judge either itself: it runs in the
 * outer bubblewrap's user namespace, where every root-owned directory shows as the overflow uid, so the program's own entry filter (`bin/entryPath.mjs`) drops every PATH entry and deletes PATH, and no `.venv/bin` passes.
 */
export const HOST_PATH_VAR = "FX_ENGINE_HOST_PATH";
export const TRUSTED_ROOT_VAR = "FX_ENGINE_TRUSTED_ROOT";
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * The host environment `__engine-supervise` hands the supervisor: the microVM table's names, each read by name through `lookup`, with PATH replaced by `hostPath` (the value of `FX_ENGINE_HOST_PATH`) when the runner set it
 * (the entry filter may have removed the process's own PATH, see above). Without it the process's own PATH is used, if any is left. A value with a control character is not taken.
 * @param {(name: string) => string | undefined} lookup
 * @param {string | undefined} hostPath
 * @returns {Record<string, string>}
 */
export function engineSuperviseEnv(lookup, hostPath) {
  const env = Object.fromEntries([...MICROVM_ENV_NAMES].map((name) => [name, lookup(name)]).filter(([, value]) => typeof value === "string"));
  if (typeof hostPath === "string" && hostPath !== "" && !CONTROL.test(hostPath)) env.PATH = hostPath;
  return env;
}

/**
 * The trust rule the supervisor judges the checkout's `.venv/bin` with: the real one, with the directories above the runner-judged session root (`trustedRoot`, the value of `FX_ENGINE_TRUSTED_ROOT`) taken as checked (`trustBelowJudgedRoot`).
 * @param {string | undefined} trustedRoot
 */
export function engineSuperviseTrust(trustedRoot, trust = realUserTrust()) {
  return trustBelowJudgedRoot(trust, trustedRoot);
}

/** @returns {import("../src/engineHost/guestSession.ts").GuestRuntime} */
export function guestRuntime({ claudePath, env, repoTokenFile = undefined, trust = undefined, inner = loadInnerLaunch(innerLaunchOf()) }) {
  return {
    repoTokenFile,
    ...(trust === undefined ? {} : { trust }),
    runProcess: (spec) => runInGuest(spec, inner),
    uid: process.getuid?.() ?? -1,
    ownPid: process.pid,
    claudePath,
    env,
    launch: (spec) => {
      let child;
      if (inner === undefined) child = spawn(spec.file, spec.args, { cwd: spec.cwd, env: spec.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
      else {
        // the program's bytes are checked again right before it runs; on a mismatch no host is started (the restart ends as a failed host, never as an unfiltered one)
        if (sha256(readFileSync(inner.bw)) !== inner.bwSha) throw new Error("engine launch: the inner sandbox program changed");
        child = spawn(inner.bw, [...INNER_ARGS, spec.file, ...spec.args], { cwd: spec.cwd, env: spec.env, detached: true, stdio: ["pipe", "pipe", "pipe", "pipe"] });
        // a fresh pipe on fd 3 for each launch, carrying the bytes read at start: bubblewrap reads it to its end and loads it as the filter
        child.stdio[3].on("error", () => undefined);
        child.stdio[3].end(inner.filter);
      }
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdin.on("error", () => undefined); // the host may exit before it has read everything
      child.on("error", () => undefined); // a start that failed has no pid; the supervisor counts it as a crash
      return {
        pid: child.pid,
        write: (text) => void child.stdin.write(text),
        closeStdin: () => child.stdin.end(),
        onStdout: (cb) => child.stdout.on("data", cb),
        onStderr: (cb) => child.stderr.on("data", cb),
        // `close`, not `exit`: it comes after the output streams have ended, so no output can arrive after the supervisor has flushed its redaction tail
        onExit: (cb) => child.on("close", () => cb()),
      };
    },
    isAlive: (pid) => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    },
    startOf: (pid) => statFields(pid)?.[19],
    killHost: async (handle) => {
      // an inner launch's host sits in a session of its own, so its group is not the handle's: the tree below the handle is read first (a killed parent hands its children to init), signalled by pid too, and what is alive in it counts
      const tree = inner === undefined ? [] : descendantsOf(handle.pid);
      signalGroup(handle.pid, "SIGTERM");
      for (const pid of tree) signalPid(pid, "SIGTERM");
      await sleep(1000);
      signalGroup(handle.pid, "SIGKILL");
      for (const pid of tree) signalPid(pid, "SIGKILL");
      await sleep(200);
      return { survivors: groupMembers(handle.pid) + tree.filter((pid) => isLive(pid) && Number(statFields(pid)?.[2]) !== handle.pid).length };
    },
    killScope: async () => undefined,
    now: () => Date.now(),
    after: (ms, fn) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
  };
}

/**
 * The program EXITS after a channel `stop` has been answered and after the supervisor ends on its own (`crash_loop`), as well as on a signal: Node cannot zero the strings and environment copies a launch makes of the credential,
 * so the bridge kills the group, `init_on_free=1` zeroes the pages and init starts a fresh supervisor with none. Disk-side checks alone are not enough.
 * `tune` (tests) may replace parts of the runtime, such as the clock and the timers.
 * Runs the supervisor until then: the state directory (0700, made when missing) holds the log, the spool, the handle and `session.json`; the channel socket is `socket` or `<dir>/channel.sock`.
 * Prints `SESSION_READY_LINE` once it listens. A SIGTERM is a `machine_shutdown` stop (the credential is wiped, then the host ends).
 */
export async function runEngineSupervise({ dir, claudePath, env, socket, trust = undefined, out = (line) => process.stdout.write(`${line}\n`), tune = (runtime) => runtime }) {
  // ON-18: the repository token lives in one file on a tmpfs: the unit's own (standard tier) or the guest's shared memory directory
  const session = createGuestSession({ dir, runtime: tune(guestRuntime({ claudePath, env, trust, repoTokenFile: process.env.FX_ENGINE_REPO_TOKEN_FILE ?? "/dev/shm/fx-engine-repo-token" })) });
  const listening = await session.serve(socket ?? path.join(dir, CHANNEL_SOCKET));
  out(SESSION_READY_LINE);
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"];
  let onSignal = () => undefined;
  const end = new Promise((resolve) => {
    onSignal = () => resolve(undefined);
    for (const signal of signals) process.once(signal, onSignal);
  });
  await Promise.race([end, session.finished()]);
  for (const signal of signals) process.off(signal, onSignal);
  await session.request({ op: "stop", reason: "machine_shutdown" }); // idempotent after a stop or a crash_loop: wipes again and ends the host
  await Promise.race([listening.close(), sleep(CLOSE_WAIT_MS)]); // the stop's own reply is flushed before its connection closes; an idle connection must not hold the exit
  return 0;
}
