/**
 * Forge FA-12b1: the real ports of the app backend supervisor: the process (stdio `[ignore, pipe, pipe, listening socket, seccomp filter]`, so descriptor 3 is the runner-owned socket and
 * descriptor 4 is the filter bubblewrap reads), the listening socket in the install's runner-only `run/` directory, the connect probe and the clock.
 */
import { spawn } from "node:child_process";
import { chmodSync, closeSync, linkSync, mkdirSync, mkdtempSync, openSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { connectToSocketPath, listenOnSocketPath } from "./appBackendSocket.js";
import { serviceFilter } from "../sandbox/serviceSeccomp.js";
import { createScopeControl, type ScopeDeps } from "../sandbox/serviceScope.js";
import type { ServiceListener, StartedService, SupervisorPorts } from "./appBackendSupervisor.js";

export const waitFor = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => (clearTimeout(timer), signal.removeEventListener("abort", done), resolve());
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

/** The listening socket, created by the runner in a 0700 directory the sandbox never sees. A Node server unlinks its path when closed, so the path the runner connects to is a second name (a hard link) of the same socket. */
async function listen(stateDir: string, runDir: string): Promise<ServiceListener> {
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  chmodSync(runDir, 0o700);
  const socketPath = path.join(runDir, "app.sock");
  const connectPath = path.join(runDir, "app.conn");
  for (const stale of [socketPath, connectPath]) rmSync(stale, { force: true });
  const { server, fd } = await listenOnSocketPath(socketPath, stateDir);
  linkSync(socketPath, connectPath);
  return { fd, connectPath, close: () => void server.close() };
}

function startService(launch: { command: string; args: string[]; env: Record<string, string> }, listenFd: number): StartedService {
  const filter = serviceFilter(os.arch());
  if (filter === undefined) throw new Error("no seccomp filter for this architecture");
  const scratch = mkdtempSync(path.join(os.tmpdir(), "fxsvc-filter-"));
  const file = path.join(scratch, "filter.bpf");
  writeFileSync(file, filter, { mode: 0o600 });
  const filterFd = openSync(file, "r");
  unlinkSync(file);
  rmSync(scratch, { recursive: true, force: true });
  try {
    const { env } = launch;
    const child = spawn(launch.command, launch.args, { env, shell: false, stdio: ["ignore", "pipe", "pipe", listenFd, filterFd] });
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
      child.once("error", () => resolve({ code: null, signal: null }));
    });
    return { exited, stdout: child.stdout, stderr: child.stderr, kill: () => void child.kill("SIGKILL") };
  } finally {
    closeSync(filterFd);
  }
}

export function realSupervisorPorts(scope: ScopeDeps, say: (line: string) => void, stateDir: string): SupervisorPorts {
  return {
    scope: createScopeControl(scope),
    now: Date.now,
    wait: waitFor,
    start: startService,
    bind: (runDir) => listen(stateDir, runDir),
    connect: (socketPath) => connectToSocketPath(socketPath, stateDir),
    say,
  };
}
