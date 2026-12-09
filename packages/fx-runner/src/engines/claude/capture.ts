import type { spawn } from "node:child_process";
import { LaunchRefused, openLaunchDir, type LaunchPlace } from "../../launchDir.js";
import { DEFAULT_KILL_GRACE_MS, OWN_PROCESS_GROUP, terminateGroup } from "./processGroup.js";

export type SpawnFn = typeof spawn;

const DEFAULT_CAPTURE_CHARS = 64 * 1024;

export interface Captured {
  code: number | null;
  stdout: string;
  /** Only filled when the caller asked for it (`stderrChars` above 0); empty otherwise. */
  stderr?: string;
  timedOut: boolean;
  /** Set when the launch directory was refused (`launchDir.ts`): nothing was started, and `code` is null as for a program that could not start. */
  launchRefused?: true;
}

/**
 * Runs `command args` with an explicit environment, no shell and a time limit, and returns its exit code and the first
 * `maxChars` (64 K by default) of its output (and, only when `stderrChars` is above 0, that many characters of its error output). Used for the short questions asked of the pinned binary (`--version`, `auth status`); a model
 * run uses the engine's own spawn.
 *
 * D#6 RUNNER-CWD-1: the program starts in a fresh, empty, 0700 directory under the runner's launch root (`place`), never in the caller's working
 * directory or the home directory, and that directory is removed afterwards with whatever the program left in it. A launch directory that
 * cannot be made or does not pass its checks starts nothing (fail closed): the answer is then the one for a program that could not start.
 */
export async function runCapture(spawnFn: SpawnFn, place: LaunchPlace, command: string, args: readonly string[], env: Record<string, string>, timeoutMs: number, maxChars: number = DEFAULT_CAPTURE_CHARS, stderrChars = 0, signal?: AbortSignal): Promise<Captured> {
  if (signal?.aborted === true) return { code: null, stdout: "", stderr: "", timedOut: false };
  let launch: { dir: string; remove(): void };
  try {
    launch = openLaunchDir(place);
  } catch (error) {
    if (!(error instanceof LaunchRefused)) throw error;
    return { code: null, stdout: "", stderr: "", timedOut: false, launchRefused: true };
  }
  const cwd = launch.dir;
  try {
    return await new Promise<Captured>((resolve) => {
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      const finish = (code: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve({ code, stdout, stderr, timedOut });
      };
      // With a caller's signal the program leads its own process group, so an abort ends it and anything it started (D#587: a hung CLI must not outlive the caller's limit).
      const child = spawnFn(command, [...args], { cwd, env, shell: false, detached: signal !== undefined && OWN_PROCESS_GROUP, stdio: ["ignore", "pipe", stderrChars > 0 ? "pipe" : "ignore"] });
      // Settle only once the group is gone, so the launch directory is not removed under a live program.
      // The program's own exit is waited for too (its pid is reaped by then), so nothing of it is left to see once the caller is told.
      let exited = false;
      child.on("exit", () => {
        exited = true;
      });
      const onAbort = (): void =>
        void terminateGroup(child, 500).then(() => {
          if (exited || child.pid === undefined) return finish(null);
          child.once("exit", () => finish(null));
          child.once("error", () => finish(null));
        });
      if (signal?.aborted === true) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
        finish(null);
      }, timeoutMs);
      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdout.length < maxChars) stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderr.length < stderrChars) stderr += chunk.toString("utf8").slice(0, stderrChars - stderr.length);
      });
      child.on("error", () => finish(null));
      child.on("close", (code) => finish(code));
    });
  } finally {
    launch.remove();
  }
}

/**
 * Like `runCapture`, with a working directory and a text written to the program's standard input (which is then closed); error output is dropped.
 * The whole process group is ended on the time limit. Used for the one short model turn of the instruction-file canary (D#601 MEM-7).
 */
export function runCaptureWithInput(spawnFn: SpawnFn, command: string, args: readonly string[], env: Record<string, string>, cwd: string, input: string, timeoutMs: number, maxChars: number, signal?: AbortSignal): Promise<Captured> {
  return new Promise((resolve) => {
    let stdout = "";
    let timedOut = false;
    let settled = false;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ code, stdout, timedOut });
    };
    const child = spawnFn(command, [...args], { cwd, env, shell: false, detached: OWN_PROCESS_GROUP, stdio: ["pipe", "pipe", "ignore"] });
    const timer = setTimeout(() => {
      timedOut = true;
      // Settle only once the whole group is gone, so the caller can remove the working directory without racing the CLI's exit.
      void terminateGroup(child, DEFAULT_KILL_GRACE_MS).then(() => finish(null));
    }, timeoutMs);
    // A stop (the caller's signal) ends the whole group at once, so the CLI never outlives the runner's shutdown.
    const onAbort = (): void => void terminateGroup(child, DEFAULT_KILL_GRACE_MS).then(() => finish(null));
    if (signal?.aborted === true) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < maxChars) stdout += chunk.toString("utf8");
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      // Clear anything the program left in its group too.
      void terminateGroup(child, 500).then(() => finish(code));
    });
  });
}

/** The longest line `runInstall` hands to `onLine`; the rest of a longer line is dropped. */
const LINE_MAX_CHARS = 4096;

export interface InstallCaptured {
  code: number | null;
  /** The last `tailChars` characters of the output (standard output and error together). Raw: the caller redacts it. */
  tail: string;
  timedOut: boolean;
  aborted: boolean;
}

/**
 * D#6 C44-4: runs a dependency install in `cwd` with an explicit environment and no shell, as the leader of its own process group. When `timeoutMs`
 * passes or `signal` aborts, the whole group is ended (SIGTERM, then SIGKILL), and the group is cleared when the program exits too, so nothing the
 * install started outlives it. Only the end of the output is kept; `onLine`, when given, is also called with every complete line of the whole output as it arrives
 * (a line is cut at `LINE_MAX_CHARS`), so a caller can pick facts out of output far longer than the tail it keeps.
 */
export function runInstall(spawnFn: SpawnFn, command: string, args: readonly string[], env: Record<string, string>, cwd: string, timeoutMs: number, tailChars: number, signal?: AbortSignal, feed?: Buffer, onLine?: (line: string) => void, onData?: (stream: "stdout" | "stderr", chunk: Buffer) => void): Promise<InstallCaptured> {
  return new Promise((resolve) => {
    let tail = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ code, tail, timedOut, aborted });
    };
    const child = spawnFn(command, [...args], { cwd, env, shell: false, detached: OWN_PROCESS_GROUP, stdio: feed === undefined ? ["ignore", "pipe", "pipe"] : ["ignore", "pipe", "pipe", "pipe"] });
    // D#6 R-CHK-2: bytes for the program's descriptor 3 (a seccomp filter for bubblewrap), written whole and closed.
    if (feed !== undefined) {
      const pipe = child.stdio[3];
      pipe?.on("error", () => undefined);
      (pipe as NodeJS.WritableStream | null | undefined)?.end(feed);
    }
    const stop = (): void => {
      void terminateGroup(child, 2000).then(() => finish(null));
    };
    const onAbort = (): void => {
      aborted = true;
      stop();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    const keep = (chunk: Buffer): void => {
      tail = (tail + chunk.toString("utf8")).slice(-tailChars);
    };
    // One line splitter per stream, so a line cut across two chunks is whole when `onLine` sees it and the two streams cannot interleave inside one.
    const splitter = (): ((chunk: Buffer) => void) => {
      let partial = "";
      return (chunk) => {
        keep(chunk);
        if (onLine === undefined) return;
        const lines = (partial + chunk.toString("utf8")).split("\n");
        partial = (lines.pop() ?? "").slice(0, LINE_MAX_CHARS);
        for (const line of lines) onLine(line.slice(0, LINE_MAX_CHARS));
      };
    };
    // `onData` (D#845 ON-8e) is the raw bytes of each stream as they arrive, for a caller that reads one stream whole (a status stream, a bundle) and not by line.
    const lines = { stdout: splitter(), stderr: splitter() };
    child.stdout?.on("data", (chunk: Buffer) => (lines.stdout(chunk), onData?.("stdout", chunk)));
    child.stderr?.on("data", (chunk: Buffer) => (lines.stderr(chunk), onData?.("stderr", chunk)));
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      void terminateGroup(child, 500).then(() => finish(code));
    });
    if (signal?.aborted === true) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Runs `command args` in the foreground with the terminal's own streams, an explicit environment and no shell, and resolves with its exit
 * code (null when it could not start or was killed). For the two interactive commands: the tmux client of `attach` (in a fresh launch
 * directory, `runForegroundLaunched`), and the agent a take-over resumes (in the run's workspace).
 */
export function runForeground(spawnFn: SpawnFn, command: string, args: readonly string[], env: Record<string, string>, cwd: string): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawnFn(command, [...args], { cwd, env, shell: false, stdio: "inherit" });
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code));
  });
}

/** `runForeground` in a fresh launch directory (`launchDir.ts`), removed afterwards; a refused launch directory starts nothing and gives null. */
export async function runForegroundLaunched(spawnFn: SpawnFn, place: LaunchPlace, command: string, args: readonly string[], env: Record<string, string>): Promise<number | null> {
  let launch: { dir: string; remove(): void };
  try {
    launch = openLaunchDir(place);
  } catch (error) {
    if (!(error instanceof LaunchRefused)) throw error;
    return null;
  }
  const cwd = launch.dir;
  try {
    return await new Promise<number | null>((resolve) => {
      const child = spawnFn(command, [...args], { cwd, env, shell: false, stdio: "inherit" });
      child.on("error", () => resolve(null));
      child.on("close", (code) => resolve(code));
    });
  } finally {
    launch.remove();
  }
}
